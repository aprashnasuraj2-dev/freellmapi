import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { isLoopbackRequest } from '../lib/loopback.js';
import { endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';
import { registerCustomModels } from '../services/custom-model-register.js';
import { discoverLocalOllama, inspectLocalOllamaModel, localOllamaPort, LocalOllamaError, warmLocalOllama } from '../services/local-ollama.js';

export const localOllamaRouter = Router();
const identity = z.object({ id: z.string().min(1).max(256), digest: z.string().regex(/^[a-f0-9]{64}$/) });
const selection = z.object({ models: z.array(identity).min(1).max(32) });
const warm = identity.extend({
  keepAliveSeconds: z.number().int().min(1).max(3600).default(300),
  numCtx: z.number().int().min(512).max(131072).optional(),
});

localOllamaRouter.use((req, res, next) => {
  if (!isLoopbackRequest(req)) {
    res.status(403).json({ error: { code: 'local_only_admin', message: 'Local Ollama management is restricted to this computer.' } });
    return;
  }
  next();
});

function handle(res: Response, err: unknown) {
  if (res.destroyed || res.headersSent) return;
  if (err instanceof LocalOllamaError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
  } else {
    res.status(500).json({ error: { code: 'local_ollama_error', message: 'Local Ollama operation failed.' } });
  }
}

function cancelOnClose(res: Response) {
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

localOllamaRouter.post('/discover', async (_req: Request, res: Response) => {
  try {
    const result = await discoverLocalOllama(cancelOnClose(res));
    const existing = getDb().prepare(`
      SELECT m.model_id, l.digest FROM models m LEFT JOIN local_ollama_models l ON l.model_db_id = m.id
      WHERE m.platform = 'custom' AND m.endpoint_scope = ?
    `).all(endpointScopeForBaseUrl(result.baseUrl)) as { model_id: string; digest: string | null }[];
    const registered = new Map(existing.map(r => [r.model_id, r.digest]));
    const models = result.models.map(model => {
      const registeredDigest = registered.get(model.id) ?? undefined;
      const identityChanged = registeredDigest !== undefined && registeredDigest !== model.digest;
      return { ...model, ownedBy: null, registered: registered.has(model.id), registeredDigest, identityChanged,
        ...(identityChanged ? { selectable: false, reason: 'Registered digest differs from installed revision; remove and re-register to approve the change.' } : {}) };
    });
    res.json({ ...result, keyId: null, models, total: models.length, registeredCount: models.filter(m => m.registered).length });
  } catch (err) { handle(res, err); }
});

localOllamaRouter.post('/register', async (req: Request, res: Response) => {
  const parsed = selection.safeParse(req.body);
  if (!parsed.success || new Set(parsed.data.models.map(m => m.id)).size !== parsed.data.models.length) {
    res.status(400).json({ error: { message: 'Select distinct discovered tags and their exact digests.' } });
    return;
  }
  try {
    const signal = AbortSignal.any([cancelOnClose(res), AbortSignal.timeout(30_000)]);
    const baseUrl = 'http://127.0.0.1:' + localOllamaPort() + '/v1';
    const db = getDb();
    const scope = endpointScopeForBaseUrl(baseUrl);
    // Do not overwrite previously configured routes or their credentials.
    const registered = db.prepare("SELECT model_id FROM models WHERE platform = 'custom' AND endpoint_scope = ?");
    const existing = new Set((registered.all(scope) as { model_id: string }[]).map(r => r.model_id));
    const fresh = parsed.data.models.filter(m => !existing.has(m.id));
    if (!fresh.length) { res.json({ created: 0 }); return; }
    const models = [];
    for (const model of fresh) models.push(await inspectLocalOllamaModel(model.id, model.digest, signal));
    if (signal.aborted) throw new LocalOllamaError(504, 'local_timeout', 'Local registration exceeded its deadline.');
    // A concurrent registration may have added a row during discovery.
    const current = new Set((registered.all(scope) as { model_id: string }[]).map(r => r.model_id));
    const newModels = models.filter(m => !current.has(m.id));
    if (!newModels.length) { res.json({ created: 0 }); return; }
    const result = db.transaction(() => {
      const added = registerCustomModels(db, baseUrl, 'no-key', 'Local Ollama', undefined, newModels.map(m => ({
        modelId: m.id, displayName: null, supportsTools: m.supportsTools, supportsVision: m.supportsVision,
        contextWindow: m.contextWindow,
      })));
      const byId = new Map(newModels.map(m => [m.id, m]));
      const insert = db.prepare(`INSERT INTO local_ollama_models
        (model_db_id, digest, model_context_window, runtime_context_window, observed_at) VALUES (?, ?, ?, ?, ?)`);
      for (const row of added.registered) {
        const model = byId.get(row.model);
        if (!model?.digest) throw new Error('Missing verified digest');
        insert.run(row.modelDbId, model.digest, model.modelWindow ?? null, model.runtimeContextWindow ?? null, new Date().toISOString());
      }
      return added;
    })();
    res.status(201).json({ created: result.registered.filter(m => m.created).length, keyId: result.keyId, models: result.registered });
  } catch (err) { handle(res, err); }
});

localOllamaRouter.post('/warm', async (req: Request, res: Response) => {
  const parsed = warm.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: 'Invalid tag, digest, keep-alive duration or context.' } });
    return;
  }
  try {
    const { id, digest, keepAliveSeconds, numCtx } = parsed.data;
    const result = await warmLocalOllama(id, digest, keepAliveSeconds, numCtx, cancelOnClose(res));
    const db = getDb();
    const scope = endpointScopeForBaseUrl('http://127.0.0.1:' + localOllamaPort() + '/v1');
    const managed = db.prepare(`SELECT m.id FROM models m JOIN local_ollama_models l ON l.model_db_id = m.id
      WHERE m.platform = 'custom' AND m.endpoint_scope = ? AND m.model_id = ? AND l.digest = ?`).get(scope, id, digest) as { id: number } | undefined;
    if (managed) {
      db.transaction(() => {
        db.prepare('UPDATE local_ollama_models SET model_context_window = ?, runtime_context_window = ?, observed_at = ? WHERE model_db_id = ?')
          .run(result.modelWindow ?? null, result.runtimeContextWindow ?? null, new Date().toISOString(), managed.id);
        // The registered routing ceiling is the last measured allocation, not
        // a guarantee of the next inference allocation; dispatch guard follows.
        db.prepare('UPDATE models SET context_window = ? WHERE id = ?').run(result.contextWindow ?? null, managed.id);
      })();
    }
    res.json(result);
  } catch (err) { handle(res, err); }
});
