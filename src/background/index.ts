import {
  defaultLabel,
  PROTOCOL_VERSION,
  type AIAnthropicLoginCompleteRequest,
  type AIAnthropicLoginStart,
  type AIAnthropicPasteTokenRequest,
  type AIChatMessageRequest,
  type AIChatRequest,
  type AIChatResult,
  type AIChatgptPoll,
  type AICompleteRequest,
  type AIConfigView,
  type AIDeleteConnectionRequest,
  type AIListModelsRequest,
  type AIOllamaLoginStart,
  type AIOllamaPoll,
  type AIOpencodeLoginStart,
  type AIOpencodePoll,
  type AIResult,
  type AISaveConnectionRequest,
  type AISetActiveRequest,
  type AITraceSink,
  type AuthMode,
  type ConnectionView,
  type ModelInfo,
  type Protocol,
  type ProviderKind,
} from '../types.js';
import { configureCryptoDb, type EncBlob } from './crypto.js';
import { chromePlatform, type AiPlatform } from './platform.js';
import { networkCause, runChat, TIMED_OUT } from '../core/chat.js';
import { Recorder, Refused } from '../core/trace.js';
import { listModels as coreListModels } from '../core/models.js';
import { protocolOf, type Connection } from '../core/connection.js';
import { HttpError, apiRoot, rateLimitFields, type ConnectionCredential } from '../core/http.js';
import {
  CONNECT_POLL_MS,
  CONNECT_TIMEOUT_MS,
  OLLAMA_BASE,
  connectUrl,
  disconnect as ollamaDisconnect,
  publicKeyLine,
  signRequest,
  whoami,
} from '../core/ollama-device.js';
import {
  OPENCODE_BASE,
  type OpencodeDeviceStart,
  opencodeAccount,
  opencodePollDelayMs,
  pollOpencode,
  refreshOpencodeTokens,
  startOpencodeLogin,
} from '../core/opencode-oauth.js';
import {
  exchangeCode,
  isSetupToken,
  refreshTokens,
  startLogin,
} from '../core/anthropic-oauth.js';
import {
  CODEX_MODELS,
  codexModels,
  exchangeDeviceCode,
  nextPollDelayMs,
  pollDevice,
  refreshOpenAiTokens,
  startDeviceLogin,
  type DeviceStart,
} from '../core/openai-oauth.js';

/**
 * All AI secret handling. Users save any number of connections; one is
 * active at a time. Keys are encrypted at rest (crypto.ts) and stored as
 * ciphertext in chrome.storage.local; UI surfaces only ever get a redacted
 * view. Provider calls run here so keys never enter page frames and CORS is
 * avoided (for hosts the worker has permission for).
 *
 * Wire it up in the service worker:
 *
 *   import { registerAiHandlers } from '@amenophis1er/byok/background';
 *   registerAiHandlers({ prefix: 'myext' });
 *
 * or compose with an existing onMessage listener via createAiMessageHandler.
 */

export interface AiHandlerOptions {
  /** Message-type prefix: handlers match `${prefix}:ai-<op>`. Default 'aiconnect'. */
  prefix?: string;
  /** chrome.storage.local key holding the connection config. Default 'aiConnections'. */
  storageKey?: string;
  /** IndexedDB database holding the non-extractable AES key. Default 'ai-connect-crypto'. */
  cryptoDbName?: string;
  /** chrome.storage.local boolean flag enabling request/response logging. Default 'aiConnectDebug'. */
  debugFlagKey?: string;
  /** Appended to "no/incomplete connection" errors — tell users where your settings live. */
  settingsHint?: string;
  /** Open the OAuth consent page in a new tab on login-start (needs nothing beyond tabs.create). Default true. */
  openConsentTab?: boolean;
  /** The client id the OpenCode Console sign-in sends: your extension's name, shown on its approval page. Default 'byok'. */
  opencodeClientId?: string;
  /** The `originator` header ChatGPT (Codex) requests carry, naming the client. Default `codex_cli_rs`, the Codex CLI's. */
  codexOriginator?: string;
  /**
   * Gets one record of each chat turn and completion when it ends, those that failed before the turn (no connection, a token
   * refresh refused) included: times, tokens, each request made, the kind of failure. No prompt, answer, tool name or key is in it.
   */
  onTrace?: AITraceSink;
}

interface Resolved {
  prefix: string;
  storageKey: string;
  cryptoDbName: string;
  debugFlagKey: string;
  settingsHint: string;
  openConsentTab: boolean;
  opencodeClientId: string;
  codexOriginator?: string;
  onTrace?: AITraceSink;
}

let opts: Resolved = resolve({});

/** Where the handlers keep things and show pages: Chrome's unless a host gave its own (useAiPlatform). */
let platform: AiPlatform = chromePlatform;

/**
 * Run the handlers somewhere that is not a Chrome extension's worker: give
 * what they need from the host (see AiPlatform), once, before the first
 * message. `createAiMessageHandler` and `chat` are then used as in a worker.
 * With no argument, Chrome's is put back.
 */
export function useAiPlatform(host: AiPlatform = chromePlatform): void {
  platform = host;
  configQueue = Promise.resolve();
}

const encryptString = (plain: string) => platform.secrets.encryptString(plain);
const decryptBlob = (blob: EncBlob | null | undefined) => platform.secrets.decryptBlob(blob);
const createSigningKey = (id: string) => platform.secrets.createSigningKey(id);
const getSigningKey = (id: string) => platform.secrets.getSigningKey(id);
const deleteSigningKey = (id: string) => platform.secrets.deleteSigningKey(id);

