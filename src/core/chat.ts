/**
 * One model turn with tools, against any connection, in any runtime with
 * `fetch` and streams: the browser, Node 20+, Bun, Deno, Workers.
 *
 * Five protocols — the Messages API, the Responses API, Chat Completions, the
 * Gemini API and Google's Interactions API — each streamed and returned only after the provider's
 * terminal event. A server that serves the model on another protocol says so
 * (HTTP 400, or OpenAI's 404), and the next candidate is tried.
 */

import type { AIChatRequest, AIChatResult, AIFailure, AITraceSink, Protocol } from '../types.js';
import { anthropicBody, anthropicMessages, anthropicResult, claudeThinking } from './chat-anthropic.js';
import { openaiBody, openaiResult, reasoningIsMandatory, refusesReasoningBack, rejectedField, type OptionalField } from './chat-openai.js';
import { geminiBody, geminiResult } from './chat-gemini.js';
import { interactionsBody, interactionsResult } from './chat-interactions.js';
import { CODEX_RESPONSES_URL, carriesField, codexBody, codexFailure, codexHttpError, codexResult, rejectedResponsesField, type ResponsesField } from './chat-codex.js';
import { readSse, type SseEvent } from './sse.js';
import { withClaudeCodeSystem } from './anthropic-oauth.js';
import { CODEX_ORIGINATOR } from './openai-oauth.js';
import { ANTHROPIC_BASE, ANTHROPIC_VERSION, HttpError, anthropicHeaders, apiRoot, describeHttpText, errMessage, failureSource, fetchOf, isDeepSeek, isMeta, isOpenAi, isOpenRouter, isXai, rateLimitFields, shortRateLimit, type ConnectionCredential, type Fetch, type RequestOptions } from './http.js';
import { googleDayQuota, rateLimitOf } from './rate-limit.js';
import { authorizerFor, protocolOf, tokenOf, type Connection } from './connection.js';
import { anthropicState, withoutThinking, type ResponsesServer } from './provider-state.js';
import { webSearchTool } from './tools.js';
import { Recorder, Refused } from './trace.js';
import type { ChatEventSink } from './events.js';

/** A turn's request. The worker's `connectionId`/`connectionRevision` pin a stored connection; here the connection is given. */
export type ChatRequest = Omit<AIChatRequest, 'connectionId' | 'connectionRevision'>;

/** The sink threw: the turn fails with its message, and it is not a provider failure. */
class SinkError extends Error {
  constructor(public readonly cause: unknown) { super(cause instanceof Error ? cause.message : String(cause)); }
}

/** The request could not be built: its body would not serialise (a `toJSON()` that throws, a cycle). Nothing went out; not a transport fault, whatever was thrown. */
class RequestError extends Error {
  constructor(public readonly cause: unknown) { super(`The request body could not be serialised: ${cause instanceof Error ? cause.message : String(cause)}`); }
}

/** The transport threw: `fetch()` rejected, or a body read did. Whatever it threw (a `TypeError`, a host's own error) rides along as the cause. */
class TransportError extends Error {
  constructor(public readonly cause: unknown) { super(cause instanceof Error ? cause.message : String(cause)); }
}

/** The caller's sink, with its exceptions told apart from the provider's, and `seen()` called once output has streamed to it — nothing streams to no sink. */
function guarded(onEvent: ChatEventSink | undefined, seen: () => void, trace: Recorder | undefined): ChatEventSink {
  return (event) => {
    if (event.type !== 'usage') trace?.output();
    if (!onEvent) return;
    if (event.type !== 'usage') seen();
    try { onEvent(event); } catch (error) { throw new SinkError(error); }
  };
}

export interface ChatOptions extends RequestOptions {
  /** Stops the turn; the result is then `Stopped.`. */
  signal?: AbortSignal;
  /** Whole-request limit. Default 120 s; `0` turns it off (the caller's `signal` remains). `req.timeoutMs` takes precedence. */
  timeoutMs?: number;
  /**
   * The longest silence allowed: the turn fails (`Timed out waiting for the
   * model.`) when nothing arrives from the server for this long, from the
   * request going out and between stream chunks. Off by default, as is `0`.
   * For a long thinking turn, `timeoutMs: 0` with an idle limit is the usual
   * pair: a healthy stream runs as long as it needs, a hung one is cut.
   * `req.idleTimeoutMs` takes precedence.
   */
  idleTimeoutMs?: number;
  /**
   * Gets each request (URL and body) and result, as copies with the bytes of image and document parts redacted. Text is
   * logged as it is: prompts, answers, tool arguments and results, with whatever a tool wrote into them (base64 in a
   * JSON string included). Off when absent.
   */
  debug?: (label: string, data: unknown) => void;
  /**
   * Gets one record of the call when it ends, however it ends: times, tokens, each request made, the kind of failure. No
   * prompt, answer, tool name or key is in it, so it can stay on in production. The turn is the same with or without it.
   */
  onTrace?: AITraceSink;
  /** Your own id for the record (`AITrace.traceId`), such as one for the conversation or for a `withRetry` run. Never sent to the provider. */
  traceId?: string;
  /** Appended to "no model / no key" errors: tell users where to fix it. */
  settingsHint?: string;
  /**
   * Observes the turn as it streams: text deltas, tool calls as they are
   * announced and filled in, and the usage once known. Nothing is reported
   * before a protocol has been settled on, so a candidate that was then
   * abandoned never shows. The result is the same with or without it. An
   * exception thrown by the sink fails the turn with its message (never as a
   * provider failure, never retryable): a gateway whose client went away
   * stops the model there.
   */
  onEvent?: ChatEventSink;
}

