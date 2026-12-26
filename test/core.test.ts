/**
 * The core entry point, as a Node program uses it: a connection and its
 * credential, no storage, no chrome.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openaiBody } from '../src/core/chat-openai.js';
import { chat, HttpError, knownModelInfo, listModels, protocolOf, workersAiAccount, type Connection } from '../src/core/index.js';
import { openaiSse, streamOf } from './helpers.js';

const sse = (text: string) => new Response(streamOf(text, 11), { status: 200, headers: { 'content-type': 'text/event-stream' } });
const answer = openaiSse([
  { choices: [{ index: 0, delta: { content: 'Hello.' }, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
]);
const req = { system: 'Be brief.', messages: [{ role: 'user' as const, content: 'Hi' }], tools: [] };

afterEach(() => vi.unstubAllGlobals());

describe('core chat()', () => {
  it('speaks to an openai-compatible server with the key as a Bearer, taking the model from the connection', async () => {
    const fetch = vi.fn(async () => sse(answer));
    vi.stubGlobal('fetch', fetch);
    const conn: Connection = { kind: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama' };
    expect(await chat(conn, 'gsk_123', req)).toMatchObject({ ok: true, text: 'Hello.', stopReason: 'end' });
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer gsk_123');
    expect(JSON.parse(init.body as string)).toMatchObject({ model: 'llama', stream: true });
  });

  it('takes a signer as the credential, and lets it edit the URL', async () => {
    const fetch = vi.fn(async () => sse(answer));
    vi.stubGlobal('fetch', fetch);
    const signer = async (method: string, url: URL) => { url.searchParams.set('ts', '1'); return { Authorization: `Signed ${method}` }; };
    await chat({ kind: 'openai-compatible', auth: 'device-key', baseUrl: 'https://ollama.com/v1' }, signer, { ...req, model: 'glm' });
    const [url, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://ollama.com/v1/chat/completions?ts=1');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Signed POST');
  });

  it('never throws: no model, the on-device model, and a dropped connection are results', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    expect(await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1' }, 'k', req, { settingsHint: 'Pick one.' }))
      .toMatchObject({ ok: false, error: 'The AI connection has no model selected. Pick one.' });
    expect(await chat({ kind: 'chrome-builtin', baseUrl: '' }, '', req)).toMatchObject({ ok: false, error: 'The on-device model has no tool calling.' });
    expect(await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm' }, 'k', req))
      .toMatchObject({ ok: false, error: 'The connection to x.example dropped (network error).', retryable: true });
  });

  describe('says when to come back after a rate limit', () => {
    const conn: Connection = { kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' };
    const refused = (status: number, body: unknown, headers: Record<string, string> = {}) =>
      vi.fn(async () => new Response(JSON.stringify(body), { status, headers }));

    it('a short wait is worth another try, and the wait comes with the result', async () => {
      vi.stubGlobal('fetch', refused(429, { error: { message: 'Rate limit reached on requests per min (RPM). Please try again in 20s.' } }, { 'retry-after': '20' }));
      expect(await chat(conn, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 429: Rate limit reached on requests per min (RPM). Please try again in 20s.', retryable: true, retryAfterMs: 20_000, resetAt: expect.any(Number), quota: 'minute' });
    });

    it('a day window is not: the key is out until tomorrow, whatever the wait says', async () => {
      vi.stubGlobal('fetch', refused(429, { error: { message: 'Rate limit reached on requests per day (RPD). Please try again in 2s.' } }));
      expect(await chat(conn, 'k', req)).toMatchObject({ ok: false, error: expect.stringContaining('HTTP 429'), retryAfterMs: 2000, quota: 'day' });
    });

    it('a long or unknown wait is the caller\'s call: not retryable, the wait given when known', async () => {
      vi.stubGlobal('fetch', refused(429, { error: { message: 'slow down' } }, { 'retry-after': '120' }));
      expect(await chat(conn, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 429: slow down', retryAfterMs: 120_000, resetAt: expect.any(Number) });
      vi.stubGlobal('fetch', refused(429, { error: { message: 'slow down' } }));
      expect(await chat(conn, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 429: slow down' });
    });

    it('a 5xx stays retryable, and carries Retry-After when the server sent one', async () => {
      vi.stubGlobal('fetch', refused(503, { error: { message: 'overloaded' } }, { 'retry-after': '3' }));
      expect(await chat(conn, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 503: overloaded', retryable: true, retryAfterMs: 3000, resetAt: expect.any(Number) });
      vi.stubGlobal('fetch', refused(502, { error: { message: 'bad gateway' } }));
      expect(await chat(conn, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 502: bad gateway', retryable: true });
    });

    it('reads the Gemini API\'s details, the Messages API\'s headers and ChatGPT\'s resets_in_seconds', async () => {
      const gemini = {
        error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota.', details: [
          { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' },
        ] },
      };
      vi.stubGlobal('fetch', refused(429, gemini));
      expect(await chat({ kind: 'openai-compatible', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash' }, 'k', req))
        .toMatchObject({ ok: false, error: 'HTTP 429: You exceeded your current quota.', retryAfterMs: 37_000, quota: 'day' });

      vi.stubGlobal('fetch', refused(429, { type: 'error', error: { type: 'rate_limit_error', message: 'This request would exceed the rate limit for your organization of 50,000 input tokens per minute.' } },
        { 'anthropic-ratelimit-input-tokens-remaining': '0', 'anthropic-ratelimit-input-tokens-reset': new Date(Date.now() + 15_000).toISOString() }));
      const anthropic = await chat({ kind: 'anthropic', baseUrl: '', model: 'claude-sonnet-4-5' }, 'sk', req);
      expect(anthropic).toMatchObject({ ok: false, retryable: true, quota: 'minute' });
      expect(anthropic.retryAfterMs).toBeGreaterThan(10_000);
      expect(anthropic.retryAfterMs).toBeLessThanOrEqual(15_000);

      vi.stubGlobal('fetch', refused(429, { error: { type: 'usage_limit_reached', message: 'You have hit your usage limit.', resets_in_seconds: 5400 } }));
      expect(await chat({ kind: 'chatgpt', baseUrl: '', model: 'gpt-5-codex' }, 'tok', req))
        .toMatchObject({ ok: false, error: 'Your ChatGPT plan’s limit is reached. Wait for it to reset.', retryAfterMs: 5_400_000, resetAt: expect.any(Number), quota: 'plan' });
      // The same limit reported inside the stream, before any output: the same fields, and retryable when it lifts within the minute.
      vi.stubGlobal('fetch', vi.fn(async () => sse('data: {"type":"error","error":{"type":"usage_limit_reached","resets_in_seconds":5400}}\n\n')));
      const inStream = await chat({ kind: 'chatgpt', baseUrl: '', model: 'gpt-5-codex' }, 'tok', req);
      expect(inStream).toMatchObject({ ok: false, failure: { kind: 'stream', providerCode: 'usage_limit_reached', streamed: false }, retryAfterMs: 5_400_000, quota: 'plan' });
      expect(inStream).not.toHaveProperty('retryable');
      vi.stubGlobal('fetch', vi.fn(async () => sse('data: {"type":"response.failed","response":{"error":{"code":"rate_limit_exceeded","message":"Rate limit reached. Please try again in 20s."}}}\n\n')));
      expect(await chat({ kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5', protocol: 'responses' }, 'k', req))
        .toMatchObject({ ok: false, retryable: true, retryAfterMs: 20_000, failure: { kind: 'stream', providerCode: 'rate_limit_exceeded' } });
    });
  });

  it('reports each request to the debug callback with image bytes redacted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse(answer)));
    const debug = vi.fn();
    const image = { type: 'image' as const, mediaType: 'image/png', data: 'A'.repeat(300) };
    await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm', label: 'X' }, 'k',
      { ...req, messages: [{ role: 'user', content: [image] }] }, { debug });
    expect(debug).toHaveBeenCalledWith('chat request', expect.objectContaining({ connection: 'X', url: 'https://x.example/v1/chat/completions' }));
    expect(JSON.stringify(debug.mock.calls[0]![1])).not.toContain('A'.repeat(300));
    expect(debug).toHaveBeenCalledWith('chat result', expect.objectContaining({ ok: true }));
  });

  it.each((['chat-completions', 'responses', 'anthropic', 'gemini', 'interactions'] as const).flatMap((protocol) => [[protocol, 300], [protocol, 40]] as const))('redacts image and document bytes from the debug log on %s (%i characters)', async (protocol, size) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 400 })));
    const debug = vi.fn();
    const content = [{ type: 'image' as const, mediaType: 'image/png', data: 'A'.repeat(size) }, { type: 'document' as const, mediaType: 'application/pdf', data: 'B'.repeat(size) }];
    await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm', protocol }, 'k', { ...req, messages: [{ role: 'user', content }] }, { debug });
    const logged = JSON.stringify(debug.mock.calls);
    expect(logged).toContain('chars redacted');
    expect(logged).not.toMatch(/A{20}|B{20}/);
  });
});

describe('images the model made, in the debug log', () => {
  const bytes = 'C'.repeat(92);
  it.each([
    ['gemini', `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Here.' }, { inlineData: { mimeType: 'image/png', data: bytes } }] }, finishReason: 'STOP' }] })}\n\n`],
    ['responses', [
      { type: 'response.output_item.done', output_index: 0, item: { type: 'image_generation_call', id: 'ig_1', status: 'completed', result: bytes } },
      { type: 'response.completed', response: { status: 'completed', output: [] } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')],
  ] as const)('are redacted from the result and its replay on %s, and still returned and sent whole', async (protocol, stream) => {
    const sent: string[] = [];
    const fetch = async (_url: string | URL, init?: RequestInit) => { sent.push(String(init?.body)); return sse(stream); };
    const debug = vi.fn();
    const conn: Connection = { kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm', protocol };
    const first = await chat(conn, 'k', req, { fetch, debug });
    expect(first.ok).toBe(true);
    expect(JSON.stringify(first.providerState)).toContain(bytes);
    await chat(conn, 'k', { ...req, messages: [...req.messages, { role: 'assistant', content: first.text || 'Here.', providerState: first.providerState }, { role: 'user', content: 'More.' }] }, { fetch, debug });
    expect(sent[1]).toContain(bytes);
    expect(debug).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/C{20}/);
  });
});

describe('the debug log of a result', () => {
  const callOf = (args: string) => openaiSse([
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'open', arguments: args } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ]);
  const conn: Connection = { kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm' };

  it('hides a short document in a replayed state, as bare base64', async () => {
    const debug = vi.fn();
    const providerState = { protocol: 'responses' as const, items: [{ type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'small.txt', file_data: 'SGVsbG8=' }] }] };
    let sent = '';
    await chat({ ...conn, protocol: 'responses' }, 'k', { ...req, messages: [...req.messages, { role: 'assistant', content: 'Here.', providerState }, { role: 'user', content: 'More.' }] },
      { fetch: async (_url, init) => { sent = String(init?.body); return new Response('{}', { status: 400 }); }, debug });
    expect(sent).toContain('SGVsbG8=');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('SGVsbG8=');
  });

  it('keeps a long web address and a tool\'s own long data', async () => {
    const url = `https://x.example/${'p'.repeat(300)}`;
    const data = 'ordinary prose '.repeat(20);
    const debug = vi.fn();
    await chat(conn, 'k', req, { fetch: async () => sse(callOf(JSON.stringify({ url, data }))), debug });
    expect(debug).toHaveBeenLastCalledWith('chat result', expect.objectContaining({ toolCalls: [expect.objectContaining({ args: { url, data } })] }));
  });

  it('never fails the turn: a result too deep to copy is logged as a note', async () => {
    const deep = `{"a":${'['.repeat(50_000)}${']'.repeat(50_000)}}`;
    const debug = vi.fn();
    const fetch = async () => new Response(callOf(deep), { headers: { 'content-type': 'text/event-stream' } });
    expect((await chat(conn, 'k', req, { fetch, debug })).ok).toBe(true);
    expect(debug).toHaveBeenLastCalledWith('chat result', '[could not be copied for the log]');
  });
});

describe('the move from OpenAI\'s Chat Completions to the Responses API', () => {
  const REFUSAL = 'On this model, function tools conflict with the default \'reasoning_effort\' in Chat Completions. For reasoning across tool turns, check whether /v1/responses supports your model and settings.';
  const done = `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello.' }] }] } })}\n\n`;
  /** Chat Completions refuses with `body`, the Responses API answers; the paths asked for, in order. */
  const run = async (baseUrl: string, model: string, body: string, { status = 400, reasoning }: { status?: number; reasoning?: 'high' } = {}) => {
    const asked: string[] = [];
    const fetch = async (url: string | URL, init?: RequestInit) => {
      asked.push(new URL(url).pathname.replace('/v1/', ''));
      if (String(url).endsWith('/responses')) return sse(done);
      return reasoning && !JSON.parse(String(init?.body)).reasoning_effort ? sse(answer) : new Response(body, { status });
    };
    const result = await chat({ kind: 'openai-compatible', baseUrl, model }, 'k', { ...req, ...(reasoning ? { reasoning } : {}) }, { fetch });
    return { asked, ok: result.ok };
  };
  const error = (message: string, code: string | null = null) => JSON.stringify({ error: { message, code } });
  const moved = { asked: ['chat/completions', 'responses'], ok: true };
  const stayed = { asked: ['chat/completions'], ok: false };

  it.each(['', 'api.openai.com', 'https://API.openai.com/v1', 'https://api.openai.com:8443/v1', 'https://api.openai.com./v1', 'https://eu.api.openai.com/v1'])('happens on OpenAI however its address is written: %j', async (baseUrl) => {
    expect(await run(baseUrl, 'move-host', error(REFUSAL))).toEqual(moved);
  });

  it.each(['https://api.openai.com.evil.example/v1', 'https://evilapi.openai.com.example/v1', 'https://notapi.openai.com/v1', 'https://x.example/api.openai.com/v1'])('does not happen on another host: %j', async (baseUrl) => {
    expect((await run(baseUrl, 'move-other', error(REFUSAL))).ok).toBe(false);
    expect((await run(baseUrl, 'move-other', error(REFUSAL))).asked).toHaveLength(1);
  });

  it('reads the message, not the raw body: escaped slashes count, another field does not', async () => {
    expect(await run('', 'move-escaped', error(REFUSAL).replace(/\//g, '\\/'))).toEqual(moved);
    expect(await run('', 'move-echo', JSON.stringify({ error: { message: 'Bad input.', input: 'see /v1/responses' } }))).toEqual(stayed);
  });

  it('happens on the 404 of a model served on the Responses API only', async () => {
    expect(await run('', 'move-404', error('This model is only supported in v1/responses and not in v1/chat/completions.'), { status: 404 })).toEqual(moved);
  });

  it.each(['unsupported_parameter', 'unknown_parameter'])('leaves a field refused by code (%s) to the retry without it', async (code) => {
    expect(await run('', 'move-field', error('Unsupported parameter: reasoning_effort. See /v1/responses.', code), { reasoning: 'high' }))
      .toEqual({ asked: ['chat/completions', 'chat/completions'], ok: true });
  });

  it('happens on a field refused by code that the request did not carry', async () => {
    expect(await run('', 'move-not-carried', error(REFUSAL, 'unsupported_parameter'))).toEqual(moved);
  });

  it('leaves another server that names both the field and /v1/responses to the retry without the field', async () => {
    expect(await run('https://llm.example/v1', 'move-elsewhere', error(REFUSAL), { reasoning: 'high' })).toEqual({ asked: ['chat/completions', 'chat/completions'], ok: true });
  });

  it.each([403, 429, 500])('does not happen on a %i, whatever it names', async (status) => {
    expect(await run('', 'move-status', error(REFUSAL), { status })).toEqual(stayed);
  });

  it('keeps the whole refusal of a server with no other protocol to try', async () => {
    const fetch = async () => new Response(error('Model does not support this protocol.', 'wrong_protocol'), { status: 400, headers: { 'x-request-id': 'req_2' } });
    expect(await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm' }, 'k', req, { fetch })).toMatchObject({
      ok: false, error: 'HTTP 400: Model does not support this protocol.',
      failure: { kind: 'http', status: 400, providerCode: 'wrong_protocol', providerMessage: 'Model does not support this protocol.', requestId: 'req_2' },
    });
  });

  it.each(['', 'https://eu.api.openai.com/v1'])('OpenAI\'s own fields and model facts apply at %j', async (baseUrl) => {
    expect(openaiBody({ ...req, cacheKey: 'c' }, 'gpt-5.5', baseUrl)).toMatchObject({ prompt_cache_key: 'c', max_completion_tokens: expect.any(Number) });
    const facts = knownModelInfo({ kind: 'openai-compatible', baseUrl }, 'gpt-5.5');
    expect(facts).toEqual(knownModelInfo({ kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1' }, 'gpt-5.5'));
    expect(facts).not.toEqual({});
    let body: Record<string, unknown> = {};
    await chat({ kind: 'openai-compatible', baseUrl, model: 'gpt-5.5', protocol: 'responses' }, 'k', { ...req, cacheKey: 'c' }, { fetch: async (_url, init) => { body = JSON.parse(String(init?.body)); return sse(done); } });
    expect(body).toMatchObject({ prompt_cache_key: 'c' });
  });
});

describe('core listModels()', () => {
  it('reads /models, as an object or a bare array, sorted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify([{ id: 'b' }, { id: 'a' }]))));
    expect(await listModels({ kind: 'openai-compatible', baseUrl: 'https://api.together.xyz/v1' }, 'k')).toEqual([{ id: 'a', name: 'a' }, { id: 'b', name: 'b' }]);
  });

  it('lists Gemini models with the key in its header, or with a signer\'s headers; Anthropic and ChatGPT take no signer', async () => {
    const fetched = vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'models/g', supportedGenerationMethods: ['generateContent'] }] })));
    vi.stubGlobal('fetch', fetched);
    const gemini: Connection = { kind: 'openai-compatible', protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' };
    expect(await listModels(gemini, 'g-key')).toMatchObject([{ id: 'g', name: 'g' }]);
    expect((fetched.mock.calls[0] as unknown as [URL, RequestInit])[1].headers).toEqual({ 'x-goog-api-key': 'g-key' });
    await listModels(gemini, async () => ({ Authorization: 'Signed' }));
    expect((fetched.mock.calls[1] as unknown as [URL, RequestInit])[1].headers).toEqual({ Authorization: 'Signed' });
    await expect(listModels(gemini, '')).rejects.toThrow('Enter an API key first.');
    const signer = async () => ({});
    await expect(listModels({ kind: 'anthropic', baseUrl: '' }, signer)).rejects.toThrow(/not a request signer/);
    await expect(chat({ kind: 'anthropic', baseUrl: '', model: 'c' }, signer, req)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/not a request signer/) });
    await expect(chat({ kind: 'chatgpt', baseUrl: '', model: 'c' }, signer, req)).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/not a request signer/) });
  });

  it('throws in words when the server refuses', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })));
    await expect(listModels({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1' }, 'k')).rejects.toThrow('HTTP 401: bad key');
  });

  it('the Codex catalog too: an HttpError with its own words and the wait', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 429, headers: { 'retry-after': '10' } })));
    const error = await listModels({ kind: 'chatgpt', baseUrl: '' }, 'tok').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 429, message: 'Codex model catalog failed (HTTP 429)', retryAfterMs: 10_000 });
  });

  it('a malformed rate-limit answer is still the HTTP failure, not a crash', async () => {
    const body = JSON.stringify({ error: { message: 'quota', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [null] }] } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 429 })));
    expect(await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm' }, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 429: quota' });
    await expect(listModels({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1' }, 'k')).rejects.toBeInstanceOf(HttpError);
  });

  it('a 4xx that says overloaded stays worth another try', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":{"message":"upstream overloaded"}}', { status: 429 })));
    expect(await chat({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1', model: 'm' }, 'k', req)).toMatchObject({ ok: false, error: 'HTTP 429: upstream overloaded', retryable: true });
  });

  it('throws an HttpError that says when to come back after a rate limit', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Rate limit reached on requests per min (RPM).' } }), { status: 429, headers: { 'retry-after': '9' } })));
    const error = await listModels({ kind: 'openai-compatible', baseUrl: 'https://x.example/v1' }, 'k').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ status: 429, message: 'HTTP 429: Rate limit reached on requests per min (RPM).', retryAfterMs: 9000, quota: 'minute' });
  });
});

it('names the protocol a connection speaks', () => {
  expect(protocolOf({ kind: 'anthropic' })).toBe('anthropic');
  expect(protocolOf({ kind: 'chatgpt' })).toBe('responses');
  expect(protocolOf({ kind: 'openai-compatible' })).toBe('chat-completions');
  expect(protocolOf({ kind: 'openai-compatible', protocol: 'gemini' })).toBe('gemini');
});

describe('workersAiAccount', () => {
  it('names the account in a Workers AI root, so a host can tell which listing a URL gets', () => {
    expect(workersAiAccount('https://api.cloudflare.com/client/v4/accounts/abc/ai/v1')).toBe('abc');
    // Normalised as listModels normalises, so the two agree on a URL with a trailing slash.
    expect(workersAiAccount('https://api.cloudflare.com/client/v4/accounts/abc/ai/v1/')).toBe('abc');
    expect(workersAiAccount('https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1')).toBeUndefined();
    expect(workersAiAccount('https://gateway.ai.cloudflare.com/v1/abc/gw/compat')).toBeUndefined();
    expect(workersAiAccount('nope')).toBeUndefined();
  });
});
