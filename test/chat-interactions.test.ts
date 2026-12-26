/** Google's Interactions API: the request's steps, and the turn rebuilt from step events. */
import { describe, expect, it, vi } from 'vitest';
import { interactionsBody, interactionsInput, interactionsResult, interactionsThinking } from '../src/core/chat-interactions.js';
import { chat, providerState, readProviderState, type ChatEvent, type Connection } from '../src/core/index.js';
import { readSse } from '../src/core/sse.js';
import { OPENAI_COMPATIBLE_PRESETS, type AIChatRequest, type AIMessage } from '../src/types.js';
import { streamOf } from './helpers.js';

const req: AIChatRequest = { system: 'Be brief.', messages: [{ role: 'user', content: 'Hi' }], tools: [{ name: 'look', description: 'Look.', inputSchema: { type: 'object' } }] };
type Ev = Record<string, unknown>;
const text = (events: Ev[]) => `${events.map((e) => `event: ${String(e['event_type'])}\ndata: ${JSON.stringify(e)}\n\n`).join('')}event: done\ndata: [DONE]\n\n`;
const start = (index: number, step: Ev): Ev => ({ event_type: 'step.start', index, step });
const delta = (index: number, d: Ev): Ev => ({ event_type: 'step.delta', index, delta: d });
const stop = (index: number): Ev => ({ event_type: 'step.stop', index });
const done = (status = 'completed', usage?: Ev): Ev => ({ event_type: 'interaction.completed', interaction: { id: '', status, model: 'gemini-3.8-flash', ...(usage ? { usage } : {}) } });
const parse = (events: Ev[], seen?: ChatEvent[]) => interactionsResult(readSse(streamOf(text(events), 11)), seen && ((e) => seen.push(e)));
const signed = (index: number): Ev[] => [start(index, { type: 'thought' }), delta(index, { type: 'thought_signature', signature: 'sig' }), stop(index)];
const call = (index: number, args: string): Ev[] => [start(index, { type: 'function_call', id: `c${index}`, name: 'look', arguments: {} }), delta(index, { type: 'arguments_delta', arguments: args })];

const answered = (state?: unknown): AIMessage[] => [
  { role: 'user', content: 'Hi' },
  { role: 'assistant', content: 'Looking.', toolCalls: [{ id: 'c1', name: 'look', args: { a: 1 } }], ...(state ? { providerState: state } : {}) },
  { role: 'tool', toolCallId: 'c1', name: 'look', content: [{ type: 'text', text: 'a mug' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }], isError: true },
];