const CHAT_TIMEOUT_MS = 120_000;
/** The refusal of a web search tool on a server that speaks Chat Completions only. */
export const NO_WEB_SEARCH = 'This server speaks Chat Completions, which has no web search tool: leave the web_search tool out for it.';
export const TIMED_OUT = 'Timed out waiting for the model.';

/**
 * One model turn with tools. Streams the response (SSE) and returns it only
 * after the provider's terminal event. Never throws: every failure is an
 * `{ ok: false }` result, `retryable` when nothing was acted on.
 */
export async function chat(conn: Connection, credential: ConnectionCredential, req: ChatRequest, options: ChatOptions = {}): Promise<AIChatResult> {
  if (!options.onTrace) return runChat(conn, credential, req, options);
  const trace = new Recorder(req, options.traceId);
  const result = await runChat(conn, credential, req, options, trace);
  trace.emit(options.onTrace, result);
  return result;
}

/** `chat()` with the recorder its caller emits: the worker's starts before this does. */
export async function runChat(conn: Connection, credential: ConnectionCredential, req: ChatRequest, options: ChatOptions, trace?: Recorder): Promise<AIChatResult> {
  trace?.connection(conn);
  const controller = new AbortController();
  // Which limit passed, when one did: the whole-request one, or the idle one.
  let timedOut: 'idle' | 'total' | undefined;
  const timeout = (which: 'idle' | 'total') => () => { timedOut ??= which; controller.abort(new DOMException('timeout', 'TimeoutError')); };
  const limit = delayMs(req.timeoutMs ?? options.timeoutMs ?? CHAT_TIMEOUT_MS);
  const timer = limit > 0 ? setTimeout(timeout('total'), limit) : undefined;
  const idle = new Idle(delayMs(req.idleTimeoutMs ?? options.idleTimeoutMs ?? 0), timeout('idle'));
  const onAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  const hint = options.settingsHint ? ` ${options.settingsHint}` : '';
  let streamed = false;
  /** A failed result with its failure as data; never `retryable` once output has streamed. */
  const failed = (error: string, failure: Omit<AIFailure, 'streamed'>, extra: Partial<AIChatResult> = {}): AIChatResult => {
    const { retryable, ...rest } = extra;
    return { ok: false, error, ...rest, ...(retryable && !streamed ? { retryable: true } : {}), failure: { ...failure, streamed } };
  };
  try {
    if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (conn.kind === 'chrome-builtin') throw new Refused('The on-device model has no tool calling.', 'unsupported');
    const model = req.model ?? conn.model;
    if (!model) throw new Refused(`The AI connection has no model selected.${hint}`, 'no-model');
    const onEvent = guarded(options.onEvent, () => { streamed = true; }, trace);
    const ctx: Turn = { conn, credential, model, req, signal: controller.signal, fetch: fetchOf(options), idle, debug: options.debug, hint, onEvent, trace };

    // Chat Completions has no web search tool: with one asked for, the turn skips that protocol for the next candidate (the
    // Responses API, on OpenAI itself, Meta, xAI and DeepSeek) and fails before any request when no other remains.
    const all = protocolCandidates(conn, model);
    const candidates = webSearchTool(req) ? all.filter((p) => p !== 'chat-completions') : all;
    if (candidates.length === 0) throw new Refused(NO_WEB_SEARCH, 'unsupported');
    let mismatch: ProtocolMismatch | undefined;
    for (const protocol of candidates) {
      if (mismatch) trace?.resent('protocol');
      if (trace) trace.protocol = protocol;
      try {
        const result = await turn(protocol, ctx);
        if (candidates.length > 1) learnedProtocols.set(learnKey(conn, model), protocol);
        if (result.ok && result.usage) onEvent({ type: 'usage', usage: { ...result.usage } });
        options.debug?.('chat result', redactImages(result));
        if (result.ok) return result;
        // A failure from inside the stream: the module said what it knows; whether output had streamed is known here.
        const { failure, ...rest } = transient(result);
        return failed(result.error ?? 'The turn failed.', { kind: 'stream', ...failure }, rest);
      } catch (error) {
        if (!(error instanceof ProtocolMismatch)) throw error;
        mismatch = error;
      }
    }
    // No candidate left: the last refusal is the answer, with its status, code and request id.
    const refusal = mismatch!.refusal;
    throw conn.issuer === 'opencode'
      ? new HttpError(refusal.status, `OpenCode serves ${model} on a protocol this library does not speak (${refusal.message}).`, refusal, refusal)
      : refusal;
  } catch (error) {
    if (trace && error instanceof Refused) trace.reason = error.reason;
    if (options.signal?.aborted) return failed('Stopped.', { kind: 'stopped', ...cause(options.signal.reason) });
    if (controller.signal.aborted) return failed(TIMED_OUT, { kind: 'timeout', ...(timedOut ? { timeout: timedOut } : {}) });
    if (error instanceof SinkError) return failed(error.message, { kind: 'sink', cause: error.message });
    // A body that would not serialise: nothing went out, and the same request would fail the same way.
    if (trace && error instanceof RequestError) trace.reason = 'unserialisable';
    if (error instanceof RequestError) return failed(error.message, { kind: 'request', cause: networkCause(error.cause) });
    // A dropped connection (the transport rejected, whatever it threw): nothing was acted on, so the caller may send the same
    // request again — unless output had streamed. Every request goes through `post`, so a `TypeError` thrown elsewhere (a cycle
    // in the request, a bug) is the request's failure, below, not the network's.
    if (error instanceof TransportError) {
      const thrown = error.cause;
      const code = transportCode(thrown);
      return failed(networkError(conn), { kind: 'network', cause: networkCause(thrown), ...(code ? { code } : {}) }, { retryable: true });
    }
    // The server refused: a 5xx (or an overloaded one) is worth another try, and so is a rate limit that lifts within the minute. It says when.
    if (error instanceof HttpError) {
      // Meta's 504 is a request too long to start answering: the same one would time out again, its docs say.
      const tooLong = error.providerCode === 'gateway_timeout' && isMeta(conn.baseUrl);
      const retryable = !tooLong && (error.status >= 500 || shortRateLimit(error) || /overloaded|backend failed/i.test(error.message));
      return failed(error.message, {
        kind: 'http', status: error.status,
        ...(error.providerCode ? { providerCode: error.providerCode } : {}),
        ...(error.providerType ? { providerType: error.providerType } : {}),
        ...(error.providerMessage ? { providerMessage: error.providerMessage } : {}),
        ...(error.requestId ? { requestId: error.requestId } : {}),
      }, { ...rateLimitFields(error), ...(retryable ? { retryable: true } : {}) });
    }
    // A `TypeError` here was thrown building the request (a cycle in it), not by the transport, which `post` wraps: the request's
    // failure, in its own words.
    if (error instanceof TypeError) return failed(`The request could not be built: ${error.message}`, { kind: 'request', cause: error.message });
    const message = errMessage(error);
    return failed(message, { kind: 'request' }, /^HTTP (5\d\d|529)\b|overloaded|backend failed/i.test(message) ? { retryable: true } : {});
  } finally {
    clearTimeout(timer);
    idle.stop();
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/** A limit as `setTimeout` takes it: `Infinity`, `NaN` and anything else not finite is off (0), the rest clamped to its ceiling (it reads more as 1 ms). */
const MAX_DELAY_MS = 2 ** 31 - 1;
function delayMs(ms: number): number {
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_DELAY_MS) : 0;
}

/** The silence watchdog: armed when a request goes out, reset by every chunk, and `onTimeout` when the limit passes. Nothing when the limit is 0. */
class Idle {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private done = false;
  constructor(private readonly ms: number, private readonly onTimeout: () => void) {}
  touch(): void {
    if (this.ms <= 0 || this.done) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(this.onTimeout, this.ms);
  }
  /** Disarms for good: a read still pending when the turn ends cannot arm it again. */
  stop(): void {
    this.done = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  /** The body with the watchdog on it: every chunk read resets the clock, and the end of the stream stops it. */
  watch(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
    if (this.ms <= 0) return body;
    const reader = body.getReader();
    this.touch();
    return new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const { done, value } = await reader.read();
        if (done) { clearTimeout(this.timer); controller.close(); return; }
        this.touch();
        controller.enqueue(value);
      },
      cancel: async (reason) => { clearTimeout(this.timer); await reader.cancel(reason); },
    });
  }
}

