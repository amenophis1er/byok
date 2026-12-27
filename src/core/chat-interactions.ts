/**
 * `chat()` for Google's Interactions API: `POST {root}/interactions` with
 * `stream: true`, the interface Google recommends since June 2026 over
 * `generateContent` (`chat-gemini.ts`), which it calls legacy.
 *
 * Stateless: Google keeps an interaction for up to 55 days unless told not
 * to, so every request says `store: false` and carries the whole
 * conversation, as on every other protocol here.
 *
 * Request: `system_instruction`, `input` as a list of steps (`user_input`,
 * the model's own steps, `function_result`), `tools` as `{type: 'function'}`
 * with each tool's JSON Schema as `parameters`, and `{type: 'google_search'}`.
 *
 * Response: SSE of `step.start`, `step.delta` and `step.stop`, by step index,
 * then `interaction.completed` with the status and the usage. The result
 * counts only once that has arrived; an `error` event is a failure. Event
 * and delta types not known here are skipped, as the docs ask.
 *
 * Replay: the turn's steps (`thought` with its signature, the search's call
 * and result with theirs, `model_output`, `function_call`) are returned as
 * `providerState` and sent back as they came.
 */

import type { AIChatRequest, AIChatResult, AIContentPart, AIMessage, AIReasoning, AIToolCall } from '../types.js';
import type { SseEvent } from './sse.js';
import type { ChatEventSink } from './events.js';
import { interactionsState, tagged } from './provider-state.js';
import { endedEarly, streamFailure } from './failure.js';
import type { Seen } from './trace.js';
import { googleDayQuota } from './rate-limit.js';
import { functionTools, webSearchTool } from './tools.js';
import { GEMINI_DEFAULT_MAX_TOKENS, GEMINI_SIGNATURE_PLACEHOLDER, checksSignatures, geminiLevel } from './chat-gemini.js';

type Step = Record<string, unknown>;
type Content = Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): Content[] => (Array.isArray(value) ? value.filter(isObject) : []);
const textOf = (content: unknown): string => list(content).map((c) => (typeof c['text'] === 'string' ? c['text'] : '')).join('');

/** A message's content, without its empty texts: the API refuses one ("Missing text in content of type text"). */
function contentOf(content: string | AIContentPart[]): Content[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return content.filter((part) => part.type !== 'text' || part.text).map((part): Content => (part.type === 'text' ? { type: 'text', text: part.text } : { type: part.type, mime_type: part.mediaType, data: part.data }));
}

/** A step as it can be sent back: an output or a thought's summary without its empty texts, which the API refuses, and no output at all when nothing is left. */
function replayable(step: Step): Step[] {
  const key = step['type'] === 'model_output' ? 'content' : 'summary';
  if (key === 'summary' && (step['type'] !== 'thought' || !Array.isArray(step['summary']))) return [step];
  const content = list(step[key]);
  const kept = content.filter((c) => c['type'] !== 'text' || c['text']);
  if (kept.length === 0 && key === 'content') return [];
  return [kept.length === content.length ? step : { ...step, [key]: kept }];
}

/**
 * The model's steps for a turn: the API's own when we have them, else rebuilt
 * from the text and the calls. A call needs a signed step before it, a
 * `thought` or a search, or the request is refused: one with none (history
 * from elsewhere, or from a model that signs nothing) gets a `thought` with
 * Google's placeholder where the model checks (accepted live, 2026-12-26).
 */
function modelSteps(message: Extract<AIMessage, { role: 'assistant' }>, placeholder: boolean): Step[] {
  const own = interactionsState(message.providerState)?.flatMap(replayable);
  const steps: Step[] = own?.length ? own : [
    ...(message.content ? [{ type: 'model_output', content: [{ type: 'text', text: message.content }] }] : []),
    ...(message.toolCalls ?? []).map((call) => ({ type: 'function_call', id: call.id, name: call.name, arguments: call.args ?? {} })),
  ];
  const first = steps.findIndex((step) => step['type'] === 'function_call');
  if (!placeholder || first === -1 || steps.slice(0, first).some((step) => step['signature'])) return steps;
  return [...steps.slice(0, first), { type: 'thought', signature: GEMINI_SIGNATURE_PLACEHOLDER }, ...steps.slice(first)];
}

