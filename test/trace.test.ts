/** `onTrace`: one record per call, on every protocol and every way a call ends, that changes nothing and holds nothing private. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chat, type ChatOptions, type ChatRequest } from '../src/core/chat.js';
import type { Connection } from '../src/core/connection.js';
import { withRetry } from '../src/core/index.js';
import { destinationOf } from '../src/core/trace.js';
import type { AIChatResult, AITrace } from '../src/types.js';
import { anthropicSse, openaiSse } from './helpers.js';

const PROMPT = 'PROMPT-pelican', ANSWER = 'ANSWER-heron', KEY = 'KEY-osprey', ARG = 'ARG-egret', TOOL = 'tool_ibis', SAID = 'SAID-stork';
const PRIVATE = [PROMPT, ANSWER, KEY, ARG, TOOL, SAID];
const req: ChatRequest = { system: PROMPT, messages: [{ role: 'user', content: PROMPT }], tools: [{ name: TOOL, description: PROMPT, inputSchema: { type: 'object', properties: {} } }] };
const conn = (baseUrl: string, protocol?: Connection['protocol'], model = 'm-1'): Connection => ({ id: 'c-1', kind: 'openai-compatible', baseUrl, model, label: PROMPT, ...(protocol ? { protocol } : {}) });
const OPENAI = conn('https://api.openai.com/v1', 'responses', 'gpt-5.5');
const GROQ = conn('https://api.groq.com/openai/v1');
const CLAUDE: Connection = { id: 'c-1', kind: 'anthropic', baseUrl: '', model: 'claude-sonnet-5-6' };
const refused = (status: number, error: Record<string, unknown>) => () => new Response(JSON.stringify({ error }), { status, headers: { 'x-request-id': `req_${status}` } });
const sse = (body: string, headers: Record<string, string> = {}) => () => new Response(body, { headers: { 'x-request-id': 'req_ok', ...headers } });

/** A call and the traces it gave; each answer of the server in turn. */
async function traced(connection: Connection, answers: Array<() => Response | Promise<Response>>, request: Partial<ChatRequest> = {}, options: ChatOptions = {}) {
  const traces: AITrace[] = [];
  let n = 0;
  const fetch = vi.fn(async () => answers[Math.min(n++, answers.length - 1)]!());
  const result = await chat(connection, KEY, { ...req, ...request }, { fetch, onTrace: (trace) => { traces.push(trace); }, ...options });
  expect(traces.length).toBe(options.onTrace ? 0 : 1);
  return { result, trace: traces[0]!, fetch };
}

