/** Meta's Model API (api.meta.ai): the preset, what its server refuses, and what `chat()` sends it instead. Shapes from dev.meta.ai/docs. */
import { describe, expect, it, vi } from 'vitest';
import { chat, type ChatRequest } from '../src/core/chat.js';
import { codexInput } from '../src/core/chat-codex.js';
import { lowestEffort, lowestEffortElsewhere } from '../src/core/chat-openai.js';
import type { Connection } from '../src/core/connection.js';
import { isMeta } from '../src/core/http.js';
import { knownModelInfo, knownModelInfoByName } from '../src/core/model-info.js';
import { listModels } from '../src/core/models.js';
import { rateLimitOf } from '../src/core/rate-limit.js';
import { providerState, readProviderState } from '../src/core/index.js';
import { OPENAI_COMPATIBLE_PRESETS, defaultLabel, type AIMessage } from '../src/types.js';
import { openaiSse } from './helpers.js';

const meta: Connection = { kind: 'openai-compatible', protocol: 'responses', baseUrl: 'https://api.meta.ai/v1', model: 'muse-spark-1.3' };
const plain: Connection = { ...meta, protocol: undefined };
const req: ChatRequest = { system: 's', messages: [{ role: 'user', content: 'hi' }] };
const TOOL = { name: 'get_price', description: 'd', inputSchema: { type: 'object' } };

const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' };
const said = (text: string, extra = {}) => ({ type: 'message', id: 'msg_1:2', role: 'assistant', status: 'completed', ...extra, content: [{ type: 'output_text', text, annotations: [] }] });
const called = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'get_price', arguments: '{"product":"mug"}', status: 'completed' };
const usage = { input_tokens: 69, output_tokens: 163, input_tokens_details: { cached_tokens: 5 }, output_tokens_details: { reasoning_tokens: 100 } };

const stream = (events: Array<Record<string, unknown>>) => new Response(openaiSse(events), { headers: { 'content-type': 'text/event-stream' } });
const turnOf = (items: Array<Record<string, unknown>>, end: Record<string, unknown> = { type: 'response.completed' }) => stream([
  ...items.flatMap((item) => [
    ...(Array.isArray(item['content']) ? [{ type: 'response.output_text.delta', item_id: item['id'], delta: (item['content'][0] as { text: string }).text }] : []),
    { type: 'response.output_item.done', item },
  ]),
  { ...end, response: { model: 'muse-spark-1.3', usage, ...(end['response'] as object | undefined) } },
]);
/** A `fetch` answering with each response in turn, and what it was sent. */
function server(...responses: Response[]) {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Record<string, any> }> = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(init.body as string) : {} });
    return responses.shift()!;
  });
  return { fetch, sent };
}

describe('the Meta preset', () => {
  it('goes to the Responses API with a Bearer key', async () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'meta')!;
    expect(preset).toMatchObject({ baseUrl: 'https://api.meta.ai/v1', protocol: 'responses', defaultModel: 'muse-spark-1.3' });
    expect(defaultLabel('openai-compatible', 'api.meta.ai')).toBe('Meta');
    const { fetch, sent } = server(turnOf([said('Hello.')]));
    await chat({ kind: 'openai-compatible', baseUrl: preset.baseUrl, protocol: preset.protocol, model: preset.defaultModel }, 'LLM_1_x', { ...req, cacheKey: 'c', maxTokens: 500 }, { fetch });
    expect(sent[0]).toMatchObject({
      url: 'https://api.meta.ai/v1/responses', headers: { Authorization: 'Bearer LLM_1_x' },
      body: { model: 'muse-spark-1.3', store: false, stream: true, include: ['reasoning.encrypted_content'], prompt_cache_key: 'c', max_output_tokens: 500 },
    });
  });

  it.each([['api.meta.ai', true], ['https://API.meta.ai./v1', true], ['https://api.meta.ai.evil.example/v1', false], ['https://notapi.meta.ai/v1', false], ['', false]])('knows Meta at %j: %s', (url, is) => {
    expect(isMeta(url)).toBe(is);
  });

  it('on Chat Completions takes its own fields, and moves to Responses for a web search', async () => {
    const { fetch, sent } = server(stream([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]), turnOf([{ type: 'web_search_call', id: 'ws_1', status: 'completed' }, said('Found.')]));
    await chat(plain, 'k', { ...req, cacheKey: 'c' }, { fetch });
    expect(sent[0]).toMatchObject({ url: 'https://api.meta.ai/v1/chat/completions', body: { max_completion_tokens: 16000, prompt_cache_key: 'c' } });
    const result = await chat(plain, 'k', { ...req, tools: [{ type: 'web_search' }] }, { fetch });
    expect(sent[1]!.url).toBe('https://api.meta.ai/v1/responses');
    // A search item as Meta's docs show it, with no query named (live, it names one).
    expect(result).toMatchObject({ ok: true, text: 'Found.', webSearch: { queries: [] }, usage: { webSearchRequests: 1 } });
  });
});

