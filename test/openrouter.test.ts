/** OpenRouter's Chat Completions, as its docs describe it and as it answered on 2026-12-26: `reasoning_details` kept and sent back, and reasoning turned off and on. */
import { describe, expect, it, vi } from 'vitest';
import { chat, type ChatRequest } from '../src/core/chat.js';
import { openaiBody } from '../src/core/chat-openai.js';
import type { Connection } from '../src/core/connection.js';
import { isOpenRouter } from '../src/core/http.js';
import { providerState, readProviderState } from '../src/core/index.js';
import type { AIMessage } from '../src/types.js';
import { openaiSse } from './helpers.js';

const BASE = 'https://openrouter.ai/api/v1';
const conn: Connection = { kind: 'openai-compatible', baseUrl: BASE, model: 'anthropic/claude-sonnet-5.6' };
const req: ChatRequest = { system: '', messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'get_price', description: 'd', inputSchema: { type: 'object', properties: {} } }] };
type Detail = Record<string, unknown>;
const thought = (text: string, index = 0): Detail => ({ type: 'reasoning.text', text, format: 'anthropic-claude-v1', index });
const signature = (value: string, index = 0): Detail => ({ type: 'reasoning.text', signature: value, format: 'anthropic-claude-v1', index });
const encrypted = (data: string, id: string, index = 0): Detail => ({ type: 'reasoning.encrypted', data, format: 'google-gemini-v1', id, index });
const reasons = (...details: unknown[]) => ({ choices: [{ delta: { reasoning_details: details } }] });
const calls = (index: number, id: string, args = '{}') => ({ choices: [{ delta: { tool_calls: [{ index, id, function: { name: 'get_price', arguments: args } }] } }] });
const text = (content: string) => ({ choices: [{ delta: { content } }] });
const end = (finish_reason: string) => ({ choices: [{ delta: {}, finish_reason }] });
const refused = (message: string, status = 400) => () => new Response(JSON.stringify({ error: { message, code: status } }), { status });
const MANDATORY = 'Reasoning is mandatory for this endpoint and cannot be disabled.';

/** A `fetch` giving each answer in turn, the last one again and again, and the bodies it got. */
function server(...answers: Array<Array<Record<string, unknown>> | (() => Response)>) {
  const sent: Array<Record<string, any>> = [];
  const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
    sent.push(JSON.parse(init!.body as string));
    const answer = answers[Math.min(sent.length, answers.length) - 1]!;
    return typeof answer === 'function' ? answer() : new Response(openaiSse(answer));
  });
  return { fetch, sent };
}
const answer = async (...chunks: Array<Record<string, unknown>>) => chat(conn, 'k', req, { fetch: server(chunks).fetch });
const detailsOf = (result: { providerState?: unknown }) => (result.providerState as { reasoningDetails?: Detail[] } | undefined)?.reasoningDetails;
const after = (state: unknown): AIMessage[] => [
  { role: 'user', content: 'hi' }, { role: 'assistant', toolCalls: [{ id: 'c1', name: 'get_price', args: {} }], providerState: state },
  { role: 'tool', toolCallId: 'c1', name: 'get_price', content: '$1' },
];
const kept = [{ ...thought('Look it up.'), signature: 'sig' }];

describe('the host', () => {
  it('is OpenRouter\'s own, whatever the path', () => {
    for (const url of [BASE, 'https://openrouter.ai/api', 'https://eu.openrouter.ai/api/v1']) expect(isOpenRouter(url), url).toBe(true);
    for (const url of ['https://notopenrouter.ai/v1', 'https://openrouter.ai.example/v1', 'https://x.example/openrouter.ai', '']) expect(isOpenRouter(url), url).toBe(false);
  });
});