const completions = [
  { model: 'm-1-2026', choices: [{ delta: { content: ANSWER } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: TOOL, arguments: `{"q":"${ARG}"}` } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } },
];
const responses = [
  { type: 'response.created', response: { model: 'm-1-2026' } },
  { type: 'response.output_text.delta', delta: ANSWER },
  { type: 'response.output_item.done', item: { type: 'function_call', id: 'i1', call_id: 'call_1', name: TOOL, arguments: `{"q":"${ARG}"}` } },
  { type: 'response.completed', response: { model: 'm-1-2026', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5, input_tokens_details: { cached_tokens: 4 } } } },
];
const messages = [
  { type: 'message_start', message: { model: 'm-1-2026', usage: { input_tokens: 6, cache_read_input_tokens: 4, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ANSWER } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_1', name: TOOL, input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: `{"q":"${ARG}"}` } },
  { type: 'content_block_stop', index: 1 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];
const gemini = [
  { modelVersion: 'm-1-2026', candidates: [{ content: { parts: [{ text: ANSWER }, { functionCall: { name: TOOL, args: { q: ARG } } }] } }] },
  { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 4 } },
];
const interactions = [
  { event_type: 'step.start', index: 0, step: { type: 'model_output', content: [{ type: 'text', text: ANSWER }] } },
  { event_type: 'step.stop', index: 0 },
  { event_type: 'step.start', index: 1, step: { type: 'function_call', id: 'call_1', name: TOOL, arguments: { q: ARG } } },
  { event_type: 'step.stop', index: 1 },
  { event_type: 'interaction.completed', interaction: { model: 'm-1-2026', status: 'requires_action', usage: { total_input_tokens: 10, total_output_tokens: 5, total_cached_tokens: 4 } } },
];
const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta/openai';
/** Each protocol: a connection, a whole answer, and the same one cut before its end. */
const PROTOCOLS: Array<[string, Connection, string, string, string]> = [
  ['chat-completions', GROQ, 'groq', openaiSse(completions), openaiSse(completions.slice(0, 1), false)],
  ['responses', OPENAI, 'openai', openaiSse(responses), openaiSse(responses.slice(0, 2), false)],
  ['anthropic', CLAUDE, 'anthropic', anthropicSse(messages), anthropicSse(messages.slice(0, 3))],
  ['gemini', conn(GOOGLE, 'gemini', 'gemini-3.5-flash'), 'gemini', openaiSse(gemini, false), openaiSse(gemini.slice(0, 1), false)],
  ['interactions', conn(GOOGLE, 'interactions', 'gemini-3.5-flash'), 'gemini', openaiSse(interactions, false), openaiSse(interactions.slice(0, 1), false)],
];

afterEach(() => { vi.useRealTimers(); });

describe('the record of a turn', () => {
  it.each(PROTOCOLS)('%s: who, what, how many tokens, and nothing that was said', async (protocol, connection, provider, whole) => {
    const { result, trace } = await traced(connection, [sse(whole)], { reasoning: 'low', maxTokens: 900 }, { traceId: 'run:42' });
    expect(result).toMatchObject({ ok: true, text: ANSWER, toolCalls: [{ name: TOOL, args: { q: ARG } }] });
    expect(trace).toMatchObject({
      v: 1, traceId: 'run:42', connectionId: 'c-1', kind: connection.kind, provider, protocol,
      requestedModel: connection.model, model: 'm-1-2026', reasoning: 'low', maxTokens: 900,
      ok: true, stopReason: 'tool_use', toolCallCount: 1, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 4 },
      attempts: [{ protocol, status: 200, requestId: 'req_ok' }],
    });
    expect(trace.id).toMatch(/^[0-9a-f]{32}$/);
    expect(trace.usage).not.toHaveProperty('cacheWriteTokens'); // never said: unknown, not zero
    for (const absent of ['failure', 'usagePartial', 'setupMs', 'retryable']) expect(trace).not.toHaveProperty(absent);
    expect(trace.attempts[0]!.requestBytes).toBeGreaterThan(100);
    const { startedMs, headersMs } = trace.attempts[0]!;
    const order = [0, startedMs, headersMs!, trace.firstOutputMs!, trace.durationMs];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(trace.lastDataMs).toBeLessThanOrEqual(trace.durationMs);
    for (const secret of PRIVATE) expect(JSON.stringify(trace)).not.toContain(secret);
  });

  it.each(PROTOCOLS)('%s: a stream cut short keeps what had come', async (protocol, connection, _provider, _whole, cut) => {
    const { result, trace } = await traced(connection, [sse(cut)]);
    expect(result.ok).toBe(false);
    expect(trace).toMatchObject({ ok: false, protocol, failure: { kind: 'stream', endedEarly: true, streamed: false }, retryable: true, attempts: [{ status: 200, requestId: 'req_ok' }] });
    expect(trace.firstOutputMs).toBeTypeOf('number');
    expect(trace).not.toHaveProperty('toolCallCount');
    if (protocol !== 'interactions') expect(trace.model).toBe('m-1-2026');
    // Only Anthropic counts from the start; the others say nothing before the end.
    if (protocol === 'anthropic') expect(trace).toMatchObject({ usagePartial: true, usage: { inputTokens: 10, outputTokens: 1, cacheReadTokens: 4 } });
    else expect(trace).not.toHaveProperty('usage');
  });

  it('a count the provider never gave is absent, where the result has a zero', async () => {
    const { result, trace } = await traced(CLAUDE, [sse(anthropicSse(messages.map((m) => (m.type === 'message_start' ? { ...m, message: {} } : m))))]);
    expect(result.usage).toMatchObject({ inputTokens: 0 });
    expect(trace).not.toHaveProperty('usage');
    const half = await traced(GROQ, [sse(openaiSse([...completions.slice(0, 3), { choices: [], usage: { prompt_tokens: 10 } }]))]);
    expect(half.trace).not.toHaveProperty('usage');
  });

  it('Google\'s output count is unknown when it gives none, and never a sentence', async () => {
    const g = (usageMetadata: Record<string, unknown>) => traced(PROTOCOLS[3]![1], [sse(openaiSse([gemini[0]!, { ...gemini[1]!, usageMetadata }], false))]);
    expect((await g({ promptTokenCount: 10 })).trace).not.toHaveProperty('usage');
    expect((await g({ promptTokenCount: 10, candidatesTokenCount: SAID })).trace).not.toHaveProperty('usage');
    expect((await g({ promptTokenCount: 10, thoughtsTokenCount: 7 })).trace.usage).toEqual({ inputTokens: 10, outputTokens: 7, reasoningTokens: 7 });
    const i = await traced(PROTOCOLS[4]![1], [sse(openaiSse([...interactions.slice(0, 4), { event_type: 'interaction.completed', interaction: { status: 'completed', usage: { total_input_tokens: 10 } } }], false))]);
    expect(i.trace).not.toHaveProperty('usage');
  });

  it('a Responses turn that fails with its tokens counted reports them as partial', async () => {
    const failed = { type: 'response.failed', response: { model: 'm-1-2026', error: { code: 'server_error', message: SAID }, usage: { input_tokens: 10, output_tokens: 3 } } };
    const { trace } = await traced(OPENAI, [sse(openaiSse([responses[0]!, failed]))]);
    expect(trace).toMatchObject({ ok: false, usagePartial: true, usage: { inputTokens: 10, outputTokens: 3 }, failure: { kind: 'stream', providerCode: 'server_error' } });
    expect(JSON.stringify(trace)).not.toContain(SAID);
  });
});

describe('every request the turn made', () => {
  it('a move to another protocol', async () => {
    const { trace } = await traced(conn('https://api.openai.com/v1', 'chat-completions', 'moves-1'), [refused(404, { message: 'Use v1/responses for this model.' }), sse(openaiSse(responses))]);
    expect(trace).toMatchObject({ ok: true, protocol: 'responses', attempts: [{ protocol: 'chat-completions', status: 404, requestId: 'req_404', resent: 'protocol' }, { protocol: 'responses', status: 200, requestId: 'req_ok' }] });
    expect(trace.attempts[1]).not.toHaveProperty('resent');
  });

  it('a field refused on each of OpenAI\'s protocols, by name', async () => {
    const chatField = await traced(GROQ, [refused(400, { message: 'Unknown parameter: stream_options' }), sse(openaiSse(completions))]);
    expect(chatField.trace.attempts).toMatchObject([{ resent: 'parameter', changed: ['stream_options'] }, { status: 200 }]);
    const effort = await traced(OPENAI, [refused(400, { message: "Unsupported parameter: 'reasoning.effort' is not supported with this model.", param: 'reasoning.effort' }), sse(openaiSse(responses))], { reasoning: 'high' });
    expect(effort.trace.attempts).toMatchObject([{ resent: 'parameter', changed: ['reasoning.effort'] }, { status: 200 }]);
  });

  it('reasoning that cannot be turned off', async () => {
    const { trace } = await traced(conn('https://openrouter.ai/api/v1'), [refused(400, { message: 'Reasoning is mandatory for this endpoint and cannot be disabled.' }), sse(openaiSse(completions))], { reasoning: 'off' });
    expect(trace).toMatchObject({ provider: 'openrouter', reasoning: 'off', attempts: [{ resent: 'reasoning', changed: ['reasoning_effort'] }, { status: 200 }] });
  });

  it('reasoning DeepSeek wants back: what changes is what the two bodies differ by', async () => {
    for (const protocol of ['chat-completions', 'responses'] as const) for (const reasoning of [undefined, 'high'] as const) {
      const bodies: Array<Record<string, unknown>> = [];
      const traces: AITrace[] = [];
      let n = 0;
      const fetch = async (_url: string | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(init!.body as string));
        return n++ ? new Response(openaiSse(protocol === 'responses' ? responses : completions)) : refused(400, { message: 'The `reasoning_content` in the thinking mode must be passed back to the API.' })();
      };
      const history: ChatRequest['messages'] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', toolCalls: [{ id: 'c', name: TOOL, args: {} }] }, { role: 'tool', toolCallId: 'c', name: TOOL, content: 'd' }] as never;
      await chat(conn('https://api.deepseek.com/v1', protocol, 'deepseek-flash'), KEY, { ...req, messages: history, ...(reasoning ? { reasoning } : {}) }, { fetch, onTrace: (t) => { traces.push(t); } });
      expect(bodies.length).toBe(2);
      const [one, two] = bodies as [Record<string, unknown>, Record<string, unknown>];
      const differ = [...new Set([...Object.keys(one), ...Object.keys(two)])].filter((key) => JSON.stringify(one[key]) !== JSON.stringify(two[key]));
      expect.soft([...(traces[0]!.attempts[0]!.changed ?? [])].sort(), `${protocol} ${reasoning}`).toEqual(differ.sort());
    }
  });

  it('OpenRouter\'s reasoning of an earlier turn refused', async () => {
    const history: ChatRequest['messages'] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b', providerState: { protocol: 'chat-completions', extraContent: {}, reasoningDetails: [{ type: 'reasoning.text', text: SAID, signature: 's' }] } }, { role: 'user', content: 'c' }] as never;
    const { trace } = await traced(conn('https://openrouter.ai/api/v1'), [refused(400, { message: 'Invalid signature in reasoning_details' }), sse(openaiSse(completions))], { messages: history });
    expect(trace.attempts).toMatchObject([{ resent: 'reasoning', changed: ['messages.reasoning_details'] }, { status: 200 }]);
  });

  it('thinking blocks refused, by their signature and then altogether', async () => {
    const thinking = (signature: string) => ({ protocol: 'anthropic', blocks: [{ type: 'thinking', thinking: PROMPT, signature }, { type: 'text', text: 'a' }] });
    const history: ChatRequest['messages'] = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'a', providerState: thinking('s1') }, { role: 'user', content: 'b' }, { role: 'assistant', content: 'a', providerState: thinking('s2') }, { role: 'user', content: 'c' }];
    const { trace } = await traced(CLAUDE, [
      refused(400, { type: 'invalid_request_error', message: 'messages.3.content.0: Invalid `signature` in `thinking` block' }),
      refused(400, { type: 'invalid_request_error', message: '`thinking` blocks in the latest assistant message cannot be modified' }),
      sse(anthropicSse(messages)),
    ], { messages: history });
    expect(trace.attempts.map((a) => [a.status, a.resent, a.changed])).toEqual([[400, 'signature', ['messages.thinking']], [400, 'thinking', ['messages.thinking']], [200, undefined, undefined]]);
    // on a model whose thinking is a budget, the setting goes too
    const older = await traced({ ...CLAUDE, model: 'claude-sonnet-4-5' }, [refused(400, { type: 'invalid_request_error', message: 'messages.3.content.0: Invalid `signature` in `thinking` block' }), sse(anthropicSse(messages))], { messages: history, reasoning: 'high', maxTokens: 8000 });
    expect(older.trace.attempts[0]!.changed).toEqual(expect.arrayContaining(['messages.thinking', 'thinking']));
  });

  it('a second request that never goes out is not told of', async () => {
    const traces: AITrace[] = [];
    let signed = 0;
    const sign = async () => { if (++signed > 1) throw new Error('no key here'); return { Authorization: 'x' } as Record<string, string>; };
    const fetch = vi.fn(async () => refused(400, { message: 'Unknown parameter: stream_options' })());
    await chat(GROQ, sign, req, { fetch, onTrace: (t) => { traces.push(t); } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(traces[0]!.attempts).toMatchObject([{ status: 400 }]);
    expect(traces[0]!.attempts[0]).not.toHaveProperty('resent');
  });

  it('counts the body in bytes', async () => {
    let sent = '';
    const traces: AITrace[] = [];
    await chat(GROQ, KEY, { ...req, system: 'é € 😀 \ud83d' }, { onTrace: (t) => { traces.push(t); }, fetch: async (_url, init) => { sent = init!.body as string; return new Response(openaiSse(completions)); } });
    expect(traces[0]!.attempts[0]!.requestBytes).toBe(new TextEncoder().encode(sent).length);
  });
});

