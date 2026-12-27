/**
 * `chat()` for OpenAI-compatible servers: Chat Completions, streamed, with
 * function tools. Covers OpenAI, OpenRouter, Ollama (local and ollama.com)
 * and anything else speaking `/v1/chat/completions`.
 *
 * Request: `tools: [{type: "function", function: {name, description,
 * parameters}}]`, `parallel_tool_calls: false` unless asked otherwise, and
 * `stream_options: {include_usage: true}` for token counts (the caller retries
 * without either field when a server rejects it). OpenAI's own API and Meta's take
 * `max_completion_tokens`; everyone else takes `max_tokens`.
 *
 * Response: SSE of `chat.completion.chunk`s. Tool calls arrive as fragments
 * keyed by `index` — some servers send the whole call in one chunk, OpenAI
 * splits `arguments` across many — and are parsed strictly once the stream
 * finishes. The result counts only once a `finish_reason` has arrived; an
 * error chunk or a stream that ends before one is a failure. `[DONE]` closes
 * the stream but is not required: not every server sends it.
 *
 * A tool call's `extra_content` (Gemini puts its `thought_signature` there,
 * and 400s on the next turn without it) is returned in `providerState` and
 * sent back on that call. So are OpenRouter's `reasoning_details`, on the turn:
 * a model that pauses to call a tool goes on from its own thinking.
 */

import type { AIChatRequest, AIChatResult, AIContentPart, AIMessage, AIStopReason, AIToolCall } from '../types.js';
import type { SseEvent } from './sse.js';
import type { ChatEventSink } from './events.js';
import { chatCompletionsState, deepseekReasoning, openrouterReasoning, tagged } from './provider-state.js';
import { GEMINI_SIGNATURE_PLACEHOLDER, checksSignatures } from './chat-gemini.js';
import { endedEarly, streamFailure } from './failure.js';
import type { Seen } from './trace.js';
import { functionTools, webSearchTool } from './tools.js';
import { isDeepSeek, isMeta, isOpenAi, isOpenRouter, isXai } from './http.js';

/** What an assistant turn carries back: each tool call's `extra_content`, by call id. */
interface OpenAiState {
  extraContent: Record<string, unknown>;
}

function extraContentOf(state: unknown): Record<string, unknown> {
  const extra = (state as Partial<OpenAiState> | null | undefined)?.extraContent;
  return extra && typeof extra === 'object' ? extra : {};
}

export const OPENAI_DEFAULT_MAX_TOKENS = 16000;

type ChatMessage = Record<string, unknown>;

function textOf(content: string | AIContentPart[]): string {
  return typeof content === 'string' ? content : content.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join('\n');
}

type Media = Exclude<AIContentPart, { type: 'text' }>;

/** Images and documents: what a tool message cannot carry in Chat Completions. */
function mediaOf(content: string | AIContentPart[]): Media[] {
  return typeof content === 'string' ? [] : content.filter((part): part is Media => part.type !== 'text');
}

function userContent(content: string | AIContentPart[]): string | Array<Record<string, unknown>> {
  if (typeof content === 'string') return content;
  return content.map((part) => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'document') return { type: 'file', file: { filename: part.name ?? 'document.pdf', file_data: `data:${part.mediaType};base64,${part.data}` } };
    return { type: 'image_url', image_url: { url: `data:${part.mediaType};base64,${part.data}` } };
  });
}

/**
 * The history as Chat Completions messages. With `placeholder`, an
 * assistant turn's first call without a kept `thought_signature` gets
 * Google's placeholder in `extra_content`, as the native Gemini path adds
 * it: Gemini 3 over Google's OpenAI-compatible root refuses the replay
 * without one. `deepseek` sends each turn's `reasoning_content` back, which
 * DeepSeek refuses a conversation with tools without; empty for a turn that
 * kept none (another provider's). `openrouter` sends each turn's
 * `reasoning_details` back as they came.
 */