describe('request', () => {
  it('stores nothing, and carries the system text, the tools and the cap', () => {
    expect(interactionsBody({ ...req, tools: [...req.tools!, { type: 'web_search' }], reasoning: 'high' }, 'models/gemini-3.8-flash')).toEqual({
      model: 'gemini-3.8-flash', store: false, stream: true, system_instruction: 'Be brief.',
      input: [{ type: 'user_input', content: [{ type: 'text', text: 'Hi' }] }],
      tools: [{ type: 'function', name: 'look', description: 'Look.', parameters: { type: 'object' } }, { type: 'google_search' }],
      generation_config: { max_output_tokens: 16000, thinking_level: 'high', thinking_summaries: 'auto' },
    });
    expect(interactionsBody({ ...req, tools: [], system: '' }, 'gemini-3.8-flash')).not.toHaveProperty('tools');
    // The image models refuse a cap.
    for (const model of ['gemini-nano-banana-3', 'gemini-3.1-flash-image']) expect(interactionsBody({ ...req, maxTokens: 9 }, model)['generation_config'], model).toEqual({});
  });

  it('maps the reasoning', () => {
    expect(interactionsThinking('on', 'gemini-helium')).toEqual({ thinking_summaries: 'auto' });
    expect(interactionsThinking('off', 'gemini-helium')).toEqual({ thinking_level: 'minimal' });
    expect(interactionsThinking('off', 'gemini-3.8-flash')).toEqual({ thinking_level: 'low' });
    expect(interactionsThinking('off', 'gemini-2.5-flash-lite')).toEqual({});
    expect(interactionsThinking('high', 'gemma-4-31b-it')).toEqual({});
    expect(interactionsThinking(undefined, 'gemini-helium')).toEqual({});
  });

  it('replays its own steps as they came, and answers a call with its result', () => {
    const steps = [{ type: 'thought', signature: 's' }, { type: 'function_call', id: 'c1', name: 'look', arguments: { a: 1 } }];
    expect(interactionsInput(answered(providerState.interactions(steps)), 'gemini-3.8-flash').slice(1)).toEqual([...steps, {
      type: 'function_result', call_id: 'c1', name: 'look', is_error: true, result: [{ type: 'text', text: 'a mug' }, { type: 'image', mime_type: 'image/png', data: 'AAAA' }],
    }]);
  });

  it('rebuilds a turn from elsewhere, with the placeholder signature where the model checks', () => {
    const output = { type: 'model_output', content: [{ type: 'text', text: 'Looking.' }] };
    const fn = { type: 'function_call', id: 'c1', name: 'look', arguments: { a: 1 } };
    const placeholder = { type: 'thought', signature: 'skip_thought_signature_validator' };
    for (const state of [undefined, providerState.gemini([{ text: 'x' }]), providerState.anthropic([{ type: 'text', text: 'x' }])]) {
      expect(interactionsInput(answered(state), 'gemini-helium').slice(1, -1)).toEqual([output, placeholder, fn]);
      expect(interactionsInput(answered(state), 'gemini-2.5-flash-lite').slice(1, -1)).toEqual([output, fn]);
    }
    // Its own steps from a model that signed nothing, sent to one that checks.
    expect(interactionsInput(answered(providerState.interactions([fn])), 'gemini-helium').slice(1, -1)).toEqual([placeholder, fn]);
    // A signed search before the call counts.
    const search = { type: 'google_search_call', id: 'g', signature: 'gs', arguments: { queries: ['q'] } };
    expect(interactionsInput(answered(providerState.interactions([search, fn])), 'gemini-helium').slice(1, -1)).toEqual([search, fn]);
    // A turn of text alone needs none.
    expect(interactionsInput([{ role: 'assistant', content: 'Looking.' }], 'gemini-helium')).toEqual([output]);
  });

  it('sends no empty text, which the API refuses: an empty result goes as an empty string', () => {
    const result = (content: string) => interactionsInput([{ role: 'tool', toolCallId: 'c1', name: 'look', content }])[0]!['result'];
    expect(result('')).toBe('');
    expect(result('x')).toEqual([{ type: 'text', text: 'x' }]);
    // In a state too: what is left is replayed, or the turn rebuilt when nothing is.
    const text = (t: string) => ({ type: 'text', text: t });
    const replay = (content: unknown[]) => interactionsInput([{ role: 'assistant', content: 'Hello', providerState: providerState.interactions([{ type: 'model_output', content } as Ev]) }]);
    expect(replay([text(''), text('Hey')])).toEqual([{ type: 'model_output', content: [text('Hey')] }]);
    const fn = { type: 'function_call', id: 'c1', name: 'look', arguments: {} };
    expect(interactionsInput(answered(providerState.interactions([{ type: 'thought', signature: 's', summary: [text(''), text('Hm')] }, fn]))).slice(1, 3)).toEqual([{ type: 'thought', signature: 's', summary: [text('Hm')] }, fn]);
    expect(replay([text('')])).toEqual([{ type: 'model_output', content: [text('Hello')] }]);
    expect(interactionsInput([{ role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: 'hi' }] }])).toEqual([{ type: 'user_input', content: [{ type: 'text', text: 'hi' }] }]);
  });

  it('reads its state back', () => {
    expect(readProviderState(providerState.interactions([{ type: 'thought' }]))).toEqual({ protocol: 'interactions', steps: [{ type: 'thought' }] });
    for (const steps of ['x', [7], [null], [{}]]) {
      expect(readProviderState({ protocol: 'interactions', steps })).toBeUndefined();
      // Not replayed either: the turn is rebuilt.
      expect(interactionsInput(answered({ protocol: 'interactions', steps })).map((s) => s['type'])).toEqual(['user_input', 'model_output', 'function_call', 'function_result']);
    }
  });
});