function resolve(o: AiHandlerOptions): Resolved {
  return {
    prefix: o.prefix ?? 'aiconnect',
    storageKey: o.storageKey ?? 'aiConnections',
    cryptoDbName: o.cryptoDbName ?? 'ai-connect-crypto',
    debugFlagKey: o.debugFlagKey ?? 'aiConnectDebug',
    settingsHint: o.settingsHint ?? 'Add one in the extension settings.',
    openConsentTab: o.openConsentTab ?? true,
    opencodeClientId: o.opencodeClientId ?? 'byok',
    ...(o.codexOriginator ? { codexOriginator: o.codexOriginator } : {}),
    ...(o.onTrace ? { onTrace: o.onTrace } : {}),
  };
}

interface StoredConnection {
  id: string;
  kind: ProviderKind;
  /** 'key' (default) | 'oauth' (Claude Pro/Max, refreshable) | 'setup-token'. */
  auth?: AuthMode;
  /** openai-compatible only: the protocol the server speaks; absent = chat-completions. */
  protocol?: Protocol;
  label: string;
  baseUrl: string;
  model: string;
  /** The secret: API key, or (oauth/setup-token) the access/setup token. */
  apiKeyEnc: EncBlob | null;
  /** oauth only: rotating refresh token + absolute expiry (epoch ms). */
  refreshTokenEnc?: EncBlob | null;
  expiresAt?: number;
  /** chatgpt only: account id from the JWT, sent as chatgpt-account-id. */
  accountId?: string;
  /** oauth only: who issued the token when it is not the provider itself. 'opencode' = the OpenCode Console
   *  (an openai-compatible connection whose token is refreshed there and that names its organization). */
  issuer?: 'opencode';
  /** opencode only: the organization the token was issued for, sent as x-opencode-org-id. */
  orgId?: string;
  /** device-key only: the Ollama account the device key is paired with. The
   *  key pair itself lives in IndexedDB under the connection id. */
  account?: string;
  /** Bumped by every settings save; absent means 0. */
  revision?: number;
}
interface StoredConfig {
  activeId: string | null;
  connections: StoredConnection[];
  /** Base URLs are API roots (`…/v1`). Absent: stored before 0.1.2, as origins `/v1` was appended to. */
  apiRoots?: true;
}

/** Abort a completion that runs too long (a hung endpoint / stuck model). */
const COMPLETE_TIMEOUT_MS = 60_000;

/**
 * Debug tracing. Flip on by running in the SW console:
 *   chrome.storage.local.set({ <debugFlagKey>: true })
 * Then every completion logs the full request (URL, body — keys are in
 * headers, never the body) and the raw response to the service-worker
 * console. Off by default so message content isn't logged in normal use.
 */
async function debugOn(): Promise<boolean> {
  return (await platform.local.get(opts.debugFlagKey)) === true;
}
function dlog(label: string, data: unknown): void {
  console.log(`%c[ai-connect] ${label}`, 'color:#00a884;font-weight:bold', data);
}

/** Strip reasoning/thinking the model may emit despite instructions. */
function stripThinking(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
    .trim();
}

function empty(): StoredConfig {
  return { activeId: null, connections: [], apiRoots: true };
}

/**
 * A base URL saved before 0.1.2 as the API root: those had `/v1` stripped and
 * every request added it back.
 */
function legacyApiRoot(baseUrl: string): string {
  let base = baseUrl.trim();
  if (!base) return 'https://api.openai.com/v1';
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  return `${base.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1`;
}

/**
 * Load config, migrating older shapes into the connections list:
 *  - v3: { activeId, connections: [...] }              (current)
 *  - v2: { provider, creds: { <kind>: {baseUrl, model, apiKeyEnc|apiKey} } }
 *  - v1: { provider, apiKey, baseUrl, model }          (flat plaintext)
 * Any plaintext key found is encrypted on the way in.
 */
async function load(): Promise<StoredConfig> {
  const kept = (await platform.local.get(opts.storageKey)) as Record<string, unknown> | undefined;
  if (!kept) return empty();
  // a copy: what follows changes it before it is saved, and a host's store may hand out its own object
  const raw = structuredClone(kept);

  // v3 — already migrated. Base URLs become API roots in memory; the next save persists them.
  if (Array.isArray(raw.connections)) {
    const connections = raw.connections as StoredConnection[];
    return {
      activeId: (raw.activeId as string | null) ?? null,
      connections: raw.apiRoots
        ? connections
        : connections.map((c) => (c.kind === 'openai-compatible' ? { ...c, baseUrl: legacyApiRoot(c.baseUrl) } : c)),
      apiRoots: true,
    };
  }

  const cfg = empty();
  const add = async (kind: ProviderKind, c: Record<string, unknown>, active: boolean) => {
    const hasContent = c.apiKey || c.apiKeyEnc || c.model;
    if (!hasContent) return;
    const apiKeyEnc =
      typeof c.apiKey === 'string' && c.apiKey
        ? await encryptString(c.apiKey) // v1/v2 plaintext
        : ((c.apiKeyEnc as EncBlob | undefined) ?? null);
    const baseUrl = kind === 'openai-compatible' ? legacyApiRoot((c.baseUrl as string) ?? '') : '';
    const conn: StoredConnection = {
      id: crypto.randomUUID(),
      kind,
      label: defaultLabel(kind, baseUrl),
      baseUrl,
      model: (c.model as string) ?? '',
      apiKeyEnc,
    };
    cfg.connections.push(conn);
    if (active) cfg.activeId = conn.id;
  };

  const activeKind = raw.provider as string | undefined;
  if (raw.creds && typeof raw.creds === 'object') {
    const src = raw.creds as Record<string, Record<string, unknown>>;
    for (const kind of ['anthropic', 'openai-compatible'] as ProviderKind[]) {
      const entry = src[kind];
      if (entry) await add(kind, entry, activeKind === kind);
    }
  } else if (typeof raw.apiKey === 'string') {
    if (activeKind === 'anthropic' || activeKind === 'openai-compatible') {
      await add(activeKind, raw as Record<string, unknown>, true);
    }
  }

  await save(cfg);
  return cfg;
}

