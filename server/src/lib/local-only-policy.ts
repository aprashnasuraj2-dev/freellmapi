import { AsyncLocalStorage } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';

interface LocalPolicy { readonly exactTag?: string }
type Policy = { readonly mode: 'local-only'; readonly local: LocalPolicy }
  | { readonly mode: 'free-only' | 'billable-consented' };
const storage = new AsyncLocalStorage<Policy>();
export const localOnlyPolicy = () => {
  const policy = storage.getStore();
  return policy?.mode === 'local-only' ? policy.local : undefined;
};
export const isLocalOnly = (): boolean => localOnlyPolicy() !== undefined;
export const isFreeOnly = (): boolean => storage.getStore()?.mode === 'free-only';
export const isRestrictedInference = (): boolean => storage.getStore() !== undefined;
export const hasBillableConsent = (): boolean => storage.getStore()?.mode === 'billable-consented';

// Unset retains the existing behavior. A misspelled enabled policy is never
// treated as legacy: the conservative interpretation is free-only.
export function configuredCostPolicy(): 'legacy' | 'free-only' | 'consent' {
  const raw = process.env.FREELLMAPI_COST_POLICY?.trim();
  return !raw || raw === 'legacy' ? 'legacy' : raw === 'consent' ? 'consent' : 'free-only';
}

// Request-level restriction, not a network sandbox for the process or daemon.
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
  const consent = req.headers['x-freellm-cost-consent'];
  const path = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  const required = process.env.FREELLMAPI_LOCAL_ONLY === '1' && isInferencePath(path);
  const configured = isInferencePath(path) ? configuredCostPolicy() : 'legacy';
  if (header === undefined && consent === undefined && !required && configured === 'legacy') { next(); return; }
  if (header !== undefined && header !== 'local-only' && header !== 'free-only') {
    deny(req, res, 400, 'invalid_routing_policy', 'Expected X-FreeLLM-Routing-Policy: local-only or free-only.'); return;
  }
  if (consent !== undefined && consent !== 'allow-billable') {
    deny(req, res, 400, 'invalid_cost_consent', 'Invalid spending consent.'); return;
  }
  if ((required && header === 'free-only') || (consent !== undefined && (configured !== 'consent' || required || header !== undefined))) {
    deny(req, res, 403, 'cost_policy_conflict', 'Request cannot override the configured routing or spending policy.'); return;
  }
  const mode = required || header === 'local-only' ? 'local-only'
    : consent === 'allow-billable' ? 'billable-consented' : 'free-only';
  res.setHeader('X-FreeLLM-Routing-Policy', mode);
  // Model discovery is metadata-only, needed by Claude/OpenAI clients.
  // Preserve the original narrower local-only contract. A listed model is
  // not a spending authorization; inference is independently gated.
  if (mode === 'free-only' && req.method === 'GET' && path === '/v1/models') {
    storage.run(Object.freeze({ mode }), next); return;
  }
  if (req.method !== 'POST' || !supported.has(path)) {
    deny(req, res, 403, 'local_policy_unsupported', 'This endpoint is not enabled for the restricted routing policy.'); return;
  }
  if (Array.isArray(req.body?.tools) && req.body.tools.some((tool: unknown) => {
    if (!tool || typeof tool !== 'object') return false;
    const type = (tool as { type?: unknown }).type;
    return type !== undefined && type !== 'function' && !(path.startsWith('/v1/messages') && type === 'custom');
  })) {
    deny(req, res, 403, 'local_policy_unsupported', 'Server-side or unqualified tools are disabled in restricted inference.'); return;
  }
  if (req.headers['idempotency-key'] !== undefined) res.setHeader('X-FreeLLM-Idempotency', 'OFF');
  const raw = req.body?.model;
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    deny(req, res, 400, 'invalid_model', 'Invalid model.'); return;
  }
  const model = typeof raw === 'string' ? raw.trim() : '';
  const lower = model.toLowerCase();
  if (lower === 'fusion' || lower.startsWith('fusion:')) {
    deny(req, res, 403, 'local_policy_unsupported', 'Fusion is not enabled for restricted inference.'); return;
  }
  const exactTag = !model || lower === 'auto' || lower.startsWith('auto:') ? undefined : model;
  const policy: Policy = mode === 'local-only' ? { mode, local: Object.freeze({ exactTag }) } : { mode };
  storage.run(Object.freeze(policy), next);
}