describe('every way a call fails', () => {
  const never = () => new Promise<Response>(() => {});
  const FAILURES: Array<[string, Connection, Array<() => Response | Promise<Response>>, Partial<ChatRequest>, ChatOptions, Record<string, unknown>, number]> = [
    ['no model', { ...GROQ, model: '' }, [never], {}, {}, { kind: 'request', reason: 'no-model' }, 0],
    ['no web search there', GROQ, [never], { tools: [{ type: 'web_search' }] }, {}, { kind: 'request', reason: 'unsupported' }, 0],
    ['the on-device model', { kind: 'chrome-builtin', baseUrl: '' }, [never], {}, {}, { kind: 'request', reason: 'unsupported' }, 0],
    ['a body that cannot be written', GROQ, [never], { messages: [{ role: 'user', content: [{ type: 'text', text: { toJSON() { throw new Error(SAID); } } as never }] }] }, {}, { kind: 'request', reason: 'unserialisable' }, 0],
    ['the network', GROQ, [() => { throw Object.assign(new TypeError(SAID), { cause: { code: 'ECONNRESET' } }); }], {}, {}, { kind: 'network', code: 'ECONNRESET' }, 1],
    ['a refusal', GROQ, [refused(429, { message: SAID, code: 'rate_limit_exceeded', type: 'requests' })], {}, {}, { kind: 'http', status: 429, providerCode: 'rate_limit_exceeded', providerType: 'requests' }, 1],
    ['an answer with no body', GROQ, [() => new Response(null)], {}, {}, { kind: 'request', reason: 'no-body' }, 1],
    ['an error in the stream', GROQ, [sse(openaiSse([{ error: { message: SAID, code: 'boom' } }]))], {}, {}, { kind: 'stream', providerCode: 'boom' }, 1],
    ['the app\'s own sink', GROQ, [sse(openaiSse(completions))], {}, { onEvent: () => { throw new Error(SAID); } }, { kind: 'sink', streamed: true }, 1],
    ['stopped before it began', GROQ, [never], {}, { signal: AbortSignal.abort(new Error(SAID)) }, { kind: 'stopped' }, 0],
  ];
  it.each(FAILURES)('%s', async (_name, connection, answers, request, options, failure, requests) => {
    const { result, trace } = await traced(connection, answers, request, options);
    expect(result.ok).toBe(false);
    expect(trace).toMatchObject({ ok: false, failure: { streamed: false, ...failure } });
    expect(trace.attempts.length).toBe(requests);
    if (!('reason' in failure)) expect(trace.failure).not.toHaveProperty('reason');
    expect(trace.retryable).toBe(result.retryable);
    for (const secret of PRIVATE) expect(JSON.stringify(trace)).not.toContain(secret);
  });

  it('no key', async () => {
    const traces: AITrace[] = [];
    await chat(CLAUDE, '', req, { onTrace: (t) => { traces.push(t); } });
    await chat({ kind: 'chatgpt', baseUrl: '', model: 'gpt-5.5' }, '', req, { onTrace: (t) => { traces.push(t); } });
    expect(traces).toMatchObject([{ provider: 'anthropic', failure: { reason: 'no-key' } }, { provider: 'chatgpt', host: 'chatgpt.com', failure: { reason: 'no-key' } }]);
  });

  it('a limit passed: the request that never came back is there, with no headers', async () => {
    const hang = (_url: string | URL, init?: RequestInit) => new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const traces: AITrace[] = [];
    await chat(GROQ, KEY, req, { timeoutMs: 20, fetch: hang, onTrace: (t) => { traces.push(t); } });
    expect(traces[0]).toMatchObject({ failure: { kind: 'timeout', timeout: 'total' }, attempts: [{ protocol: 'chat-completions' }] });
    expect(traces[0]!.attempts[0]).not.toHaveProperty('headersMs');
    expect(traces[0]!.durationMs).toBeGreaterThanOrEqual(15);
  });
});