async function save(cfg: StoredConfig): Promise<void> {
  await platform.local.set(opts.storageKey, cfg);
}

/**
 * The one writer for the connection record.
 *
 * Every connection lives in one storage record, and every change is a
 * read-modify-write of the whole record. Two of those interleaved lose one:
 * refreshing connection A while the settings UI edits B can drop B's edit, and
 * two refreshes can restore a used single-use refresh token. So every
 * read-modify-write — saves, deletes, token refresh, sign-in completion —
 * runs through this queue, one at a time. `fn` must not call withConfig.
 */
let configQueue: Promise<unknown> = Promise.resolve();
function withConfig<T>(fn: (cfg: StoredConfig) => Promise<T>): Promise<T> {
  const run = configQueue.then(async () => fn(await load()));
  configQueue = run.catch(() => undefined);
  return run;
}

async function toView(c: StoredConnection): Promise<ConnectionView> {
  if (c.auth === 'device-key') {
    return {
      id: c.id,
      kind: c.kind,
      auth: c.auth,
      protocol: protocolOf(c),
      label: c.label,
      baseUrl: c.baseUrl,
      model: c.model,
      hasKey: true,
      keyHint: c.account ?? '',
      revision: c.revision ?? 0,
    };
  }
  // A secret that cannot be opened (the key that sealed it is gone) is shown as none: the connection is still
  // listed, to be given its key again or removed, and the others with it.
  const key = await decryptBlob(c.apiKeyEnc).catch(() => '');
  return {
    id: c.id,
    kind: c.kind,
    auth: c.auth ?? 'key',
    protocol: protocolOf(c),
    label: c.label,
    baseUrl: c.baseUrl,
    model: c.model,
    hasKey: key.length > 0,
    // A sign-in shows who signed in when it knows; a key its last characters.
    keyHint: c.account ?? (key ? `····${key.slice(-4)}` : ''),
    revision: c.revision ?? 0,
  };
}

async function getView(): Promise<AIConfigView> {
  const cfg = await load();
  return {
    activeId: cfg.activeId,
    connections: await Promise.all(cfg.connections.map(toView)),
  };
}

async function setActive(req: AISetActiveRequest): Promise<AIResult<null>> {
  return withConfig(async (cfg) => {
    cfg.activeId = req.id && cfg.connections.some((c) => c.id === req.id) ? req.id : null;
    await save(cfg);
    return { ok: true };
  });
}

async function saveConnection(req: AISaveConnectionRequest): Promise<AIResult<{ id: string }>> {
  let baseUrl = '';
  if (req.kind === 'openai-compatible') {
    try {
      baseUrl = apiRoot(req.baseUrl);
    } catch (error) {
      return { ok: false, error: errMessage(error) };
    }
  }
  return withConfig(async (cfg) => {
    let conn = req.id ? cfg.connections.find((c) => c.id === req.id) : undefined;
    // A kept credential stays with the server it was given for: sent elsewhere only when typed again (or cleared).
    if (conn && req.apiKeyMode !== 'set' && req.apiKeyMode !== 'clear' && holdsCredential(conn) && !sameDestination(conn, req.kind, baseUrl)) {
      return { ok: false, error: ELSEWHERE };
    }
    if (!conn) {
      conn = {
        id: crypto.randomUUID(),
        kind: req.kind,
        label: '',
        baseUrl: '',
        model: '',
        apiKeyEnc: null,
      };
      cfg.connections.push(conn);
    }
    conn.kind = req.kind;
    conn.label = req.label || defaultLabel(req.kind, req.baseUrl);
    conn.baseUrl = baseUrl;
    if (req.kind === 'openai-compatible' && req.protocol && req.protocol !== 'chat-completions') conn.protocol = req.protocol;
    else delete conn.protocol;
    // Chrome's on-device model has no model list or key.
    conn.model = req.kind === 'chrome-builtin' ? 'gemini-nano' : req.model;
    if (req.apiKeyMode === 'set') conn.apiKeyEnc = await encryptString(req.apiKey ?? '');
    else if (req.apiKeyMode === 'clear') conn.apiKeyEnc = null;
    conn.revision = (conn.revision ?? 0) + 1;
    if (req.makeActive) cfg.activeId = conn.id;
    await save(cfg);
    return { ok: true, data: { id: conn.id } };
  });
}

const ELSEWHERE = 'This connection\'s key was saved for another server. Enter the key again to use it with this one.';