describe('stream', () => {
  it('rebuilds the thought, the text and the calls, and returns the steps to replay', async () => {
    const seen: ChatEvent[] = [];
    const result = await parse([
      { event_type: 'interaction.created', interaction: { id: '', status: 'in_progress' } },
      start(0, { type: 'thought', signature: '', summary: [{ type: 'text', text: 'Hm' }] }),
      delta(0, { type: 'thought_summary', content: { type: 'text', text: 'm.' } }), delta(0, { type: 'thought_signature', signature: 'sig' }), stop(0),
      start(1, { type: 'model_output', content: [{ type: 'text', text: 'Let ' }] }), delta(1, { type: 'text', text: 'me look.' }), delta(1, { type: 'new_delta' }), stop(1),
      ...call(2, '{"a"'), delta(2, { type: 'arguments_delta', arguments: ':1}' }), stop(2),
      { event_type: 'something.new', index: 2 },
      done('requires_action', { total_input_tokens: 100, total_cached_tokens: 40, total_output_tokens: 20, total_thought_tokens: 30 }),
    ], seen);
    expect(result).toEqual({
      ok: true, text: 'Let me look.', reasoning: 'Hmm.', toolCalls: [{ id: 'c2', name: 'look', args: { a: 1 } }], stopReason: 'tool_use', model: 'gemini-3.8-flash',
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 40, reasoningTokens: 30 },
      providerState: { protocol: 'interactions', steps: [
        { type: 'thought', signature: 'sig', summary: [{ type: 'text', text: 'Hm' }, { type: 'text', text: 'm.' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Let me look.' }] },
        { type: 'function_call', id: 'c2', name: 'look', arguments: { a: 1 } },
      ] },
    });
    expect(seen).toEqual([
      { type: 'reasoning', delta: 'Hm' }, { type: 'reasoning', delta: 'm.' }, { type: 'text', delta: 'Let ' }, { type: 'text', delta: 'me look.' },
      { type: 'tool_call_start', id: 'c2', name: 'look' }, { type: 'tool_call_delta', id: 'c2', argsDelta: '{"a"' }, { type: 'tool_call_delta', id: 'c2', argsDelta: ':1}' }, { type: 'tool_call_end', id: 'c2' },
    ]);
  });

  it('reports a web search, its citations and the searches billed, and keeps the search steps with their signatures', async () => {
    const seen: ChatEvent[] = [];
    const cited = { type: 'url_citation', url: 'https://uefa.example/a', title: 'uefa', start_index: 0, end_index: 5 };
    const result = await parse([
      start(0, { type: 'google_search_call', id: 'g', signature: '' }), delta(0, { type: 'google_search_call', signature: 'gs', arguments: { queries: ['euro 2024'] } }), stop(0),
      start(1, { type: 'google_search_result', call_id: 'g', signature: '' }), delta(1, { type: 'google_search_result', signature: 'gr', is_error: false }), stop(1),
      start(2, { type: 'model_output' }), delta(2, { type: 'text', text: 'Spain.' }), delta(2, { type: 'text_annotation_delta', annotations: [cited, cited] }), stop(2),
      done('completed', { total_input_tokens: 9, total_output_tokens: 3, grounding_tool_count: [{ type: 'google_search', count: 2 }] }),
    ], seen);
    expect(result).toMatchObject({
      stopReason: 'end', usage: { webSearchRequests: 2 },
      webSearch: { queries: ['euro 2024'], sources: [{ url: 'https://uefa.example/a', title: 'uefa' }], searches: [{ query: 'euro 2024', sources: [] }] },
    });
    expect((result.providerState as { steps: unknown[] }).steps.slice(0, 2)).toEqual([
      { type: 'google_search_call', id: 'g', signature: 'gs', arguments: { queries: ['euro 2024'] } }, { type: 'google_search_result', call_id: 'g', signature: 'gr', is_error: false },
    ]);
    expect(seen).toContainEqual({ type: 'search', query: 'euro 2024' });
  });

  it('names a call cut off by the limit, and keeps it out of the replay; a whole one is handed out', async () => {
    const seen: ChatEvent[] = [];
    const result = await parse([...signed(0), ...call(1, '{"a":1}'), stop(1), ...call(2, '{"b'), done('incomplete')], seen);
    expect(seen.filter((e) => e.type === 'tool_call_end').map((e) => (e as { id: string }).id)).toEqual(['c1', 'c2']);
    expect(result).toMatchObject({ ok: true, stopReason: 'length', toolCalls: [{ id: 'c1', args: { a: 1 } }], truncatedToolCall: { id: 'c2', name: 'look', raw: '{"b' } });
    expect((result.providerState as { steps: Ev[] }).steps.map((s) => s['type'])).toEqual(['thought', 'function_call']);
  });

  it('hands out arguments that do not parse as an error, and a call without deltas with what it opened with', async () => {
    expect(await parse([...call(0, '{oops'), stop(0), done('requires_action')])).toMatchObject({ toolCalls: [{ id: 'c0', argsError: { raw: '{oops' } }], stopReason: 'tool_use' });
    expect(await parse([start(0, { type: 'function_call', id: 'x', name: 'look', arguments: { a: 2 } }), stop(0), done('requires_action')])).toMatchObject({ toolCalls: [{ id: 'x', args: { a: 2 } }] });
  });

  it('does not run a call that never got its arguments, and closes it for the sink', async () => {
    const seen: ChatEvent[] = [];
    const result = await parse([start(0, { type: 'function_call', id: 'x', name: 'look', arguments: {} }), done('requires_action')], seen);
    expect(result.toolCalls).toEqual([{ id: 'x', name: 'look', argsError: { raw: '', message: expect.any(String) } }]);
    expect(seen.map((e) => e.type)).toEqual(['tool_call_start', 'tool_call_end']);
  });

  it('hands out a call that came whole without its closing event, told in full to the sink', async () => {
    const seen: ChatEvent[] = [];
    const result = await parse([start(0, { type: 'function_call', id: 'x', name: 'look', arguments: { a: 1 } }), done('requires_action')], seen);
    expect(result.toolCalls).toEqual([{ id: 'x', name: 'look', args: { a: 1 } }]);
    expect(seen.slice(1)).toEqual([{ type: 'tool_call_delta', id: 'x', argsDelta: '{"a":1}' }, { type: 'tool_call_end', id: 'x' }]);
  });

  it('keeps nothing the API would refuse back: an empty summary, a search stopped before its result', async () => {
    const empty = await parse([start(0, { type: 'thought', summary: [{ type: 'text', text: '' }] }), delta(0, { type: 'thought_summary', content: { type: 'text', text: '' } }), delta(0, { type: 'thought_signature', signature: 'sig' }), stop(0), done()]);
    expect(empty.providerState).toEqual({ protocol: 'interactions', steps: [{ type: 'thought', summary: [], signature: 'sig' }] });
    expect(await parse([start(0, { type: 'model_output', content: [{ type: 'text', text: '', annotations: [] }] }), stop(0), done()])).not.toHaveProperty('providerState');
    const stopped = await parse([start(0, { type: 'google_search_call', id: 'g', signature: '' }), { event_type: 'error', error: { code: 'safety', message: 'No.' } }]);
    expect(stopped).toMatchObject({ ok: true, stopReason: 'refusal' });
    expect(stopped).not.toHaveProperty('providerState');
    expect(interactionsInput(answered(providerState.interactions([]))).map((s) => s['type'])).toContain('function_call');
  });

  it('is done at [DONE]: a connection that drops after it changes nothing', async () => {
    async function* events() { yield { event: '', data: JSON.stringify(start(0, { type: 'model_output', content: [{ type: 'text', text: 'Hi.' }] })) }; yield { event: '', data: JSON.stringify(done()) }; yield { event: 'done', data: '[DONE]' }; throw new Error('dropped'); }
    expect(await interactionsResult(events())).toMatchObject({ ok: true, text: 'Hi.' });
  });

  it('tells a refusal, a blocked prompt, a passing fault, a used-up day and a cut stream apart', async () => {
    const error = (code: string): Ev => ({ event_type: 'error', error: { code, message: 'No.' } });
    expect(await parse([start(0, { type: 'model_output' }), delta(0, { type: 'text', text: 'Well' }), error('safety')])).toMatchObject({ ok: true, text: 'Well', stopReason: 'refusal' });
    expect(await parse([error('prohibited_content')])).toMatchObject({ ok: false, error: 'No.', retryable: false, failure: { providerCode: 'prohibited_content' } });
    expect(await parse([error('service_unavailable')])).toMatchObject({ ok: false, retryable: true });
    expect(await parse([error('rate_limit_exceeded')])).toMatchObject({ ok: false, retryable: true, quota: 'minute' });
    expect(await parse([error('quota_exceeded')])).toMatchObject({ ok: false, quota: 'day' });
    expect(await parse([error('malformed_function_call')])).not.toHaveProperty('retryable');
    expect(await parse([...signed(0)])).toMatchObject({ ok: false, failure: { endedEarly: true } });
    expect(await parse([done('failed')])).toMatchObject({ ok: false, failure: { providerCode: 'failed' } });
  });
});

describe('chat', () => {
  const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'gemini')!;
  const conn: Connection = { kind: 'openai-compatible', protocol: preset.protocol, baseUrl: preset.baseUrl, model: 'gemini-3.8-flash' };
  it('posts the preset to /v1beta/interactions with the key in its header', async () => {
    const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(text([start(0, { type: 'model_output' }), delta(0, { type: 'text', text: 'Hi.' }), done()])));
    expect(await chat(conn, 'k', req, { fetch })).toMatchObject({ ok: true, text: 'Hi.' });
    expect(String(fetch.mock.calls[0]![0])).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(new Headers(fetch.mock.calls[0]![1]!.headers).get('x-goog-api-key')).toBe('k');
  });

  it('keeps the bytes of an image the model made out of the debug log, named by a media type or not', async () => {
    const debug = vi.fn();
    const data = 'C'.repeat(60);
    const fetch = async () => new Response(text([start(0, { type: 'model_output' }), delta(0, { type: 'image', data }), stop(0), done()]));
    expect(JSON.stringify((await chat(conn, 'k', req, { fetch, debug })).providerState)).toContain(data);
    expect(JSON.stringify(debug.mock.calls)).not.toContain(data);
    // A tool's own words under the same names stay.
    await chat(conn, 'k', { ...req, messages: [{ role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'look', args: { type: 'document', data: 'plain words here' } }] }] }, { fetch, debug });
    expect(JSON.stringify(debug.mock.calls)).toContain('plain words here');
  });

  it('reads a refusal, a day quota used up as one that ends at midnight Pacific', async () => {
    const refuse = (status: number, code: string) => async () => new Response(JSON.stringify({ error: { code, message: 'No.' } }), { status });
    const day = await chat(conn, 'k', req, { fetch: refuse(429, 'quota_exceeded') });
    expect(day).toMatchObject({ ok: false, error: 'HTTP 429: No.', quota: 'day', resetAt: expect.any(Number), failure: { providerCode: 'quota_exceeded' } });
    expect(day).not.toHaveProperty('retryable');
    // Whatever the words: they name the day too, and the end of it stays.
    const worded = await chat(conn, 'k', req, { fetch: async () => new Response(JSON.stringify({ error: { code: 'quota_exceeded', message: 'You have exceeded your daily quota.' } }), { status: 429, headers: { 'retry-after': '5' } }) });
    expect(worded).toMatchObject({ quota: 'day', retryAfterMs: 5000, resetAt: day.resetAt });
    for (const code of ['rate_limit_exceeded', 'too_many_requests']) expect(await chat(conn, 'k', req, { fetch: refuse(429, code) }), code).toMatchObject({ ok: false, quota: 'minute', retryable: true });
    expect(await chat(conn, 'k', req, { fetch: refuse(400, 'invalid_request') })).toMatchObject({ ok: false, failure: { status: 400, providerCode: 'invalid_request' } });
  });
});
