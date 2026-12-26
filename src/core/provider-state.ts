/**
 * `providerState`: what a provider needs sent back verbatim with an assistant
 * turn (Anthropic's content blocks with their thinking signatures, Gemini's
 * parts with their thought signatures, a Chat Completions call's
 * `extra_content`). Each is written tagged with the protocol that wrote it,
 * and read only under that protocol: a conversation that moved from Gemini
 * to Anthropic sends no Gemini parts as Anthropic blocks, it sends the
 * message's text and tool calls rebuilt, as a message without state would.
 *
 * State written before the tag (a bare array, a bare `{ extraContent }`) is
 * read when it looks like the protocol's own: Anthropic blocks all carry a
 * `type`, Gemini parts never do.
 */

import type { AIMessage } from '../types.js';

/** The protocol a `providerState` was written under. */
export type ProviderStateProtocol = 'anthropic' | 'gemini' | 'interactions' | 'chat-completions' | 'responses';

type Tagged = { protocol: ProviderStateProtocol } & Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isTagged = (value: unknown): value is Tagged => isObject(value) && typeof value['protocol'] === 'string';

/** Anthropic's blocks for an assistant turn: the state written under the Messages API, else nothing. */
export function anthropicState(state: unknown): Array<Record<string, unknown>> | undefined {
  if (isTagged(state)) return state.protocol === 'anthropic' && Array.isArray(state['blocks']) ? (state['blocks'] as Array<Record<string, unknown>>) : undefined;
  // The old shape: a bare array of blocks, each with a type.
  if (Array.isArray(state) && state.every((b) => isObject(b) && typeof b['type'] === 'string')) return state as Array<Record<string, unknown>>;
  return undefined;
}

/** Gemini's parts for a model turn: the state written under the Gemini API, else nothing. */
export function geminiState(state: unknown): Array<Record<string, unknown>> | undefined {
  if (isTagged(state)) return state.protocol === 'gemini' && Array.isArray(state['parts']) ? (state['parts'] as Array<Record<string, unknown>>) : undefined;
  // The old shape: a bare array of parts, none with a type (that is a block's mark).
  if (Array.isArray(state) && state.every((p) => isObject(p) && !('type' in p))) return state as Array<Record<string, unknown>>;
  return undefined;
}

/** The Interactions API's steps for a model turn: the state written under it, else nothing (a list with anything but typed steps included, so the turn is rebuilt). */
export function interactionsState(state: unknown): Array<Record<string, unknown>> | undefined {
  if (!isTagged(state) || state.protocol !== 'interactions' || !Array.isArray(state['steps'])) return undefined;
  return state['steps'].every((step) => isObject(step) && typeof step['type'] === 'string') ? (state['steps'] as Array<Record<string, unknown>>) : undefined;
}

/** A Chat Completions turn's `extra_content` by call id: the state written under that protocol, else nothing. */
export function chatCompletionsState(state: unknown): Record<string, unknown> {
  if (isTagged(state)) return state.protocol === 'chat-completions' && isObject(state['extraContent']) ? state['extraContent'] : {};
  // The old shape: a bare `{ extraContent }`.
  if (isObject(state) && isObject(state['extraContent'])) return state['extraContent'];
  return {};
}

/**
 * A server whose Responses items only it can read back: the encrypted
 * reasoning in them is its own, of no use to another and an error to some
 * (xAI refuses what it cannot decrypt), or in the clear and read by it alone
 * (DeepSeek). Named in the state for Meta, xAI and DeepSeek; absent for the
 * others.
 */
export type ResponsesServer = 'meta' | 'xai' | 'deepseek';
const SERVERS: readonly unknown[] = ['meta', 'xai', 'deepseek'] satisfies ResponsesServer[];

/**
 * The reasoning of a turn DeepSeek answered, in the clear, from either
 * protocol it was written under: DeepSeek refuses a conversation with tools
 * whose earlier turns come back without it. Undefined when the state has none, or an empty one.
 */
export function deepseekReasoning(state: unknown): string | undefined {
  if (!isTagged(state)) return undefined;
  if (state.protocol === 'chat-completions') return typeof state['reasoningContent'] === 'string' && state['reasoningContent'] ? state['reasoningContent'] : undefined;
  const items = responsesState(state, 'deepseek')?.filter((item) => isObject(item) && item['type'] === 'reasoning');
  const texts = items?.flatMap((item) => (Array.isArray(item['content']) ? item['content'] : [])).map((part: unknown) => (isObject(part) && typeof part['text'] === 'string' ? part['text'] : ''));
  return texts?.join('') || undefined;
}

/**
 * The `reasoning_details` of a turn OpenRouter answered, whole and in order:
 * the thinking with its signature, or encrypted, that the model behind it
 * reads back. Undefined when the state has none, or a list with anything but
 * objects in it.
 */
export function openrouterReasoning(state: unknown): Array<Record<string, unknown>> | undefined {
  if (!isTagged(state) || state.protocol !== 'chat-completions' || !Array.isArray(state['reasoningDetails'])) return undefined;
  const details = state['reasoningDetails'] as unknown[];
  return details.length > 0 && objects(details) ? details : undefined;
}

