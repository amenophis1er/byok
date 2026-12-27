/**
 * `chat()` for the Gemini API: `models/{model}:streamGenerateContent?alt=sse`,
 * with function calling. Google's own protocol, as served by Google at
 * `generativelanguage.googleapis.com/v1beta` and by OpenCode for its
 * `gemini-*` models.
 *
 * Request: `systemInstruction`, `contents` of `user` and `model` turns made of
 * parts (text, `inlineData` for images and documents, `functionCall`,
 * `functionResponse`), and `tools: [{functionDeclarations}]` with each tool's
 * JSON Schema as `parametersJsonSchema`. Gemini has no switch for parallel
 * calls: a turn may carry several, and every one is handed out. Tool results
 * go back as `functionResponse` parts in one user turn: the result parsed as
 * JSON when it is an object, else `{result}`, or `{error}` for a failed one.
 *
 * Response: SSE of GenerateContentResponses, each a few parts of candidate 0.
 * Text parts are joined; `functionCall` parts become tool calls (arguments
 * arrive as an object, no JSON to parse). The result counts only once a
 * `finishReason` has arrived; `error` is a failure, and so is a stream that
 * ends before one.
 *
 * Replay: the model turn's parts, `thoughtSignature`s included, are returned
 * as `providerState` and sent back verbatim on the next request, as the API
 * requires for a turn that called a tool. Calls get ids of their own
 * (`call_N`, or the API's `id` when it sends one), and the result is matched
 * to its call by name.
 */

import type { AIChatRequest, AIChatResult, AIContentPart, AIMessage, AIReasoning, AIStopReason, AIToolCall } from '../types.js';
import type { SseEvent } from './sse.js';
import type { ChatEventSink } from './events.js';
import { geminiState, tagged } from './provider-state.js';
import { endedEarly, streamFailure } from './failure.js';
import type { Seen } from './trace.js';
import { functionTools, webSearchTool } from './tools.js';

type Part = Record<string, unknown>;
interface Content { role: 'user' | 'model'; parts: Part[] }

export const GEMINI_DEFAULT_MAX_TOKENS = 16000;

function userParts(content: string | AIContentPart[]): Part[] {
  if (typeof content === 'string') return [{ text: content }];
  return content.map((part): Part =>
    part.type === 'text' ? { text: part.text } : { inlineData: { mimeType: part.mediaType, data: part.data } });
}

/** Google's placeholder for a function call that has no thought signature (history from another model, or written by the caller), which Gemini 3 would otherwise reject. */
export const GEMINI_SIGNATURE_PLACEHOLDER = 'skip_thought_signature_validator';

