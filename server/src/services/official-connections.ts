import { getProvider } from '../providers/index.js';
import { proxyFetch } from '../lib/proxy.js';
import type { KeyValidationResult } from '../providers/base.js';

export type OfficialProvider = 'gemini' | 'deepseek' | 'openai' | 'groq' | 'nvidia' | 'openrouter';
type MetadataProvider = Exclude<OfficialProvider, 'gemini' | 'deepseek'>;
export const OFFICIAL_PROVIDERS = [
  { id: 'gemini', name: 'Gemini Developer API', auth: 'api-key', inferenceAdapter: 'google',
    setupUrl: 'https://aistudio.google.com/apikey', docsUrl: 'https://ai.google.dev/gemini-api/docs/api-key',
    accountProbe: 'models', consumerLoginSupported: false },
  { id: 'deepseek', name: 'DeepSeek API', auth: 'api-key', inferenceAdapter: 'custom',
    setupUrl: 'https://platform.deepseek.com/api_keys', docsUrl: 'https://api-docs.deepseek.com/',
    accountProbe: 'balance', consumerLoginSupported: false },
  { id: 'openai', name: 'OpenAI API', auth: 'api-key', inferenceAdapter: 'custom',
    setupUrl: 'https://platform.openai.com/api-keys', docsUrl: 'https://developers.openai.com/api/reference/resources/models/methods/list',
    accountProbe: 'models', consumerLoginSupported: false },
  { id: 'groq', name: 'Groq', auth: 'api-key', inferenceAdapter: 'groq',
    setupUrl: 'https://console.groq.com/keys', docsUrl: 'https://console.groq.com/docs/models',
    accountProbe: 'models', consumerLoginSupported: false },
  { id: 'nvidia', name: 'NVIDIA NIM', auth: 'api-key', inferenceAdapter: 'nvidia',
    setupUrl: 'https://build.nvidia.com/', docsUrl: 'https://docs.nvidia.com/nim/large-language-models/latest/api-reference.html',
    accountProbe: 'models', consumerLoginSupported: false },
  { id: 'openrouter', name: 'OpenRouter', auth: 'api-key', inferenceAdapter: 'openrouter',
    setupUrl: 'https://openrouter.ai/keys', docsUrl: 'https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key',
    accountProbe: 'key-info', consumerLoginSupported: false },
] as const;

const metadataEndpoints: Record<MetadataProvider, { url: string; platform: string }> = {
  openai: { url: 'https://api.openai.com/v1/models', platform: 'custom' },
  groq: { url: 'https://api.groq.com/openai/v1/models', platform: 'groq' },
  nvidia: { url: 'https://integrate.api.nvidia.com/v1/models', platform: 'nvidia' },
  openrouter: { url: 'https://openrouter.ai/api/v1/key', platform: 'openrouter' },
};

export function officialProviderForKey(platform: string, baseUrl: string | null): OfficialProvider | undefined {
  if (platform === 'google') return 'gemini';
  if (platform === 'groq' || platform === 'nvidia' || platform === 'openrouter') {
    // Built-in adapters have fixed provider destinations. A stored custom
    // override must never be relabeled as an official account.
    const expected = metadataEndpoints[platform].url.replace(/\/(models|key)$/, '');
    return !baseUrl || baseUrl === expected || baseUrl === expected + '/' ? platform : undefined;
  }
  if (platform === 'custom' && baseUrl && ['https://api.openai.com/v1', 'https://api.openai.com/v1/'].includes(baseUrl)) return 'openai';
  // Never identify a lookalike host, userinfo, query, arbitrary path or relay
  // as a direct official account. Only existing exact custom API origins.
  if (platform === 'custom' && baseUrl && [
    'https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/',
  ].includes(baseUrl)) return 'deepseek';
  return undefined;
}

type ProbeStatus = 'credential_accepted' | 'credential_rejected' | 'balance_available' | 'insufficient_balance'
  | 'throttled' | 'permission_unverified' | 'inconclusive' | 'unavailable';
interface Balance { currency: 'CNY' | 'USD'; total: string; granted: string; toppedUp: string }
export interface FreeModelDailyRequests { limit: number; used: number; remaining: number; observedFrom: string }
export interface OfficialProbe {
  provider: OfficialProvider;
  status: ProbeStatus;
  checkedAt: string;
  // A models/balance check never establishes actual inference permission,
  // a free plan, or consent to spend. Do not promote routes based on it.
  inferencePermission: 'unverified';
  freeEligibility: 'unknown';
  balances?: Balance[];
  upstreamStatus?: number;
  visibleModelCount?: number;
  keyLimitUsd?: number | null;
  keyRemainingUsd?: number | null;
  freeModelDailyRequests?: FreeModelDailyRequests;
}

