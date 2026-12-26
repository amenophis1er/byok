/** xAI's API (api.x.ai, api.grok.com): what its Responses API takes under another name, refuses, or keeps to itself. Checked live on 2026-12-26. */
import { describe, expect, it, vi } from 'vitest';
import { chat, type ChatRequest } from '../src/core/chat.js';
import { codexBody, codexInput } from '../src/core/chat-codex.js';
import { lowestEffort, lowestEffortElsewhere, openaiBody, rejectedField } from '../src/core/chat-openai.js';
import type { Connection } from '../src/core/connection.js';
import { isXai } from '../src/core/http.js';
import { providerState, readProviderState } from '../src/core/index.js';
import { knownModelInfo, knownModelInfoByName } from '../src/core/model-info.js';
import { listModels } from '../src/core/models.js';
import { OPENAI_COMPATIBLE_PRESETS, type AIMessage, type AIServerTool } from '../src/types.js';
import { openaiSse } from './helpers.js';

const xai: Connection = { kind: 'openai-compatible', protocol: 'responses', baseUrl: 'https://api.x.ai/v1', model: 'grok-4.7' };
const req: ChatRequest = { system: 's', messages: [{ role: 'user', content: 'hi' }] };
const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'enc' };
const called = { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'get_price', arguments: '{}', status: 'completed' };

/** A `fetch` answering each request with the same Responses turn, without the `[DONE]` xAI does not send, and the bodies it got. */
function server(items: Array<Record<string, unknown>> = [reasoning, called]) {
  const sent: Array<{ url: string; body: Record<string, any> }> = [];
  const fetch = vi.fn(async (url: string | URL, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(init!.body as string) });
    return new Response(openaiSse([...items.map((item) => ({ type: 'response.output_item.done', item })), { type: 'response.completed', response: { model: 'grok-4.7', usage: { input_tokens: 9, output_tokens: 2 } } }], false));
  });
  return { fetch, sent };
}

describe('the xAI preset', () => {
  it('goes to the Responses API, with the cache key', async () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'xai')!;
    expect(preset).toMatchObject({ baseUrl: 'https://api.x.ai/v1', protocol: 'responses', defaultModel: 'grok-4.7' });
    const { fetch, sent } = server();
    await chat({ kind: 'openai-compatible', baseUrl: preset.baseUrl, protocol: preset.protocol, model: preset.defaultModel }, 'k', { ...req, cacheKey: 'c' }, { fetch });
    expect(sent[0]).toMatchObject({ url: 'https://api.x.ai/v1/responses', body: { model: 'grok-4.7', store: false, prompt_cache_key: 'c', include: ['reasoning.encrypted_content'] } });
  });

  it.each([['api.x.ai', true], ['https://api.grok.com/v1', true], ['https://us.api.grok.com/v1', true], ['https://API.x.ai./v1', true], ['https://api.x.ai.evil.example/v1', false], ['https://apixxai/v1', false], ['https://myapi.x.ai/v1', false], ['https://docs.grok.com/v1', false], ['', false]])('knows xAI at %j: %s', (url, is) => {
    expect(isXai(url)).toBe(is);
  });

  it('a connection saved on Chat Completions stays there, and moves for a web search', async () => {
    const saved = { ...xai, protocol: undefined };
    const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(openaiSse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }])));
    await chat(saved, 'k', { ...req, cacheKey: 'c' }, { fetch });
    expect(String(fetch.mock.calls[0]![0])).toBe('https://api.x.ai/v1/chat/completions');
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toMatchObject({ prompt_cache_key: 'c' });
    const other = server();
    await chat(saved, 'k', { ...req, tools: [{ type: 'web_search' }] }, { fetch: other.fetch });
    expect(other.sent.map((s) => s.url)).toEqual(['https://api.x.ai/v1/responses']);
  });
});

describe('a web search with blocked domains', () => {
  it('names them as xAI does, which ignores OpenAI\'s name for the list; and only for xAI', async () => {
    const tool: AIServerTool = { type: 'web_search', blockedDomains: ['spam.example'] };
    const { fetch, sent } = server();
    for (const baseUrl of ['https://api.x.ai/v1', 'https://api.grok.com/v1', 'https://api.openai.com/v1', 'https://x.example/v1']) await chat({ ...xai, baseUrl }, 'k', { ...req, tools: [tool] }, { fetch });
    expect(sent.map((s) => s.body['tools'][0].filters)).toEqual([{ excluded_domains: ['spam.example'] }, { excluded_domains: ['spam.example'] }, { blocked_domains: ['spam.example'] }, { blocked_domains: ['spam.example'] }]);
    const allowed = codexBody({ ...req, tools: [{ type: 'web_search', allowedDomains: ['a.example'] }] }, 'grok-4.7', { server: 'xai' });
    expect(allowed['tools']).toEqual([{ type: 'web_search', filters: { allowed_domains: ['a.example'] } }]);
  });
});