/** A Gemini of the third generation or later, by name: one numbered 3 or more, or not numbered at all (`gemini-helium`, the `-latest` aliases). */
const isThird = (model: string): boolean => /^gemini-(?![12](?:[-.]|$)|exp-)/.test(model.replace(/^models\//, ''));

/** Whether the model checks thought signatures on replayed function calls: Gemini 3 and later. */
export const checksSignatures = isThird;

/**
 * The model turn's parts: the API's own when we have them (written under this
 * protocol), else rebuilt — with the placeholder signature on the first call
 * where the model checks, replayed history included (a 2.5 turn, which
 * carried no signatures, sent to a 3).
 */
function modelParts(message: Extract<AIMessage, { role: 'assistant' }>, placeholder: boolean): Part[] {
  const own = geminiState(message.providerState);
  if (own) {
    // The validator reads the first function call's signature: that part gets the placeholder when it has none, whatever the others carry.
    const first = own.findIndex((p) => p['functionCall']);
    if (!placeholder || first === -1 || typeof own[first]!['thoughtSignature'] === 'string') return own as Part[];
    return own.map((p, i) => (i === first ? { ...p, thoughtSignature: GEMINI_SIGNATURE_PLACEHOLDER } : p)) as Part[];
  }
  const parts: Part[] = [];
  if (message.content) parts.push({ text: message.content });
  (message.toolCalls ?? []).forEach((call, i) => parts.push({ functionCall: { name: call.name, args: call.args ?? {} }, ...(placeholder && i === 0 ? { thoughtSignature: GEMINI_SIGNATURE_PLACEHOLDER } : {}) }));
  return parts;
}

/** A tool result as the `response` object a functionResponse carries. */
function responseOf(message: Extract<AIMessage, { role: 'tool' }>): Record<string, unknown> {
  const text = typeof message.content === 'string'
    ? message.content
    : message.content.filter((part) => part.type === 'text').map((part) => (part as { text: string }).text).join('\n');
  if (message.isError) return { error: text };
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch { /* plain text */ }
  return { result: text };
}

export function geminiContents(messages: AIMessage[], model = ''): Content[] {
  const out: Content[] = [];
  const placeholder = checksSignatures(model);
  for (const message of messages) {
    if (message.role === 'assistant') {
      out.push({ role: 'model', parts: modelParts(message, placeholder) });
      continue;
    }
    if (message.role === 'tool') {
      const part: Part = { functionResponse: { name: message.name, response: responseOf(message) } };
      // Images and documents in a result follow it, in the same turn.
      const media = typeof message.content === 'string' ? [] : message.content.filter((p) => p.type !== 'text');
      const parts = [part, ...userParts(media)];
      // Every result for one model turn goes in a single user turn.
      const last = out[out.length - 1];
      if (last?.role === 'user' && last.parts.some((p) => 'functionResponse' in p)) last.parts.push(...parts);
      else out.push({ role: 'user', parts });
      continue;
    }
    out.push({ role: 'user', parts: userParts(message.content) });
  }
  return out;
}

const BUDGETS: Record<Exclude<AIReasoning, 'on'>, number> = { off: 0, low: 1024, medium: 8192, high: 24576 };

/** The models that take `minimal`, their least: Helium, Nano Banana, and Flash and Flash-Lite up to 3.6 (ai.google.dev/gemini-api/docs/thinking, 2026-12-26). */
const MINIMAL = /^gemini-(?:helium|nano-banana|3(?:\.[0-6])?-flash)(?:-|$)/;

/**
 * The `thinking_level` for a level asked for, on Gemini 3 and later, none of
 * which can stop thinking: `off` is the model's least, `minimal` where it is
 * taken, else `low`. Gemini 3 Pro (3.0) takes `low` and `high` only. Before
 * Gemini 3 the Interactions API takes the same names, and `off` is not sent.
 */
export function geminiLevel(reasoning: Exclude<AIReasoning, 'on'>, model: string): string | undefined {
  if (!isThird(model)) return reasoning === 'off' ? undefined : reasoning;
  if (/^gemini-3-pro(?:-|$)/.test(model)) return reasoning === 'off' || reasoning === 'low' ? 'low' : 'high';
  // The image models take no `low`, and Flash-Lite's no `medium` either.
  if (reasoning === 'low' && /nano-banana|-image(?:-|$)/.test(model)) return 'minimal';
  if (reasoning === 'medium' && /-flash-lite-image(?:-|$)/.test(model)) return 'high';
  return reasoning !== 'off' ? reasoning : MINIMAL.test(model) ? 'minimal' : 'low';
}

/**
 * Gemini's thinking config for a level: `thinkingLevel` on Gemini 3 and
 * later (`geminiLevel`), a `thinkingBudget` before that, with the thought
 * summaries asked for when thinking is on; `on` asks for the summaries
 * alone, at the model's own level. A 2.5 Pro refuses a zero budget, so `off`
 * sends it nothing. Nothing for a model that is not a Gemini (Gemma, another
 * family), which rejects the field.
 */
export function geminiThinking(reasoning: AIReasoning | undefined, model: string): Record<string, unknown> {
  if (!reasoning || !/^gemini-/.test(model)) return {};
  if (reasoning === 'on') return { thinkingConfig: { includeThoughts: true } };
  let level: Record<string, unknown>;
  if (isThird(model)) level = { thinkingLevel: geminiLevel(reasoning, model)!.toUpperCase() };
  else if (reasoning === 'off' && /-pro(?:-|$)/.test(model)) return {};
  else level = { thinkingBudget: BUDGETS[reasoning] };
  return { thinkingConfig: { ...level, ...(reasoning !== 'off' ? { includeThoughts: true } : {}) } };
}

export function geminiBody(req: AIChatRequest, model = ''): Record<string, unknown> {
  const declarations = functionTools(req).map((tool) => ({ name: tool.name, description: tool.description, parametersJsonSchema: tool.inputSchema }));
  // Google Search grounding is Gemini's web search; it takes no domain list or location.
  const tools = [...(declarations.length > 0 ? [{ functionDeclarations: declarations }] : []), ...(webSearchTool(req) ? [{ googleSearch: {} }] : [])];
  return {
    ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
    contents: geminiContents(req.messages, model),
    ...(tools.length > 0 ? { tools } : {}),
    ...(declarations.length > 0 ? { toolConfig: { functionCallingConfig: { mode: 'AUTO' } } } : {}),
    generationConfig: { maxOutputTokens: req.maxTokens ?? GEMINI_DEFAULT_MAX_TOKENS, ...geminiThinking(req.reasoning, model) },
  };
}

const STOP: Record<string, AIStopReason> = {
  STOP: 'end', MAX_TOKENS: 'length',
  SAFETY: 'refusal', RECITATION: 'refusal', BLOCKLIST: 'refusal', PROHIBITED_CONTENT: 'refusal', SPII: 'refusal', IMAGE_SAFETY: 'refusal',
};

/** Rebuild the turn from its SSE chunks. Anything short of a finishReason is a failure. */
export async function geminiResult(events: AsyncIterable<SseEvent>, onEvent?: ChatEventSink, seen?: Seen): Promise<AIChatResult> {
  const parts: Part[] = [];
  let announced = 0;
  let finishReason: string | undefined;
  let blocked: { reason: string; message?: string } | undefined;
  let usage: AIChatResult['usage'];
  let model: string | undefined;
  const queries: string[] = [];
  const sources = new Map<string, { url: string; title?: string }>();

  for await (const { data } of events) {
    let chunk: Record<string, any>;
    try { chunk = JSON.parse(data) as Record<string, any>; } catch { return streamFailure('Malformed stream chunk.'); }
    if (chunk['error']) return streamFailure(String(chunk['error']['message'] ?? 'the stream reported an error'), chunk['error']['status']);
    if (typeof chunk['modelVersion'] === 'string' && chunk['modelVersion']) {
      model = chunk['modelVersion'];
      if (seen) seen.model = model;
    }
    // A blocked prompt: no candidate ever comes, only the feedback that says why.
    const feedback = chunk['promptFeedback'];
    if (typeof feedback?.['blockReason'] === 'string' && feedback['blockReason']) {
      blocked = { reason: feedback['blockReason'], ...(typeof feedback['blockReasonMessage'] === 'string' && feedback['blockReasonMessage'] ? { message: feedback['blockReasonMessage'] } : {}) };
    }
    const meta = chunk['usageMetadata'];
    if (meta && typeof meta['promptTokenCount'] === 'number') {
      usage = {
        inputTokens: meta['promptTokenCount'],
        outputTokens: (meta['candidatesTokenCount'] ?? 0) + (meta['thoughtsTokenCount'] ?? 0),
        ...(typeof meta['cachedContentTokenCount'] === 'number' ? { cacheReadTokens: meta['cachedContentTokenCount'] } : {}),
        ...(typeof meta['thoughtsTokenCount'] === 'number' ? { reasoningTokens: meta['thoughtsTokenCount'] } : {}),
      };
      // A turn that only thought may carry no `candidatesTokenCount`, so one of the two is enough; with neither, the output is unknown.
      const output = [meta['candidatesTokenCount'], meta['thoughtsTokenCount']].filter((n) => n !== undefined);
      if (seen && output.length > 0 && output.every((n) => typeof n === 'number')) seen.usage = usage;
    }
    const candidate = chunk['candidates']?.[0];
    if (!candidate) continue;
    // Grounding: the queries run and the web sources read, in whichever chunk carries them.
    const grounding = candidate['groundingMetadata'];
    for (const query of Array.isArray(grounding?.['webSearchQueries']) ? grounding['webSearchQueries'] : []) {
      if (typeof query === 'string' && query && !queries.includes(query)) { queries.push(query); onEvent?.({ type: 'search', query }); }
    }
    for (const chunkRef of Array.isArray(grounding?.['groundingChunks']) ? grounding['groundingChunks'] : []) {
      const web = chunkRef?.['web'];
      if (web && typeof web['uri'] === 'string' && !sources.has(web['uri'])) sources.set(web['uri'], { url: web['uri'], ...(typeof web['title'] === 'string' ? { title: web['title'] } : {}) });
    }
    for (const part of candidate['content']?.['parts'] ?? []) {
      if (onEvent) {
        if (typeof part['text'] === 'string' && part['text']) onEvent({ type: part['thought'] ? 'reasoning' : 'text', delta: part['text'] });
        if (part['functionCall']) {
          // Arguments arrive whole: one delta carries them, numbered as the result will number the call.
          const fc = part['functionCall'] as { id?: string; name?: string; args?: unknown };
          const id = typeof fc.id === 'string' && fc.id ? fc.id : `call_${announced}`;
          announced += 1;
          onEvent({ type: 'tool_call_start', id, name: fc.name ?? '' });
          onEvent({ type: 'tool_call_delta', id, argsDelta: fc.args === undefined ? '{}' : JSON.stringify(fc.args) });
          onEvent({ type: 'tool_call_end', id });
        }
      }
      const last = parts[parts.length - 1];
      // Text streams in pieces: join them into one part, unless a signature rides on one.
      if (typeof part['text'] === 'string' && !part['thought'] && !part['thoughtSignature'] && last && typeof last['text'] === 'string' && !last['thoughtSignature'] && !last['thought']) {
        last['text'] = `${last['text']}${part['text']}`;
      } else {
        parts.push({ ...part });
      }
    }
    if (candidate['finishReason']) finishReason = String(candidate['finishReason']);
  }
  // The prompt was blocked before any answer: final, not a cut stream to send again.
  if (!finishReason && blocked) return { ...streamFailure(`The prompt was blocked (${blocked.reason}${blocked.message ? `: ${blocked.message}` : ''}).`, blocked.reason), retryable: false };
  if (!finishReason) return endedEarly();
  if (finishReason === 'MALFORMED_FUNCTION_CALL') return streamFailure('The model made a malformed function call.', finishReason);

  const text = parts.filter((p) => typeof p['text'] === 'string' && !p['thought']).map((p) => p['text'] as string).join('').trim();
  const reasoning = parts.filter((p) => typeof p['text'] === 'string' && p['thought']).map((p) => p['text'] as string).join('').trim();
  let n = 0;
  const toolCalls: AIToolCall[] = parts.filter((p) => p['functionCall']).map((p) => {
    const call = p['functionCall'] as { id?: string; name?: string; args?: unknown };
    const id = typeof call.id === 'string' && call.id ? call.id : `call_${n}`;
    n += 1;
    const out: AIToolCall = { id, name: call.name ?? '' };
    if (call.args && typeof call.args === 'object' && !Array.isArray(call.args)) out.args = call.args as Record<string, unknown>;
    else if (call.args === undefined) out.args = {};
    else out.argsError = { raw: JSON.stringify(call.args), message: 'Tool arguments are not a JSON object.' };
    return out;
  });

  const mapped = STOP[finishReason] ?? 'end';
  // Gemini sends a call whole, as an object, or not at all, so none is ever known to be cut off in the middle: no `truncatedToolCall`
  // here, and the calls a cut-off turn carries are handed out, to be answered before the turn is replayed, its parts kept.
  const runnable = mapped === 'end';
  // Grounding names the queries and the sources of the turn, not which query brought which: each entry is the query alone.
  const webSearch = queries.length > 0 || sources.size > 0 ? { queries, sources: [...sources.values()], searches: queries.map((query) => ({ query, sources: [] })) } : undefined;
  // Gemini 3 and later bill each query; before that, grounding is billed once per prompt. Unknown model, no count.
  if (webSearch && usage && model) usage.webSearchRequests = isThird(model) ? queries.length : 1;
  return {
    ok: true,
    ...(text ? { text } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(webSearch ? { webSearch } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    // The parts come back as sent, signatures included; thought summaries without one are left out.
    ...(parts.length > 0 ? { providerState: tagged.gemini(parts.filter((p) => !p['thought'] || p['thoughtSignature'])) } : {}),
    stopReason: runnable && toolCalls.length > 0 ? 'tool_use' : mapped,
    ...(model ? { model } : {}),
    ...(usage ? { usage } : {}),
  };
}