describe('the times', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Pieces of a body, each after a pause. */
  const slowly = (...pieces: Array<[number, string]>) => new ReadableStream<Uint8Array>({ async pull(controller) {
    const next = pieces.shift();
    if (!next) { controller.close(); return; }
    await wait(next[0]);
    controller.enqueue(new TextEncoder().encode(next[1]));
  } }, { highWaterMark: 0 });

  it('each is when it says, and a keep-alive is not data', async () => {
    const before = Date.now();
    const [first, ...rest] = completions;
    const { trace } = await traced(GROQ, [
      async () => { await wait(20); return new Response(JSON.stringify({ error: { message: 'Unknown parameter: stream_options' } }), { status: 400 }); },
      async () => { await wait(40); return new Response(slowly([40, openaiSse([first!], false)], [40, openaiSse(rest, false)], [40, ': keep-alive\n\n'], [0, 'data: [DONE]\n\n'])); },
    ], { model: 'asked-for' });
    expect(trace).toMatchObject({ ok: true, requestedModel: 'asked-for' });
    expect(trace.startedAt).toBeGreaterThanOrEqual(before);
    expect(trace.startedAt).toBeLessThanOrEqual(before + 15);
    const [one, two] = trace.attempts;
    const gaps = [one!.headersMs! - one!.startedMs, two!.headersMs! - two!.startedMs, trace.firstOutputMs! - two!.headersMs!, trace.lastDataMs! - trace.firstOutputMs!];
    expect(gaps[0]).toBeGreaterThanOrEqual(17);
    for (const gap of gaps.slice(1)) expect(gap).toBeGreaterThanOrEqual(35);
    expect(trace.lastDataMs! - trace.firstOutputMs!).toBeGreaterThanOrEqual(75); // the first output, not the tool call after it
    expect(two!.startedMs).toBeGreaterThanOrEqual(one!.headersMs!);
    expect(trace.durationMs).toBeGreaterThanOrEqual(trace.lastDataMs!);
  });

  it('a stream that stalls behind pings shows it', async () => {
    const { trace } = await traced(CLAUDE, [() => new Response(slowly([0, anthropicSse(messages.slice(0, 3))], [40, anthropicSse([{ type: 'ping' }])], [40, anthropicSse([{ type: 'ping' }])]))]);
    expect(trace.durationMs - trace.lastDataMs!).toBeGreaterThanOrEqual(70);
  });
});