/* ── protocols ───────────────────────────────────────────────────── */

/**
 * Some servers serve a model on another protocol than the connection's and
 * say so with HTTP 400 (or OpenAI's 404). OpenCode serves each model on its origin's — Claude
 * on Messages, GPT on Responses, most others on Chat Completions — and
 * answers "Model does not support this protocol" to any other; OpenAI's newer
 * models take function tools on Responses only, and name /v1/responses in a
 * refusal whose wording changes. The candidates are tried in order, and what
 * a model answered to is kept for the process's lifetime.
 */
const learnedProtocols = new Map<string, Protocol>();
const PROTOCOLS: readonly Protocol[] = ['chat-completions', 'anthropic', 'responses', 'gemini'];
const learnKey = (conn: Connection, model: string) => `${conn.id ?? conn.baseUrl}:${model}`;

/** The server at a base URL, when it is one whose Responses items are its own. */
const responsesServer = (baseUrl: string): ResponsesServer | undefined => (isMeta(baseUrl) ? 'meta' : isXai(baseUrl) ? 'xai' : isDeepSeek(baseUrl) ? 'deepseek' : undefined);

/**
 * DeepSeek's refusal of a conversation with tools in which an earlier turn came back without its reasoning: one from another
 * provider, or saved before it was kept. A blank in its place is taken (2026-12-26); should it not be, the same request is with
 * thinking off.
 */