interface ProbeDependencies {
  validateGemini(secret: string): Promise<KeyValidationResult>;
  fetchBalance(secret: string, signal: AbortSignal): Promise<Response>;
  fetchMetadata?(provider: MetadataProvider, secret: string, signal: AbortSignal): Promise<Response>;
}
const defaults: ProbeDependencies = {
  async validateGemini(secret) {
    const provider = getProvider('google');
    if (!provider) throw new Error('Gemini provider is not available');
    return provider.validateKey(secret);
  },
  fetchMetadata(provider, secret, signal) {
    const { url, platform } = metadataEndpoints[provider];
    return proxyFetch(url, { method: 'GET', headers: { Authorization: 'Bearer ' + secret, Accept: 'application/json' },
      redirect: 'manual', signal }, platform, 'unknown', 10_000);
  },
  fetchBalance(secret, signal) {
    return proxyFetch('https://api.deepseek.com/user/balance', {
      method: 'GET', headers: { Authorization: 'Bearer ' + secret, Accept: 'application/json' },
      redirect: 'manual', signal,
    }, 'custom', 'unknown', 10_000);
  },
};

const amount = (v: unknown): v is string =>
  typeof v === 'string' && /^-?\d{1,18}(?:\.\d{1,12})?$/.test(v);

function balanceRows(value: unknown): Balance[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const rows: Balance[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined;
    const { currency, total_balance, granted_balance, topped_up_balance } = item as Record<string, unknown>;
    if ((currency !== 'CNY' && currency !== 'USD') || !amount(total_balance) || !amount(granted_balance) || !amount(topped_up_balance)) return undefined;
    rows.push({ currency, total: total_balance, granted: granted_balance, toppedUp: topped_up_balance });
  }
  return rows;
}

async function boundedJson(response: Response, maxBytes = 64 * 1024): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body');
  const pieces: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) throw new Error('Account metadata response too large');
      pieces.push(part.value);
    }
    return JSON.parse(Buffer.concat(pieces).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

// The documented counter is account quota evidence, not proof of inference
// permission, spending authorization, or membership of other credentials.
export function parseFreeModelDailyRequests(value: unknown, startedAt: number, finishedAt: number): FreeModelDailyRequests | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!count(row.limit) || !count(row.used) || !count(row.remaining)) return undefined;
  if (row.remaining !== Math.max(0, row.limit - row.used)) return undefined;
  const start = new Date(startedAt);
  const end = new Date(finishedAt);
  if (!Number.isFinite(startedAt) || !Number.isFinite(finishedAt) || finishedAt < startedAt
    || start.toISOString().slice(0, 10) !== end.toISOString().slice(0, 10)) return undefined;
  // The request began before the provider measured this value. Using the
  // start as the local reconciliation boundary is intentionally conservative.
  return { limit: row.limit, used: row.used, remaining: row.remaining, observedFrom: start.toISOString() };
}

