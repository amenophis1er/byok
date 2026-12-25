/**
 * OpenAI "Connect with ChatGPT" device flow and Codex inference, for the
 * MV3 worker.
 *
 * The flow is non-standard in two ways that matter:
 *   - polling is keyed by `device_auth_id`, NOT the RFC-8628 device_code;
 *   - approval does NOT return tokens — it returns an authorization_code
 *     plus a SERVER-ISSUED code_verifier, exchanged at /oauth/token with the
 *     DEVICE redirect uri.
 *
 * The resulting token does NOT work against api.openai.com: inference goes
 * to the ChatGPT Codex backend, which speaks the OpenAI *Responses* API,
 * only streams, and rejects max_output_tokens. The client id is OpenAI's own
 * Codex CLI app id (there is no third-party client to register).
 *
 * Users must first enable: ChatGPT → Settings → Security & Login →
 * "Enable device code authorization for Codex" (off by default; the start
 * call 404s without it).
 */

import type { ModelInfo } from '../types.js';
import { fetchOf, httpFailure, type RequestOptions } from './http.js';
import { authFailure } from './auth-error.js';
import { code as codeOf } from './failure.js';

const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const JWT_CLAIM_PATH = 'https://api.openai.com/auth';
const CODEX_URL = 'https://chatgpt.com/backend-api/codex/responses';
/** The usercode response carries no expiry; this bounds the poll loop. */
export const DEVICE_TIMEOUT_MS = 15 * 60 * 1000;
/** Never poll faster than this, whatever the server suggests. */
const MIN_POLL_MS = 2000;

const CODEX_MODELS_URL = 'https://chatgpt.com/backend-api/codex/models';
/**
 * The `originator` header Codex requests carry when the host names none:
 * the Codex CLI's, since the backend serves that client. A host may send its
 * own name instead (`Connection.originator`, `codexModels`'s `originator`).
 */
export const CODEX_ORIGINATOR = 'codex_cli_rs';
/**
 * The Codex CLI version the catalog request claims. The backend hides models
 * from clients it deems too old, so bump this with releases (`npm view
 * @openai/codex version`).
 */
export const CODEX_CLIENT_VERSION = '0.180.0';

/** What the dropdown shows when the catalog cannot be fetched (no network, a revoked sign-in). */
export const CODEX_MODELS = [
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-luna',
];

/**
 * The models the Codex catalog lists for this client, in the backend's order
 * (`priority`, lowest first): id is the slug the Responses API takes, name the
 * display name, and what the entry says of the model — its `context_window`
 * and whether `input_modalities` names images. Entries the backend hides are
 * left out, as the Codex CLI does. Returns [] for a body that is not a catalog.
 */
export function codexCatalogModels(body: unknown): ModelInfo[] {
  const models = (body as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  const listed: Array<ModelInfo & { priority: number }> = [];
  for (const entry of models) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { slug, display_name: displayName, visibility, priority, context_window: window, input_modalities: modalities } = entry as Record<string, unknown>;
    if (typeof slug !== 'string' || slug.length === 0) continue;
    if (visibility !== undefined && visibility !== 'list') continue;
    const images = Array.isArray(modalities) && modalities.every((m) => typeof m === 'string') ? modalities.includes('image') : undefined;
    listed.push({
      id: slug,
      name: typeof displayName === 'string' && displayName.length > 0 ? displayName : slug,
      priority: typeof priority === 'number' ? priority : Number.MAX_SAFE_INTEGER,
      ...(typeof window === 'number' && Number.isFinite(window) && window > 0 ? { contextWindow: Math.floor(window) } : {}),
      ...(images !== undefined ? { capabilities: { images } } : {}),
    });
  }
  return listed.sort((a, b) => a.priority - b.priority).map(({ priority: _priority, ...model }) => model);
}

/**
 * GET the Codex model catalog for a signed-in account, as `originator`
 * (default `CODEX_ORIGINATOR`), claiming `clientVersion` (default
 * `CODEX_CLIENT_VERSION`; a host tracking the Codex CLI's releases passes
 * its own). Throws on a failed request or an empty catalog.
 */
export async function codexModels(input: { accessToken: string; accountId?: string; originator?: string; clientVersion?: string }, options: RequestOptions = {}): Promise<ModelInfo[]> {
  // A version as the Codex CLI numbers its releases (`0.170.0`, a pre-release suffix allowed); anything else is the built-in one.
  const version = input.clientVersion && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,20})?$/.test(input.clientVersion) ? input.clientVersion : CODEX_CLIENT_VERSION;
  const res = await fetchOf(options)(`${CODEX_MODELS_URL}?client_version=${encodeURIComponent(version)}`, {
    headers: {
      authorization: `Bearer ${input.accessToken}`,
      ...(input.accountId ? { 'chatgpt-account-id': input.accountId } : {}),
      originator: input.originator || CODEX_ORIGINATOR,
      accept: 'application/json',
    },
  });
  // ChatGPT's wording is never kept, here as on a turn.
  if (!res.ok) throw await httpFailure(res, `Codex model catalog failed (HTTP ${res.status})`, { providerMessage: false });
  const models = codexCatalogModels(await res.json().catch(() => null));
  if (models.length === 0) throw new Error('Codex model catalog listed no models');
  return models;
}