/** A connection holds something a server would accept: a key or token, or a device key. */
function holdsCredential(c: StoredConnection): boolean {
  return c.auth === 'device-key' || !!c.apiKeyEnc?.ct;
}

/**
 * The same provider and server as a saved connection: its kind, and for a server with an address, that address's
 * origin (scheme, host and port; the path may change, as from /v1 to a gateway's route on the same host).
 */
function sameDestination(saved: StoredConnection, kind: ProviderKind, baseUrl: string): boolean {
  if (saved.kind !== kind) return false;
  if (!saved.baseUrl && !baseUrl) return true;
  try {
    return new URL(saved.baseUrl).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

/* ── Claude subscription sign-in ──────────────────────────────────── */

const PENDING_KEY = 'aiConnectAnthropicLogin';

/** Begin the Claude sign-in: mint PKCE, open the consent tab, stash the
 *  verifier/state in session storage (survives an SW restart while the user
 *  approves), and return the URL as a fallback link. */
async function anthropicLoginStart(): Promise<AIResult<AIAnthropicLoginStart>> {
  try {
    const { verifier, state, authorizeUrl } = await startLogin();
    await platform.session.set(PENDING_KEY, { verifier, state });
    if (opts.openConsentTab) void platform.openTab(authorizeUrl).catch(() => {});
    return { ok: true, data: { authorizeUrl } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** Finish the sign-in: exchange the pasted code, store tokens as a new
 *  connection, make it active. */
async function anthropicLoginComplete(
  req: AIAnthropicLoginCompleteRequest,
): Promise<AIResult<{ id: string }>> {
  try {
    const pending = (await platform.session.get(PENDING_KEY)) as
      | { verifier: string; state: string }
      | undefined;
    if (!pending) throw new Error('Sign-in expired — start again.');
    const tokens = await exchangeCode({
      pasted: req.pasted,
      expectedState: pending.state,
      verifier: pending.verifier,
    });
    await platform.session.remove(PENDING_KEY);
    const id = await createSubscriptionConnection({
      auth: 'oauth',
      label: req.label || 'Claude (Pro/Max)',
      token: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
    });
    return { ok: true, data: { id } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** Add a Claude subscription connection from a pasted setup-token (no refresh). */
async function anthropicPasteToken(
  req: AIAnthropicPasteTokenRequest,
): Promise<AIResult<{ id: string }>> {
  try {
    const token = req.token.trim();
    if (!isSetupToken(token)) throw new Error('That is not a setup-token (should start with sk-ant-oat).');
    const id = await createSubscriptionConnection({
      auth: 'setup-token',
      label: req.label || 'Claude (setup-token)',
      token,
    });
    return { ok: true, data: { id } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

async function createSubscriptionConnection(input: {
  auth: AuthMode;
  label: string;
  token: string;
  refreshToken?: string;
  expiresAt?: number;
}): Promise<string> {
  const conn: StoredConnection = {
    id: crypto.randomUUID(),
    kind: 'anthropic',
    auth: input.auth,
    label: input.label,
    baseUrl: '',
    model: '',
    apiKeyEnc: await encryptString(input.token),
    refreshTokenEnc: input.refreshToken ? await encryptString(input.refreshToken) : null,
    expiresAt: input.expiresAt,
  };
  await addConnection(conn);
  return conn.id;
}

/** Append a connection and make it active, through the one writer. */
function addConnection(conn: StoredConnection): Promise<void> {
  return withConfig(async (cfg) => {
    cfg.connections.push(conn);
    cfg.activeId = conn.id;
    await save(cfg);
  });
}

/* ── ChatGPT subscription (device flow) ───────────────────────────── */

const CHATGPT_PENDING = 'aiConnectChatgptDevice';

/** Start the device flow: get a user code, stash the session, tell the UI
 *  what to show. The user approves at the verify URL; the UI then polls. */
async function chatgptLoginStart(): Promise<AIResult<{ userCode: string; verifyUrl: string }>> {
  try {
    const start = await startDeviceLogin();
    await platform.session.set(CHATGPT_PENDING, { ...start, slowDowns: 0 });
    if (opts.openConsentTab) void platform.openTab(start.verifyUrl).catch(() => {});
    return { ok: true, data: { userCode: start.userCode, verifyUrl: start.verifyUrl } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** One poll step, driven by the UI so the worker can be killed between
 *  polls (MV3) without losing the session — it lives in session storage. */
async function chatgptLoginPoll(label: string): Promise<AIResult<AIChatgptPoll>> {
  try {
    const pending = (await platform.session.get(CHATGPT_PENDING)) as
      | (DeviceStart & { slowDowns: number })
      | undefined;
    if (!pending) throw new Error('Sign-in expired — start again.');
    if (Date.now() > pending.expiresAt) {
      await platform.session.remove(CHATGPT_PENDING);
      throw new Error('Sign-in timed out after 15 minutes — start again.');
    }
    const poll = await pollDevice(pending.deviceAuthId, pending.userCode);
    if (poll.status === 'pending') return { ok: true, data: { status: 'pending' } };
    if (poll.status === 'slow_down') {
      await platform.session.set(CHATGPT_PENDING, { ...pending, slowDowns: pending.slowDowns + 1 });
      return { ok: true, data: { status: 'pending' } };
    }
    if (poll.status === 'denied') {
      await platform.session.remove(CHATGPT_PENDING);
      throw new Error(poll.error);
    }
    const tokens = await exchangeDeviceCode({
      authorizationCode: poll.authorizationCode,
      codeVerifier: poll.codeVerifier,
    });
    await platform.session.remove(CHATGPT_PENDING);
    // The catalog's first model is the one the backend puts forward for this account.
    const catalog = await codexModels({ accessToken: tokens.accessToken, accountId: tokens.accountId, originator: opts.codexOriginator }).catch(() => []);
    const conn: StoredConnection = {
      id: crypto.randomUUID(),
      kind: 'chatgpt',
      auth: 'oauth',
      label: label || 'ChatGPT (subscription)',
      baseUrl: '',
      model: catalog[0]?.id ?? CODEX_MODELS[0] ?? '',
      apiKeyEnc: await encryptString(tokens.accessToken),
      refreshTokenEnc: tokens.refreshToken ? await encryptString(tokens.refreshToken) : null,
      expiresAt: tokens.expiresAt,
      accountId: tokens.accountId,
    };
    await addConnection(conn);
    return { ok: true, data: { status: 'created', id: conn.id } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** How long the UI should wait before the next poll. */
export function chatgptPollDelay(intervalSec: number, slowDowns: number): number {
  return nextPollDelayMs(intervalSec, slowDowns);
}

/* ── Ollama Cloud (connect device) ────────────────────────────────── */

const OLLAMA_PENDING = 'aiConnectOllamaConnect';

/** Start pairing: mint a device key under a fresh connection id, open
 *  ollama.com/connect for it, and remember the attempt in session storage
 *  (survives an SW restart while the user clicks Connect). */
async function ollamaLoginStart(deviceName: string): Promise<AIResult<AIOllamaLoginStart>> {
  try {
    const previous = (await platform.session.get(OLLAMA_PENDING)) as
      | { id: string }
      | undefined;
    if (previous) await deleteSigningKey(previous.id);
    const id = crypto.randomUUID();
    const pair = await createSigningKey(id);
    const url = connectUrl(deviceName.trim() || 'Chrome extension', await publicKeyLine(pair));
    await platform.session.set(OLLAMA_PENDING, { id, expiresAt: Date.now() + CONNECT_TIMEOUT_MS });
    if (opts.openConsentTab) void platform.openTab(url).catch(() => {});
    return { ok: true, data: { connectUrl: url, pollMs: CONNECT_POLL_MS } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** One poll, driven by the UI: is the pending key paired yet? */
async function ollamaLoginPoll(label: string): Promise<AIResult<AIOllamaPoll>> {
  try {
    const pending = (await platform.session.get(OLLAMA_PENDING)) as
      | { id: string; expiresAt: number }
      | undefined;
    if (!pending) throw new Error('Sign-in expired — start again.');
    const pair = await getSigningKey(pending.id);
    if (!pair || Date.now() > pending.expiresAt) {
      await platform.session.remove(OLLAMA_PENDING);
      await deleteSigningKey(pending.id);
      throw new Error('Sign-in timed out after 15 minutes — start again.');
    }
    const account = await whoami(pair);
    if (!account) return { ok: true, data: { status: 'pending' } };
    await platform.session.remove(OLLAMA_PENDING);
    await addConnection({
      id: pending.id,
      kind: 'openai-compatible',
      auth: 'device-key',
      label: label || (account.name ? `Ollama Cloud (${account.name})` : 'Ollama Cloud'),
      baseUrl: `${OLLAMA_BASE}/v1`,
      model: '',
      apiKeyEnc: null,
      account: account.name,
    });
    return { ok: true, data: { status: 'created', id: pending.id } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/* ── OpenCode Console (device flow) ───────────────────────────────── */

const OPENCODE_PENDING = 'aiConnectOpencodeDevice';

/** Start the device grant and stash it in session storage; the UI shows the code and polls. */
async function opencodeLoginStart(): Promise<AIResult<AIOpencodeLoginStart>> {
  try {
    const start = await startOpencodeLogin(opts.opencodeClientId);
    await platform.session.set(OPENCODE_PENDING, { ...start, slowDowns: 0 });
    if (opts.openConsentTab) void platform.openTab(start.verifyUrl).catch(() => {});
    return { ok: true, data: { userCode: start.userCode, verifyUrl: start.verifyUrl, pollMs: opencodePollDelayMs(start.intervalSec, 0) } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** One poll, driven by the UI so the worker may die between polls; the grant lives in session storage. */
async function opencodeLoginPoll(label: string): Promise<AIResult<AIOpencodePoll>> {
  try {
    const pending = (await platform.session.get(OPENCODE_PENDING)) as
      | (OpencodeDeviceStart & { slowDowns: number })
      | undefined;
    if (!pending) throw new Error('Sign-in expired — start again.');
    if (Date.now() > pending.expiresAt) {
      await platform.session.remove(OPENCODE_PENDING);
      throw new Error('The code expired — start the sign-in again.');
    }
    const poll = await pollOpencode(pending.deviceCode, opts.opencodeClientId);
    if (poll.status === 'pending') return { ok: true, data: { status: 'pending', pollMs: opencodePollDelayMs(pending.intervalSec, pending.slowDowns) } };
    if (poll.status === 'slow_down') {
      const slowDowns = pending.slowDowns + 1;
      await platform.session.set(OPENCODE_PENDING, { ...pending, slowDowns });
      return { ok: true, data: { status: 'pending', pollMs: opencodePollDelayMs(pending.intervalSec, slowDowns) } };
    }
    if (poll.status === 'denied') {
      await platform.session.remove(OPENCODE_PENDING);
      throw new Error(poll.error);
    }
    await platform.session.remove(OPENCODE_PENDING);
    const account = await opencodeAccount(poll.tokens);
    const conn: StoredConnection = {
      id: crypto.randomUUID(),
      kind: 'openai-compatible',
      auth: 'oauth',
      issuer: 'opencode',
      label: label || 'OpenCode',
      baseUrl: OPENCODE_BASE,
      model: '',
      apiKeyEnc: await encryptString(poll.tokens.accessToken),
      refreshTokenEnc: poll.tokens.refreshToken ? await encryptString(poll.tokens.refreshToken) : null,
      expiresAt: poll.tokens.expiresAt,
      ...(poll.tokens.orgId ? { orgId: poll.tokens.orgId } : {}),
      ...(account ? { account } : {}),
    };
    await addConnection(conn);
    return { ok: true, data: { status: 'created', id: conn.id } };
  } catch (error) {
    return { ok: false, error: errMessage(error) };
  }
}

/** Refresh an OAuth connection's token if it's near expiry, persisting the
 *  rotated pair through the one writer. Returns the usable access token. */
async function freshToken(connId: string): Promise<string> {
  return withConfig(async (cfg) => {
    const conn = cfg.connections.find((c) => c.id === connId);
    if (!conn) throw new Error('That AI connection no longer exists.');
    const access = await decryptBlob(conn.apiKeyEnc);
    if (conn.auth !== 'oauth') return access; // setup-token / key / device-key: no refresh
    const skewMs = 5 * 60_000;
    if (conn.expiresAt && Date.now() < conn.expiresAt - skewMs) return access;
    const refresh = await decryptBlob(conn.refreshTokenEnc);
    if (!refresh) return access; // can't refresh; try the current token
    const tokens =
      conn.issuer === 'opencode' ? await refreshOpencodeTokens(refresh, opts.opencodeClientId)
        : conn.kind === 'chatgpt' ? await refreshOpenAiTokens(refresh) : await refreshTokens(refresh);
    conn.apiKeyEnc = await encryptString(tokens.accessToken);
    conn.refreshTokenEnc = await encryptString(tokens.refreshToken);
    conn.expiresAt = tokens.expiresAt;
    const accountId = (tokens as { accountId?: string }).accountId;
    if (accountId) conn.accountId = accountId;
    await save(cfg); // persist rotated single-use token immediately
    return tokens.accessToken;
  });
}

async function deleteConnection(req: AIDeleteConnectionRequest): Promise<AIResult<null>> {
  const gone = (await load()).connections.find((c) => c.id === req.id);
  if (gone?.auth === 'device-key') {
    // Un-pair on ollama.com, then drop the key; a failed un-pair still drops it.
    const pair = await getSigningKey(gone.id);
    if (pair) await ollamaDisconnect(pair).catch(() => {});
    await deleteSigningKey(gone.id);
  }
  return withConfig(async (cfg) => {
    cfg.connections = cfg.connections.filter((c) => c.id !== req.id);
    if (cfg.activeId === req.id) cfg.activeId = null;
    await save(cfg);
    return { ok: true };
  });
}

async function listModels(req: AIListModelsRequest): Promise<AIResult<ModelInfo[]>> {
  try {
    const cfg = await load();
    const stored = req.id ? cfg.connections.find((c) => c.id === req.id) : undefined;
    if (req.kind === 'chrome-builtin') return { ok: true, data: await coreListModels({ kind: 'chrome-builtin', baseUrl: '' }, '') };
    // The Codex catalog, for the signed-in account; the curated list when it cannot be fetched.
    if (req.kind === 'chatgpt') {
      // (the saved sign-in only when it is a ChatGPT one: another connection's key has nothing to do at chatgpt.com)
      return { ok: true, data: stored?.kind === 'chatgpt' ? await codexModelsFor(stored) : fallbackCodexModels() };
    }
    // The form's kind and base URL, which may be edited, and the saved sign-in's auth. A key typed in
    // the form is tried as itself, a plain Bearer, not under the saved sign-in's issuer.
    const conn: Connection = {
      kind: req.kind, baseUrl: req.kind === 'openai-compatible' ? req.baseUrl : '',
      ...(stored ? { id: stored.id, auth: stored.auth, accountId: stored.accountId } : {}),
      ...(stored && !req.apiKey ? { issuer: stored.issuer, orgId: stored.orgId } : {}),
    };
    // The saved credential goes only where it was saved for: a form whose server was changed lists with a key typed in it.
    if (stored && !req.apiKey && !sameDestination(stored, req.kind, conn.baseUrl ? apiRoot(conn.baseUrl) : '')) return { ok: false, error: ELSEWHERE };
    const credential = req.apiKey || (stored ? await credentialFor(stored) : '');
    return { ok: true, data: await coreListModels(conn, credential) };
  } catch (error) {
    // A rate-limited listing says when to come back, as a chat turn does.
    if (error instanceof HttpError) return { ok: false, error: error.message, ...rateLimitFields(error) };
    return { ok: false, error: errMessage(error) };
  }
}


async function complete(req: AICompleteRequest): Promise<AIResult<string>> {
  const { onTrace } = opts;
  const turn: AIChatRequest = {
    system: req.system,
    messages: [{ role: 'user', content: req.prompt }],
    maxTokens: req.maxTokens ?? 1024,
    timeoutMs: COMPLETE_TIMEOUT_MS,
  };
  if (!onTrace) return runComplete(turn);
  const trace = new Recorder(turn);
  // What the trace tells when this ends before the turn does: storage that cannot be read, the on-device model.
  const ended: { result: AIChatResult } = { result: { ok: false, failure: { kind: 'request', streamed: false } } };
  const failed = ended.result;
  try {
    return await runComplete(turn, trace, ended);
  } catch (error) {
    ended.result = failed; // an answer that came and could not be handed over is a failure to the caller
    throw error;
  } finally {
    trace.emit(onTrace, ended.result);
  }
}

async function runComplete(turn: AIChatRequest, trace?: Recorder, ended?: { result: AIChatResult }): Promise<AIResult<string>> {
  const cfg = await load();
  const conn = cfg.connections.find((c) => c.id === cfg.activeId);
  // The on-device model runs in a page context (needs the page + user gesture); the worker should never be asked to do it.
  if (conn?.kind === 'chrome-builtin') {
    if (trace) { trace.connection(conn); trace.reason = 'unsupported'; }
    return { ok: false, error: 'The on-device model runs in the page, not the worker.' };
  }
  const result = await workerChat(turn, {}, trace);
  if (ended) ended.result = result;
  if (!result.ok) {
    return {
      ok: false,
      error: result.error === TIMED_OUT
        ? 'Timed out — the model took too long (a large local model can hang your machine; pick a smaller one).'
        : (result.error ?? 'The model gave no answer.'),
    };
  }
  const text = stripThinking(result.text ?? '');
  if (await debugOn()) dlog('result', { raw: result.text, afterStripThinking: text });
  return { ok: true, data: text };
}

/* ── chat with tools ─────────────────────────────────────────────── */

/**
 * One model turn with tools, called directly inside the worker (D4).
 *
 * Uses the pinned connection when `connectionId` is given; if that connection
 * is gone, or its `revision` moved since the run started, the call fails
 * rather than send the conversation somewhere the run did not start. The turn
 * itself is the core's `chat()`, with the connection's credential.
 */
export async function chat(req: AIChatRequest, options: { signal?: AbortSignal; /** Your own id for the call's trace (`AITrace.traceId`). */ traceId?: string } = {}): Promise<AIChatResult> {
  const { onTrace } = opts;
  if (!onTrace) return workerChat(req, options);
  const trace = new Recorder(req, options.traceId);
  const result = await workerChat(req, options, trace);
  trace.emit(onTrace, result);
  return result;
}

async function workerChat(req: AIChatRequest, options: { signal?: AbortSignal }, trace?: Recorder): Promise<AIChatResult> {
  if (options.signal?.aborted) return { ok: false, error: 'Stopped.', failure: { kind: 'stopped', streamed: false } };
  try {
    const cfg = await load();
    const id = req.connectionId ?? cfg.activeId;
    const conn = cfg.connections.find((c) => c.id === id);
    if (!conn) {
      throw new Refused(req.connectionId
        ? 'The AI connection this run started with no longer exists. Start a new run.'
        : `No AI connection selected. ${opts.settingsHint}`, 'no-connection');
    }
    trace?.connection(conn);
    if (req.connectionRevision !== undefined && (conn.revision ?? 0) !== req.connectionRevision) {
      throw new Refused('The AI connection was changed during this run. Start a new run to use the new settings.', 'connection-changed');
    }
    if (conn.kind === 'chrome-builtin') throw new Refused('The on-device model has no tool calling.', 'unsupported');
    // The limit covers the token refresh as well as the turn.
    const started = Date.now();
    // `timeoutMs: 0` leaves the turn unlimited; the refresh keeps the default limit.
    const limit = req.timeoutMs || CHAT_TIMEOUT_MS;
    const credential = await withTimeout(credentialFor(conn), limit);
    const debug = await debugOn();
    trace?.ready();
    return await runChat({ ...conn, originator: opts.codexOriginator }, credential, req, {
      signal: options.signal, timeoutMs: req.timeoutMs === 0 ? 0 : Math.max(1, limit - (Date.now() - started)),
      debug: debug ? dlog : undefined, settingsHint: opts.settingsHint,
    }, trace);
  } catch (error) {
    if (trace && error instanceof Refused) trace.reason = error.reason;
    // The worker's own failures, before the turn went out: as data too, with nothing streamed.
    if (options.signal?.aborted) return { ok: false, error: 'Stopped.', failure: { kind: 'stopped', streamed: false } };
    if (error === TIMEOUT) return { ok: false, error: TIMED_OUT, failure: { kind: 'timeout', timeout: 'total', streamed: false } };
    // The token refresh could not reach its server, or its server failed: nothing was acted on.
    if (error instanceof TypeError) return { ok: false, error: errMessage(error), retryable: true, failure: { kind: 'network', cause: networkCause(error), streamed: false } };
    const message = errMessage(error);
    const server = /\b(5\d\d|529)\b|overloaded|backend failed/i.test(message);
    return { ok: false, error: message, ...(server ? { retryable: true } : {}), failure: { kind: server ? 'http' : 'request', streamed: false } };
  }
}

/** Whole-request default for chat(), token refresh included; the stream itself keeps the worker's fetch alive. */
const CHAT_TIMEOUT_MS = 120_000;
const TIMEOUT = Symbol('timeout');
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(TIMEOUT), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** What a connection authenticates with: its (fresh) token, or for an Ollama device key a signer. */
async function credentialFor(conn: StoredConnection): Promise<ConnectionCredential> {
  if (conn.auth !== 'device-key') return freshToken(conn.id);
  const pair = await getSigningKey(conn.id);
  if (!pair) throw new Error('This Ollama device key is gone — remove the connection and sign in again.');
  return (method, url) => signRequest(pair, method, url);
}

function fallbackCodexModels(): ModelInfo[] {
  return CODEX_MODELS.map((id) => ({ id, name: id }));
}

/** The Codex catalog for a ChatGPT connection, or the curated list when the request fails (the picker never comes up empty). */
async function codexModelsFor(conn: StoredConnection): Promise<ModelInfo[]> {
  try {
    return await codexModels({ accessToken: await freshToken(conn.id), accountId: conn.accountId, originator: opts.codexOriginator });
  } catch (error) {
    console.warn('Codex model catalog unavailable, using the built-in list:', errMessage(error));
    return fallbackCodexModels();
  }
}

function errMessage(error: unknown): string {
  if (error instanceof TypeError)
    return 'Network error: the server could not be reached, or the extension has no host permission for it.';
  return error instanceof Error ? error.message : String(error);
}

/**
 * Build a message handler for composing with an existing onMessage listener.
 * Returns true if it handled the message (and will call sendResponse
 * asynchronously) — propagate that return so Chrome keeps the channel open.
 */
export function createAiMessageHandler(
  options: AiHandlerOptions = {},
): (message: { type?: string }, sendResponse: (r: unknown) => void) => boolean {
  opts = resolve(options);
  configureCryptoDb(opts.cryptoDbName);
  const p = opts.prefix;
  return (message, sendResponse) => {
    // Whatever a handler throws (storage that cannot be read, a secret that cannot be opened) is its answer: a
    // rejection nobody handles would leave the UI waiting, and ends a Node host.
    const answer = (work: Promise<unknown>): void => {
      void work.then(sendResponse, (error) => sendResponse({ ok: false, error: errMessage(error) }));
    };
    // A UI built against a newer protocol than this worker: refuse, and say how to fix it.
    const version = (message as { v?: unknown } | undefined)?.v;
    if (typeof message?.type === 'string' && message.type.startsWith(`${p}:ai-`) && typeof version === 'number' && version > PROTOCOL_VERSION) {
      sendResponse({ ok: false, error: `This page speaks a newer version of the AI messages (${version}) than the extension's background (${PROTOCOL_VERSION}). Reload the extension.` });
      return false;
    }
    switch (message?.type) {
      case `${p}:ai-get`:
        answer(getView());
        return true;
      case `${p}:ai-set-active`:
        answer(setActive(message as AISetActiveRequest));
        return true;
      case `${p}:ai-save-connection`:
        answer(saveConnection(message as AISaveConnectionRequest));
        return true;
      case `${p}:ai-delete-connection`:
        answer(deleteConnection(message as AIDeleteConnectionRequest));
        return true;
      case `${p}:ai-list-models`:
        answer(listModels(message as AIListModelsRequest));
        return true;
      case `${p}:ai-complete`:
        answer(complete(message as AICompleteRequest));
        return true;
      case `${p}:ai-chat`: {
        const { type: _type, traceId, ...request } = message as AIChatMessageRequest;
        answer(chat(request, { traceId }));
        return true;
      }
      case `${p}:ai-anthropic-login-start`:
        answer(anthropicLoginStart());
        return true;
      case `${p}:ai-anthropic-login-complete`:
        answer(anthropicLoginComplete(message as AIAnthropicLoginCompleteRequest));
        return true;
      case `${p}:ai-anthropic-paste-token`:
        answer(anthropicPasteToken(message as AIAnthropicPasteTokenRequest));
        return true;
      case `${p}:ai-chatgpt-login-start`:
        answer(chatgptLoginStart());
        return true;
      case `${p}:ai-chatgpt-login-poll`:
        answer(chatgptLoginPoll((message as { label?: string }).label ?? ''));
        return true;
      case `${p}:ai-ollama-login-start`:
        answer(ollamaLoginStart((message as { deviceName?: string }).deviceName ?? ''));
        return true;
      case `${p}:ai-ollama-login-poll`:
        answer(ollamaLoginPoll((message as { label?: string }).label ?? ''));
        return true;
      case `${p}:ai-opencode-login-start`:
        answer(opencodeLoginStart());
        return true;
      case `${p}:ai-opencode-login-poll`:
        answer(opencodeLoginPoll((message as { label?: string }).label ?? ''));
        return true;
      default:
        return false;
    }
  };
}

/** One-call wiring: adds its own chrome.runtime.onMessage listener. */
export function registerAiHandlers(options: AiHandlerOptions = {}): void {
  const handle = createAiMessageHandler(options);
  chrome.runtime.onMessage.addListener((message: { type?: string }, _sender, sendResponse) =>
    handle(message, sendResponse),
  );
}

export { chromePlatform, type AiPlatform } from './platform.js';
export type { EncBlob } from './crypto.js';
export { CODEX_MODELS, CODEX_CLIENT_VERSION } from '../core/openai-oauth.js';
export { OPENCODE_BASE } from '../core/opencode-oauth.js';
