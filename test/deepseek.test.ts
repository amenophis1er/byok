/** DeepSeek's API (api.deepseek.com), as its docs describe it and as it answered on 2026-12-26, and OpenAI's preset on the Responses API. */
import { describe, expect, it, vi } from 'vitest';
import { chat, type ChatRequest } from '../src/core/chat.js';
import { codexInput, rejectedResponsesField } from '../src/core/chat-codex.js';
import { openaiBody } from '../src/core/chat-openai.js';
import type { Connection } from '../src/core/connection.js';
import { isDeepSeek } from '../src/core/http.js';
import { providerState, readProviderState } from '../src/core/index.js';
import { knownModelInfo, knownModelInfoByName } from '../src/core/model-info.js';
import { OPENAI_COMPATIBLE_PRESETS, type AIMessage } from '../src/types.js';
import { openaiSse } from './helpers.js';

const deepseek: Connection = { kind: 'openai-compatible', protocol: 'responses', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash' };
const legacy: Connection = { ...deepseek, protocol: undefined };
const openai: Connection = { kind: 'openai-compatible', protocol: 'responses', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.5' };
const tool = { name: 'get_price', description: 'd', inputSchema: { type: 'object', properties: {} } };
const req: ChatRequest = { system: 's', messages: [{ role: 'user', content: 'hi' }], tools: [tool] };
/** DeepSeek's reasoning: in the clear, here without the `encrypted_content` it may carry too. */
const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], content: [{ type: 'reasoning_text', text: 'Look it ' }, { type: 'reasoning_text', text: 'up.' }] };
const called = { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'get_price', arguments: '{}', status: 'completed' };
const result = { type: 'function_call_output', call_id: 'call-1', output: '$1' };
const refusal = (message: string, extra = {}) => new Response(JSON.stringify({ error: { message, type: 'invalid_request_error', ...extra } }), { status: 400 });

/** A `fetch` giving each answer in turn, the last one again and again, and the requests it got. */
function server(...answers: Array<() => Response>) {
  const sent: Array<{ url: string; body: Record<string, any> }> = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(init!.body as string) });
    return answers[Math.min(sent.length, answers.length) - 1]!();
  });
  return { fetch, sent };
}
const responses = (...items: Array<Record<string, unknown>>) => () => new Response(openaiSse([...items.map((item) => ({ type: 'response.output_item.done', item })), { type: 'response.completed', response: {} }], false));
const completions = () => new Response(openaiSse([
  { choices: [{ delta: { reasoning_content: 'Look it ' } }] }, { choices: [{ delta: { reasoning_content: 'up. ' } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'get_price', arguments: '{}' } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
]));
const after = (state: unknown): AIMessage[] => [
  { role: 'user', content: 'hi' }, { role: 'assistant', toolCalls: [{ id: 'call-1', name: 'get_price', args: {} }], providerState: state },
  { role: 'tool', toolCallId: 'call-1', name: 'get_price', content: '$1' },
];

describe('the presets', () => {
  it.each([['deepseek', 'deepseek-flash'], ['openai', 'gpt-5.5']])('%s goes to the Responses API', async (id, model) => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === id)!;
    expect(preset).toMatchObject({ protocol: 'responses', defaultModel: model });
    const { fetch, sent } = server(responses(called));
    await chat({ kind: 'openai-compatible', baseUrl: preset.baseUrl, protocol: preset.protocol, model }, 'k', { ...req, cacheKey: 'c' }, { fetch });
    expect(sent[0]!.url).toBe(id === 'openai' ? 'https://api.openai.com/v1/responses' : 'https://api.deepseek.com/responses'); // as its docs give it
    expect(sent[0]!.body['prompt_cache_key']).toBe(id === 'openai' ? 'c' : undefined); // DeepSeek has none
  });

  it.each([['https://api.deepseek.com', true], ['https://API.deepseek.com./v1', true], ['https://api.deepseek.com.evil.example/v1', false], ['https://myapi.deepseek.com/v1', false], ['', false]])('knows DeepSeek at %j: %s', (url, is) => {
    expect(isDeepSeek(url)).toBe(is);
  });
});

