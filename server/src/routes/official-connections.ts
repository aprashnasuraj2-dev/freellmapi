import { invalidateFreeCatalog, rememberFreeCatalog } from '../lib/cost-admission.js';
import { Router } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import { NO_KEY } from '../services/custom-endpoint.js';
import { recordQuotaObservation } from '../services/provider-quota.js';
import { OPENROUTER_FREE_DAILY_POOL } from '../lib/quota-account-groups.js';
import { OFFICIAL_PROVIDERS, officialProviderForKey, probeOfficialConnection, previewOfficialCatalog } from '../services/official-connections.js';

export const officialConnectionsRouter = Router();
interface KeyMetadata { id: number; platform: string; base_url: string | null; enabled: number; status: string; activation_required: number }
const pending = new Set<number>();
const stageSchema = z.object({
  provider: z.enum(['gemini', 'deepseek', 'openai', 'groq', 'nvidia', 'openrouter']),
  key: z.string().trim().min(1).max(8192),
  label: z.string().trim().max(80).optional(),
});
const stageTargets = {
  gemini: { platform: 'google', baseUrl: null },
  deepseek: { platform: 'custom', baseUrl: 'https://api.deepseek.com/v1' },
  openai: { platform: 'custom', baseUrl: 'https://api.openai.com/v1' },
  groq: { platform: 'groq', baseUrl: null },
  nvidia: { platform: 'nvidia', baseUrl: null },
  openrouter: { platform: 'openrouter', baseUrl: null },
} as const;

// Keep the staging policy explicit: ASCII C0 controls and DEL only.
function isAsciiControl(character: string): boolean {
  const code = character.charCodeAt(0);
  return code <= 31 || code === 127;
}

function sanitizeLabel(label: string): string {
  let result = '';
  let inControlRun = false;
  for (const character of label) {
    if (isAsciiControl(character)) {
      if (!inControlRun) result += ' ';
      inControlRun = true;
    } else {
      result += character;
      inControlRun = false;
    }
  }
  return result.trim();
}

// Store a credential without enabling inference, automatic discovery, or
// health jobs. Explicit metadata checks are available even while disabled.
// Activation continues through the existing operator-controlled Keys UI.
officialConnectionsRouter.post('/stage', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const parsed = stageSchema.safeParse(req.body);
  if (!parsed.success || parsed.data.key === NO_KEY || Array.from(parsed.data.key).some(isAsciiControl)) {
    res.status(400).json({ error: { message: 'Invalid official provider credential.' } }); return;
  }
  const { provider, key, label } = parsed.data;
  const target = stageTargets[provider];
  const db = getDb();
  const rows = db.prepare('SELECT id, platform, base_url, enabled, encrypted_key, iv, auth_tag FROM api_keys WHERE platform = ? ORDER BY id')
    .all(target.platform) as Array<KeyMetadata & { encrypted_key: string; iv: string; auth_tag: string }>;
  // Match exact provider identity, including the known official custom
  // base aliases. Duplicate submission does not disable or re-enable a row.
  for (const row of rows) {
    if (officialProviderForKey(row.platform, row.base_url) !== provider) continue;
    let existing: string;
    try { existing = decrypt(row.encrypted_key, row.iv, row.auth_tag); } catch { continue; }
    if (existing === key) {
      res.status(200).json({ keyId: row.id, provider, enabled: row.enabled === 1, created: false }); return;
    }
  }
  const { encrypted, iv, authTag } = encrypt(key);
  const safeLabel = (label === undefined ? undefined : sanitizeLabel(label)) || OFFICIAL_PROVIDERS.find(p => p.id === provider)!.name;
  const inserted = db.prepare("INSERT INTO api_keys (platform, base_url, label, encrypted_key, iv, auth_tag, enabled, status, activation_required) VALUES (?, ?, ?, ?, ?, ?, 0, 'unknown', 1)")
    .run(target.platform, target.baseUrl, safeLabel, encrypted, iv, authTag);
  res.status(201).json({ keyId: Number(inserted.lastInsertRowid), provider, enabled: false, created: true });
});

officialConnectionsRouter.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = getDb().prepare('SELECT id, platform, base_url, enabled, status, activation_required FROM api_keys ORDER BY id').all() as KeyMetadata[];
  const accounts = rows.flatMap(row => {
    const provider = officialProviderForKey(row.platform, row.base_url);
    return provider ? [{ keyId: row.id, provider, enabled: row.enabled === 1, storedHealth: row.status, activationRequired: row.activation_required === 1,
      authentication: 'api-key', inferencePermission: 'unverified', freeEligibility: 'unknown' }] : [];
  });
  res.json({ providers: OFFICIAL_PROVIDERS, accounts });
});