export function openaiMessages(system: string, messages: AIMessage[], placeholder = false, deepseek = false, openrouter = false): ChatMessage[] {
  const out: ChatMessage[] = system ? [{ role: 'system', content: system }] : [];
  // Tool messages cannot carry images or documents in Chat Completions: they
  // follow the tool results as one user message instead.
  let pendingImages: Media[] = [];
  const flushImages = () => {
    if (pendingImages.length === 0) return;
    out.push({ role: 'user', content: userContent(pendingImages) });
    pendingImages = [];
  };
  for (const message of messages) {
    if (message.role === 'tool') {
      // A failed result is marked as one, as the Responses items mark theirs: Chat Completions has no flag for it.
      const text = textOf(message.content);
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: message.isError ? `Error: ${text}` : text });
      pendingImages.push(...mediaOf(message.content));
      continue;
    }
    flushImages();
    if (message.role === 'user') {
      out.push({ role: 'user', content: userContent(message.content) });
      continue;
    }
    const calls = message.toolCalls ?? [];
    const extra = chatCompletionsState(message.providerState);
    const details = openrouter ? openrouterReasoning(message.providerState) : undefined;
    // The placeholder on the first call, merged into whatever extra_content it kept, unless that call kept a signature of its own: the
    // validator reads the turn's first call, whatever the others carry.
    const stub = placeholder && calls.length > 0 && !hasSignature(extra[calls[0]!.id]);
    const extraOf = (call: AIToolCall, first: boolean): Record<string, unknown> => {
      const own = extra[call.id];
      if (!stub || !first) return own !== undefined ? { extra_content: own } : {};
      const kept = own && typeof own === 'object' && !Array.isArray(own) ? (own as Record<string, unknown>) : {};
      const google = kept['google'] && typeof kept['google'] === 'object' ? (kept['google'] as Record<string, unknown>) : {};
      return { extra_content: { ...kept, google: { ...google, thought_signature: GEMINI_SIGNATURE_PLACEHOLDER } } };
    };
    out.push({
      role: 'assistant',
      content: message.content ?? (calls.length > 0 ? null : ''),
      ...(deepseek ? { reasoning_content: deepseekReasoning(message.providerState) ?? '' } : {}),
      ...(details ? { reasoning_details: details } : {}),
      ...(calls.length > 0 ? {
        tool_calls: calls.map((call, i) => ({ id: call.id, type: 'function',
          function: { name: call.name, arguments: call.argsError ? call.argsError.raw : JSON.stringify(call.args ?? {}) },
          ...extraOf(call, i === 0) })),
      } : {}),
    });
  }
  flushImages();
  return out;
}

/** Whether a call's `extra_content` carries a thought signature of its own (`google.thought_signature`). */
function hasSignature(extra: unknown): boolean {
  const google = extra && typeof extra === 'object' ? (extra as { google?: unknown }).google : undefined;
  return !!google && typeof google === 'object' && typeof (google as { thought_signature?: unknown }).thought_signature === 'string';
}

/** What a server has rejected, to leave out of the retry: an optional field, the effort `none` (`minimal` goes instead), or the `reasoning_details` of the turns before. */
export type OptionalField = 'parallel_tool_calls' | 'stream_options' | 'prompt_cache_key' | 'reasoning_effort' | 'think' | 'none' | 'reasoning_details';

/** Meta's hosted reasoning models, a gateway's `meta/` before the name or not; not the open weights (Muse Glimmer, Muse Spark Open), whose servers decide. */
const MUSE = /^(?:[^/]+\/)?muse-(?:wonder|spark|ember)-\d/;

/** xAI's Grok models by what they take, a gateway's `xai/` or `x-ai/` before the name or not. */
const GROK = /^(?:[^/]+\/)?grok-/;
const GROK_OFF = /^(?:[^/]+\/)?grok-4\.3(?:-|$)/;
const GROK_LOW = /^(?:[^/]+\/)?grok-(?:build|4\.[5-9]|[5-9]|\d{2})(?:[-.]|$)/;

/** Whether a model refuses any effort, whatever the level: Grok 4.20, but for its multi-agent variant (whose effort is how many agents run). */
export function refusesEffort(model: string): boolean {
  return /^(?:[^/]+\/)?grok-4\.20(?:-|$)/i.test(model) && !/multi-agent/i.test(model);
}