export interface OpenAiTokens {
  accessToken: string;
  refreshToken: string;
  /** Absolute expiry, epoch ms — from the JWT `exp`, else `expires_in`. */
  expiresAt: number;
  accountId?: string;
}

/* ── JWT helpers (payload only, never trusted for authorization) ───── */

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  try {
    const part = jwt.split('.')[1];
    if (!part) return null;
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(json) as unknown;
    return typeof payload === 'object' && payload !== null
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function accountIdFromJwt(jwt: string): string | undefined {
  const ns = decodeJwtPayload(jwt)?.[JWT_CLAIM_PATH] as Record<string, unknown> | undefined;
  const id = ns?.chatgpt_account_id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

function expiryFromJwt(jwt: string): number {
  const exp = decodeJwtPayload(jwt)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : 0;
}

function parseTokens(raw: unknown): OpenAiTokens {
  const r = (raw ?? {}) as Record<string, unknown>;
  const accessToken = typeof r.access_token === 'string' ? r.access_token : '';
  if (!accessToken) throw new Error('Token response missing access_token.');
  const refreshToken = typeof r.refresh_token === 'string' ? r.refresh_token : '';
  const idToken = typeof r.id_token === 'string' ? r.id_token : undefined;
  const expiresInSec = typeof r.expires_in === 'number' && r.expires_in > 0 ? r.expires_in : 900;
  return {
    accessToken,
    refreshToken,
    expiresAt: expiryFromJwt(accessToken) || Date.now() + expiresInSec * 1000,
    accountId: accountIdFromJwt(accessToken) ?? (idToken ? accountIdFromJwt(idToken) : undefined),
  };
}

/* ── device flow ──────────────────────────────────────────────────── */

export interface DeviceStart {
  /** Poll key — this flow uses device_auth_id, not device_code. */
  deviceAuthId: string;
  userCode: string;
  verifyUrl: string;
  intervalSec: number;
  expiresAt: number;
}

/** Start the device flow. Every call here takes the host's `fetch` in `options`, else the global one. */
export async function startDeviceLogin(options: RequestOptions = {}): Promise<DeviceStart> {
  const res = await fetchOf(options)(`${ISSUER}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: CLIENT_ID }),
  });
  if (!res.ok) {
    if (res.status === 404) {
      throw new Error(
        'Device-code login is not enabled on this ChatGPT account. Turn it on: ChatGPT → Settings → Security & Login → "Enable device code authorization for Codex", then try again.',
      );
    }
    throw authFailure('ChatGPT', 'Device login start', res.status, await res.text());
  }
  const j = (await res.json()) as Record<string, unknown>;
  const deviceAuthId = typeof j.device_auth_id === 'string' ? j.device_auth_id : '';
  const userCode = typeof j.user_code === 'string' ? j.user_code : '';
  if (!deviceAuthId || !userCode) throw new Error('Device login returned no code.');
  // `interval` may arrive as a string.
  const rawInterval = typeof j.interval === 'string' ? Number(j.interval.trim()) : j.interval;
  const intervalSec =
    typeof rawInterval === 'number' && Number.isFinite(rawInterval) && rawInterval > 0
      ? rawInterval
      : 5;
  return {
    deviceAuthId,
    userCode,
    verifyUrl: `${ISSUER}/codex/device`,
    intervalSec,
    expiresAt: Date.now() + DEVICE_TIMEOUT_MS,
  };
}

export type DevicePoll =
  | { status: 'pending' }
  | { status: 'slow_down' }
  | { status: 'authorized'; authorizationCode: string; codeVerifier: string }
  | { status: 'denied'; error: string };

/** One poll. 403/404 and `deviceauth_authorization_pending` mean keep going. */
export async function pollDevice(deviceAuthId: string, userCode: string, options: RequestOptions = {}): Promise<DevicePoll> {
  let res: Response;
  try {
    res = await fetchOf(options)(`${ISSUER}/api/accounts/deviceauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
    });
  } catch (error) {
    // The network, not the user: the approval may be under way. Keep polling — unless the caller's signal stopped it.
    if (options.signal?.aborted) throw error;
    return { status: 'pending' };
  }
  // The server, not the user: likewise.
  if (res.status >= 500) return { status: 'pending' };
  if (res.ok) {
    const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const authorizationCode = typeof j.authorization_code === 'string' ? j.authorization_code : '';
    const codeVerifier = typeof j.code_verifier === 'string' ? j.code_verifier : '';
    if (authorizationCode && codeVerifier) {
      return { status: 'authorized', authorizationCode, codeVerifier };
    }
    return { status: 'denied', error: 'Malformed device token response.' };
  }
  if (res.status === 403 || res.status === 404) return { status: 'pending' };
  // Polling too fast is not a denial: back off, as on `slow_down`.
  if (res.status === 429) return { status: 'slow_down' };
  const bodyText = await res.text().catch(() => '');
  let code: unknown;
  try {
    const err = (JSON.parse(bodyText) as { error?: string | { code?: string } }).error;
    code = typeof err === 'object' ? err?.code : err;
  } catch {
    /* non-JSON */
  }
  if (code === 'deviceauth_authorization_pending') return { status: 'pending' };
  if (code === 'slow_down') return { status: 'slow_down' };
  // The code, never the body: ChatGPT's wording is not echoed, and a code is a code-shaped token, not a sentence in that field.
  const named = codeOf(code).providerCode;
  return { status: 'denied', error: `Device auth failed (${res.status}${named ? `: ${named}` : ''}).` };
}

