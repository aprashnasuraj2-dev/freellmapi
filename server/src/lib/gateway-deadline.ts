import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request, Response, NextFunction } from 'express';

interface RequestDeadline {
  startedAt: number;
  totalMs: number;
  controller: AbortController;
}

const scope = new AsyncLocalStorage<RequestDeadline>();
const surfaces = new Set(['/v1/chat/completions', '/v1/completions', '/v1/messages', '/v1/responses']);

export function parseTotalDeadline(raw: string | undefined): number {
  const value = raw?.trim() ?? '';
  if (!/^\d+$/.test(value)) return 0;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms <= 86_400_000 ? ms : 0;
}

export function currentGatewayDeadline(): RequestDeadline | undefined {
  return scope.getStore();
}

export function gatewayTotalExpired(): boolean {
  const deadline = scope.getStore();
  if (!deadline || deadline.totalMs === 0) return false;
  if (performance.now() - deadline.startedAt >= deadline.totalMs && !deadline.controller.signal.aborted) {
    deadline.controller.abort(Object.assign(new Error('Gateway total request deadline exceeded.'), { code: 'gateway_total_deadline_exceeded', status: 504 }));
  }
  return deadline.controller.signal.aborted;
}

export function throwIfGatewayTotalExpired(): void {
  if (gatewayTotalExpired()) throw scope.getStore()!.controller.signal.reason;
}

export function withGatewayDeadlineSignal(signal?: AbortSignal | null): AbortSignal | undefined {
  const deadline = scope.getStore();
  if (!deadline || deadline.totalMs === 0) return signal ?? undefined;
  gatewayTotalExpired();
  return signal ? AbortSignal.any([signal, deadline.controller.signal]) : deadline.controller.signal;
}

// Capture preparation time before body parsing; enter ALS after parsing so
// callbacks from the incoming request stream cannot lose request context.
export function markGatewayIngress(req: Request, res: Response, next: NextFunction): void {
  if (req.method === 'POST' && surfaces.has(req.path.toLowerCase().replace(/\/$/, ''))) {
    res.locals.gatewayIngressAt = performance.now();
  }
  next();
}

export function gatewayDeadlineMiddleware(req: Request, res: Response, next: NextFunction): void {
  const startedAt = res.locals.gatewayIngressAt as number | undefined;
  const totalMs = parseTotalDeadline(process.env.GATEWAY_TOTAL_DEADLINE_MS);
  if (startedAt === undefined || (!totalMs && process.env.STRICT_FALLBACK_DEADLINE?.trim() !== '1')) return next();
  const controller = new AbortController();
  const deadline = { startedAt, totalMs, controller };
  const expire = () => controller.abort(Object.assign(new Error('Gateway total request deadline exceeded.'), { code: 'gateway_total_deadline_exceeded', status: 504 }));
  const timer = totalMs ? setTimeout(expire, Math.max(0, totalMs - (performance.now() - startedAt))) : undefined;
  timer?.unref();
  const cleanup = () => { if (timer) clearTimeout(timer); res.off('finish', cleanup); res.off('close', cleanup); };
  res.once('finish', cleanup);
  res.once('close', cleanup);
  scope.run(deadline, next);
}