describe('the reasoning of a turn', () => {
  it('is put back together, signature included, and sent back on that turn', async () => {
    const { fetch, sent } = server([reasons(thought('Look ')), reasons(thought('it up.')), reasons(signature('sig')), calls(0, 'c1'), end('tool_calls')], [text('$1'), end('stop')]);
    const first = await chat(conn, 'k', req, { fetch });
    expect(first.providerState).toEqual({ protocol: 'chat-completions', extraContent: {}, reasoningDetails: kept });
    await chat(conn, 'k', { ...req, messages: after(first.providerState) }, { fetch });
    expect(sent[1]!['messages'][1]).toMatchObject({ role: 'assistant', reasoning_details: kept, tool_calls: [{ id: 'c1' }] });
  });

  it('keeps apart what is not one text: another index, a new thought after a signature, encrypted blocks, two kinds under one index', async () => {
    const apart = await answer(reasons(thought('a'), signature('s1')), reasons(thought('b')), reasons(thought('c', 1)), calls(0, 'c1'), end('tool_calls'));
    expect(detailsOf(apart)).toEqual([{ ...thought('a'), signature: 's1' }, thought('b'), thought('c', 1)]);
    const gemini = [thought('a'), encrypted('XX', 'c1'), encrypted('YY', 'c2')];
    expect(detailsOf(await answer(reasons(gemini[0]), reasons(gemini[1]), reasons(gemini[2]), calls(0, 'c1'), calls(1, 'c2'), end('tool_calls')))).toEqual(gemini);
    const summary = (s: string) => ({ type: 'reasoning.summary', summary: s, format: 'openai-responses-v1', index: 0 });
    expect(detailsOf(await answer(reasons(summary('a')), reasons(summary('b')), text('ok'), end('stop')))).toEqual([summary('ab')]);
    const mixed = [thought('a'), summary('b')];
    expect(detailsOf(await answer(reasons(mixed[0]), reasons(mixed[1]), text('ok'), end('stop')))).toEqual(mixed);
    const named = (id: string | null, s: string) => ({ type: 'reasoning.summary', id, summary: s });
    expect(detailsOf(await answer(reasons(named('r1', 'a')), reasons(named(null, 'b')), reasons(named('r2', 'c')), text('ok'), end('stop')))).toEqual([named('r1', 'ab'), named('r2', 'c')]);
  });

  it('skips what is not a detail', async () => {
    const result = await answer(reasons(null, 'x', [1]), { choices: [{ delta: { reasoning_details: 'x' } }] }, text('ok'), end('stop'));
    expect(result).toMatchObject({ ok: true, text: 'ok' });
    expect(result.providerState).toBeUndefined();
  });

  it('of a cut-off turn: without what was signed for the call held back, and none when nothing came of it', async () => {
    const cut = await answer(reasons(encrypted('XX', 'c1'), encrypted('YY', 'c2', 1)), calls(0, 'c1'), calls(1, 'c2', '{"a'), end('length'));
    expect(cut.toolCalls?.map((c) => c.id)).toEqual(['c1']);
    expect(detailsOf(cut)).toEqual([encrypted('XX', 'c1')]);
    expect((await answer(reasons(thought('Hm')), end('length'))).providerState).toBeUndefined();
  });

  it('goes to OpenRouter alone, and is kept from OpenRouter alone', async () => {
    const state = providerState.chatCompletions({}, undefined, kept);
    const body = (base: string) => openaiBody({ ...req, messages: after(state) }, 'm', base)['messages'] as Array<Record<string, unknown>>;
    expect(body(BASE)[1]).toHaveProperty('reasoning_details', kept);
    for (const base of ['https://api.openai.com/v1', 'https://api.deepseek.com/v1', 'https://x.example/v1']) expect(body(base)[1], base).not.toHaveProperty('reasoning_details');
    const { fetch } = server([reasons(thought('a')), text('ok'), end('stop')]);
    expect((await chat({ ...conn, baseUrl: 'https://x.example/v1' }, 'k', req, { fetch })).providerState).toBeUndefined();
  });

  it('is read back from the state, and a malformed list ignored', () => {
    const state = providerState.chatCompletions({ c1: 1 }, undefined, kept);
    expect(readProviderState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect((openaiBody({ ...req, messages: after({ extraContent: {}, reasoningDetails: kept }) }, 'm', BASE)['messages'] as object[])[1]).not.toHaveProperty('reasoning_details');
    for (const bad of [[], [null], ['x'], 'x', {}]) {
      const odd = { protocol: 'chat-completions', extraContent: {}, reasoningDetails: bad };
      expect(readProviderState(odd)).toEqual({ protocol: 'chat-completions', extraContent: {} });
      expect((openaiBody({ ...req, messages: after(odd) }, 'm', BASE)['messages'] as object[])[1]).not.toHaveProperty('reasoning_details');
    }
  });

  it('is left out, once, when the provider refuses it', async () => {
    const messages = after(providerState.chatCompletions({}, undefined, kept));
    const { fetch, sent } = server(refused('messages.1.content.0: Invalid `signature` in `thinking` block'), [text('ok'), end('stop')]);
    expect(await chat(conn, 'k', { ...req, messages }, { fetch })).toMatchObject({ ok: true, text: 'ok' });
    expect(sent.map((b) => 'reasoning_details' in b['messages'][1])).toEqual([true, false]);
    const still = server(refused('Invalid `signature` in `thinking` block'));
    expect((await chat(conn, 'k', { ...req, messages }, { fetch: still.fetch })).ok).toBe(false);
    expect(still.sent).toHaveLength(2);
    const item = server(refused("Item 'rs_1' of type 'reasoning' was provided without its required following item."), [text('ok'), end('stop')]);
    expect((await chat(conn, 'k', { ...req, messages }, { fetch: item.fetch })).ok).toBe(true);
    // Another complaint is not about it: the failure is reported, the reasoning not dropped.
    const other = server(refused('Provider returned error'));
    expect(await chat(conn, 'k', { ...req, messages }, { fetch: other.fetch })).toMatchObject({ ok: false, error: expect.stringContaining('Provider returned error') });
    expect(other.sent).toHaveLength(1);
    const forbidden = server(refused('Invalid signature', 403));
    expect((await chat(conn, 'k', { ...req, messages }, { fetch: forbidden.fetch })).ok).toBe(false);
    expect(forbidden.sent).toHaveLength(1);
    const nothingSent = server(refused('Invalid signature'));
    await chat(conn, 'k', req, { fetch: nothingSent.fetch });
    expect(nothingSent.sent).toHaveLength(1);
  });
});

describe('reasoning off and on', () => {
  it('off: none, then the least there is where the model cannot do without', async () => {
    const { fetch, sent } = server(refused(MANDATORY), [text('ok'), end('stop')]);
    expect(await chat(conn, 'k', { ...req, reasoning: 'off' }, { fetch })).toMatchObject({ ok: true, text: 'ok' });
    expect(sent.map((b) => b['reasoning_effort'])).toEqual(['none', 'minimal']);
    const still = server(refused(MANDATORY));
    expect((await chat(conn, 'k', { ...req, reasoning: 'off' }, { fetch: still.fetch })).ok).toBe(false);
    expect(still.sent).toHaveLength(2);
    // Not after another complaint, nor when `none` was not what was sent.
    const other = server(refused('Provider returned error'));
    expect((await chat(conn, 'k', { ...req, reasoning: 'off' }, { fetch: other.fetch })).ok).toBe(false);
    expect(other.sent.map((b) => b['reasoning_effort'])).toEqual(['none']);
    const down = server(refused(MANDATORY, 500));
    expect((await chat(conn, 'k', { ...req, reasoning: 'off' }, { fetch: down.fetch })).ok).toBe(false);
    expect(down.sent).toHaveLength(1);
    const least = server(refused(MANDATORY));
    expect((await chat({ ...conn, model: 'openai/gpt-5' }, 'k', { ...req, reasoning: 'off' }, { fetch: least.fetch })).ok).toBe(false);
    expect(least.sent.map((b) => b['reasoning_effort'])).toEqual(['minimal']);
  });

  it('on: OpenRouter\'s own switch, there only', () => {
    expect(openaiBody({ ...req, reasoning: 'on' }, 'mistralai/mistral-medium-3-5', BASE)).toMatchObject({ reasoning: { enabled: true } });
    expect(openaiBody({ ...req, reasoning: 'on' }, 'm', 'https://x.example/v1')).not.toHaveProperty('reasoning');
    for (const reasoning of [undefined, 'off', 'high'] as const) expect(openaiBody({ ...req, reasoning }, 'm', BASE)).not.toHaveProperty('reasoning');
  });
});
