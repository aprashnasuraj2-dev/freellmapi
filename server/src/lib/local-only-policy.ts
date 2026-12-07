import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

interface LocalPolicy { readonly exactTag?: string }
const storage = new AsyncLocalStorage<LocalPolicy>();
export const localOnlyPolicy = (): LocalPolicy | undefined => storage.getStore();
export const isLocalOnly = (): boolean => storage.getStore() !== undefined;

// Request-level restriction, not a network sandbox for the process or daemon.
// Unqualified surfaces must reject the policy instead of ignoring it.
const supported = new Set(['/v1/chat/completions', '/v1/messages', '/v1/responses', '/v1/messages/count_tokens']);

export function localOnlyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers['x-freellm-routing-policy'];
  if (header === undefined) { next(); return; }
  if (header !== 'local-only') {
    res.status(400).json({ error: { type: 'invalid_request_error', code: 'invalid_routing_policy', message: 'Expected X-FreeLLM-Routing-Policy: local-only.' } });
    return;
  }
  res.setHeader('X-FreeLLM-Routing-Policy', 'local-only');
  if (req.method !== 'POST' || !supported.has(req.path)) {
    res.status(403).json({ error: { type: 'invalid_request_error', code: 'local_policy_unsupported', message: 'This endpoint is not enabled for local-only requests.' } });
    return;
  }
  const raw = req.body?.model;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    res.status(400).json({ error: { type: 'invalid_request_error', message: 'Invalid model.' } });
    return;
  }
  const model = typeof raw === 'string' ? raw.trim() : '';
  const lower = model.toLowerCase();
  if (lower === 'fusion' || lower.startsWith('fusion:')) {
    res.status(403).json({ error: { type: 'invalid_request_error', code: 'local_policy_unsupported', message: 'Fusion is not enabled for local-only requests.' } });
    return;
  }
  const exactTag = !model || lower === 'auto' || lower.startsWith('auto:') ? undefined : model;
  storage.run(Object.freeze({ exactTag }), next);
}