describe('the first output is when it was read', () => {
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const paused = (...pieces: string[]) => new ReadableStream<Uint8Array>({ async pull(controller) {
    const next = pieces.shift();
    if (next === undefined) { controller.close(); return; }
    controller.enqueue(new TextEncoder().encode(next));
    await wait(40);
  } }, { highWaterMark: 0 });

  it('a call whose name and arguments are still coming counts, on both of OpenAI\'s protocols', async () => {
    const open = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: TOOL, arguments: '' } }] } }] };
    const args = { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
    const whole = await traced(GROQ, [() => new Response(paused(openaiSse([open], false), openaiSse([args])))]);
    expect(whole.trace.ok).toBe(true);
    expect(whole.trace.lastDataMs! - whole.trace.firstOutputMs!).toBeGreaterThanOrEqual(35);
    expect((await traced(GROQ, [sse(openaiSse([open], false))])).trace.firstOutputMs).toBeTypeOf('number');
    const added = { type: 'response.output_item.added', item: { type: 'function_call', id: 'i1', call_id: 'call_1', arguments: '' } };
    expect((await traced(OPENAI, [sse(openaiSse([added], false))])).trace.firstOutputMs).toBeTypeOf('number');
  });

  it('a ping sent without its event name is not data either', async () => {
    const pings = ['data: {"type": "ping"}\n\n', 'data: {"timestamp":123,"type":"ping"}\n\n'];
    const { trace } = await traced(CLAUDE, [() => new Response(paused(anthropicSse(messages.slice(0, 3)), ...pings))]);
    expect(trace.durationMs - trace.lastDataMs!).toBeGreaterThanOrEqual(70);
    // an answer that says the word is still data
    const said = { model: 'ping', choices: [{ delta: { content: 'x' } }] };
    const { trace: other } = await traced(GROQ, [() => new Response(paused(openaiSse([completions[0]!], false), openaiSse([said], false)))]);
    expect(other.lastDataMs).toBeGreaterThanOrEqual(35);
  });

  it('the provider\'s own search counts, and what comes with no piece before it', async () => {
    const first = async (connection: Connection, body: string) => (await traced(connection, [sse(body)])).trace.firstOutputMs;
    const [, openai, claude, google, googleNew] = PROTOCOLS.map(([, connection]) => connection);
    const block = (content_block: Record<string, unknown>) => anthropicSse([messages[0]!, { type: 'content_block_start', index: 0, content_block }]);
    expect(await first(claude!, block({ type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }))).toBeTypeOf('number');
    expect(await first(claude!, block({ type: 'thinking', thinking: SAID, signature: 's' }))).toBeTypeOf('number');
    expect(await first(claude!, block({ type: 'thinking', thinking: '' }))).toBeUndefined();
    const item = (type: string, value: Record<string, unknown>) => openaiSse([responses[0]!, { type: `response.output_item.${type}`, item: { id: 'i1', ...value } }], false);
    expect(await first(openai!, item('added', { type: 'web_search_call' }))).toBeTypeOf('number');
    expect(await first(openai!, item('done', { type: 'web_search_call' }))).toBeTypeOf('number');
    expect(await first(openai!, item('done', { type: 'message', content: [{ type: 'output_text', text: ANSWER }] }))).toBeTypeOf('number');
    expect(await first(openai!, item('done', { type: 'reasoning', summary: [{ type: 'summary_text', text: SAID }] }))).toBeTypeOf('number');
    for (const when of ['added', 'done']) {
      for (const text of [ANSWER, '']) {
        expect.soft(typeof await first(openai!, item(when, { type: 'message', content: [{ type: 'output_text', text }] })), `${when} message "${text}"`).toBe(text ? 'number' : 'undefined');
        expect.soft(typeof await first(openai!, item(when, { type: 'reasoning', summary: [{ type: 'summary_text', text }] })), `${when} reasoning "${text}"`).toBe(text ? 'number' : 'undefined');
      }
      expect(await first(openai!, item(when, { type: 'reasoning', summary: [] }))).toBeUndefined();
      // neither is given to the app as text, reasoning or a call
      expect(await first(openai!, item(when, { type: 'message', content: [{ type: 'refusal', refusal: SAID }] }))).toBeUndefined();
      expect(await first(openai!, item(when, { type: 'image_generation_call', status: 'in_progress' }))).toBeUndefined();
    }
    expect(await first(googleNew!, openaiSse([{ event_type: 'step.start', index: 0, step: { type: 'google_search_call', id: 'g1', arguments: {} } }], false))).toBeTypeOf('number');
    expect(await first(google!, openaiSse([{ candidates: [{ groundingMetadata: { webSearchQueries: [SAID] } }] }], false))).toBeTypeOf('number');
  });

  it('an answer with nothing in it has none', async () => {
    const { trace } = await traced(GROQ, [sse(openaiSse([{ choices: [{ delta: { content: '' }, finish_reason: 'stop' }] }, completions[3]!]))]);
    expect(trace).toMatchObject({ ok: true, usage: { inputTokens: 10 } });
    expect(trace).not.toHaveProperty('firstOutputMs');
  });

  it('OpenRouter\'s reasoning details count', async () => {
    const thinking = { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: SAID, index: 0 }] } }] };
    const { trace } = await traced(conn('https://openrouter.ai/api/v1'), [sse(openaiSse([thinking], false))]);
    expect(trace.firstOutputMs).toBeTypeOf('number');
    const sealed = { choices: [{ delta: { reasoning_details: [null, { type: 'reasoning.encrypted', data: SAID }] } }] };
    expect((await traced(conn('https://openrouter.ai/api/v1'), [sse(openaiSse([sealed], false))])).trace).not.toHaveProperty('firstOutputMs');
  });
});