const wantsReasoningBack = (conn: Connection, status: number, text: string): boolean => status === 400 && isDeepSeek(conn.baseUrl) && /reasoning_content|reasoning.{0,80}\bback\b/i.test(text);

/** DeepSeek's docs give its Responses API at the root, without the `/v1` its Chat Completions is also served under. */
const responsesUrl = (conn: Connection): string => `${isDeepSeek(conn.baseUrl) ? apiRoot(conn.baseUrl).replace(/\/v1$/, '') : apiRoot(conn.baseUrl)}/responses`;

/** The protocols to try for a model on a connection, likeliest first. */
export function protocolCandidates(conn: Connection, model: string): Protocol[] {
  const learned = learnedProtocols.get(learnKey(conn, model));
  if (conn.issuer === 'opencode') {
    const first = learned
      ?? (/^claude-/.test(model) ? 'anthropic' : /^(gpt-|grok-|muse-)/.test(model) ? 'responses' : /^gemini-/.test(model) ? 'gemini' : 'chat-completions');
    return [first, ...PROTOCOLS.filter((p) => p !== first)];
  }
  const saved = protocolOf(conn);
  if (conn.kind === 'openai-compatible' && saved === 'chat-completions' && (isOpenAi(conn.baseUrl) || responsesServer(conn.baseUrl))) {
    return learned === 'responses' ? ['responses'] : ['chat-completions', 'responses'];
  }
  return [saved];
}

/** The server's answer to a request in a protocol it does not serve that model on. */
class ProtocolMismatch extends Error {
  constructor(readonly refusal: HttpError) { super(refusal.message); }
}

/**
 * An HTTP failure as an error: a protocol mismatch when the server says so,
 * else an `HttpError` with the text in words and what the server said about
 * coming back.
 */
function httpError(res: Response, text: string): Error {
  const refusal = new HttpError(res.status, describeHttpText(res.status, text), rateLimitOf(res.status, res.headers, text), failureSource(res, text));
  return res.status === 400 && /does not support this protocol/i.test(text) ? new ProtocolMismatch(refusal) : refusal;
}

/**
 * Whether a Chat Completions refusal sends the turn to the Responses API: OpenAI (or OpenCode, passing its answer on)
 * names `v1/responses` in the message, however it words the rest — with a 400 for a request the model takes there
 * only, a 404 for a model served there only.
 */
function namesResponses(conn: Connection, refusal: HttpError): boolean {
  return (refusal.status === 400 || refusal.status === 404)
    && (conn.issuer === 'opencode' || isOpenAi(conn.baseUrl))
    && /\bv1\/responses\b/i.test(refusal.providerMessage ?? refusal.message);
}

/** A failure event in a Responses stream from a server other than ChatGPT, in its own words. */
const providerFailure = (body: string): string => describeHttpText(0, body).replace(/^HTTP 0:? ?/, '') || 'The provider reported an error.';

interface Turn {
  conn: Connection;
  credential: ConnectionCredential;
  model: string;
  req: ChatRequest;
  signal: AbortSignal;
  fetch: Fetch;
  idle: Idle;
  debug?: (label: string, data: unknown) => void;
  hint: string;
  onEvent?: ChatEventSink;
  trace?: Recorder;
}

/**
 * A request body or a result for the debug log: a copy with image and document bytes replaced. Text is left as it is,
 * media written inside it too. What cannot be copied (nested past the stack) is logged as a note: the log never decides
 * how a turn ends.
 */
function redactImages(body: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(body, function (this: Record<string, unknown>, key, value: unknown) {
      return typeof value === 'string' && isMedia(this, key, value) ? `[${value.length} chars redacted]` : value;
    }));
  } catch {
    return '[could not be copied for the log]';
  }
}

/** Whether a string under `key` of `holder` is a file's bytes, where each protocol carries them. */
function isMedia(holder: Record<string, unknown>, key: string, value: string): boolean {
  switch (key) {
    // Messages, Gemini and Interactions: bare base64, known by the media type beside it, or the content's own type when it reads as base64; without one, `data` is a tool's own argument.
    case 'data': return (/^(?:image|audio|video|document)$/.test(String(holder['type'])) && /^[A-Za-z0-9+/_-]+=*$/.test(value)) || 'media_type' in holder || 'mimeType' in holder || 'mime_type' in holder || /^data:/i.test(value);
    // Documents on both of OpenAI's: a data URL or bare base64, and nothing else goes by that name.
    case 'file_data': return true;
    // Chat Completions and Responses images: a data URL; a web address, however long, is not the image.
    case 'url': case 'image_url': return /^data:/i.test(value);
    // An image the model made on Responses, in a result's `providerState` and its replay.
    case 'result': return holder['type'] === 'image_generation_call';
    default: return false;
  }
}