/**
 * The least reasoning an OpenAI model takes, for `reasoning: 'off'`: `none`
 * from GPT-5.1 on, `minimal` on GPT-5, `low` on the Codex models and the
 * o-series (which take nothing less); `minimal` on Meta's Muse models, which
 * refuse `none` and reason at `high` or `max` when nothing is sent; `none`
 * on Grok 4.3 and `low` on the later ones, which refuse it (xAI runs
 * `minimal` as `low`, and says so in its answer). Nothing
 * for a model not known to reason, which would refuse the field.
 */
export function lowestEffort(model: string): 'none' | 'minimal' | 'low' | undefined {
  const id = model.toLowerCase();
  // The chat-tuned GPT-5 and the first o1 previews take no effort at all; the Pro models take only their highest levels, so `off` sends nothing there.
  if (/-chat(?:-|$)/.test(id) || /-pro(?:-|$)/.test(id) || /^o1-(?:mini|preview)/.test(id)) return undefined;
  if (/codex/.test(id)) return /^(?:o\d|gpt-5)/.test(id) ? 'low' : undefined;
  if (/^gpt-5\.\d/.test(id) || /^gpt-(?:[6-9]|\d{2})(?:[-.]|$)/.test(id)) return 'none';
  if (/^gpt-5(?:-|$)/.test(id)) return 'minimal';
  if (/^o\d(?:-|$)/.test(id)) return 'low';
  if (MUSE.test(id)) return 'minimal';
  if (GROK_OFF.test(id)) return 'none';
  if (GROK_LOW.test(id)) return 'low';
  return undefined;
}

/** Ollama, local (port 11434) or ollama.com: the one Chat Completions server that takes `think`. */
function isOllama(base: string): boolean {
  try { const url = new URL(base); return url.hostname === 'ollama.com' || url.port === '11434'; } catch { return false; }
}

/** The request body, without the `omit`ted fields. */
export function openaiBody(req: AIChatRequest, model: string, base: string, omit: ReadonlySet<OptionalField> = new Set()): Record<string, unknown> {
  // A Chat Completions server has no web search of its own: asked for one, the turn fails before any request rather than drop it in silence.
  if (webSearchTool(req)) throw new Error('This server speaks Chat Completions, which has no web search tool: leave the web_search tool out for it.'); // chat() skips the protocol first; this guards a direct caller
  const tools = functionTools(req).map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } }));
  const openai = isOpenAi(base);
  const meta = isMeta(base);
  const xai = isXai(base);
  const deepseek = isDeepSeek(base);
  const openrouter = isOpenRouter(base);
  // Google's OpenAI-compatible root (the Gemini API, or Vertex, global or regional: `us-central1-aiplatform…`) serving a model that
  // checks thought signatures: the replay needs the placeholder.
  const google = /(^|\.)generativelanguage\.googleapis\.com$|(^|[.-])aiplatform\.googleapis\.com$/i.test(safeHost(base)) && checksSignatures(model);
  return {
    model,
    stream: true,
    [openai || meta ? 'max_completion_tokens' : 'max_tokens']: req.maxTokens ?? OPENAI_DEFAULT_MAX_TOKENS,
    messages: openaiMessages(req.system, req.messages, google, deepseek, openrouter && !omit.has('reasoning_details')),
    ...(tools.length > 0 ? { tools } : {}),
    ...(tools.length > 0 && !omit.has('parallel_tool_calls') ? { parallel_tool_calls: req.parallelToolCalls === true } : {}),
    ...(!omit.has('stream_options') ? { stream_options: { include_usage: true } } : {}),
    // OpenAI's own field, which Meta and xAI take too; another server that refuses one gets the request again without it.
    ...(req.cacheKey && (openai || meta || xai) && !omit.has('prompt_cache_key') ? { prompt_cache_key: req.cacheKey } : {}),
    // DeepSeek has its own switch for `off` and `on`; its levels are `reasoning_effort`.
    ...(deepseek && (req.reasoning === 'off' || req.reasoning === 'on') ? { thinking: { type: req.reasoning === 'off' ? 'disabled' : 'enabled' } } : effort(req.reasoning, model, openai, omit)),
    // OpenRouter's switch for `on`: some models it serves do not reason unless told to.
    ...(openrouter && req.reasoning === 'on' ? { reasoning: { enabled: true } } : {}),
    // Ollama's own switch beside it: `reasoning: 'off'` turns a thinking model's thinking off there, `'on'` on; its levels have no Ollama equivalent.
    ...((req.reasoning === 'off' || req.reasoning === 'on') && isOllama(base) && !omit.has('think') ? { think: req.reasoning === 'on' } : {}),
  };
}