export async function probeOfficialConnection(provider: OfficialProvider, secret: string, signal?: AbortSignal,
  dependencies: ProbeDependencies = defaults): Promise<OfficialProbe> {
  const result = (status: ProbeStatus, extra: Partial<Pick<OfficialProbe, 'balances' | 'upstreamStatus' | 'visibleModelCount' | 'keyLimitUsd' | 'keyRemainingUsd' | 'freeModelDailyRequests'>> = {}): OfficialProbe => ({
    provider, status, checkedAt: new Date().toISOString(), inferencePermission: 'unverified', freeEligibility: 'unknown', ...extra,
  });
  try {
    if (signal?.aborted) return result('inconclusive');
    if (provider === 'gemini') {
      // Reuse the native adapter's existing 401/invalid-key vs ambiguous
      // 403/region/service-disabled classification. Never return raw errors.
      const validation = await dependencies.validateGemini(secret);
      return result(validation === true ? 'credential_accepted' : 'credential_rejected');
    }
    const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    const startedAt = Date.now();
    const response = provider === 'deepseek' ? await dependencies.fetchBalance(secret, deadline)
      : await (dependencies.fetchMetadata ? dependencies.fetchMetadata(provider, secret, deadline) : Promise.reject(new Error('Metadata transport unavailable')));
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      return result(status === 401 ? 'credential_rejected' : status === 402 ? 'insufficient_balance'
        : status === 429 ? 'throttled' : status === 403 ? 'permission_unverified'
        : status >= 500 ? 'unavailable' : 'inconclusive', { upstreamStatus: status });
    }
    if (provider !== 'deepseek') {
      const body = await boundedJson(response, 2 * 1024 * 1024) as { data?: unknown } | null;
      if (provider === 'openrouter') {
        const data = body?.data;
        if (!data || typeof data !== 'object' || Array.isArray(data)) return result('inconclusive', { upstreamStatus: response.status });
        const row = data as Record<string, unknown>;
        // A key budget is not account credit or evidence of free inference.
        // Ignore labels, hashes and all arbitrary strings from the upstream.
        const money = (v: unknown): number | null | undefined => v === null ? null : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
        const keyLimitUsd = money(row.limit);
        const keyRemainingUsd = money(row.limit_remaining);
        if (keyLimitUsd === undefined || keyRemainingUsd === undefined) return result('inconclusive', { upstreamStatus: response.status });
        const freeModelDailyRequests = parseFreeModelDailyRequests(row.free_model_daily_requests, startedAt, Date.now());
        return result('credential_accepted', { upstreamStatus: response.status, keyLimitUsd, keyRemainingUsd, freeModelDailyRequests });
      }
      if (!Array.isArray(body?.data) || !body.data.every(row => row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string' && (row as { id: string }).id.length > 0)) {
        return result('inconclusive', { upstreamStatus: response.status });
      }
      // Catalog size is not proof of inference permission; return only count.
      return result('credential_accepted', { upstreamStatus: response.status, visibleModelCount: body.data.length });
    }
    const body = await boundedJson(response) as { is_available?: unknown; balance_infos?: unknown } | null;
    const balances = balanceRows(body?.balance_infos);
    if (typeof body?.is_available !== 'boolean' || !balances) return result('inconclusive', { upstreamStatus: response.status });
    return result(body.is_available ? 'balance_available' : 'insufficient_balance', { balances, upstreamStatus: response.status });
  } catch {
    // Do not echo provider response/error payloads: they may contain a key.
    return result('inconclusive');
  }
}


// Catalog pricing is advisory evidence, never an authorization or a routing
// decision. In particular a public catalog is not an account's actual quota.
export interface CatalogPriceRow {
  id: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  advertisedTools: boolean;
  pricing: 'advertised_zero' | 'advertised_nonzero' | 'unknown';
}
export interface CatalogPricePreview {
  provider: 'openrouter';
  checkedAt: string;
  source: 'https://openrouter.ai/api/v1/models';
  models: CatalogPriceRow[];
  truncated: boolean;
  inferencePermission: 'unverified';
  freeEligibility: 'unknown';
}
const catalogUrl = 'https://openrouter.ai/api/v1/models' as const;
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const positiveInt = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
function priceClass(value: unknown): CatalogPriceRow['pricing'] {
  const row = asRecord(value);
  if (!row) return 'unknown';
  // Parse decimal text without IEEE-754 underflow turning a positive amount
  // into zero. Missing per-request cost and unrecognized types fail closed.
  const vals = Object.values(row);
  const decimal = (v: unknown): v is string => typeof v === 'string' && /^\d{1,20}(?:\.\d{1,40})?$/.test(v);
  const zero = (v: string) => /^0+(?:\.0+)?$/.test(v);
  if (vals.some(v => decimal(v) && !zero(v))) return 'advertised_nonzero';
  if (!['prompt', 'completion', 'request'].every(k => decimal(row[k])) || !vals.every(decimal)) return 'unknown';
  return vals.every(zero) ? 'advertised_zero' : 'unknown';
}

export function parseOpenRouterPriceCatalog(payload: unknown): Pick<CatalogPricePreview, 'models' | 'truncated'> {
  const rows = asRecord(payload)?.data;
  if (!Array.isArray(rows)) throw new Error('Catalog is not a model list');
  const models = new Map<string, CatalogPriceRow>();
  // Ambiguous duplicate IDs must never inherit the most favorable price.
  for (const value of rows.slice(0, 1000)) {
    const row = asRecord(value);
    const id = row?.id;
    if (!row || typeof id !== 'string' || id.length > 200 || !/^[a-zA-Z0-9_.:-]+\/[a-zA-Z0-9_.:-]+$/.test(id)) continue;
    const next: CatalogPriceRow = {
      id, contextWindow: positiveInt(row.context_length),
      maxOutputTokens: positiveInt(asRecord(row.top_provider)?.max_completion_tokens),
      advertisedTools: Array.isArray(row.supported_parameters) && row.supported_parameters.includes('tools'),
      pricing: priceClass(row.pricing),
    };
    if (models.has(id)) models.set(id, { id, advertisedTools: false, pricing: 'unknown' });
    else models.set(id, next);
  }
  return { models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)), truncated: rows.length >= 1000 };
}