async function post(t: Turn, url: URL, headers: Record<string, string>, body: unknown): Promise<Response> {
  let json: string;
  try { json = JSON.stringify(body); } catch (error) { throw new RequestError(error); }
  t.debug?.('chat request', { connection: t.conn.label, url: url.origin + url.pathname, body: redactImages(body) });
  t.idle.touch();
  const answered = t.trace?.request(json);
  try {
    const res = await t.fetch(url, {
      method: 'POST', signal: t.signal,
      headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: json,
    });
    answered?.(res);
    return res;
  } catch (error) {
    throw new TransportError(error);
  }
}

/** A refused response's body, with a read that fails marked as the transport's. */
async function errorText(res: Response): Promise<string> {
  try { return await res.text(); } catch (error) { throw new TransportError(error); }
}

function bodyOf(t: Turn, res: Response): ReadableStream<Uint8Array> {
  if (!res.body) throw new Refused('The provider sent no response body.', 'no-body');
  return transportGuarded(t.idle.watch(res.body));
}

/** The answer's events. */
function eventsOf(t: Turn, res: Response): AsyncIterable<SseEvent> {
  const events = readSse(bodyOf(t, res));
  return t.trace ? t.trace.watch(events) : events;
}

/** The body with its read failures marked as the transport's: a connection that drops mid-stream is a network failure, not a request one. */
function transportGuarded(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      let next: ReadableStreamReadResult<Uint8Array>;
      try { next = await reader.read(); } catch (error) { throw new TransportError(error); }
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** One model turn in `protocol`, against the connection's server with its credentials. */
async function turn(protocol: Protocol, t: Turn): Promise<AIChatResult> {
  if (protocol === 'anthropic') return anthropicTurn(t);
  if (protocol === 'responses') return responsesTurn(t);
  if (protocol === 'gemini') return geminiTurn(t);
  if (protocol === 'interactions') return interactionsTurn(t);
  return chatCompletionsTurn(t);
}

/** The Gemini API root: the base URL, or for Gemini's OpenAI-compatible root (`…/v1beta/openai`) the root above it. */
export const geminiRoot = (baseUrl: string): string => apiRoot(baseUrl).replace(/\/openai$/, '');

/** Gemini API: Google itself with the key in `x-goog-api-key`, or another server serving it, such as OpenCode. */
async function geminiTurn(t: Turn): Promise<AIChatResult> {
  const { conn, credential } = t;
  const url = new URL(`${geminiRoot(conn.baseUrl)}/models/${encodeURIComponent(t.model)}:streamGenerateContent`);
  url.searchParams.set('alt', 'sse');
  const token = tokenOf(credential);
  const headers = conn.issuer === 'opencode' || typeof credential === 'function'
    ? await authorizerFor(conn, credential)('POST', url)
    : token ? { 'x-goog-api-key': token } : {};
  const res = await post(t, url, headers, geminiBody(t.req, t.model));
  if (!res.ok) throw httpError(res, await errorText(res));
  return geminiResult(eventsOf(t, res), t.onEvent, t.trace?.seen);
}

/** Google's Interactions API, with the key in `x-goog-api-key`. */
async function interactionsTurn(t: Turn): Promise<AIChatResult> {
  const { conn, credential } = t;
  const url = new URL(`${geminiRoot(conn.baseUrl)}/interactions`);
  const token = tokenOf(credential);
  const headers = typeof credential === 'function' ? await authorizerFor(conn, credential)('POST', url) : token ? { 'x-goog-api-key': token } : {};
  const res = await post(t, url, headers, interactionsBody(t.req, t.model));
  if (!res.ok) {
    const text = await errorText(res);
    const error = httpError(res, text);
    if (!(error instanceof HttpError) || error.status !== 429) throw error;
    // Google's codes name the window: a day's quota used up, or a limit by the minute or shorter.
    const limit = rateLimitOf(res.status, res.headers, text);
    if (error.providerCode === 'quota_exceeded') throw new HttpError(error.status, error.message, { ...limit, resetAt: undefined, ...googleDayQuota() }, error);
    if (error.providerCode === 'rate_limit_exceeded' || error.providerCode === 'too_many_requests') throw new HttpError(error.status, error.message, { quota: 'minute', ...limit }, error);
    throw error;
  }
  return interactionsResult(eventsOf(t, res), t.onEvent, t.trace?.seen);
}

/** Messages API: Anthropic itself (key or subscription), or another server serving it, such as OpenCode. */
async function anthropicTurn(t: Turn): Promise<AIChatResult> {
  const { conn, credential, req } = t;
  const native = conn.kind === 'anthropic';
  const subscription = native && (conn.auth === 'oauth' || conn.auth === 'setup-token');
  const token = tokenOf(credential);
  if (native && typeof credential === 'function') throw new Refused('Anthropic takes a key or token, not a request signer.', 'unsupported');
  if (native && !token) throw new Refused(`The AI connection has no key.${t.hint}`, 'no-key');
  const system = subscription ? withClaudeCodeSystem(req.system).system : req.system ? [{ type: 'text' as const, text: req.system }] : [];
  // A native connection with a base URL (a proxy, a gateway serving the Messages API) is posted to there, else to Anthropic.
  const url = new URL(native && !conn.baseUrl ? `${ANTHROPIC_BASE}/v1/messages` : `${apiRoot(conn.baseUrl)}/messages`);
  const headers = native
    ? anthropicHeaders(token, subscription)
    : { ...(await authorizerFor(conn, credential)('POST', url)), 'anthropic-version': ANTHROPIC_VERSION };
  // In manual (extended) thinking mode the latest assistant turn must open with a thinking block; a retry that strips it, or a
  // turn that never had one, runs with thinking off for that one request. Adaptive mode has no such rule.
  const manual = claudeThinking(t.model) === 'enabled' && req.reasoning !== undefined && req.reasoning !== 'off';
  let body = anthropicBody(req, t.model, system);
  /** The request again without some thinking, `refusal` being what the API said of it. */
  const resend = (r: ChatRequest, refusal: string) => {
    const next = anthropicBody(manual ? { ...r, reasoning: undefined } : r, t.model, system);
    if (t.trace) {
      const changed = [...new Set([...Object.keys(body), ...Object.keys(next)])].filter((key) => JSON.stringify(body[key]) !== JSON.stringify(next[key]));
      t.trace.resent(/Invalid `signature`/i.test(refusal) ? 'signature' : 'thinking', ...changed.map((key) => (key === 'messages' ? 'messages.thinking' : key)));
    }
    body = next;
    return post(t, url, headers, body);
  };
  let res = await post(t, url, headers, body);
  if (!res.ok) {
    const text = await errorText(res);
    // The API refused the thinking blocks it had itself signed (an edited prefix, a block bound to another conversation): once more
    // without them, from the turn it named onward — the turns before keep theirs, as the docs ask. A manual-mode turn whose latest
    // assistant message has no thinking block to open with is refused too: once more with thinking off.
    const from = res.status === 400 ? refusedThinkingFrom(text, req.messages) ?? (manual && MUST_OPEN.test(text) ? req.messages.filter((m) => m.role === 'assistant').length - 1 : undefined) : undefined;
    if (from === undefined) throw httpError(res, text);
    res = await resend(withoutThinkingFrom(req, from), text);
    if (!res.ok) {
      // Refused again over thinking: one last request with no thinking block anywhere (and, in manual mode, thinking off) — unless
      // that is what was just sent, no earlier turn having kept any.
      const again = await errorText(res);
      const kept = req.messages.filter((m) => m.role === 'assistant').slice(0, Math.max(0, from)).some(hasThinking);
      if (!kept || !(res.status === 400 && isThinkingRefusal(again))) throw httpError(res, again);
      res = await resend(withoutThinkingFrom(req, 0), again);
      if (!res.ok) throw httpError(res, await errorText(res));
    }
  }
  return anthropicResult(eventsOf(t, res), t.onEvent, t.trace?.seen);
}

/** An assistant turn replaying a thinking block. */
const hasThinking = (m: ChatRequest['messages'][number]): boolean =>
  m.role === 'assistant' && (anthropicState(m.providerState) ?? []).some((b) => b['type'] === 'thinking' || b['type'] === 'redacted_thinking');

/** The request with the thinking blocks dropped from the assistant turn `from` (0-based, counting assistant turns) onward. */
function withoutThinkingFrom(req: ChatRequest, from: number): ChatRequest {
  let n = -1;
  return { ...req, messages: req.messages.map((m) => {
    if (m.role !== 'assistant') return m;
    n += 1;
    return n >= from && m.providerState !== undefined ? { ...m, providerState: withoutThinking(m.providerState) } : m;
  }) };
}

const INVALID_SIGNATURE = /messages\.(\d+)\.content\.\d+:[^\n]{0,40}Invalid `signature` in `thinking` block/i;
const CANNOT_MODIFY = /(?:`thinking`|redacted_thinking)[^\n]{0,80}cannot be modified/i;
/** The manual-mode rule, refused: "…a final `assistant` message must start with a thinking block…", or a block that "must remain". */
const MUST_OPEN = /must (?:start|begin) with a `?(?:thinking|redacted_thinking)`? block|thinking[^\n]{0,80}must remain/i;

/** Any of the API's refusals over thinking blocks. */
function isThinkingRefusal(text: string): boolean {
  return INVALID_SIGNATURE.test(text) || CANNOT_MODIFY.test(text) || /Invalid `signature` in `thinking` block/i.test(text) || MUST_OPEN.test(text);
}

/** Each optional field as the request names it, for the trace. */
const RESPONSES_FIELDS: Record<ResponsesField, string> = { include: 'include', summary: 'reasoning.summary', effort: 'reasoning.effort' };

/** Responses API: the Codex backend for a ChatGPT sign-in, else `${baseUrl}/responses`. */
async function responsesTurn(t: Turn): Promise<AIChatResult> {
  const { conn, credential, req } = t;
  const codex = conn.kind === 'chatgpt';
  const token = tokenOf(credential);
  if (codex && typeof credential === 'function') throw new Refused('ChatGPT takes a token, not a request signer.', 'unsupported');
  if (codex && !token) throw new Refused(`The ChatGPT sign-in is missing.${t.hint}`, 'no-key');
  // Signed anew for each request: a signer may write into the URL.
  const headersFor = async (url: URL): Promise<Record<string, string>> => codex
    ? {
        authorization: `Bearer ${token}`,
        ...(conn.accountId ? { 'chatgpt-account-id': conn.accountId } : {}),
        originator: conn.originator || CODEX_ORIGINATOR, 'openai-beta': 'responses=experimental',
      }
    : authorizerFor(conn, credential)('POST', url);
  const server = codex ? undefined : responsesServer(conn.baseUrl);
  const omit = new Set<ResponsesField>();
  let asked = req;
  let body: Record<string, unknown> = {};
  const send = async () => {
    const url = new URL(codex ? CODEX_RESPONSES_URL : responsesUrl(conn));
    body = codexBody(asked, t.model, { maxOutputTokens: !codex, cacheKey: codex || isOpenAi(conn.baseUrl) || server === 'meta' || server === 'xai', codex, server, omit, minOutputTokens: isOpenAi(conn.baseUrl) ? 16 : 0 });
    return post(t, url, await headersFor(url), body);
  };
  let res = await send();
  while (!res.ok) {
    const text = await errorText(res);
    // An optional field refused: the request again without it, once per field it carried, as on Chat Completions.
    const field = codex ? undefined : rejectedResponsesField(res.status, text);
    const again = field !== undefined && !omit.has(field) && carriesField(body, field);
    const unthinking = !codex && asked.reasoning !== 'off' && wantsReasoningBack(conn, res.status, text);
    if (again || unthinking) {
      if (again) { omit.add(field); t.trace?.resent('parameter', RESPONSES_FIELDS[field]); } else { asked = { ...asked, reasoning: 'off' }; t.trace?.resent('reasoning', 'reasoning'); }
      res = await send();
      continue;
    }
    // ChatGPT's refusals in its own words; no protocol fall-through there, the Codex backend is Responses only.
    throw codex ? new HttpError(res.status, codexHttpError(res.status, text), rateLimitOf(res.status, res.headers, text), failureSource(res, text, { message: false })) : httpError(res, text);
  }
  return codexResult(eventsOf(t, res), codex ? codexFailure : providerFailure, t.onEvent, { providerText: !codex, server, seen: t.trace?.seen });
}

/**
 * The assistant turn (0-based, counting assistant turns) from which to drop
 * replayed thinking after Anthropic refused it, or undefined when the 400 is
 * about something else or no turn replays thinking. The two documented
 * refusals: "`thinking` or `redacted_thinking` blocks in the latest assistant
 * message cannot be modified" (the latest turn) and "messages.{i}.content.{j}:
 * Invalid `signature` in `thinking` block" (that turn, in the API's numbering
 * of messages, where consecutive tool results share one).
 */
function refusedThinkingFrom(text: string, messages: ChatRequest['messages']): number | undefined {
  if (!messages.some(hasThinking)) return undefined;
  const invalid = INVALID_SIGNATURE.exec(text);
  const modified = CANNOT_MODIFY.test(text);
  if (!invalid && !modified) return undefined;
  const assistants = messages.filter((m) => m.role === 'assistant').length;
  // "cannot be modified" names the latest turn; when that one replays no thinking, the one retry that can help drops the earlier turns'.
  if (!invalid) return messages.filter((m) => m.role === 'assistant').slice(-1).some(hasThinking) ? assistants - 1 : 0;
  // The API's message index to the assistant turn it names: assistants map one to one, tool results merge.
  const api = anthropicMessages(messages);
  const named = Number(invalid[1]);
  const before = api.slice(0, named).filter((m) => m.role === 'assistant').length;
  return Math.min(before, assistants - 1);
}

/** Chat Completions at `${baseUrl}/chat/completions`. */
async function chatCompletionsTurn(t: Turn): Promise<AIChatResult> {
  const base = apiRoot(t.conn.baseUrl);
  const authorize = authorizerFor(t.conn, t.credential);
  const omit = new Set<OptionalField>();
  let body: Record<string, unknown> = {};
  let asked = t.req;
  const send = async () => {
    const url = new URL(`${base}/chat/completions`);
    body = openaiBody(asked, t.model, base, omit);
    return post(t, url, await authorize('POST', url), body);
  };
  // A server that rejects an optional field gets the request again without it, once per field — only a field the request carried, not one its answer merely names.
  let res = await send();
  while (!res.ok) {
    const text = await errorText(res);
    const error = httpError(res, text);
    if (asked.reasoning !== 'off' && wantsReasoningBack(t.conn, res.status, text)) {
      asked = { ...asked, reasoning: 'off' };
      t.trace?.resent('reasoning', 'thinking', ...('reasoning_effort' in body ? ['reasoning_effort'] : []));
      res = await send();
      continue;
    }
    // A model that cannot do without reasoning gets the least it takes for `off`.
    if (body['reasoning_effort'] === 'none' && reasoningIsMandatory(res.status, text)) {
      omit.add('none');
      t.trace?.resent('reasoning', 'reasoning_effort');
      res = await send();
      continue;
    }
    // Reasoning sent back that the provider does not take: once more without it, the turns' text and calls being enough to go on.
    if (!omit.has('reasoning_details') && refusesReasoningBack(res.status, text) && (body['messages'] as Array<Record<string, unknown>>).some((m) => 'reasoning_details' in m)) {
      omit.add('reasoning_details');
      t.trace?.resent('reasoning', 'messages.reasoning_details');
      res = await send();
      continue;
    }
    const field = rejectedField(res.status, text);
    const droppable = field !== undefined && !omit.has(field) && field in body;
    // The move to the Responses API comes before dropping a field: its refusal names `reasoning_effort` too, and the Responses API
    // takes the effort asked for. Unless the code says it is the field alone that was refused.
    if (error instanceof HttpError && namesResponses(t.conn, error)
      && !(droppable && /^(unsupported|unknown)_parameter$/.test(error.providerCode ?? ''))) throw new ProtocolMismatch(error);
    if (!droppable) throw error;
    omit.add(field);
    t.trace?.resent('parameter', field);
    res = await send();
  }
  return openaiResult(eventsOf(t, res), t.onEvent, { keepReasoning: isDeepSeek(t.conn.baseUrl), keepDetails: isOpenRouter(t.conn.baseUrl), seen: t.trace?.seen });
}

/* ── failures ────────────────────────────────────────────────────── */

/**
 * What the transport said, with its code when it has one: "fetch failed
 * (ECONNRESET)". The error need not be an `Error`: a host's `fetch` may
 * reject with its own object, whose `code` and `message` are read the same.
 */
export function networkCause(error: unknown): string {
  const own = error && typeof error === 'object' ? (error as { message?: unknown; code?: unknown; cause?: unknown }) : undefined;
  const message = typeof own?.message === 'string' ? own.message : typeof error === 'string' ? error : '';
  const inner = own?.cause && typeof own.cause === 'object' ? (own.cause as { message?: unknown; code?: unknown }) : undefined;
  const code = [own?.code, inner?.code].find((c): c is string => typeof c === 'string' && c !== '');
  const detail = typeof inner?.message === 'string' && inner.message && inner.message !== message ? inner.message : '';
  const tail = [code ?? '', detail].filter(Boolean).join(': ');
  if (!message) return tail || 'The request failed.';
  return tail ? `${message} (${tail})` : message;
}

/**
 * The innermost `code` down a transport error's cause chain: Node's
 * `TypeError: fetch failed` → `TransportError` → `{ code: 'ECONNRESET' }`
 * gives `ECONNRESET`. Nothing when no link carries one.
 */
export function transportCode(error: unknown): string | undefined {
  let found: string | undefined;
  const seen = new Set<unknown>();
  for (let link = error; link && typeof link === 'object' && !seen.has(link); link = (link as { cause?: unknown }).cause) {
    seen.add(link);
    const code = (link as { code?: unknown }).code;
    if (typeof code === 'string' && code) found = code;
  }
  return found;
}

/** `{ cause }` for an abort reason that says something, else nothing. */
function cause(reason: unknown): Pick<AIFailure, 'cause'> {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  return text ? { cause: text } : {};
}

/**
 * A stream cut short or an overloaded provider mid-answer: worth one more try, like a dropped connection; so is a rate limit
 * reported inside the stream that lifts within the minute (a wait of a minute at most, or a minute window), as on a 429. A module
 * that said `retryable: false` is final, whatever its words. Meta's codes for a server going down or short of capacity are, as it
 * documents them, always worth another try.
 */
function transient(result: AIChatResult): AIChatResult {
  if (result.ok || result.retryable === false) return result;
  const soon = result.quota !== 'day' && result.quota !== 'plan' && (result.retryAfterMs !== undefined ? result.retryAfterMs <= 60_000 : result.quota === 'minute');
  return soon || result.failure?.endedEarly || /overloaded/i.test(result.error ?? '')
    || /^(?:server_shutting_down|service_overloaded|backend_unavailable)$/.test(result.failure?.providerCode ?? '') ? { ...result, retryable: true } : result;
}

/** A network failure, naming who could not be reached; the local-server hint only for local servers. */
function networkError(conn: Pick<Connection, 'kind' | 'baseUrl'>): string {
  if (conn.kind === 'anthropic') return 'The connection to Anthropic dropped (network error).';
  if (conn.kind === 'chatgpt') return 'The connection to ChatGPT dropped (network error).';
  let host = '';
  try { host = new URL(conn.baseUrl).hostname; } catch { /* no URL */ }
  if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') {
    return `Could not reach the model server on this computer (${conn.baseUrl}). Check that it is running; from a browser it may also need CORS opened, e.g. OLLAMA_ORIGINS.`;
  }
  return `The connection to ${host || 'the provider'} dropped (network error).`;
}
