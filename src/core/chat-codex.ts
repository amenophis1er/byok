/**
 * `chat()` for the ChatGPT subscription: OpenAI's Codex backend
 * (`chatgpt.com/backend-api/codex/responses`, the Responses API) with the
 * account's own sign-in, streamed, with function tools.
 *
 * Request: `instructions` is the system prompt; the history becomes Responses
 * input items — messages, and tool calls and results as top-level
 * `function_call` / `function_call_output` items. Tool results carry text
 * only, so their images follow as one user message.
 *
 * Backend quirks:
 *  - `max_output_tokens` is refused, so no output cap is sent;
 *  - `store: false`: nothing is kept server-side, so the turn's output items
 *    (its reasoning with the encrypted content, messages, function calls)
 *    come back as `providerState` and are sent back as the next input;
 *  - the answer always streams.
 *
 * Provider error text is never copied into an error: it can echo the request.
 */

import type { AIChatRequest, AIChatResult, AIContentPart, AIMessage, AIServerTool, AIToolCall } from '../types.js';
import type { SseEvent } from './sse.js';
import type { ChatEventSink } from './events.js';
import { endedEarly, streamFailure } from './failure.js';
import { Refused, type Seen } from './trace.js';
import { bodyRateLimit, type RateLimit } from './rate-limit.js';
import { lowestEffort, refusesEffort } from './chat-openai.js';
import { deepseekReasoning, responsesState, tagged, type ResponsesServer } from './provider-state.js';
import { approximateLocation, functionTools, webSearchTool } from './tools.js';

export const CODEX_RESPONSES_URL = 'https://chatgpt.com/backend-api/codex/responses';

type Item = Record<string, unknown>;

function userParts(content: string | AIContentPart[]): Item[] {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }];
  return content.map((part) => {
    if (part.type === 'text') return { type: 'input_text', text: part.text };
    if (part.type === 'image') return { type: 'input_image', image_url: `data:${part.mediaType};base64,${part.data}` };
    return { type: 'input_file', filename: part.name ?? 'document.pdf', file_data: `data:${part.mediaType};base64,${part.data}` };
  });
}

/**
 * A turn's own items without the reasoning nothing came after (a turn cut
 * off while it was still thinking), and the searches made in it: the API
 * documents a reasoning item with no message or call to follow it as an
 * error (Meta's let one through on 2026-12-26).
 */
function withoutDanglingReasoning(items: Item[]): Item[] {
  let end = items.length;
  while (end > 0 && (items[end - 1]!['type'] === 'reasoning' || items[end - 1]!['type'] === 'web_search_call')) end -= 1;
  const from = items.findIndex((item, i) => i >= end && item['type'] === 'reasoning');
  return from === -1 ? items : items.slice(0, from);
}

/** DeepSeek's reasoning as an input item: in the clear. */
const plainReasoning = (text: string): Item => ({ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text }] });

/** Whether a reasoning item has text in the clear. */
const hasPlainText = (item: Item): boolean => Array.isArray(item['content']) && item['content'].some((part: unknown) => !!(part as { text?: unknown } | null)?.text);

/**
 * The history as Responses input items. For Meta, xAI and DeepSeek (`server`), only a
 * turn it wrote is replayed as its items; for Meta, text rebuilt before a call is marked
 * `commentary`, as Meta's docs ask: a final answer followed by a call is
 * documented as an error, though not refused on 2026-12-26. DeepSeek's
 * reasoning comes in the clear, encrypted beside it or not, and it asks for it
 * back: it is replayed as it is, one kept under Chat Completions included. A
 * turn with calls that has none gets a blank one, without which DeepSeek
 * refuses the conversation (an empty one will not do).
 */
