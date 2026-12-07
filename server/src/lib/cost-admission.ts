import { AsyncLocalStorage } from 'node:async_hooks';
import { getDb } from '../db/index.js';
import { decrypt } from './crypto.js';
import { configuredCostPolicy, hasBillableConsent, isFreeOnly, isLocalOnly } from './local-only-policy.js';
import { OPENROUTER_FREE_DAILY_POOL, quotaAccountKeyIds } from './quota-account-groups.js';

type Db = ReturnType<typeof getDb>;
interface Credential { id: number; platform: string; base_url: string | null; encrypted_key: string; iv: string; auth_tag: string; enabled: number; status: string; activation_required: number }
interface PricePreview { provider: string; checkedAt: string; truncated: boolean; models: { id: string; pricing: string }[] }
interface PriceEvidence { revision: string; at: number; ids: ReadonlySet<string> }
const evidence = new WeakMap<Db, Map<number, PriceEvidence>>();
const maxAgeMs = 5 * 60_000;
const endpoint = 'https://openrouter.ai/api/v1/chat/completions';
const metadataUrls = new Set([
  'https://openrouter.ai/api/v1/key', 'https://openrouter.ai/api/v1/models?limit=1000',
  'https://api.openai.com/v1/models', 'https://api.deepseek.com/user/balance',
  'https://api.deepseek.com/models', 'https://api.deepseek.com/v1/models',
  'https://api.groq.com/openai/v1/models', 'https://integrate.api.nvidia.com/v1/models',
  'https://generativelanguage.googleapis.com/v1beta/models',
]);
const isFreeVariant = (id: string) => /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+:free$/.test(id);
const revision = (row: Pick<Credential, 'platform' | 'base_url' | 'encrypted_key' | 'iv' | 'auth_tag'>) =>
  JSON.stringify([row.platform, row.base_url, row.encrypted_key, row.iv, row.auth_tag]);
const currentTime = (at: number, now: number) => Number.isFinite(at) && at <= now && now - at <= maxAgeMs;

export function invalidateFreeCatalog(db: Db, id: number): void { evidence.get(db)?.delete(id); }

// Evidence only, never enables credentials or models. Incomplete catalogs
// cannot prove absence of a conflicting duplicate; retain no evidence.
export function rememberFreeCatalog(db: Db, row: Pick<Credential, 'id' | 'platform' | 'base_url' | 'encrypted_key' | 'iv' | 'auth_tag'>, preview: PricePreview): void {
  invalidateFreeCatalog(db, row.id);
  const at = Date.parse(preview.checkedAt);
  if (preview.provider !== 'openrouter' || row.platform !== 'openrouter' || preview.truncated || !currentTime(at, Date.now())) return;
  const ids = new Set<string>();
  const seen = new Set<string>();
  for (const model of preview.models) {
    if (seen.has(model.id)) { ids.delete(model.id); continue; }
    seen.add(model.id);
    if (model.pricing === 'advertised_zero' && isFreeVariant(model.id)) ids.add(model.id);
  }
  let map = evidence.get(db);
  if (!map) { map = new Map(); evidence.set(db, map); }
  map.set(row.id, { revision: revision(row), at, ids });
}

export function freeCloudModelCandidate(platform: string, id: string): boolean {
  return process.env.FREELLMAPI_STRICT_OPENROUTER_FREE === '1' && platform === 'openrouter' && isFreeVariant(id);
}