export function interactionsInput(messages: AIMessage[], model = ''): Step[] {
  const placeholder = checksSignatures(model);
  return messages.flatMap((message): Step[] => {
    if (message.role === 'assistant') return modelSteps(message, placeholder);
    if (message.role === 'tool') {
      const result = contentOf(message.content);
      // An empty result is taken as a string.
      return [{ type: 'function_result', call_id: message.toolCallId, name: message.name, result: result.length > 0 ? result : '', ...(message.isError ? { is_error: true } : {}) }];
    }
    return [{ type: 'user_input', content: contentOf(message.content) }];
  });
}

/**
 * The thinking fields of `generation_config` for a level: `thinking_level`,
 * with the summaries asked for when thinking is on; `on` asks for the
 * summaries alone. Nothing for a model that is not a Gemini.
 */
export function interactionsThinking(reasoning: AIReasoning | undefined, model: string): Record<string, unknown> {
  const name = model.replace(/^models\//, '');
  if (!reasoning || !/^gemini-/.test(name)) return {};
  const level = reasoning === 'on' ? undefined : geminiLevel(reasoning, name);
  return { ...(level ? { thinking_level: level } : {}), ...(reasoning !== 'off' ? { thinking_summaries: 'auto' } : {}) };
}

/** The image models, which refuse `max_output_tokens`. */
const IMAGE_MODEL = /nano-banana|-image(?:-|$)/;

export function interactionsBody(req: AIChatRequest, model: string): Record<string, unknown> {
  const tools = [
    ...functionTools(req).map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema })),
    // Google Search takes no domain list or location.
    ...(webSearchTool(req) ? [{ type: 'google_search' }] : []),
  ];
  return {
    model: model.replace(/^models\//, ''),
    store: false,
    stream: true,
    ...(req.system ? { system_instruction: req.system } : {}),
    input: interactionsInput(req.messages, model),
    ...(tools.length > 0 ? { tools } : {}),
    generation_config: { ...(IMAGE_MODEL.test(model) ? {} : { max_output_tokens: req.maxTokens ?? GEMINI_DEFAULT_MAX_TOKENS }), ...interactionsThinking(req.reasoning, model) },
  };
}

/** The codes of an answer Google's policies stopped (ai.google.dev/gemini-api/docs/api-errors): final, whatever is sent again. */
const BLOCKED = /^(?:(?:image_)?(?:safety|recitation|prohibited_content)|image_other|language|spii|blocklist|content_blocked)$/;
/** The codes worth another try. */
const TRANSIENT = /^(?:api_error|service_unavailable|deadline_exceeded|gateway_timeout|rate_limit_exceeded|too_many_requests)$/;

/** A step as it streams: the call's arguments are text until it ends. */
interface Open { step: Step; args: string; stopped: boolean; closed: boolean }
const hasArguments = (step: Step): boolean => isObject(step['arguments']) && Object.keys(step['arguments']).length > 0;