export function codexInput(messages: AIMessage[], server?: ResponsesServer): Item[] {
  const items: Item[] = [];
  // Images and documents from tool results, sent as one user message after them.
  let pending: AIContentPart[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    items.push({ type: 'message', role: 'user', content: userParts(pending) });
    pending = [];
  };
  for (const message of messages) {
    if (message.role === 'tool') {
      const text = typeof message.content === 'string' ? message.content
        : message.content.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join('\n');
      items.push({ type: 'function_call_output', call_id: message.toolCallId, output: message.isError ? `Error: ${text}` : text });
      if (typeof message.content !== 'string') pending.push(...message.content.filter((part) => part.type !== 'text'));
      continue;
    }
    flush();
    if (message.role === 'user') {
      items.push({ type: 'message', role: 'user', content: userParts(message.content) });
      continue;
    }
    // The turn's own output items when we have them (reasoning included), else rebuilt from text and calls.
    const own = responsesState(message.providerState, server);
    // A reasoning item without its encrypted content cannot be found again under store: false; it is left out. DeepSeek reads the plain text alone: an item without any is left out there.
    const deepseek = server === 'deepseek';
    if (own) {
      const turn = withoutDanglingReasoning(own.filter((item) => item['type'] !== 'reasoning' || (deepseek ? hasPlainText(item) : typeof item['encrypted_content'] === 'string')));
      if (deepseek && turn.some((item) => item['type'] === 'function_call') && !turn.some((item) => item['type'] === 'reasoning')) items.push(plainReasoning(' '));
      items.push(...turn);
      continue;
    }
    if (deepseek && (message.content || message.toolCalls?.length)) {
      const kept = deepseekReasoning(message.providerState) ?? (message.toolCalls?.length ? ' ' : undefined);
      if (kept) items.push(plainReasoning(kept));
    }
    if (message.content) items.push({ type: 'message', role: 'assistant', ...(server === 'meta' && message.toolCalls?.length ? { phase: 'commentary' } : {}), content: [{ type: 'output_text', text: message.content }] });
    for (const call of message.toolCalls ?? []) {
      items.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: call.argsError ? call.argsError.raw : JSON.stringify(call.args ?? {}) });
    }
  }
  flush();
  return items;
}

/** Fields a Responses server has refused, to leave out of the retry: the encrypted reasoning asked for, the reasoning's summary, its effort. */
export type ResponsesField = 'include' | 'summary' | 'effort';

/**
 * The optional field a 400 complains about, to retry without: OpenAI refuses
 * encrypted reasoning and an effort on a model that does not reason, and a
 * summary to an organization it has not verified.
 */
export function rejectedResponsesField(status: number, body: string): ResponsesField | undefined {
  if (status !== 400) return undefined;
  if (/encrypted content is not supported|reasoning\.encrypted_content/i.test(body)) return 'include';
  if (/reasoning\.summary|reasoning summar/i.test(body)) return 'summary';
  if (/reasoning[._]effort/i.test(body)) return 'effort';
  return undefined;
}

/** Whether a request body carries the field. */
export function carriesField(body: Record<string, unknown>, field: ResponsesField): boolean {
  return field === 'include' ? 'include' in body : field in ((body['reasoning'] as object | undefined) ?? {});
}

/**
 * The request body. The Codex backend refuses `max_output_tokens`; a standard
 * Responses endpoint takes it. `cacheKey` sends OpenAI's `prompt_cache_key`:
 * for OpenAI itself, Meta, xAI and the Codex backend (as the Codex CLI does), not
 * another server. `server` is as in `codexInput`. `reasoning: 'off'` sends the least
 * effort the model takes (`lowestEffort`); on the Codex backend, whose
 * accepted levels are not published, `low`, which every model there takes; on
 * DeepSeek `none`, which every model there takes too. Without the `omit`ted fields.
 */