describe('DeepSeek\'s reasoning, which it wants back', () => {
  it('is replayed on the Responses API though not encrypted, and to DeepSeek only', async () => {
    const { fetch, sent } = server(responses(reasoning, called));
    const first = await chat(deepseek, 'k', req, { fetch });
    expect(first.providerState).toEqual({ protocol: 'responses', server: 'deepseek', items: [reasoning, called] });
    expect(readProviderState(first.providerState)).toEqual(first.providerState);
    await chat(deepseek, 'k', { ...req, messages: after(first.providerState) }, { fetch });
    expect(sent[1]!.body['input'].slice(1)).toEqual([reasoning, called, result]);
    for (const other of [undefined, 'meta', 'xai'] as const) expect(codexInput(after(first.providerState), other).map((i) => i['type'])).toEqual(['message', 'function_call', 'function_call_output']);
  });

  it('is replayed on Chat Completions, as sent; no other server gets or keeps it', async () => {
    const { fetch, sent } = server(completions);
    const first = await chat(legacy, 'k', req, { fetch });
    expect(first.providerState).toEqual({ protocol: 'chat-completions', extraContent: {}, reasoningContent: 'Look it up. ' });
    expect(readProviderState(first.providerState)).toEqual(first.providerState);
    await chat(legacy, 'k', { ...req, messages: after(first.providerState) }, { fetch });
    expect(sent[1]!.url).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(sent[1]!.body['messages'][2]).toMatchObject({ role: 'assistant', reasoning_content: 'Look it up. ' });
    const other = server(completions);
    const elsewhere = await chat({ ...legacy, baseUrl: 'https://x.example/v1' }, 'k', { ...req, messages: after(first.providerState) }, { fetch: other.fetch });
    expect(other.sent[0]!.body['messages'][2]).not.toHaveProperty('reasoning_content');
    expect(elsewhere).not.toHaveProperty('providerState');
  });

  it('crosses from one protocol to the other', () => {
    const [, thought, call] = codexInput(after(providerState.chatCompletions({}, 'Look it up.')), 'deepseek');
    expect(thought).toEqual({ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: 'Look it up.' }] });
    expect(call).toMatchObject({ type: 'function_call' });
    const body = openaiBody({ ...req, messages: after(providerState.responses([reasoning, called], 'deepseek')) }, 'deepseek-flash', legacy.baseUrl);
    expect((body['messages'] as Array<Record<string, unknown>>)[2]).toMatchObject({ reasoning_content: 'Look it up.' });
    const foreign = openaiBody({ ...req, messages: after(providerState.responses([reasoning, called])) }, 'deepseek-flash', legacy.baseUrl);
    expect((foreign['messages'] as Array<Record<string, unknown>>)[2]).toMatchObject({ reasoning_content: '' });
  });

  it('missing (another provider\'s turn), and refused: asked again with thinking off, once', async () => {
    const no = () => refusal('The `reasoning_text` in the thinking mode must be passed back to the API.');
    for (const [conn, answer, off] of [[deepseek, responses(called), { reasoning: { effort: 'none' } }], [legacy, completions, { thinking: { type: 'disabled' } }]] as const) {
      const { fetch, sent } = server(no, answer);
      expect(await chat(conn, 'k', { ...req, messages: after(undefined), reasoning: 'high' }, { fetch })).toMatchObject({ ok: true });
      expect(sent).toHaveLength(2);
      expect(sent[1]!.body).toMatchObject(off);
      const always = server(no);
      expect(await chat(conn, 'k', { ...req, messages: after(undefined) }, { fetch: always.fetch })).toMatchObject({ ok: false, failure: { status: 400 } });
      expect(always.sent).toHaveLength(2);
    }
    const elsewhere = server(no);
    await chat({ ...legacy, baseUrl: 'https://x.example/v1' }, 'k', req, { fetch: elsewhere.fetch });
    expect(elsewhere.sent).toHaveLength(1);
  });

  it('is not sent with nothing after it, nor when empty', () => {
    const empty = { type: 'reasoning', id: 'rs_2', summary: [], content: [] };
    const turn = (content: string, state: unknown) => codexInput([{ role: 'assistant', content, providerState: state }], 'deepseek').map((i) => i['type']);
    expect(turn('', providerState.chatCompletions({}, 'Cut off.'))).toEqual([]);
    expect(turn('', providerState.responses([reasoning], 'deepseek'))).toEqual([]);
    expect(turn('x', providerState.responses([empty, { type: 'message', role: 'assistant', content: [] }], 'deepseek'))).toEqual(['message']);
    // Empty, after the call, or encrypted only: the call still gets its blank.
    for (const items of [[empty, called], [called, reasoning], [{ type: 'reasoning', encrypted_content: 'x' }, called]]) expect(codexInput(after(providerState.responses(items, 'deepseek')), 'deepseek').slice(1)).toEqual([{ type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: ' ' }] }, called, result]);
  });

  it('is a blank on a turn with calls that has none, of either origin; not on one without calls', () => {
    const blank = { type: 'reasoning', summary: [], content: [{ type: 'reasoning_text', text: ' ' }] };
    const types = (messages: AIMessage[]) => codexInput(messages, 'deepseek').slice(1).map((i) => i['type']);
    for (const state of [undefined, providerState.responses([{ type: 'reasoning', encrypted_content: 'x' }, called]), providerState.responses([called], 'deepseek'), { protocol: 'chat-completions', extraContent: {}, reasoningContent: '' }]) {
      expect(codexInput(after(state), 'deepseek')[1]).toEqual(blank);
      expect(types(after(state))).toEqual(['reasoning', 'function_call', 'function_call_output']);
      expect(codexInput(after(state), 'xai')).not.toContainEqual(blank);
    }
    expect(types([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello.' }])).toEqual(['message']);
  });

  it('has its own switch on Chat Completions, and `none` on Responses', async () => {
    const body = (reasoning: ChatRequest['reasoning']) => openaiBody({ ...req, reasoning }, 'deepseek-flash', legacy.baseUrl);
    expect(body('off')).toMatchObject({ thinking: { type: 'disabled' } });
    expect(body('off')).not.toHaveProperty('reasoning_effort');
    expect(body('on')).toMatchObject({ thinking: { type: 'enabled' } });
    expect(body('low')).toMatchObject({ reasoning_effort: 'low' });
    expect(body(undefined)).not.toHaveProperty('thinking');
    const { fetch, sent } = server(responses(called));
    await chat(deepseek, 'k', { ...req, reasoning: 'off' }, { fetch });
    expect(sent[0]!.body['reasoning']).toEqual({ effort: 'none' });
  });
});

describe('DeepSeek\'s web search', () => {
  it('is its own tool, but OpenAI\'s on V4 Pro; a saved Chat Completions connection moves for it', async () => {
    const { fetch, sent } = server(responses(called));
    for (const conn of [deepseek, legacy, { ...deepseek, model: 'deepseek-v4-pro' }]) await chat(conn, 'k', { ...req, tools: [{ type: 'web_search', userLocation: { country: 'FR' } }] }, { fetch });
    expect(sent.map((s) => [s.url.split('.com/')[1], s.body['tools']])).toEqual([['responses', [{ type: 'deepseek_web_search' }]], ['responses', [{ type: 'deepseek_web_search' }]], ['responses', [{ type: 'web_search' }]]]);
  });

  it('counts its searches as DeepSeek does, the pages it opened left out, and gives its citations', async () => {
    const call = (action: Record<string, unknown>) => ({ type: 'web_search_call', status: 'completed', action });
    const items = [call({ type: 'search', queries: ['mugs'] }), call({ type: 'open_page', url: 'https://a.example' }),
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x', annotations: [{ type: 'url_citation', url: 'https://a.example', title: '' }] }] }];
    const { fetch } = server(() => new Response(openaiSse([...items.map((item) => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { tool_search: 1, tool_fetch: 1 } } } }], false)));
    expect(await chat(deepseek, 'k', { ...req, tools: [{ type: 'web_search' }] }, { fetch })).toMatchObject({ usage: { webSearchRequests: 1 }, webSearch: { queries: ['mugs'], sources: [{ url: 'https://a.example' }] } });
  });

  it('with a domain list fails before any request: DeepSeek takes none', async () => {
    const { fetch } = server(responses(called));
    for (const list of [{ allowedDomains: ['a.example'] }, { blockedDomains: ['a.example'] }]) {
      expect(await chat(deepseek, 'k', { ...req, tools: [{ type: 'web_search', ...list }] }, { fetch })).toMatchObject({ ok: false, error: expect.stringContaining('no domain list') });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('an optional field refused on the Responses API', () => {
  it('is left out of the next request, each once; the rest is kept', async () => {
    const { fetch, sent } = server(
      () => refusal('Encrypted content is not supported with this model.', { param: 'include' }),
      () => refusal('Unsupported parameter: \'reasoning.effort\' is not supported with this model.', { param: 'reasoning.effort' }),
      () => refusal('Your organization must be verified to generate reasoning summaries.', { param: 'reasoning.summary' }),
      responses(called),
    );
    const signed: string[] = [];
    const signer = async (_method: string, url: URL) => { signed.push(url.href); url.searchParams.append('ts', '1'); return { authorization: 'x' }; };
    expect(await chat({ ...openai, model: 'gpt-4.1' }, signer, { ...req, reasoning: 'high' }, { fetch })).toMatchObject({ ok: true });
    const include = ['reasoning.encrypted_content'];
    expect(sent.map(({ body }) => ({ include: body['include'], reasoning: body['reasoning'] }))).toEqual([
      { include, reasoning: { effort: 'high', summary: 'auto' } }, { include: undefined, reasoning: { effort: 'high', summary: 'auto' } },
      { include: undefined, reasoning: { summary: 'auto' } }, { include: undefined, reasoning: undefined },
    ]);
    expect(signed).toEqual(Array(4).fill('https://api.openai.com/v1/responses')); // each on a fresh URL
  });

  it('a cap under OpenAI\'s least is raised to it, there only', async () => {
    const { fetch, sent } = server(responses(called));
    for (const [conn, maxTokens] of [[openai, 1], [openai, 50], [deepseek, 1]] as const) await chat(conn, 'k', { ...req, maxTokens }, { fetch });
    expect(sent.map((s) => s.body['max_output_tokens'])).toEqual([16, 50, 1]);
  });

  it('is not retried when the request did not carry it, or twice, or on ChatGPT', async () => {
    const no = () => refusal('Unsupported parameter: reasoning.effort');
    for (const [conn, reasoning, times] of [[openai, undefined, 1], [openai, 'high', 2], [{ kind: 'chatgpt', baseUrl: '', model: 'gpt-5.5' }, 'high', 1]] as const) {
      const { fetch, sent } = server(no);
      expect(await chat(conn, 'k', { ...req, reasoning }, { fetch })).toMatchObject({ ok: false });
      expect(sent).toHaveLength(times);
    }
    expect(rejectedResponsesField(400, 'Could not decrypt the provided encrypted_content.')).toBeUndefined();
    expect(rejectedResponsesField(500, 'reasoning.effort')).toBeUndefined();
  });
});

it('knows DeepSeek\'s models', () => {
  const flash = { contextWindow: 1_000_000, maxOutputTokens: 384_000, capabilities: { tools: true, images: true, pdf: false } };
  expect(knownModelInfo(deepseek, 'deepseek-flash')).toEqual(flash);
  expect(knownModelInfoByName('deepseek/deepseek-flash')).toEqual(flash);
  expect(knownModelInfo(deepseek, 'deepseek-v4-flash')).toEqual(flash); // the latest Flash there, the older model elsewhere
  expect(knownModelInfoByName('deepseek/deepseek-v4-flash')).toEqual({});
  expect(knownModelInfo(deepseek, 'deepseek-v4-pro').capabilities).toEqual({ tools: true, images: false, pdf: false });
  expect(knownModelInfo(deepseek, 'deepseek-chat')).toEqual({});
});