export async function previewOpenRouterCatalog(secret: string, signal?: AbortSignal,
  request: (secret: string, signal: AbortSignal) => Promise<Response> = (key, abort) =>
    proxyFetch(catalogUrl + '?limit=1000', { method: 'GET', redirect: 'manual',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' }, signal: abort }, 'openrouter', 'unknown', 10_000),
): Promise<CatalogPricePreview> {
  const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  deadline.throwIfAborted();
  const response = await request(secret, deadline);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Catalog request failed');
  }
  const parsed = parseOpenRouterPriceCatalog(await boundedJson(response, 4 * 1024 * 1024));
  // A malicious or broken upstream must not echo the credential as a model ID.
  parsed.models = parsed.models.filter(row => !secret || !row.id.includes(secret));
  deadline.throwIfAborted();
  return { provider: 'openrouter', source: catalogUrl, checkedAt: new Date().toISOString(),
    ...parsed, inferencePermission: 'unverified', freeEligibility: 'unknown' };
}


// Account-scoped visibility is distinct from price, entitlement and runtime
// capability. These providers expose model inventories but not reliable
// account-specific cost evidence in their model-list response.
type VisibleCatalogProvider = Exclude<OfficialProvider, 'openrouter'>;
const visibleCatalogEndpoints: Record<VisibleCatalogProvider, { url: string; platform: string }> = {
  openai: metadataEndpoints.openai,
  groq: metadataEndpoints.groq,
  nvidia: metadataEndpoints.nvidia,
  deepseek: { url: 'https://api.deepseek.com/models', platform: 'custom' },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/models', platform: 'google' },
};

export interface VisibleCatalogPreview {
  provider: VisibleCatalogProvider;
  checkedAt: string;
  source: string;
  models: CatalogPriceRow[];
  truncated: boolean;
  inferencePermission: 'unverified';
  freeEligibility: 'unknown';
}

export function parseVisibleCatalog(provider: VisibleCatalogProvider, payload: unknown): Pick<VisibleCatalogPreview, 'models' | 'truncated'> {
  const envelope = asRecord(payload);
  const rows = provider === 'gemini' ? envelope?.models : envelope?.data;
  if (!Array.isArray(rows)) throw new Error('Catalog is not a model list');
  const models = new Map<string, CatalogPriceRow>();
  for (const value of rows.slice(0, 1000)) {
    const row = asRecord(value);
    const id = provider === 'gemini' ? row?.name : row?.id;
    if (!row || typeof id !== 'string' || id.length > 200 || !/^[a-zA-Z0-9_.:/-]+$/.test(id)) continue;
    if (provider === 'gemini' && !id.startsWith('models/')) continue;
    const next: CatalogPriceRow = {
      id,
      // Gemini documents separate input and output token limits. Its input
      // ceiling is not necessarily a combined context window.
      maxOutputTokens: provider === 'gemini' ? positiveInt(row.outputTokenLimit) : undefined,
      advertisedTools: false,
      pricing: 'unknown',
    };
    if (models.has(id)) models.set(id, { id, advertisedTools: false, pricing: 'unknown' });
    else models.set(id, next);
  }
  return { models: [...models.values()].sort((a, b) => a.id.localeCompare(b.id)),
    truncated: rows.length >= 1000 || envelope?.has_more === true || Boolean(envelope?.nextPageToken) };
}

export async function previewOfficialCatalog(provider: OfficialProvider, secret: string, signal?: AbortSignal,
  request: (provider: VisibleCatalogProvider, secret: string, signal: AbortSignal) => Promise<Response> = (id, key, abort) => {
    const { url, platform } = visibleCatalogEndpoints[id];
    return proxyFetch(url, { method: 'GET', redirect: 'manual',
      headers: id === 'gemini' ? { 'x-goog-api-key': key, Accept: 'application/json' }
        : { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: abort }, platform, 'unknown', 10_000);
  },
): Promise<CatalogPricePreview | VisibleCatalogPreview> {
  if (provider === 'openrouter') return previewOpenRouterCatalog(secret, signal);
  const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
  deadline.throwIfAborted();
  const response = await request(provider, secret, deadline);
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Catalog request failed');
  }
  const parsed = parseVisibleCatalog(provider, await boundedJson(response, 4 * 1024 * 1024));
  parsed.models = parsed.models.filter(row => !secret || !row.id.includes(secret));
  deadline.throwIfAborted();
  return { provider, source: visibleCatalogEndpoints[provider].url, checkedAt: new Date().toISOString(),
    ...parsed, inferencePermission: 'unverified', freeEligibility: 'unknown' };
}