// Require an explicit operator declaration that this is an ordinary direct
// OpenRouter account with no BYOK, presets or paid account overrides. All
// registered OpenRouter credentials share a conservative quota partition;
// strict mode never multiplies an allowance by the number of keys.
export function freeCloudKeyAllowed(db: Db, row: Credential, modelId: string, now = Date.now()): boolean {
  if (!freeCloudModelCandidate(row.platform, modelId) || !row.enabled || row.activation_required
    || !['healthy', 'unknown'].includes(row.status)
    || (row.base_url !== null && row.base_url !== 'https://openrouter.ai/api/v1' && row.base_url !== 'https://openrouter.ai/api/v1/')) return false;
  const snapshot = evidence.get(db)?.get(row.id);
  if (!snapshot || snapshot.revision !== revision(row) || !currentTime(snapshot.at, now) || !snapshot.ids.has(modelId)) return false;
  if (!process.env.PROVIDER_QUOTA_ACCOUNT_GROUPS_OPENROUTER) return false;
  const group = quotaAccountKeyIds('openrouter', row.id);
  if (!group) return false;
  const all = db.prepare("SELECT id FROM api_keys WHERE platform = 'openrouter'").all() as { id: number }[];
  if (!all.every(k => group.includes(k.id))) return false;
  const quota = db.prepare(`
    SELECT remaining_value AS remaining, observed_at AS observedAt, reset_at AS resetAt
    FROM provider_quota_state WHERE platform = 'openrouter' AND key_id = ?
      AND quota_pool_key = ? AND metric = 'requests' AND source = 'quota_api'
  `).get(row.id, OPENROUTER_FREE_DAILY_POOL) as { remaining: number | null; observedAt: string; resetAt: string | null } | undefined;
  if (!quota || quota.remaining === null || !Number.isSafeInteger(quota.remaining) || quota.remaining <= 0) return false;
  const normalize = (s: string) => { const iso = s.replace(' ', 'T'); return Date.parse(iso.endsWith('Z') ? iso : iso + 'Z'); };
  const at = normalize(quota.observedAt);
  const reset = Date.parse(quota.resetAt ?? '');
  return currentTime(at, now) && Number.isFinite(reset) && reset > now;
}

interface RoutePermit { platform: string; modelId: string; keyId: number; used: boolean }
const permits = new AsyncLocalStorage<RoutePermit>();
export function withCostRoute<T>(route: { platform: string; modelId: string; keyId: number }, run: () => T): T {
  return isFreeOnly() ? permits.run({ platform: route.platform, modelId: route.modelId, keyId: route.keyId, used: false }, run) : run();
}

function denied(): never {
  throw Object.assign(new Error('Provider transport denied by spending policy.'), { status: 403, code: 'cost_policy_denied' });
}

// Called at the last generic HTTP transport boundary. No free-only request
// can use generic providers without a selected route, current evidence and
// the exact authorized model. One POST per route attempt; gateway retries
// must obtain a new reservation and pass the ordinary quota gates.
export function guardCostTransport(url: string, init: RequestInit | undefined, platform: string | undefined): RequestInit | undefined {
  if (isLocalOnly()) return denied();
  if (!isFreeOnly()) {
    if (configuredCostPolicy() === 'legacy' || hasBillableConsent()) return init;
    if ((init?.method ?? 'GET').toUpperCase() === 'GET' && metadataUrls.has(url)) return { ...init, redirect: 'manual' };
    return denied();
  }
  const permit = permits.getStore();
  if (!permit || permit.used || permit.platform !== 'openrouter' || platform !== 'openrouter' || url !== endpoint
    || init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string') return denied();
  const db = getDb();
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(permit.keyId) as Credential | undefined;
  if (!row || !freeCloudKeyAllowed(db, row, permit.modelId)) return denied();
  let secret: string;
  try { secret = decrypt(row.encrypted_key, row.iv, row.auth_tag); } catch { return denied(); }
  if (new Headers(init.headers).get('authorization') !== 'Bearer ' + secret) return denied();
  let body: Record<string, unknown>;
  try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { return denied(); }
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.model !== permit.modelId
    || !Array.isArray(body.messages)) return denied();
  // Restrict the supported wire shape: no server-side plugins, model lists,
  // presets, provider overrides or unknown paid extensions. Text/function
  // requests only; do not send image/audio/file modalities in strict mode.
  const allowed = new Set(['model','messages','temperature','max_tokens','max_completion_tokens','top_p','stop','tools','tool_choice','parallel_tool_calls','stream','stream_options','frequency_penalty','presence_penalty','seed','response_format','reasoning','reasoning_effort','top_k','min_p','repetition_penalty']);
  if (Object.keys(body).some(k => !allowed.has(k))) return denied();
  if (body.messages.some(m => !m || typeof m !== 'object' || (m.content != null && typeof m.content !== 'string'
    && (!Array.isArray(m.content) || m.content.some((part: {type?: unknown}) => !part || part.type !== 'text'))))) return denied();
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(t => !t || t.type !== 'function'))) return denied();
  permit.used = true;
  return { ...init, redirect: 'manual', body: JSON.stringify({ ...body,
    provider: { allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0, image: 0 } },
  }) };
}