export function codexBody(req: AIChatRequest, model: string, { maxOutputTokens = false, cacheKey = false, codex = false, server, omit = new Set(), minOutputTokens = 0 }: { maxOutputTokens?: boolean; cacheKey?: boolean; codex?: boolean; server?: ResponsesServer; omit?: ReadonlySet<ResponsesField>; /** The least cap the server takes: a smaller one is raised to it. */ minOutputTokens?: number } = {}): Record<string, unknown> {
  // A model that takes no effort is asked for the summary alone.
  const reasoning = req.reasoning && req.reasoning !== 'off' && refusesEffort(model) ? 'on' : req.reasoning;
  const off = reasoning === 'off' ? (codex ? 'low' : server === 'deepseek' ? 'none' : lowestEffort(model)) : undefined;
  // `on`: the summary with no effort, the model's own default.
  const effort = omit.has('effort') || reasoning === 'on' ? undefined : off ?? (reasoning === 'off' ? undefined : reasoning);
  const summary = !!reasoning && reasoning !== 'off' && !omit.has('summary');
  return {
    model, store: false, stream: true,
    instructions: req.system || 'You are a helpful assistant.',
    input: codexInput(req.messages, server),
    ...(maxOutputTokens && req.maxTokens ? { max_output_tokens: Math.max(req.maxTokens, minOutputTokens) } : {}),
    ...(cacheKey && req.cacheKey ? { prompt_cache_key: req.cacheKey } : {}),
    // Nothing is stored server-side, so the reasoning's encrypted content is always asked for, to replay; a level asks for the effort and a summary too.
    ...(omit.has('include') ? {} : { include: ['reasoning.encrypted_content'] }),
    ...(effort || summary ? { reasoning: { ...(effort ? { effort } : {}), ...(summary ? { summary: 'auto' } : {}) } } : {}),
    ...(req.tools?.length ? {
      tools: [
        ...functionTools(req).map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false })),
        ...(webSearchTool(req) ? [webSearchItem(webSearchTool(req)!, model, server)] : []),
      ],
      tool_choice: 'auto',
      parallel_tool_calls: req.parallelToolCalls === true,
    } : {}),
  };
}

/**
 * The Responses API's web search tool, with the domain list and location given. xAI has its own name for the blocked list, and
 * searches those domains all the same when given OpenAI's.
 * DeepSeek has its own tool, but for V4 Pro, which takes OpenAI's. Its own refuses a domain list and a location, and nothing says V4
 * Pro's reads them: a list given fails the turn before any request, rather than search what the caller ruled out; a location is left out.
 */
function webSearchItem(tool: AIServerTool, model: string, server?: ResponsesServer): Item {
  if (server === 'deepseek') {
    if (tool.allowedDomains?.length || tool.blockedDomains?.length) throw new Refused('DeepSeek\'s web search takes no domain list: leave allowedDomains and blockedDomains out for it.', 'unsupported');
    return { type: /^deepseek-v4-pro(?:-|$)/i.test(model) ? 'web_search' : 'deepseek_web_search' };
  }
  const location = approximateLocation(tool);
  return {
    type: 'web_search',
    ...(tool.allowedDomains?.length ? { filters: { allowed_domains: tool.allowedDomains } } : tool.blockedDomains?.length ? { filters: { [server === 'xai' ? 'excluded_domains' : 'blocked_domains']: tool.blockedDomains } } : {}),
    ...(location ? { user_location: { type: 'approximate', ...location } } : {}),
  };
}

/** An HTTP failure in words, without the provider's own text. */
export function codexHttpError(status: number, body: string): string {
  let code = '';
  let message = '';
  try {
    const data = JSON.parse(body) as Record<string, any>;
    const error = (data['error'] ?? data['detail'] ?? {}) as Record<string, unknown>;
    const c = error['code'] ?? error['type'] ?? data['code'];
    code = typeof c === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(c) ? c : '';
    const m = error['message'] ?? data['detail'] ?? data['message'];
    message = typeof m === 'string' ? m : '';
  } catch { /* the status is enough */ }
  if (/model.{0,200}(not supported|unsupported|not available|does not exist)/i.test(message) && (status === 400 || status === 404)) {
    return 'That model is not available for this ChatGPT account. Pick another model in Settings.';
  }
  if (status === 401 || /invalid_api_key|token_expired|unauthorized/i.test(code)) return 'ChatGPT rejected this sign-in. Sign in again in Settings.';
  if (status === 429 || /usage_limit|rate_limit/i.test(code)) return 'Your ChatGPT plan’s limit is reached. Wait for it to reset.';
  if (/context_length|context_window/i.test(code)) return 'The conversation is longer than this model accepts.';
  if (status >= 500) return `ChatGPT’s backend failed (HTTP ${status}).`;
  return `ChatGPT refused the request (HTTP ${status}${code ? `; ${code}` : ''}).`;
}