describe('it only watches', () => {
  it('a host `fetch` that answers with nothing fails the same with it', async () => {
    const nothing = [undefined, { get status(): number { throw new TypeError('x'); }, get ok(): boolean { throw new TypeError('x'); } }];
    for (const answer of nothing) {
      const plain = await chat(GROQ, KEY, req, { fetch: async () => answer as never });
      expect((await traced(GROQ, [() => answer as never])).result).toEqual(plain);
    }
  });

  it('a host `fetch` that answers with less than a Response still answers', async () => {
    const bare = () => ({ ok: true, status: 200, headers: {}, body: new Response(openaiSse(completions)).body }) as unknown as Response;
    const { result, trace } = await traced(GROQ, [bare]);
    expect(result.ok).toBe(true);
    expect(trace.attempts).toMatchObject([{ status: 200 }]);
  });

  const same = async (connection: Connection, answers: Array<() => Response>, request: Partial<ChatRequest> = {}) => {
    const run = async (onTrace: ChatOptions['onTrace']) => {
      let n = 0; const events: unknown[] = []; const bodies: unknown[] = [];
      const result = await chat(connection, KEY, { ...req, ...request }, { ...(onTrace ? { onTrace, traceId: 'mine' } : {}), onEvent: (e) => { events.push(e); }, fetch: async (_u, init) => { bodies.push(init!.body); return answers[Math.min(n++, answers.length - 1)]!(); } });
      return { result, events, bodies };
    };
    const plain = await run(undefined);
    expect(await run(() => {})).toEqual(plain);
    expect(JSON.stringify(plain.bodies)).not.toContain('mine');
  };
  it('the result, the events and the requests are the same with it', async () => {
    for (const [, connection, , whole, cut] of PROTOCOLS) { await same(connection, [sse(whole)]); await same(connection, [sse(cut)]); }
    await same(GROQ, [refused(503, { message: 'overloaded' })]);
    await same(GROQ, [refused(400, { message: 'Unknown parameter: stream_options' }), sse(openaiSse(completions))]);
  });

  it('a dropped stream stays retryable with a trace and no `onEvent`', async () => {
    const { result, trace } = await traced(GROQ, [sse(openaiSse(completions.slice(0, 1), false))]);
    expect(result).toMatchObject({ retryable: true, failure: { streamed: false } });
    expect(trace.firstOutputMs).toBeTypeOf('number');
  });

  it('a sink that throws, rejects or never ends is not the call\'s business', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    const sinks: Array<NonNullable<ChatOptions['onTrace']>> = [() => { throw new Error('x'); }, async () => { throw new Error('x'); }, () => new Promise(() => {})];
    for (const onTrace of sinks) expect((await traced(GROQ, [sse(openaiSse(completions))], {}, { onTrace })).result.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('under `withRetry`, one record for each call, tied by the host\'s id', async () => {
    const traces: AITrace[] = [];
    let n = 0;
    const result = await withRetry((): Promise<AIChatResult> => chat(GROQ, KEY, req, { traceId: 'run-1', onTrace: (t) => { traces.push(t); }, fetch: async () => (n++ === 0 ? new Response('{}', { status: 503, headers: { 'retry-after': '0' } }) : new Response(openaiSse(completions))) }));
    expect(result.ok).toBe(true);
    expect(traces.map((t) => [t.traceId, t.ok])).toEqual([['run-1', false], ['run-1', true]]);
    expect(traces[0]!.id).not.toBe(traces[1]!.id);
  });
});

describe('what comes from outside', () => {
  const answered = (model: string, headers: Record<string, string> = {}) => traced(GROQ, [() => new Response(openaiSse([{ ...completions[0]!, model }, ...completions.slice(1)]), { headers })]);
  it('a model is kept as a name, not as a path, a sentence or a key', async () => {
    for (const name of ['gpt-5.5', 'openai/gpt-oss-120b', 'gpt-oss:120b', '@cf/meta/llama-3', 'accounts/fireworks/models/x', 'anthropic/claude-sonnet-5.6:beta']) expect((await answered(name)).trace.model).toBe(name);
    for (const other of ['/Users/ibis/models/a.gguf', 'C:/Users/ibis/a.gguf', 'C:\\Users\\ibis', '~/a.gguf', '../a', 'models/ibis/a.gguf', 'file://a', 'a sentence', 'sk-abcdef', 'x'.repeat(201)]) expect((await answered(other)).trace).not.toHaveProperty('model');
  });

  it('a request id is kept when it is one, Cloudflare\'s without its city', async () => {
    const id = async (headers: Record<string, string>) => (await answered('m', headers)).trace.attempts[0]!.requestId;
    expect(await id({ 'cf-ray': '9b1c2d3e4f5a6b7c-CDG' })).toBe('9b1c2d3e4f5a6b7c');
    expect(await id({ 'request-id': 'req_011CabcDEF' })).toBe('req_011CabcDEF');
    expect(await id({ 'x-request-id': 'no id at all' })).toBeUndefined();
    expect(await id({ 'x-request-id': 'a'.repeat(129) })).toBeUndefined();
  });

  it('an error code or a trace id that is not shaped like one is left out', async () => {
    const { trace } = await traced(GROQ, [() => { throw { code: 'could not reach ibis.internal' }; }], {}, { traceId: 'has spaces' });
    expect(trace.failure).toEqual({ kind: 'network', streamed: false });
    expect(trace).not.toHaveProperty('traceId');
    // the host's own ids are its own to choose
    const own = await traced({ ...GROQ, id: 'org_sk-9' }, [sse(openaiSse(completions))], {}, { traceId: 'run_sk-7' });
    expect(own.trace).toMatchObject({ traceId: 'run_sk-7', connectionId: 'org_sk-9' });
  });

  it('counts bytes the same outside Node, whatever stands in for Buffer there', async () => {
    let sent = '';
    const fetch = async (_url: string | URL, init?: RequestInit) => { sent = init!.body as string; return new Response(openaiSse(completions)); };
    let size = 0;
    vi.stubGlobal('process', undefined);
    vi.stubGlobal('Buffer', { byteLength: () => -1 });
    try { await chat(GROQ, KEY, { ...req, system: 'é € 😀 \\ud83d' }, { fetch, onTrace: (t) => { size = t.attempts[0]!.requestBytes; } }); } finally { vi.unstubAllGlobals(); }
    expect(size).toBe(new TextEncoder().encode(sent).length);
  });

  it('a known provider by name and host, any other as custom with no address', () => {
    const at = (baseUrl: string, more: Partial<Connection> = {}) => destinationOf({ kind: 'openai-compatible', baseUrl, ...more });
    expect(at('https://eu.api.openai.com/v1')).toEqual({ provider: 'openai', host: 'eu.api.openai.com' });
    expect(at('api.groq.com/openai/v1')).toEqual({ provider: 'groq', host: 'api.groq.com' });
    expect(at('https://api.grok.com/v1')).toEqual({ provider: 'xai', host: 'api.grok.com' });
    expect(at('https://generativelanguage.googleapis.com/v1beta')).toEqual({ provider: 'gemini', host: 'generativelanguage.googleapis.com' });
    expect(at('https://gateway.ai.cloudflare.com/v1/ibis/gw/compat')).toEqual({ provider: 'cloudflare-ai-gateway', host: 'gateway.ai.cloudflare.com' });
    expect(at('https://opencode.ai/inference/v1', { issuer: 'opencode' })).toEqual({ provider: 'opencode', host: 'opencode.ai' });
    expect(at('http://127.0.0.1:11434/v1')).toEqual({ provider: 'ollama-local', host: '127.0.0.1' });
    for (const url of ['http://ibis.tail1234.ts.net:8080/v1', 'http://192.168.1.4/v1', 'https://api.openai.com.ibis.dev/v1']) expect(at(url)).toEqual({ provider: 'custom' });
    expect(at('https://proxy.ibis.dev', { kind: 'anthropic' })).toEqual({ provider: 'custom' });
    expect(at('https://{ibis}/v1')).toEqual({});
  });
});
