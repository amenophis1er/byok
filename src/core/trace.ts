/**
 * The record of one `chat()` call for a log or a chart (`onTrace`): times,
 * tokens, requests and the kind of failure — never a prompt, an answer, a
 * tool's name or data, a header or a key. Observes only: a turn ends, retries
 * and streams the same with it or without it.
 */

import { presetOf, type AIChatRequest, type AIChatResult, type AITrace, type AITraceAttempt, type AITraceReason, type AITraceSink, type Protocol } from '../types.js';
import { ANTHROPIC_BASE, apiRoot, isDeepSeek, isMeta, isOpenAi, isOpenRouter, isXai } from './http.js';
import { requestIdOf } from './failure.js';
import type { Connection } from './connection.js';
import type { SseEvent } from './sse.js';

/** The library's own refusal of a request, with its reason as data for the trace. */
export class Refused extends Error {
  constructor(message: string, readonly reason: AITraceReason) { super(message); }
}

/** What a protocol module has read so far, kept where a turn that then fails can still report it. Usage only once the provider gave both counts. */
export interface Seen {
  model?: string;
  usage?: NonNullable<AIChatResult['usage']>;
  /** Output was read which `onEvent` is only told of later: a tool call still without its name or arguments. */
  output?(): void;
}

const now = (): number => globalThis.performance?.now?.() ?? Date.now();

/** Shapes of the well-known keys and tokens: a string holding one is left out wherever it turned up. */
const SECRET = /(?:^|[^A-Za-z0-9])(?:sk-|gsk_|AIza|eyJ|xai-[A-Za-z0-9]{20}|csk-|r8_|hf_)/;
const matching = (value: unknown, shape: RegExp): string | undefined => (typeof value === 'string' && shape.test(value) ? value : undefined);
const shaped = (value: unknown, shape: RegExp): string | undefined => (typeof value === 'string' && SECRET.test(value) ? undefined : matching(value, shape));
/** An event that only keeps the line open, by its name or, sent without one, by its type. */
const KEEP_ALIVE = /^(?:ping|keepalive)$/;
function keepsAlive({ event, data }: SseEvent): boolean {
  if (KEEP_ALIVE.test(event)) return true;
  // Only what could be one is parsed here: a keep-alive is short, and an answer's events are parsed by their reader.
  if (data.length > 512 || !/"(?:ping|keepalive)"/.test(data)) return false;
  try { return KEEP_ALIVE.test(String((JSON.parse(data) as { type?: unknown } | null)?.type)); } catch { return false; }
}
const CODE = /^[A-Za-z0-9_.:-]{1,80}$/;
const count = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

/** A model's name, unless it reads as a file on someone's machine (llama.cpp answers with the path it loaded). */
function modelName(value: unknown): string | undefined {
  const name = shaped(value, /^[A-Za-z0-9@][\w.:@/+~-]{0,199}$/);
  return name && !/^[A-Za-z]:\/|:\/\/|(?:^|\/)\.\.?\/|\/.*\.gguf$/i.test(name) ? name : undefined;
}

/** The provider's request id; Cloudflare's ray id without the place it ends with, which is near the caller. */
function requestId(headers: Headers | undefined): string | undefined {
  const id = shaped(requestIdOf(headers), /^[\w.:=+/-]{1,128}$/);
  return id !== undefined && id === headers?.get('cf-ray')?.trim() ? id.replace(/-[A-Z]{3}$/, '') : id;
}

/** Who a connection reaches, by name, with the host for the known ones: a custom server's address can be a private one. */
export function destinationOf(conn: Pick<Connection, 'kind' | 'baseUrl' | 'issuer'>): { provider?: string; host?: string } {
  if (conn.kind === 'chrome-builtin') return { provider: 'chrome-builtin' };
  if (conn.kind === 'chatgpt') return { provider: 'chatgpt', host: 'chatgpt.com' };
  let host: string;
  try { host = new URL(conn.kind === 'anthropic' && !conn.baseUrl ? ANTHROPIC_BASE : apiRoot(conn.baseUrl)).hostname.replace(/\.$/, ''); } catch { return {}; }
  const provider = /^api\.anthropic\.com$/.test(host) ? 'anthropic'
    : /(^|\.)opencode\.ai$/.test(host) ? 'opencode'
    : isOpenAi(conn.baseUrl) ? 'openai'
    : isMeta(conn.baseUrl) ? 'meta'
    : isXai(conn.baseUrl) ? 'xai'
    : isDeepSeek(conn.baseUrl) ? 'deepseek'
    : isOpenRouter(conn.baseUrl) ? 'openrouter'
    : host === 'generativelanguage.googleapis.com' ? 'gemini'
    : presetOf(conn.baseUrl)?.preset.id;
  return provider ? { provider, host } : { provider: 'custom' };
}

/** Watches one call from its start; `emit` gives the record to the host. */
export class Recorder {
  readonly seen: Seen = { output: () => this.output() };
  /** The protocol being tried. */
  protocol?: Protocol;
  /** Why the library refused, when it did. */
  reason?: AITraceReason;
  private readonly startedAt = Date.now();
  private readonly start = now();
  private readonly attempts: AITraceAttempt[] = [];
  private conn?: Connection;
  private next?: Pick<AITraceAttempt, 'resent' | 'changed'>;
  private setupMs?: number;
  private firstOutputMs?: number;
  private lastDataMs?: number;