describe('reasoning on Muse', () => {
  it('off is minimal: none is refused, and nothing sent is high or max', async () => {
    for (const id of ['muse-wonder-1.0', 'muse-spark-1.3', 'muse-ember-1.1']) {
      expect(lowestEffort(id)).toBe('minimal');
      expect(lowestEffort(`meta/${id}`)).toBe('minimal');
      expect(lowestEffortElsewhere(`meta/${id}`)).toBe('minimal');
    }
    // The open weights run on other servers, which decide.
    expect(lowestEffort('muse-glimmer-1.5')).toBeUndefined();
    expect(lowestEffortElsewhere('muse-spark-open')).toBe('none');
    const { fetch, sent } = server(turnOf([said('a')]), turnOf([said('a')]), stream([{ choices: [{ delta: { content: 'a' }, finish_reason: 'stop' }] }]));
    await chat(meta, 'k', { ...req, reasoning: 'off' }, { fetch });
    await chat(meta, 'k', { ...req, reasoning: 'high' }, { fetch });
    await chat(plain, 'k', { ...req, reasoning: 'off' }, { fetch });
    expect(sent.map(({ body }) => body['reasoning'] ?? body['reasoning_effort'])).toEqual([{ effort: 'minimal' }, { effort: 'high', summary: 'auto' }, 'minimal']);
  });
});