/** Whether a call's arguments parse: whole, as the stream would have finished them. */
function wholeJson(args: string): boolean {
  if (args.trim() === '') return true;
  try { JSON.parse(args); return true; } catch { return false; }
}

/** What a failure event says about coming back; without the provider's words (the model a quota names) where they are hidden. */
function comeBack(body: string, providerText: boolean): RateLimit {
  const fields = bodyRateLimit(body);
  if (providerText || !fields.limit) return fields;
  const { model: _model, ...limit } = fields.limit;
  return { ...fields, limit };
}

/** A failure event's body in words, the ChatGPT way: without the provider's text. */
export const codexFailure = (body: string): string => codexHttpError(0, body).replace(' (HTTP 0)', '');

/** Whether an item is output already: a call, the provider's own search included, or a message or reasoning with words in it. */
function holdsOutput(item: Record<string, any> | null | undefined): boolean {
  if (item?.['type'] === 'function_call' || item?.['type'] === 'web_search_call') return true;
  return [item?.['content'], item?.['summary']].some((parts) => Array.isArray(parts) && parts.some((part) => part?.text));
}

/** A response's token counts, when it gives both. `input_tokens` counts the whole prompt, cached included; the cached part is in its details. */
function usageOf(u: Record<string, any> | null | undefined): AIChatResult['usage'] {
  if (typeof u?.['input_tokens'] !== 'number' || typeof u['output_tokens'] !== 'number') return undefined;
  const cached = u['input_tokens_details']?.cached_tokens;
  const reasoned = u['output_tokens_details']?.reasoning_tokens;
  return { inputTokens: u['input_tokens'], outputTokens: u['output_tokens'], ...(typeof cached === 'number' ? { cacheReadTokens: cached } : {}), ...(typeof reasoned === 'number' ? { reasoningTokens: reasoned } : {}) };
}

/**
 * The Responses stream, assembled into one turn. The result counts only once
 * `response.completed` (or `response.incomplete`) has arrived; `error` and
 * `response.failed` are failures (worded by `failure`), and so is a stream
 * that ends before either.
 */