/** Exchange the approval for tokens. Form-encoded; DEVICE redirect uri. */
export async function exchangeDeviceCode(input: {
  authorizationCode: string;
  codeVerifier: string;
}, options: RequestOptions = {}): Promise<OpenAiTokens> {
  const res = await fetchOf(options)(`${ISSUER}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code: input.authorizationCode,
      code_verifier: input.codeVerifier,
      redirect_uri: `${ISSUER}/deviceauth/callback`,
    }).toString(),
  });
  if (!res.ok) throw authFailure('ChatGPT', 'Code exchange', res.status, await res.text());
  return parseTokens(await res.json());
}

/** Rotate a refresh token. SINGLE-USE — persist the pair immediately. A
 *  response omitting refresh_token keeps the old one. */
export async function refreshOpenAiTokens(refreshToken: string, options: RequestOptions = {}): Promise<OpenAiTokens> {
  const res = await fetchOf(options)(`${ISSUER}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: refreshToken,
    }).toString(),
  });
  // A refresh token that was revoked, rotated elsewhere or expired: only a new sign-in recovers (`reconnect`), not a retry.
  if (!res.ok) throw authFailure('ChatGPT', 'Token refresh', res.status, await res.text());
  const tokens = parseTokens(await res.json());
  if (!tokens.refreshToken) tokens.refreshToken = refreshToken;
  return tokens;
}

/** Poll interval floor + slow_down backoff, bounded by the 15-min window. */
export function nextPollDelayMs(intervalSec: number, slowDowns: number): number {
  return Math.max(intervalSec * 1000, MIN_POLL_MS) + slowDowns * 5000;
}

/* ── Codex inference (Responses API, streaming only) ──────────────── */

/**
 * One text completion through the ChatGPT Codex backend. The backend only
 * streams and rejects max_output_tokens, so we always stream and aggregate
 * the SSE `response.output_text.delta` events into a single string.
 */
export async function codexComplete(
  input: {
    accessToken: string;
    accountId?: string;
    model: string;
    system: string;
    prompt: string;
    originator?: string;
  },
  signal: AbortSignal,
  options: RequestOptions = {},
): Promise<string> {
  const res = await fetchOf(options)(CODEX_URL, {
    method: 'POST',
    signal,
    headers: {
      authorization: `Bearer ${input.accessToken}`,
      // Omitted entirely when unresolvable — an empty value is rejected.
      ...(input.accountId ? { 'chatgpt-account-id': input.accountId } : {}),
      originator: input.originator || CODEX_ORIGINATOR,
      'openai-beta': 'responses=experimental',
      'content-type': 'application/json',
      accept: 'text/event-stream',
    },
    body: JSON.stringify({
      model: input.model,
      store: false,
      stream: true,
      instructions: input.system || 'You are a helpful assistant.',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: input.prompt }] }],
      // max_output_tokens deliberately NOT sent: "Unsupported parameter".
    }),
  });
  if (!res.ok || !res.body) {
    throw authFailure('ChatGPT', 'Codex request', res.status, await res.text());
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const evt = JSON.parse(payload) as { type?: string; delta?: string };
        if (evt.type === 'response.output_text.delta' && typeof evt.delta === 'string') {
          text += evt.delta;
        }
      } catch {
        /* ignore non-JSON keepalives */
      }
    }
  }
  return text.trim();
}