/** The Responses API's output items of a turn (reasoning with its encrypted content, messages, function calls), to send back as its input to `server`: the state written under that protocol by that server, else nothing (a server this version does not know included). */
export function responsesState(state: unknown, server?: ResponsesServer): Array<Record<string, unknown>> | undefined {
  if (isTagged(state)) return state.protocol === 'responses' && state['server'] === server && Array.isArray(state['items']) ? (state['items'] as Array<Record<string, unknown>>) : undefined;
  return undefined;
}

/**
 * A `providerState`, read: the protocol it was written under and what it
 * holds — Anthropic's content blocks, Gemini's parts, the Interactions API's
 * steps, a Chat Completions
 * turn's `extra_content` by call id, the Responses API's output items.
 */
export type ProviderState =
  | { protocol: 'anthropic'; blocks: Array<Record<string, unknown>> }
  | { protocol: 'gemini'; parts: Array<Record<string, unknown>> }
  | { protocol: 'interactions'; steps: Array<Record<string, unknown>> }
  | { protocol: 'chat-completions'; extraContent: Record<string, unknown>; /** The turn's reasoning, kept for DeepSeek alone, which asks for it back. */ reasoningContent?: string; /** OpenRouter's `reasoning_details` for the turn, sent back to it alone. */ reasoningDetails?: Array<Record<string, unknown>> }
  | { protocol: 'responses'; items: Array<Record<string, unknown>>; /** Set on what Meta, xAI or DeepSeek wrote: replayed to that one only, and nothing else is. */ server?: ResponsesServer };

/**
 * The constructors of a `providerState`, for a host that keeps its own
 * transcript blocks and builds the state itself: `providerState.anthropic(blocks)`
 * is what `chat()` returns on the Messages API, and what it replays. The
 * shapes are part of the API.
 */
export const tagged = {
  anthropic: (blocks: Array<Record<string, unknown>>): ProviderState => ({ protocol: 'anthropic', blocks }),
  gemini: (parts: Array<Record<string, unknown>>): ProviderState => ({ protocol: 'gemini', parts }),
  interactions: (steps: Array<Record<string, unknown>>): ProviderState => ({ protocol: 'interactions', steps }),
  /** `reasoningContent` for a turn DeepSeek answered, `reasoningDetails` for one OpenRouter did. */
  chatCompletions: (extraContent: Record<string, unknown>, reasoningContent?: string, reasoningDetails?: Array<Record<string, unknown>>): ProviderState => ({
    protocol: 'chat-completions', extraContent, ...(reasoningContent ? { reasoningContent } : {}), ...(reasoningDetails?.length ? { reasoningDetails } : {}),
  }),
  /** `server` for a turn Meta (`'meta'`), xAI (`'xai'`) or DeepSeek (`'deepseek'`) answered. */
  responses: (items: Array<Record<string, unknown>>, server?: ResponsesServer): ProviderState => ({ protocol: 'responses', items, ...(server ? { server } : {}) }),
};

/** Every element an object: what a list of blocks, parts or items must be for the reader to vouch for it. */
const objects = (list: unknown[] | undefined): list is Array<Record<string, unknown>> => list !== undefined && list.every(isObject);

/**
 * A `providerState` read back, whichever protocol wrote it (the shapes
 * written before the tag included); undefined for anything else, a list
 * with an element that is not an object included.
 */
export function readProviderState(state: unknown): ProviderState | undefined {
  const blocks = anthropicState(state);
  if (blocks) return objects(blocks) ? { protocol: 'anthropic', blocks } : undefined;
  const parts = geminiState(state);
  if (parts) return objects(parts) ? { protocol: 'gemini', parts } : undefined;
  const steps = interactionsState(state);
  if (steps) return tagged.interactions(steps);
  const server = isTagged(state) && SERVERS.includes(state['server']) ? (state['server'] as ResponsesServer) : undefined;
  const items = responsesState(state, server);
  if (items) return objects(items) ? tagged.responses(items, server) : undefined;
  if (isTagged(state) ? state.protocol === 'chat-completions' && isObject(state['extraContent']) : isObject(state) && isObject(state['extraContent'])) {
    return tagged.chatCompletions(chatCompletionsState(state), isTagged(state) ? deepseekReasoning(state) : undefined, openrouterReasoning(state));
  }
  return undefined;
}

/** An Anthropic state without its thinking blocks, for a retry after the API refused them; other state untouched. */
export function withoutThinking(state: unknown): unknown {
  const blocks = anthropicState(state);
  return blocks ? tagged.anthropic(blocks.filter((b) => b['type'] !== 'thinking' && b['type'] !== 'redacted_thinking')) : state;
}

/**
 * The messages without their `providerState`, for a host moving a
 * conversation to another connection: each assistant turn is then replayed
 * from its text and tool calls. The messages themselves are not edited.
 */
export function stripProviderState<T extends AIMessage>(messages: readonly T[]): T[] {
  return messages.map((message) => {
    if (message.role !== 'assistant' || !('providerState' in message)) return message;
    const { providerState: _state, ...rest } = message;
    return rest as T;
  });
}