export async function codexResult(events: AsyncIterable<SseEvent>, failure: (body: string) => string = codexFailure, onEvent?: ChatEventSink, { providerText = failure !== codexFailure, server, seen }: { /** Whether the provider's own words may come through (never ChatGPT's): here, the model a quota names. */ providerText?: boolean; /** Named in the turn's state, when only it can read the items back. */ server?: ResponsesServer; seen?: Seen } = {}): Promise<AIChatResult> {
  const texts = new Map<string, string>();
  const calls = new Map<string, { callId: string; name: string; args: string; gotDelta: boolean; started?: boolean; ended?: boolean; incomplete?: boolean }>();
  const announce = (entry: { callId: string; name: string; started?: boolean }) => {
    if (entry.started) return;
    entry.started = true;
    onEvent?.({ type: 'tool_call_start', id: entry.callId, name: entry.name });
  };
  let completed = false;
  let incomplete = false;
  /** Why the response is incomplete: `max_output_tokens`, or `content_filter`. */
  let incompleteReason = '';
  let usage: AIChatResult['usage'];
  let model: string | undefined;
  const items: Array<Record<string, unknown>> = [];
  const thoughts: string[] = [];
  let thought = '';
  const queries: string[] = [];
  let searchCalls = 0;
  const sources = new Map<string, { url: string; title?: string }>();

  const call = (item: Record<string, unknown>) => {
    const id = typeof item['id'] === 'string' ? item['id'] : String(item['call_id'] ?? '');
    let entry = calls.get(id);
    if (!entry) {
      entry = { callId: typeof item['call_id'] === 'string' ? item['call_id'] : id, name: typeof item['name'] === 'string' ? item['name'] : '', args: '', gotDelta: false };
      calls.set(id, entry);
    }
    return entry;
  };

  for await (const { data } of events) {
    if (data.trim() === '[DONE]') break;
    let event: Record<string, any>;
    try { event = JSON.parse(data) as Record<string, any>; } catch { return streamFailure('Malformed stream chunk.'); }
    const itemId = typeof event['item_id'] === 'string' ? event['item_id'] : '';
    // Every event about the response itself (created, failed) names its model, and may count its tokens: all a failed turn leaves.
    if (seen && event['response'] && typeof event['response'] === 'object') {
      if (typeof event['response'].model === 'string' && event['response'].model) seen.model = event['response'].model;
      seen.usage = usageOf(event['response'].usage) ?? seen.usage;
    }
    switch (event['type']) {
      case 'response.output_item.added':
        if (holdsOutput(event['item'])) seen?.output?.();
        if (event['item']?.type === 'function_call') {
          const entry = call(event['item']);
          if (entry.name) announce(entry); // else once the name arrives, on `done`, or with the first arguments
        }
        break;
      case 'response.output_text.delta':
        if (typeof event['delta'] === 'string') {
          texts.set(itemId, (texts.get(itemId) ?? '') + event['delta']);
          if (event['delta']) onEvent?.({ type: 'text', delta: event['delta'] });
        }
        break;
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (typeof event['delta'] === 'string' && event['delta']) {
          thought += event['delta'];
          onEvent?.({ type: 'reasoning', delta: event['delta'] });
        }
        break;
      case 'response.reasoning_summary_text.done':
      case 'response.reasoning_text.done':
        if (thought) { thoughts.push(thought); thought = ''; }
        break;
      case 'response.function_call_arguments.delta': {
        const entry = calls.get(itemId);
        if (entry && typeof event['delta'] === 'string') {
          entry.args += event['delta']; entry.gotDelta = true;
          announce(entry);
          if (event['delta']) onEvent?.({ type: 'tool_call_delta', id: entry.callId, argsDelta: event['delta'] });
        }
        break;
      }
      case 'response.output_item.done': {
        const item = event['item'] ?? {};
        if (item && typeof item === 'object' && typeof item.type === 'string') items.push(item as Record<string, unknown>);
        if (holdsOutput(item)) seen?.output?.(); // sent whole, with no piece of it before
        if (item.type === 'web_search_call') {
          // One billed call; its action names the queries (`queries`, or the older `query`). The sources read come as the message's citations.
          searchCalls += 1;
          const action = item.action ?? {};
          const named = Array.isArray(action.queries) ? action.queries : [action.query];
          for (const query of named) {
            if (typeof query === 'string' && query) { queries.push(query); onEvent?.({ type: 'search', query }); }
          }
        }
        if (item.type === 'message' && Array.isArray(item.content)) {
          for (const part of item.content) {
            for (const note of Array.isArray(part?.annotations) ? part.annotations : []) {
              if (note?.type === 'url_citation' && typeof note.url === 'string' && !sources.has(note.url)) {
                sources.set(note.url, { url: note.url, ...(typeof note.title === 'string' && note.title ? { title: note.title } : {}) });
              }
            }
          }
        }
        if (item.type !== 'function_call') break;
        const entry = call(item);
        if (entry.ended) break; // a repeated `done` changes nothing
        if (!entry.name && typeof item.name === 'string') entry.name = item.name;
        if (item.status === 'incomplete') entry.incomplete = true;
        announce(entry);
        if (!entry.gotDelta && typeof item.arguments === 'string') {
          entry.args = item.arguments;
          if (item.arguments) onEvent?.({ type: 'tool_call_delta', id: entry.callId, argsDelta: item.arguments });
        }
        entry.ended = true;
        onEvent?.({ type: 'tool_call_end', id: entry.callId });
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = event['response'] ?? {};
        const u = response.usage ?? {};
        if (typeof response.model === 'string' && response.model) model = response.model;
        usage = usageOf(u);
        if (usage) {
          // DeepSeek's calls include the pages it opens; it counts its searches itself, and says nothing when there were none.
          const searched = server === 'deepseek' ? u.server_tool_use?.tool_search : searchCalls;
          if (typeof searched === 'number' && searched > 0) usage.webSearchRequests = searched;
          if (seen) seen.usage = usage;
        }
        incomplete = event['type'] === 'response.incomplete' || response.status === 'incomplete';
        if (typeof response.incomplete_details?.reason === 'string') incompleteReason = response.incomplete_details.reason;
        completed = true;
        break;
      }
      // A failure event, with whatever it says about coming back (ChatGPT's `resets_at`, a plan's window): its code, not an assumed status.
      case 'response.failed': {
        const body = JSON.stringify(event['response'] ?? {});
        return { ...streamFailure(failure(body), event['response']?.error?.code ?? event['response']?.error?.type), ...comeBack(body, providerText) };
      }
      case 'error': {
        const body = JSON.stringify({ error: event['error'] ?? event });
        return { ...streamFailure(failure(body), event['error']?.code ?? event['error']?.type ?? event['code']), ...comeBack(body, providerText) };
      }
      default:
    }
  }
  if (!completed) return endedEarly();
  for (const entry of calls.values()) if (!entry.ended) { announce(entry); onEvent?.({ type: 'tool_call_end', id: entry.callId }); }

  const toolCalls: AIToolCall[] = [...calls.values()].map((entry) => {
    const out: AIToolCall = { id: entry.callId, name: entry.name };
    try {
      const parsed: unknown = entry.args.trim() === '' ? {} : JSON.parse(entry.args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out.args = parsed as Record<string, unknown>;
      else out.argsError = { raw: entry.args, message: 'Tool arguments are not a JSON object.' };
    } catch (error) {
      out.argsError = { raw: entry.args, message: error instanceof Error ? error.message : 'Invalid JSON.' };
    }
    return out;
  });
  const text = [...texts.values()].join('\n\n').trim();
  if (thought) thoughts.push(thought);
  const reasoning = thoughts.join('\n\n').trim();
  // The Responses API names each search's queries, not its sources: each entry is the query alone.
  const webSearch = searchCalls > 0 || sources.size > 0 ? { queries, sources: [...sources.values()], searches: queries.map((query) => ({ query, sources: [] })) } : undefined;
  // A turn cut off by the limit or a filter may carry truncated calls: never hand one out, but say which the last was — a call never
  // reported done, reported incomplete, or whose arguments did not come whole or at all; none when every call came whole. The calls
  // that came whole are handed out all the same, to be answered before the turn is replayed, and their items kept. The filter is a
  // refusal; the rest is the limit.
  if (incomplete) {
    const broken = [...calls.values()].filter((entry) => !entry.ended || entry.incomplete || entry.args.trim() === '' || !wholeJson(entry.args));
    const last = broken[broken.length - 1];
    const held = new Set(broken.map((entry) => entry.callId));
    const whole = toolCalls.filter((call) => !held.has(call.id));
    const kept = items.filter((item) => item['type'] !== 'function_call' || !held.has(String(item['call_id'])));
    return {
      ok: true, ...(text ? { text } : {}), ...(reasoning ? { reasoning } : {}), ...(webSearch ? { webSearch } : {}),
      ...(whole.length > 0 ? { toolCalls: whole } : {}),
      ...(last ? { truncatedToolCall: { id: last.callId, name: last.name, raw: last.args } } : {}),
      ...(kept.length > 0 ? { providerState: tagged.responses(kept, server) } : {}),
      stopReason: incompleteReason === 'content_filter' ? 'refusal' : 'length', ...(model ? { model } : {}), ...(usage ? { usage } : {}),
    };
  }
  return {
    ok: true,
    ...(text ? { text } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(webSearch ? { webSearch } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    // The turn's items come back as sent, the reasoning's encrypted content included, to be the next input.
    ...(items.length > 0 ? { providerState: tagged.responses(items, server) } : {}),
    stopReason: toolCalls.length > 0 ? 'tool_use' : 'end',
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
  };
}