/** Rebuild the turn from its events. Anything short of `interaction.completed` is a failure. */
export async function interactionsResult(events: AsyncIterable<SseEvent>, onEvent?: ChatEventSink, seen?: Seen): Promise<AIChatResult> {
  const open = new Map<number, Open>();
  let status: string | undefined;
  let blocked: string | undefined;
  let usage: AIChatResult['usage'];
  let model: string | undefined;
  const queries: string[] = [];
  const sources = new Map<string, { url: string; title?: string }>();

  const cite = (annotations: unknown): void => {
    for (const a of list(annotations)) {
      if (a['type'] !== 'url_citation' || typeof a['url'] !== 'string' || !a['url'] || sources.has(a['url'])) continue;
      sources.set(a['url'], { url: a['url'], ...(typeof a['title'] === 'string' && a['title'] ? { title: a['title'] } : {}) });
    }
  };
  const searched = (args: unknown): void => {
    for (const query of isObject(args) && Array.isArray(args['queries']) ? args['queries'] : []) {
      if (typeof query === 'string' && query && !queries.includes(query)) { queries.push(query); onEvent?.({ type: 'search', query }); }
    }
  };
  /** A piece of the model's output: text joins the text before it, anything else stands alone. */
  const output = (step: Step, piece: Content): void => {
    cite(piece['annotations']);
    if (piece['type'] === 'text' && !piece['text']) return;
    const content = step['content'] as Content[];
    const last = content[content.length - 1];
    if (piece['type'] === 'text' && last?.['type'] === 'text' && !last['annotations']) last['text'] = `${String(last['text'] ?? '')}${String(piece['text'] ?? '')}`;
    else content.push({ ...piece });
    if (piece['type'] === 'text' && typeof piece['text'] === 'string' && piece['text']) onEvent?.({ type: 'text', delta: piece['text'] });
  };
  const thought = (step: Step, piece: Content): void => {
    if (piece['type'] === 'text' && !piece['text']) return;
    (step['summary'] as Content[]).push(piece);
    if (typeof piece['text'] === 'string' && piece['text']) onEvent?.({ type: 'reasoning', delta: piece['text'] });
  };

  /** A call's end, told once: at its `step.stop`, or with the turn. Arguments that came whole with the step are told first. */
  const close = (entry: Open): void => {
    const { step, args } = entry;
    if (step['type'] !== 'function_call' || entry.closed) return;
    entry.closed = true;
    if (!args && (entry.stopped || hasArguments(step))) onEvent?.({ type: 'tool_call_delta', id: String(step['id']), argsDelta: JSON.stringify(step['arguments'] ?? {}) });
    onEvent?.({ type: 'tool_call_end', id: String(step['id']) });
  };

  for await (const { data } of events) {
    if (data.trim() === '[DONE]') break;
    if (!data.trim()) continue;
    let event: Record<string, any>;
    try { event = JSON.parse(data) as Record<string, any>; } catch { return streamFailure('Malformed stream chunk.'); }
    if (!isObject(event)) continue;
    if (event['error']) {
      const error = event['error'] as { code?: unknown; message?: unknown };
      const code = typeof error.code === 'string' ? error.code : '';
      // Stopped by a policy after it had begun: a refusal, with what came before it.
      if (BLOCKED.test(code) && open.size > 0) { blocked = code; break; }
      const failed = { ...streamFailure(String(error.message || code || 'the stream reported an error'), code), ...(code === 'quota_exceeded' ? googleDayQuota() : /^(?:rate_limit_exceeded|too_many_requests)$/.test(code) ? { quota: 'minute' as const } : {}) };
      return BLOCKED.test(code) ? { ...failed, retryable: false } : TRANSIENT.test(code) ? { ...failed, retryable: true } : failed;
    }
    const interaction = event['interaction'];
    if (isObject(interaction)) {
      if (typeof interaction['model'] === 'string' && interaction['model']) {
        model = interaction['model'];
        if (seen) seen.model = model;
      }
      const u = interaction['usage'];
      if (isObject(u) && typeof u['total_input_tokens'] === 'number') {
        const count = (key: string): number | undefined => (typeof u[key] === 'number' ? (u[key] as number) : undefined);
        const billed = list(u['grounding_tool_count']).find((g) => g['type'] === 'google_search')?.['count'];
        usage = {
          inputTokens: u['total_input_tokens'],
          outputTokens: (count('total_output_tokens') ?? 0) + (count('total_thought_tokens') ?? 0),
          ...(count('total_cached_tokens') !== undefined ? { cacheReadTokens: count('total_cached_tokens')! } : {}),
          ...(count('total_thought_tokens') !== undefined ? { reasoningTokens: count('total_thought_tokens')! } : {}),
          ...(typeof billed === 'number' ? { webSearchRequests: billed } : {}),
        };
        if (seen && (count('total_output_tokens') ?? count('total_thought_tokens')) !== undefined) seen.usage = usage;
      }
      if (event['event_type'] === 'interaction.completed') status = String(interaction['status'] ?? 'completed');
      continue;
    }
    const index = event['index'];
    if (typeof index !== 'number') continue;
    if (event['event_type'] === 'step.start' && isObject(event['step'])) {
      const start = event['step'];
      const step: Step = { ...start };
      const entry: Open = { step, args: '', stopped: false, closed: false };
      open.set(index, entry);
      if (start['type'] === 'model_output') { step['content'] = []; for (const piece of list(start['content'])) output(step, piece); }
      else if (start['type'] === 'thought') { step['summary'] = []; for (const piece of list(start['summary'])) thought(step, piece); }
      else if (start['type'] === 'google_search_call') { seen?.output?.(); searched(start['arguments']); }
      else if (start['type'] === 'function_call') {
        // The API names every call; one without an id gets ours, in the replay too.
        if (typeof start['id'] !== 'string' || !start['id']) step['id'] = `call_${index}`;
        // Its arguments come as text in the deltas, the step opening with an empty object; whole in the step when there are none.
        onEvent?.({ type: 'tool_call_start', id: String(step['id']), name: String(start['name'] ?? '') });
      }
      continue;
    }
    const entry = open.get(index);
    if (!entry) continue;
    const { step } = entry;
    if (event['event_type'] === 'step.stop') {
      entry.stopped = true;
      close(entry);
      continue;
    }
    const delta = event['delta'];
    if (event['event_type'] !== 'step.delta' || !isObject(delta)) continue;
    const { type, ...fields } = delta;
    if (step['type'] === 'model_output') {
      if (type === 'text_annotation_delta') {
        cite(fields['annotations']);
        const last = (step['content'] as Content[]).filter((c) => c['type'] === 'text').pop();
        if (last) last['annotations'] = [...list(last['annotations']), ...list(fields['annotations'])];
      } else if (type === 'text' || type === 'image' || type === 'audio' || type === 'video' || type === 'document') output(step, delta);
    } else if (step['type'] === 'thought') {
      if (type === 'thought_summary' && isObject(fields['content'])) thought(step, fields['content']);
      else if (type === 'thought_signature' && fields['signature']) step['signature'] = fields['signature'];
    } else if (step['type'] === 'function_call') {
      if (type === 'arguments_delta' && typeof fields['arguments'] === 'string' && fields['arguments']) {
        entry.args += fields['arguments'];
        onEvent?.({ type: 'tool_call_delta', id: String(step['id']), argsDelta: fields['arguments'] });
      }
    } else {
      // A server tool's call or result: its fields arrive in the delta, the signature last.
      Object.assign(step, fields);
      if (step['type'] === 'google_search_call') searched(fields['arguments']);
    }
  }

  if (!status && !blocked) return endedEarly();
  if (status === 'failed' || status === 'cancelled') return streamFailure(`The interaction was ${status === 'failed' ? 'reported as failed' : 'cancelled'}.`, status);

  const cut = blocked !== undefined || status === 'incomplete' || status === 'requires_continuation';
  const toolCalls: AIToolCall[] = [];
  let truncated: AIChatResult['truncatedToolCall'];
  const steps: Step[] = [];
  const entries = [...open].sort(([a], [b]) => a - b).map(([, entry]) => entry);
  const answered = new Set(entries.map(({ step }) => step['call_id']));
  for (const entry of entries) {
    const { step, args, stopped } = entry;
    close(entry);
    if (step['type'] === 'function_call') {
      const id = String(step['id']);
      const name = String(step['name'] ?? '');
      let parsed: unknown = step['arguments'] ?? {};
      let broken: string | undefined;
      if (args) try { parsed = JSON.parse(args); } catch (error) { broken = error instanceof Error ? error.message : String(error); }
      // Cut off in the middle: named apart, and kept out of the replay, which would want its result.
      if (cut && (broken !== undefined || !stopped)) { truncated = { id, name, raw: args || (hasArguments(step) ? JSON.stringify(step['arguments']) : '') }; continue; }
      // Never closed, and no arguments came: not a call without arguments.
      if (!stopped && !args && !hasArguments(step)) broken = 'The call ended before its arguments came.';
      const whole = broken === undefined && isObject(parsed);
      toolCalls.push(whole ? { id, name, args: parsed as Record<string, unknown> } : { id, name, argsError: { raw: broken !== undefined ? args : args || JSON.stringify(parsed), message: broken ?? 'Tool arguments are not a JSON object.' } });
      steps.push({ ...step, arguments: whole ? parsed : {} });
    } else if (cut && step['type'] === 'google_search_call' && !answered.has(step['id'])) {
      // A search the turn was stopped in, with no result: not replayed.
      continue;
    } else if (step['type'] === 'model_output' ? (step['content'] as Content[]).length > 0 : step['type'] !== 'thought' || step['signature']) {
      steps.push(step);
    }
  }

  const all = entries.map(({ step }) => step);
  const text = all.filter((s) => s['type'] === 'model_output').map((s) => textOf(s['content'])).join('').trim();
  const reasoning = all.filter((s) => s['type'] === 'thought').map((s) => textOf(s['summary'])).join('').trim();
  const webSearch = queries.length > 0 || sources.size > 0 ? { queries, sources: [...sources.values()], searches: queries.map((query) => ({ query, sources: [] })) } : undefined;
  return {
    ok: true,
    ...(text ? { text } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(webSearch ? { webSearch } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(truncated ? { truncatedToolCall: truncated } : {}),
    ...(steps.length > 0 ? { providerState: tagged.interactions(steps) } : {}),
    stopReason: blocked ? 'refusal' : cut ? 'length' : toolCalls.length > 0 ? 'tool_use' : 'end',
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
  };
}