describe('a conversation with Meta', () => {
  it('replays a tool turn as it came: the encrypted reasoning, the commentary phase, the call', async () => {
    const items = [reasoning, said('Let me check.', { phase: 'commentary' }), called];
    const { fetch, sent } = server(turnOf(items), turnOf([said('$12.40')]));
    const first = await chat(meta, 'k', { ...req, tools: [TOOL] }, { fetch });
    expect(first).toMatchObject({ ok: true, stopReason: 'tool_use', toolCalls: [{ id: 'call_1', name: 'get_price', args: { product: 'mug' } }], usage: { inputTokens: 69, cacheReadTokens: 5, reasoningTokens: 100 } });
    expect(first.providerState).toEqual({ protocol: 'responses', items, server: 'meta' });
    // As a host stores it.
    const kept = JSON.parse(JSON.stringify(first.providerState)) as unknown;
    await chat(meta, 'k', { ...req, tools: [TOOL], messages: [...req.messages, { role: 'assistant', toolCalls: first.toolCalls, providerState: kept }, { role: 'tool', toolCallId: 'call_1', name: 'get_price', content: '$12.40' }] }, { fetch });
    expect(sent[1]!.body['input'].slice(1)).toEqual([...items, { type: 'function_call_output', call_id: 'call_1', output: '$12.40' }]);
    expect(sent[1]!.body).toMatchObject({ tool_choice: 'auto', parallel_tool_calls: false });
  });

  it('goes on after a turn cut off while still reasoning', async () => {
    const cut = { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } };
    const { fetch, sent } = server(turnOf([reasoning], cut), turnOf([said('Done.')]));
    const first = await chat(meta, 'k', req, { fetch });
    expect(first).toMatchObject({ ok: true, stopReason: 'length', providerState: { server: 'meta', items: [reasoning] } });
    await chat(meta, 'k', { ...req, messages: [...req.messages, { role: 'assistant', providerState: first.providerState }, { role: 'user', content: 'Go on.' }] }, { fetch });
    expect(sent[1]!.body['input'].map((i: { type: string }) => i.type)).toEqual(['message', 'message']);
  });

  it('drops only the reasoning nothing follows, on any Responses server', () => {
    const search = { type: 'web_search_call', id: 'ws_1' };
    const replay = (items: Array<Record<string, unknown>>) => codexInput([{ role: 'assistant', providerState: providerState.responses(items) }]);
    expect(replay([reasoning, search, reasoning, said('a')])).toHaveLength(4);
    expect(replay([reasoning, said('a'), reasoning, search])).toEqual([reasoning, said('a')]);
    expect(replay([said('a'), search])).toHaveLength(2);
    expect(replay([reasoning, called])).toHaveLength(2);
    const image = { type: 'image_generation_call', id: 'ig_1', result: 'x' };
    expect(replay([reasoning, image])).toEqual([reasoning, image]);
  });

  it('is rebuilt from text and calls when it moves to or from another Responses server', () => {
    const turn = (server?: 'meta'): AIMessage[] => [{ role: 'assistant', content: 'Let me check.', toolCalls: [{ id: 'call_1', name: 'get_price', args: {} }], providerState: providerState.responses([reasoning, called], server) }];
    // Meta's docs ask for text before a call to be marked as commentary; the others are not sent the field.
    expect(codexInput(turn(), 'meta')).toEqual([
      { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Let me check.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'get_price', arguments: '{}' },
    ]);
    expect(codexInput([...turn('meta'), { role: 'tool', toolCallId: 'call_1', name: 'get_price', content: '$1' }])).toEqual([
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Let me check.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'get_price', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: '$1' },
    ]);
    expect(codexInput(turn('meta'), 'meta')).toEqual([reasoning, called]);
    expect(codexInput([{ role: 'assistant', content: 'Yes.' }], 'meta')[0]).not.toHaveProperty('phase');
    const state = providerState.responses([called], 'meta');
    expect(readProviderState(state)).toEqual(state);
    // A server a later version names is not taken for no server at all.
    const later = { ...state, server: 'other' };
    expect(readProviderState(later)).toBeUndefined();
    for (const to of [undefined, 'meta'] as const) expect(codexInput([{ role: 'assistant', content: 'Yes.', providerState: later }], to)).toMatchObject([{ content: [{ text: 'Yes.' }] }]);
  });
});

describe('Meta failures', () => {
  it('a 429 says its wait; a stream ended by a shutdown is worth another try; a bad key and billing are not', async () => {
    const refused = (status: number, error: object, headers = {}) => new Response(JSON.stringify({ error }), { status, headers });
    const { fetch } = server(
      refused(429, { message: 'Rate limit exceeded. Please retry after 15 seconds.', type: 'rate_limit_error', param: null, code: 'rate_limit_exceeded' }),
      stream([{ type: 'error', code: 'server_shutting_down', message: 'Server is shutting down. Please retry your request.' }]),
      stream([{ type: 'response.output_text.delta', item_id: 'm', delta: 'Hal' }, { type: 'error', code: 'server_shutting_down', message: 'Server is shutting down.' }]),
      refused(401, { message: 'Unauthorized', type: 'authentication_error', param: null, code: 'invalid_api_key' }, { 'x-request-id': 'r1' }),
      refused(402, { message: 'Billing account issue.', type: 'billing_error', param: null, code: 'billing_not_configured' }),
      new Response('', { status: 404 }),
      refused(504, { message: 'Request exceeded the server time limit.', type: 'server_error', param: null, code: 'gateway_timeout' }),
      refused(503, { message: 'The backend is temporarily unavailable.', type: 'server_error', param: null, code: 'backend_unavailable' }, { 'retry-after': '60' }),
    );
    expect(await chat(meta, 'k', req, { fetch })).toMatchObject({ ok: false, retryable: true, retryAfterMs: 15_000 });
    expect(await chat(meta, 'k', req, { fetch })).toMatchObject({ ok: false, error: 'Server is shutting down. Please retry your request.', retryable: true, failure: { kind: 'stream', providerCode: 'server_shutting_down' } });
    const midway = await chat(meta, 'k', req, { fetch, onEvent: () => {} });
    expect(midway).toMatchObject({ ok: false, failure: { providerCode: 'server_shutting_down', streamed: true } });
    expect(midway).not.toHaveProperty('retryable');
    const key = await chat(meta, 'k', req, { fetch });
    expect(key).toMatchObject({ ok: false, error: 'HTTP 401: Unauthorized', failure: { status: 401, providerCode: 'invalid_api_key', requestId: 'r1' } });
    expect(key).not.toHaveProperty('retryable');
    expect(await chat(meta, 'k', req, { fetch })).toMatchObject({ failure: { status: 402, providerCode: 'billing_not_configured' } });
    expect(await chat(meta, 'k', req, { fetch })).toMatchObject({ error: 'HTTP 404' });
    // Too long to start answering: the same request would time out again.
    const slow = await chat(meta, 'k', req, { fetch });
    expect(slow).toMatchObject({ ok: false, failure: { kind: 'http', status: 504, providerCode: 'gateway_timeout' } });
    expect(slow).not.toHaveProperty('retryable');
    expect(await chat(meta, 'k', req, { fetch })).toMatchObject({ ok: false, retryable: true, retryAfterMs: 60_000, failure: { status: 503 } });
  });
});