  constructor(private readonly req: Pick<AIChatRequest, 'model' | 'reasoning' | 'maxTokens'>, private readonly traceId?: unknown) {}

  private elapsed(): number { return Math.max(0, Math.round(now() - this.start)); }

  /** The connection the call goes to, once known. */
  connection(conn: Connection): void { this.conn = conn; }
  /** The worker's own part is over: the connection loaded, its token fresh. */
  ready(): void { this.setupMs = this.elapsed(); }
  output(): void { this.firstOutputMs ??= this.elapsed(); }

  /** The stream's events, noting when each came; not the ones a server sends to keep the line open. */
  async *watch(events: AsyncIterable<SseEvent>): AsyncGenerator<SseEvent> {
    for await (const event of events) {
      if (!keepsAlive(event)) this.lastDataMs = this.elapsed();
      yield event;
    }
  }

  /** A request goes out; the function returned takes its response's headers. */
  request(json: string): (res: Response) => void {
    const attempt: AITraceAttempt = { protocol: this.protocol!, startedMs: this.elapsed(), requestBytes: utf8Length(json) };
    const last = this.attempts.at(-1);
    if (last) Object.assign(last, this.next);
    this.next = undefined;
    this.attempts.push(attempt);
    return (res) => {
      attempt.headersMs = this.elapsed();
      // A host's `fetch` may answer with less than a `Response`, or nothing: that is the turn's to find, as it would without a trace.
      try {
        attempt.status = res.status;
        const id = requestId(res.headers);
        if (id) attempt.requestId = id;
      } catch { /* what could be read is there */ }
    };
  }

  /** Another request is to follow the last one: why, and the fields it changes. Noted on the last once the other goes out, which a stop or a signer's fault can prevent. */
  resent(why: NonNullable<AITraceAttempt['resent']>, ...changed: string[]): void {
    this.next = { resent: why, ...(changed.length ? { changed } : {}) };
  }

  /** The record, to the host's sink. Neither what the sink does nor a fault in here reaches the caller. */
  emit(sink: AITraceSink, result: AIChatResult): void {
    try {
      // An async sink's rejection is caught too: unhandled, it would end a Node host.
      void Promise.resolve(sink(this.record(result)) as unknown).catch(() => {});
    } catch { /* a trace never decides how a call ends */ }
  }

  private record(result: AIChatResult): AITrace {
    const { req, conn, seen } = this;
    const { failure } = result;
    const usage = counts(seen.usage);
    const reasoning = (['off', 'on', 'low', 'medium', 'high'] as const).find((level) => level === req.reasoning);
    return defined({
      v: 1 as const,
      id: randomId(),
      traceId: matching(this.traceId, /^[\w.:-]{1,64}$/),
      startedAt: this.startedAt,
      durationMs: this.elapsed(),
      setupMs: this.setupMs,
      firstOutputMs: this.firstOutputMs,
      lastDataMs: this.lastDataMs,
      connectionId: matching(conn?.id, /^[\w.:-]{1,128}$/),
      kind: conn?.kind,
      ...(conn ? destinationOf(conn) : {}),
      protocol: this.protocol,
      requestedModel: modelName(req.model ?? conn?.model),
      model: modelName(result.model ?? seen.model),
      reasoning,
      maxTokens: count(req.maxTokens),
      ok: result.ok,
      stopReason: result.stopReason,
      toolCallCount: result.toolCalls?.length ?? (result.ok ? 0 : undefined),
      usage,
      usagePartial: usage && !result.ok ? true as const : undefined,
      attempts: this.attempts,
      failure: failure && defined({
        kind: failure.kind,
        reason: this.reason,
        status: failure.status,
        providerCode: shaped(failure.providerCode, CODE),
        providerType: shaped(failure.providerType, CODE),
        code: shaped(failure.code, CODE),
        timeout: failure.timeout,
        endedEarly: failure.endedEarly,
        streamed: failure.streamed,
      }),
      retryable: result.retryable,
      retryAfterMs: result.retryAfterMs,
      resetAt: result.resetAt,
      quota: result.quota,
    });
  }
}

type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] } & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };
/** The object without its undefined fields: absent means unknown. */
function defined<T extends object>(fields: T): Defined<T> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as Defined<T>;
}

/** The token counts that are numbers, when both the main ones are: a server's JSON can hold anything in their place. */
function counts(usage: Seen['usage']): Seen['usage'] {
  if (!usage || count(usage.inputTokens) === undefined || count(usage.outputTokens) === undefined) return undefined;
  return Object.fromEntries(Object.entries(usage).filter(([, value]) => count(value) !== undefined)) as Seen['usage'];
}

/** 32 hex characters, as an OpenTelemetry trace id is; `randomUUID` is missing on a page served over http. */
function randomId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A string's length in UTF-8, without building the bytes: a body can hold megabytes of images. In Node, its own count, ten times quicker (a browser's stand-in for `Buffer` is slower than this). */
function utf8Length(text: string): number {
  const { Buffer, process } = globalThis as { Buffer?: { byteLength(text: string): number }; process?: { versions?: { node?: string } } };
  if (Buffer && process?.versions?.node) return Buffer.byteLength(text);
  let bytes = text.length;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    // A surrogate pair is two units and four bytes: one more for each half.
    if (unit > 0x7f) bytes += unit > 0x7ff && (unit < 0xd800 || unit > 0xdfff) ? 2 : 1;
  }
  return bytes;
}
