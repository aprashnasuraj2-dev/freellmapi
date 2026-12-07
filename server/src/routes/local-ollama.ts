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
    const existing = getDb().prepare(
      "SELECT model_id FROM models WHERE platform = 'custom' AND endpoint_scope = ?",
    ).all(endpointScopeForBaseUrl(result.baseUrl)) as { model_id: string }[];
    const registered = new Set(existing.map(r => r.model_id));
    const models = result.models.map(model => ({ ...model, ownedBy: null, registered: registered.has(model.id) }));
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
    const result = registerCustomModels(db, baseUrl, 'no-key', 'Local Ollama', undefined, newModels.map(m => ({
      modelId: m.id, displayName: null, supportsTools: m.supportsTools, supportsVision: m.supportsVision,
      contextWindow: m.contextWindow,
    })));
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
    res.json(await warmLocalOllama(id, digest, keepAliveSeconds, numCtx, cancelOnClose(res)));
  } catch (err) { handle(res, err); }
});