/**
 * `reasoning_effort`, OpenAI's field and the one every compatible server
 * reads: the level asked for, or for `off` the least the model takes;
 * nothing for `on`, the model's own default. On OpenAI itself `off` sends
 * nothing to a model not known to reason, which would refuse the field;
 * elsewhere it sends `none` (`low` to gpt-oss, which has nothing less) to
 * any model, a server that refuses the field being asked again without it.
 */
function effort(reasoning: AIChatRequest['reasoning'], model: string, openai: boolean, omit: ReadonlySet<OptionalField>): Record<string, unknown> {
  if (!reasoning || reasoning === 'on' || omit.has('reasoning_effort') || refusesEffort(model)) return {};
  const value = reasoning === 'off' ? (openai ? lowestEffort(model) : lowestEffortElsewhere(model)) : reasoning;
  return value ? { reasoning_effort: value === 'none' && omit.has('none') ? 'minimal' : value } : {};
}

/**
 * The least a model takes on a server that is not OpenAI's, for `off`: an
 * OpenAI, Muse or Grok model's own least (a gateway's `openai/gpt-5.1`, with the vendor
 * prefix read past; nothing where OpenAI takes nothing), `low` on gpt-oss,
 * `none` for the rest — what turns a thinking model's thinking off where the
 * server honours the field (Ollama, Google's compatible root).
 */