describe('what other servers say in the same words', () => {
  it('a 504 stays retryable off Meta; each of the passing codes is, mid-stream', async () => {
    const timeout = () => new Response(JSON.stringify({ error: { message: 'timed out', code: 'gateway_timeout' } }), { status: 504 });
    expect(await chat({ ...meta, baseUrl: 'https://x.example/v1' }, 'k', req, { fetch: async () => timeout() })).toMatchObject({ ok: false, retryable: true, failure: { status: 504 } });
    for (const code of ['server_shutting_down', 'service_overloaded', 'backend_unavailable']) {
      expect(await chat(meta, 'k', req, { fetch: async () => stream([{ type: 'error', code, message: 'Please retry.' }]) })).toMatchObject({ ok: false, retryable: true, failure: { providerCode: code } });
    }
    const other = await chat(meta, 'k', req, { fetch: async () => stream([{ type: 'error', code: 'server_error', message: 'No.' }]) });
    expect(other).toMatchObject({ ok: false, failure: { providerCode: 'server_error' } });
    expect(other).not.toHaveProperty('retryable');
  });

  it('a wait is read from "retry after 15 seconds", not from a number no clock holds or another unit', () => {
    const wait = (message: string) => rateLimitOf(429, undefined, JSON.stringify({ error: { message } })).retryAfterMs;
    expect(wait('Please retry after 15 seconds.')).toBe(15_000);
    expect(wait('Please retry after 1.5s')).toBe(1500);
    expect(wait(`Please retry after ${'9'.repeat(400)} seconds.`)).toBeUndefined();
    expect(wait('Please retry after 2 minutes.')).toBeUndefined();
  });
});

describe('Meta models', () => {
  it('lists the ones chat() can run, with what their pages say', async () => {
    const ids = ['muse-wonder-1.0', 'muse-spark-1.3', 'muse-ember-1.1', 'muse-image-1.0', 'muse-video-2.0', 'muse-voice-transcribe-1.0', 'muse-realtime-voice-1.0', 'sam-3.1'];
    const listing = () => new Response(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id, object: 'model', created: 1, owned_by: 'meta' })) }));
    const facts = { contextWindow: 1_048_576, capabilities: { tools: true, images: true, pdf: true } };
    expect(await listModels(meta, 'k', { fetch: async () => listing() })).toEqual([
      { id: 'muse-ember-1.1', name: 'muse-ember-1.1', ...facts, maxOutputTokens: 524_288 },
      { id: 'muse-spark-1.3', name: 'muse-spark-1.3', ...facts },
      { id: 'muse-wonder-1.0', name: 'muse-wonder-1.0', ...facts },
    ]);
    // Another server's listing is left as it is.
    expect(await listModels({ ...meta, baseUrl: 'https://x.example/v1' }, 'k', { fetch: async () => listing() })).toHaveLength(ids.length);
    expect(knownModelInfoByName('meta/muse-spark-1.3')).toEqual(facts);
    expect(knownModelInfo(meta, 'muse-spark-open')).toEqual({});
  });
});