describe('reasoning on Grok', () => {
  it('off is the least each takes', () => {
    for (const [id, least] of [['grok-4.7', 'low'], ['grok-4.6-latest', 'low'], ['grok-4.5', 'low'], ['grok-build-latest', 'low'], ['grok-5', 'low'], ['grok-4.3', 'none'], ['grok-4.20-0309-reasoning', undefined], ['grok-4', undefined]] as const) {
      expect(lowestEffort(id), id).toBe(least);
      expect(lowestEffortElsewhere(`x-ai/${id}`), id).toBe(least);
    }
    expect(codexBody({ ...req, reasoning: 'off' }, 'grok-4.7')['reasoning']).toEqual({ effort: 'low' });
  });

  it('sends Grok 4.20 no level, which it refuses; its multi-agent variant takes one', () => {
    expect(codexBody({ ...req, reasoning: 'high' }, 'grok-4.20-0309-reasoning')['reasoning']).toEqual({ summary: 'auto' });
    expect(codexBody({ ...req, reasoning: 'off' }, 'grok-4.20-0309-reasoning')).not.toHaveProperty('reasoning');
    expect(codexBody({ ...req, reasoning: 'low' }, 'grok-4.20-multi-agent-0309')['reasoning']).toEqual({ effort: 'low', summary: 'auto' });
    expect(codexBody({ ...req, reasoning: 'high' }, 'grok-4.7')['reasoning']).toEqual({ effort: 'high', summary: 'auto' });
    const body = (model: string) => openaiBody({ ...req, reasoning: 'high' }, model, 'https://api.x.ai/v1');
    expect(body('grok-4.20')).not.toHaveProperty('reasoning_effort');
    expect(body('grok-4.7')).toMatchObject({ reasoning_effort: 'high' });
    expect(rejectedField(400, '{"code":"invalid-argument","error":"Model grok-x does not support parameter reasoningEffort."}')).toBe('reasoning_effort');
  });
});

describe('a conversation with xAI', () => {
  it('replays its own turn whole, and only its own: it refuses reasoning it did not encrypt', async () => {
    const { fetch, sent } = server();
    const first = await chat(xai, 'k', req, { fetch });
    expect(first).toMatchObject({ ok: true, stopReason: 'tool_use', providerState: { protocol: 'responses', server: 'xai', items: [reasoning, called] } });
    expect(readProviderState(first.providerState)).toEqual(first.providerState);
    const turn = (state: unknown): AIMessage[] => [{ role: 'assistant', content: 'Checking.', toolCalls: first.toolCalls, providerState: state }, { role: 'tool', toolCallId: 'call-1', name: 'get_price', content: '$1' }];
    await chat(xai, 'k', { ...req, messages: turn(first.providerState) }, { fetch });
    const result = { type: 'function_call_output', call_id: 'call-1', output: '$1' };
    expect(sent[1]!.body['input']).toEqual([reasoning, called, result]);
    const rebuilt = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Checking.' }] }, { type: 'function_call', call_id: 'call-1', name: 'get_price', arguments: '{}' }, result];
    for (const from of [undefined, 'meta'] as const) expect(codexInput(turn(providerState.responses([reasoning, called], from)), 'xai')).toEqual(rebuilt);
    expect(codexInput(turn(first.providerState))).toEqual(rebuilt);
    expect(codexInput(turn(first.providerState), 'meta')).not.toContainEqual(reasoning);
  });

  it('reports its refusals, a code and a bare message, in words', async () => {
    const fetch = async () => new Response('{"code":"invalid-argument","error":"Incorrect API key provided."}', { status: 400 });
    expect(await chat(xai, 'k', req, { fetch })).toMatchObject({ ok: false, error: 'HTTP 400: Incorrect API key provided.', failure: { status: 400, providerCode: 'invalid-argument', providerMessage: 'Incorrect API key provided.' } });
  });
});

describe('xAI models', () => {
  it('lists the ones chat() can run; the listing\'s window wins over the table', async () => {
    const data = [{ id: 'grok-4.7', context_length: 600_000, capabilities: { reasoning_effort: ['low'] } }, { id: 'grok-4.3' }, { id: 'grok-4.20-multi-agent-0309' }, { id: 'grok-imagine-image-2.0' }, { id: 'grok-imagine-video' }, { id: 'grok-voice-3.0' }];
    const models = await listModels(xai, 'k', { fetch: async () => new Response(JSON.stringify({ data })) });
    const all = { tools: true, images: true, pdf: true };
    expect(models).toEqual([
      { id: 'grok-4.20-multi-agent-0309', name: 'grok-4.20-multi-agent-0309', contextWindow: 1_000_000, capabilities: { tools: false, images: true } },
      { id: 'grok-4.3', name: 'grok-4.3', contextWindow: 1_000_000, capabilities: all },
      { id: 'grok-4.7', name: 'grok-4.7', contextWindow: 600_000, capabilities: all },
    ]);
    expect(knownModelInfoByName('x-ai/grok-4.7')).toEqual({ contextWindow: 500_000, capabilities: all });
    expect(knownModelInfo(xai, 'grok-9')).toEqual({});
  });
});