officialConnectionsRouter.post('/:id/probe', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = req.params.id;
  const id = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id < 1) {
    res.status(400).json({ error: { message: 'Invalid credential reference.' } }); return;
  }
  const db = getDb();
  const row = db.prepare('SELECT id, platform, base_url, enabled, status, encrypted_key, iv, auth_tag FROM api_keys WHERE id = ?').get(id) as
    (KeyMetadata & { encrypted_key: string; iv: string; auth_tag: string }) | undefined;
  const provider = row && officialProviderForKey(row.platform, row.base_url);
  if (!row || !provider) { res.status(404).json({ error: { message: 'Official connection not found.' } }); return; }
  if (pending.has(id)) {
    res.status(409).json({ error: { message: 'A probe is already running.' } }); return;
  }
  let secret: string;
  try { secret = decrypt(row.encrypted_key, row.iv, row.auth_tag); }
  catch { res.status(409).json({ error: { message: 'Stored credential cannot be decrypted.' } }); return; }
  if (!secret.trim() || secret === NO_KEY) {
    res.status(409).json({ error: { message: 'No API credential configured.' } }); return;
  }
  pending.add(id);
  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', onClose);
  try {
    const result = await probeOfficialConnection(provider, secret, controller.signal);
    if (controller.signal.aborted || res.destroyed || res.headersSent) return;
    // A response from an old credential must not be attributed to a rotated
    // or replaced key row. Revalidate the exact encrypted identity after I/O.
    const current = db.prepare('SELECT platform, base_url, encrypted_key, iv, auth_tag FROM api_keys WHERE id = ?').get(id) as
      Pick<typeof row, 'platform' | 'base_url' | 'encrypted_key' | 'iv' | 'auth_tag'> | undefined;
    if (getDb() !== db || !current || current.platform !== row.platform || current.base_url !== row.base_url
      || current.encrypted_key !== row.encrypted_key || current.iv !== row.iv || current.auth_tag !== row.auth_tag) {
      res.status(409).json({ error: { message: 'Credential changed during the check. Please check again.' } }); return;
    }
    const quota = result.freeModelDailyRequests;
    let freeQuotaRecorded: boolean | undefined;
    if (provider === 'openrouter' && quota) {
      const observed = new Date(quota.observedFrom);
      const resetAt = new Date(observed.setUTCHours(24, 0, 0, 0)).toISOString();
      // Metadata can tighten admission but is never spending authorization.
      try {
        freeQuotaRecorded = !!recordQuotaObservation({
          platform: 'openrouter', keyId: id, quotaPoolKey: OPENROUTER_FREE_DAILY_POOL,
          metric: 'requests', limit: quota.limit, remaining: quota.remaining,
          resetAt, resetStrategy: 'fixed_calendar', source: 'quota_api', observedAt: quota.observedFrom,
        });
      } catch { freeQuotaRecorded = false; }
    }
    res.json({ ...result, freeQuotaRecorded });
  } finally {
    res.off('close', onClose);
    pending.delete(id);
  }
});


// Deliberately a read-only preview, tied to an existing exact official
// credential. Never enroll models or activate routes here.
officialConnectionsRouter.post('/:id/catalog-preview', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = req.params.id;
  const id = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id < 1) {
    res.status(400).json({ error: { message: 'Invalid credential reference.' } }); return;
  }
  const db = getDb();
  const row = db.prepare('SELECT id, platform, base_url, enabled, status, encrypted_key, iv, auth_tag FROM api_keys WHERE id = ?').get(id) as
    (KeyMetadata & { encrypted_key: string; iv: string; auth_tag: string }) | undefined;
  const provider = row && officialProviderForKey(row.platform, row.base_url);
  if (!row || !provider) {
    res.status(404).json({ error: { message: 'Official connection not found.' } }); return;
  }
  if (pending.has(id)) {
    res.status(409).json({ error: { message: 'A check is already running.' } }); return;
  }
  let secret: string;
  try { secret = decrypt(row.encrypted_key, row.iv, row.auth_tag); }
  catch { res.status(409).json({ error: { message: 'Stored credential cannot be decrypted.' } }); return; }
  if (!secret.trim() || secret === NO_KEY) {
    res.status(409).json({ error: { message: 'No API credential configured.' } }); return;
  }
  pending.add(id);
  const controller = new AbortController();
  const onClose = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close', onClose);
  try {
    if (provider === 'openrouter') invalidateFreeCatalog(db, id);
    const result = await previewOfficialCatalog(provider, secret, controller.signal);
    if (controller.signal.aborted || res.destroyed || res.headersSent) return;
    const current = db.prepare('SELECT platform, base_url, encrypted_key, iv, auth_tag FROM api_keys WHERE id = ?').get(id) as
      Pick<typeof row, 'platform' | 'base_url' | 'encrypted_key' | 'iv' | 'auth_tag'> | undefined;
    if (getDb() !== db || !current || current.platform !== row.platform || current.base_url !== row.base_url
      || current.encrypted_key !== row.encrypted_key || current.iv !== row.iv || current.auth_tag !== row.auth_tag) {
      res.status(409).json({ error: { message: 'Credential changed during the check. Please check again.' } }); return;
    }
    if (provider === 'openrouter') rememberFreeCatalog(db, row, result);
    res.json(result);
  } catch {
    if (!res.destroyed && !res.headersSent) res.status(502).json({ error: { message: 'Could not verify the provider catalog. No routes were changed.' } });
  } finally {
    res.off('close', onClose);
    pending.delete(id);
  }
});