export function lowestEffortElsewhere(model: string): 'none' | 'minimal' | 'low' | undefined {
  const bare = model.toLowerCase().replace(/^[^/]+\//, '');
  if (/^gpt-|^o\d(?:-|$)/.test(bare) || MUSE.test(bare) || GROK.test(bare)) return /gpt-oss/.test(bare) ? 'low' : lowestEffort(bare);
  return 'none';
}

function safeHost(base: string): string {
  try { return new URL(base).hostname; } catch { return ''; }
}

/** Whether a 400 says the model cannot do without reasoning (OpenRouter: "Reasoning is mandatory for this endpoint and cannot be disabled."). */
export function reasoningIsMandatory(status: number, body: string): boolean {
  return status === 400 && /reasoning is mandatory/i.test(body);
}

/** Whether a 400 refuses the reasoning sent back with an earlier turn: a signature or an encrypted block the provider does not take, or a reasoning item OpenAI finds out of place. */
export function refusesReasoningBack(status: number, body: string): boolean {
  return status === 400 && /signature|encrypted|decrypt|reasoning_details|\bthinking\b|of type 'reasoning'/i.test(body);
}

/** The optional field a 400 complains about, to retry without; undefined for any other error. */
export function rejectedField(status: number, body: string): OptionalField | undefined {
  if (status !== 400) return undefined;
  if (/parallel_tool_calls/i.test(body)) return 'parallel_tool_calls';
  if (/stream_options|include_usage/i.test(body)) return 'stream_options';
  if (/prompt_cache_key/i.test(body)) return 'prompt_cache_key';
  // xAI writes it `reasoningEffort`.
  if (/reasoning_?effort/i.test(body)) return 'reasoning_effort';
  if (/\bthink\b/i.test(body)) return 'think';
  return undefined;
}

const STOP: Record<string, AIStopReason> = {
  stop: 'end', tool_calls: 'tool_use', function_call: 'tool_use', length: 'length', content_filter: 'refusal',
};

/**
 * Splits a model's text from the reasoning it writes inline in `<think>`,
 * `<thinking>` or `<reasoning>` tags, as it streams: text inside the tags is
 * reasoning, text outside is text, and a chunk that ends on what may be the
 * start of a tag is held until the next one says. Only a block that opens
 * the answer (whitespace before it allowed) is reasoning: a tag the model
 * quotes partway through its answer is text, as is everything after it —
 * unless `anywhere` says a block may open anywhere.
 */
export class ThinkSplitter {
  private inside = false;
  /** The tag that opened the reasoning; only its own close ends it. */
  private opened = '';
  private held = '';
  /** Whether any text proper has been emitted: a tag after it is literal, unless `anywhere`. */
  private textSeen = false;
  constructor(private readonly emit: (kind: 'text' | 'reasoning', delta: string) => void, private readonly anywhere = false) {}

  push(chunk: string): void {
    let s = this.held + chunk;
    this.held = '';
    for (;;) {
      if (this.literal()) break;
      const tag = /<(\/?)(think|thinking|reasoning)>/i.exec(s);
      if (!tag) break;
      const closing = tag[1] === '/';
      const name = tag[2]!.toLowerCase();
      const before = s.slice(0, tag.index);
      // A close outside, an open inside, a close of the other tag inside, or an open after the answer began: literal text of whatever is current.
      if (closing !== this.inside || (closing && name !== this.opened) || (!closing && !this.anywhere && (this.textSeen || /\S/.test(before)))) {
        this.out(s.slice(0, tag.index + tag[0].length));
        s = s.slice(tag.index + tag[0].length);
        continue;
      }
      this.out(before);
      this.inside = !closing;
      this.opened = closing ? '' : name;
      s = s.slice(tag.index + tag[0].length);
    }
    // Hold back a tail that may be the start of a tag ("<", "</thi"), up to a tag's length — unless no tag can matter any more,
    // the answer having begun (in this very chunk included).
    const tail = this.literal() ? null : /<\/?[a-z]{0,9}$/i.exec(s);
    if (tail && (this.inside || this.anywhere || !/\S/.test(s.slice(0, tail.index)))) { this.held = s.slice(tail.index); s = s.slice(0, tail.index); }
    this.out(s);
  }

  /** Whether tags have stopped mattering: outside a block, after the answer began, with no block allowed anywhere. */
  private literal(): boolean {
    return !this.inside && !this.anywhere && this.textSeen;
  }

  /** The end of the stream: what was held is what it is. */
  end(): void {
    this.out(this.held);
    this.held = '';
  }

  private out(delta: string): void {
    if (!delta) return;
    if (!this.inside && /\S/.test(delta)) this.textSeen = true;
    this.emit(this.inside ? 'reasoning' : 'text', delta);
  }
}

/**
 * OpenRouter's `reasoning_details`, put back together from the stream: the
 * pieces of one text or summary (same type, same `index`, no other `id`) are joined, its
 * signature coming last; anything else, an encrypted block above all, is
 * whole as it comes. Two kinds may share an `index` (Gemini's thought and
 * its signature do), so the order they came in is what is kept.
 */
export function addReasoningDetail(details: Array<Record<string, unknown>>, piece: unknown): void {
  if (!piece || typeof piece !== 'object' || Array.isArray(piece)) return;
  const next = piece as Record<string, unknown>;
  const last = details[details.length - 1];
  const field = next['type'] === 'reasoning.text' ? 'text' : next['type'] === 'reasoning.summary' ? 'summary' : undefined;
  const another = !!last && typeof last['id'] === 'string' && typeof next['id'] === 'string' && last['id'] !== next['id'];
  if (!field || !last || another || last['type'] !== next['type'] || last['index'] !== next['index'] || last['signature']) { details.push({ ...next }); return; }
  for (const [key, value] of Object.entries(next)) {
    if (key === field) last[key] = `${typeof last[key] === 'string' ? last[key] : ''}${typeof value === 'string' ? value : ''}`;
    else if (value !== null && value !== undefined) last[key] = value;
  }
}

/** The Chat Completions stream, assembled into one turn. `keepDetails` puts OpenRouter's `reasoning_details` in the state. `keepReasoning` puts its `reasoning_content` in the state, as sent, for a server that asks for it back (DeepSeek). */
export async function openaiResult(events: AsyncIterable<SseEvent>, onEvent?: ChatEventSink, { keepReasoning = false, keepDetails = false, seen }: { keepReasoning?: boolean; keepDetails?: boolean; seen?: Seen } = {}): Promise<AIChatResult> {
  let reasoningContent = '';
  const details: Array<Record<string, unknown>> = [];
  let text = '';
  let reasoning = '';
  const splitter = new ThinkSplitter((kind, delta) => {
    if (kind === 'text') text += delta; else reasoning += delta;
    onEvent?.({ type: kind, delta });
  });
  const fragments = new Map<number, { id: string; name: string; args: string; extra?: unknown; callId?: string }>();
  // A call's id is settled when its arguments start (the server's, or `call_N`), and announced then — or when
  // the turn ends; the result uses the same id, so an id arriving after the arguments began is not taken up.
  const settle = (index: number, fragment: { id: string; name: string; callId?: string }): string => {
    if (fragment.callId) return fragment.callId;
    fragment.callId = fragment.id || `call_${index}`;
    onEvent?.({ type: 'tool_call_start', id: fragment.callId, name: fragment.name });
    return fragment.callId;
  };
  let finishReason: string | undefined;
  let usage: AIChatResult['usage'];
  let model: string | undefined;

  for await (const { data } of events) {
    if (data.trim() === '[DONE]') break;
    let chunk: Record<string, any>;
    try { chunk = JSON.parse(data) as Record<string, any>; } catch { return streamFailure('Malformed stream chunk.'); }
    if (chunk['error']) {
      const error = chunk['error'];
      return streamFailure(typeof error === 'string' ? error : String(error['message'] ?? 'the stream reported an error'), typeof error === 'object' ? error['code'] ?? error['type'] : undefined);
    }
    if (typeof chunk['model'] === 'string' && chunk['model']) {
      model = chunk['model'];
      if (seen) seen.model = model;
    }
    if (chunk['usage']) {
      // prompt_tokens counts the whole prompt, cached included; the cached part is in its details (OpenAI, OpenRouter).
      const cached = chunk['usage']['prompt_tokens_details']?.['cached_tokens'];
      const thought = chunk['usage']['completion_tokens_details']?.['reasoning_tokens'];
      usage = {
        inputTokens: chunk['usage']['prompt_tokens'] ?? 0, outputTokens: chunk['usage']['completion_tokens'] ?? 0,
        ...(typeof cached === 'number' ? { cacheReadTokens: cached } : {}),
        ...(typeof thought === 'number' ? { reasoningTokens: thought } : {}),
      };
      if (seen && typeof chunk['usage']['prompt_tokens'] === 'number' && typeof chunk['usage']['completion_tokens'] === 'number') seen.usage = usage;
    }
    const choice = chunk['choices']?.[0];
    if (!choice) continue;
    const delta = choice['delta'] ?? {};
    // Reasoning in its own field (DeepSeek's and OpenRouter's `reasoning_content` / `reasoning`), or inline in the text.
    const thought = typeof delta['reasoning_content'] === 'string' ? delta['reasoning_content'] : typeof delta['reasoning'] === 'string' ? delta['reasoning'] : '';
    if (keepReasoning && typeof delta['reasoning_content'] === 'string') reasoningContent += delta['reasoning_content'];
    if (keepDetails && Array.isArray(delta['reasoning_details'])) for (const piece of delta['reasoning_details']) addReasoningDetail(details, piece);
    if (thought) { reasoning += thought; onEvent?.({ type: 'reasoning', delta: thought }); }
    if (typeof delta['content'] === 'string') splitter.push(delta['content']);
    // Told of here, as `onEvent` may not be yet: the splitter and an unsettled call hold theirs back, and OpenRouter's details are only kept.
    if (delta['content'] || delta['tool_calls']?.length || (Array.isArray(delta['reasoning_details']) && delta['reasoning_details'].some((piece) => piece?.['text'] || piece?.['summary']))) seen?.output?.();
    for (const piece of delta['tool_calls'] ?? []) {
      const index = typeof piece['index'] === 'number' ? piece['index'] : fragments.size;
      const current = fragments.get(index) ?? { id: '', name: '', args: '' };
      if (piece['id']) current.id = piece['id'];
      if (piece['function']?.['name']) current.name += piece['function']['name'];
      if (typeof piece['function']?.['arguments'] === 'string') {
        current.args += piece['function']['arguments'];
        // Settled on the first piece of arguments proper: an empty `arguments: ''` opens a call whose name may still be coming.
        if (piece['function']['arguments']) {
          const id = settle(index, current); // observed or not: the result's id is fixed here
          onEvent?.({ type: 'tool_call_delta', id, argsDelta: piece['function']['arguments'] });
        }
      }
      if (piece['extra_content'] !== undefined) current.extra = piece['extra_content'];
      fragments.set(index, current);
    }
    if (choice['finish_reason']) finishReason = choice['finish_reason'];
  }
  splitter.end();
  if (!finishReason) return endedEarly();
  for (const [index, fragment] of [...fragments.entries()].sort(([a], [b]) => a - b)) {
    const id = settle(index, fragment); // a call that never got arguments is settled, and announced, here
    onEvent?.({ type: 'tool_call_end', id });
  }

  const extraContent: Record<string, unknown> = {};
  const toolCalls: AIToolCall[] = [...fragments.entries()].sort(([a], [b]) => a - b).map(([index, fragment]) => {
    const call: AIToolCall = { id: settle(index, fragment), name: fragment.name };
    if (fragment.extra !== undefined) extraContent[call.id] = fragment.extra;
    try {
      const parsed: unknown = fragment.args.trim() === '' ? {} : JSON.parse(fragment.args);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) call.args = parsed as Record<string, unknown>;
      else call.argsError = { raw: fragment.args, message: 'Tool arguments are not a JSON object.' };
    } catch (error) {
      call.argsError = { raw: fragment.args, message: error instanceof Error ? error.message : 'Invalid JSON.' };
    }
    return call;
  });

  const mapped = STOP[finishReason] ?? 'end';
  // A turn cut off by the token limit or a filter may carry truncated calls: never hand one out, but say which the last was — a call
  // whose arguments did not come whole (one that parses was complete; the cut then fell in the text after it), or came not at all,
  // an announced call with no arguments yet. The calls that came whole are handed out all the same, to be answered before the turn
  // is replayed, and their extra_content kept.
  const runnable = mapped === 'tool_use' || mapped === 'end';
  const broken = runnable ? [] : [...fragments.entries()].sort(([a], [b]) => a - b).map(([index, fragment]) => ({ raw: fragment.args, call: toolCalls.find((call) => call.id === settle(index, fragment))! }))
    .filter(({ raw, call }) => call.argsError || raw.trim() === '');
  const last = broken[broken.length - 1];
  const cut = last ? { id: last.call.id, name: last.call.name, raw: last.raw } : undefined;
  const held = new Set(broken.map(({ call }) => call.id));
  const whole = toolCalls.filter((call) => !held.has(call.id));
  for (const id of held) delete extraContent[id];
  const cleaned = text.trim();
  const thoughts = reasoning.trim();
  // What was signed for a call not handed out goes with it, and a turn cut off while still thinking has nothing its thinking led to.
  const reasoningDetails = cleaned || whole.length > 0 ? details.filter((d) => !(typeof d['id'] === 'string' && held.has(d['id']))) : [];
  return {
    ok: true,
    ...(cleaned ? { text: cleaned } : {}),
    ...(thoughts ? { reasoning: thoughts } : {}),
    ...(whole.length > 0 ? { toolCalls: whole } : {}),
    ...(cut ? { truncatedToolCall: cut } : {}),
    ...(Object.keys(extraContent).length > 0 || reasoningContent || reasoningDetails.length > 0 ? { providerState: tagged.chatCompletions(extraContent, reasoningContent, reasoningDetails) } : {}),
    stopReason: runnable && toolCalls.length > 0 ? 'tool_use' : mapped,
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
  };
}
