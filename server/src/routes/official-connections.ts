import { Router } from 'express';
import { getDb } from '../db/index.js';
import { decrypt } from '../lib/crypto.js';
import { NO_KEY } from '../services/custom-endpoint.js';
import { OFFICIAL_PROVIDERS, officialProviderForKey, probeOfficialConnection, previewOpenRouterCatalog } from '../services/official-connections.js';

export const officialConnectionsRouter = Router();
interface KeyMetadata { id: number; platform: string; base_url: string | null; enabled: number; status: string }
const pending = new Set<number>();

officialConnectionsRouter.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const rows = getDb().prepare('SELECT id, platform, base_url, enabled, status FROM api_keys ORDER BY id').all() as KeyMetadata[];
  const accounts = rows.flatMap(row => {
    const provider = officialProviderForKey(row.platform, row.base_url);
    return provider ? [{ keyId: row.id, provider, enabled: row.enabled === 1, storedHealth: row.status,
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
  const row = getDb().prepare('SELECT id, platform, base_url, enabled, status, encrypted_key, iv, auth_tag FROM api_keys WHERE id = ?').get(id) as
    (KeyMetadata & { encrypted_key: string; iv: string; auth_tag: string }) | undefined;
  const provider = row && officialProviderForKey(row.platform, row.base_url);
  if (!row || !provider) { res.status(404).json({ error: { message: 'Official connection not found.' } }); return; }
  if (row.enabled !== 1 || pending.has(id)) {
    res.status(409).json({ error: { message: 'Connection disabled or a probe is already running.' } }); return;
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
    if (!res.destroyed && !res.headersSent) res.json(result);
  } finally {
    res.off('close', onClose);
    pending.delete(id);
  }
});


// Deliberately a read-only preview, tied to an existing exact official
// OpenRouter credential. Never enroll models or activate routes here.
officialConnectionsRouter.post('/:id/catalog-preview', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const raw = req.params.id;
  const id = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(id) || id < 1) {
    res.status(400).json({ error: { message: 'Invalid credential reference.' } }); return;
  }
  const row = getDb().prepare('SELECT id, platform, base_url, enabled, status, encrypted_key, iv, auth_tag FROM api_keys WHERE id = ?').get(id) as
    (KeyMetadata & { encrypted_key: string; iv: string; auth_tag: string }) | undefined;
  if (!row || officialProviderForKey(row.platform, row.base_url) !== 'openrouter') {
    res.status(404).json({ error: { message: 'Official OpenRouter connection not found.' } }); return;
  }
  if (row.enabled !== 1 || pending.has(id)) {
    res.status(409).json({ error: { message: 'Connection disabled or a check is already running.' } }); return;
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
    const result = await previewOpenRouterCatalog(secret, controller.signal);
    if (!res.destroyed && !res.headersSent) res.json(result);
  } catch {
    if (!res.destroyed && !res.headersSent) res.status(502).json({ error: { message: 'Could not verify the provider catalog. No routes were changed.' } });
  } finally {
    res.off('close', onClose);
    pending.delete(id);
  }
});
