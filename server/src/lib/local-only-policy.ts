import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

interface LocalPolicy { readonly exactTag?: string }
const storage = new AsyncLocalStorage<LocalPolicy>();
export const localOnlyPolicy = (): LocalPolicy | undefined => storage.getStore();
export const isLocalOnly = (): boolean => storage.getStore() !== undefined;

// Request-level restriction, not a network sandbox for the process or daemon.
// Unqualified surfaces must reject the policy instead of ignoring it.
const supported = new Set(['/v1/chat/completions', '/v1/messages', '/v1/responses', '/v1/messages/count_tokens']);
const ollamaPaths = new Set(['/api/chat', '/api/generate', '/api/embed', '/api/embeddings', '/api/tags', '/api/show', '/api/version']);

function isInferencePath(path: string): boolean {
  return path === '/v1' || path.startsWith('/v1/') || path === '/v1beta' || path.startsWith('/v1beta/')
    || path === '/mcp' || path.startsWith('/mcp/') || ollamaPaths.has(path);
}

function deny(req: Request, res: Response, status: number, code: string, message: string): void {
  const error = { type: status === 403 ? 'permission_error' : 'invalid_request_error', code, message };
  res.status(status).json(req.path.toLowerCase().startsWith('/v1/messages') ? { type: 'error', error } : { error });
}

export function localOnlyMiddleware(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers['x-freellm-routing-policy'];
  const path = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  // A server-side requirement cannot be overridden by a client omitting or
  // changing the header. Dashboard/admin and background activity are separate.
  const required = process.env.FREELLMAPI_LOCAL_ONLY === '1' && isInferencePath(path);
  if (header === undefined && !required) { next(); return; }
  if (header !== undefined && header !== 'local-only') {
    deny(req, res, 400, 'invalid_routing_policy', 'Expected X-FreeLLM-Routing-Policy: local-only.');
    return;
  }
  res.setHeader('X-FreeLLM-Routing-Policy', 'local-only');
  if (req.method !== 'POST' || !supported.has(path)) {
    deny(req, res, 403, 'local_policy_unsupported', 'This endpoint is not enabled for local-only requests.');
    return;
  }
  // Messages and Responses run server-side search wrappers before ordinary
  // chat dispatch. Refuse all unqualified server tool types at ingress;
  // ordinary client-executed function/custom tools remain available.
  if (Array.isArray(req.body?.tools) && req.body.tools.some((tool: unknown) => {
    if (!tool || typeof tool !== 'object') return false;
    const type = (tool as { type?: unknown }).type;
    return type !== undefined && type !== 'function' && !(path.startsWith('/v1/messages') && type === 'custom');
  })) {
    deny(req, res, 403, 'local_policy_unsupported', 'Server-side or unqualified tools are disabled in local-only mode.');
    return;
  }
  if (req.headers['idempotency-key'] !== undefined) res.setHeader('X-FreeLLM-Idempotency', 'OFF');
  const raw = req.body?.model;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    deny(req, res, 400, 'invalid_model', 'Invalid model.');
    return;
  }
  const model = typeof raw === 'string' ? raw.trim() : '';
  const lower = model.toLowerCase();
  if (lower === 'fusion' || lower.startsWith('fusion:')) {
    deny(req, res, 403, 'local_policy_unsupported', 'Fusion is not enabled for local-only requests.');
    return;
  }
  const exactTag = !model || lower === 'auto' || lower.startsWith('auto:') ? undefined : model;
  storage.run(Object.freeze({ exactTag }), next);
}
