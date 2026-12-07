import type { Request, Response, NextFunction } from 'express';
import { gatewayTotalExpired, currentGatewayDeadline } from './gateway-deadline.js';

type Result = { kind: 'admitted'; release: () => void } | { kind: 'full' | 'timeout' | 'aborted' };
type Waiter = { admit: () => void };
interface QueueConfig { active: number; pending: number; waitMs: number }

function bounded(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}

export function gatewayQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig {
  return {
    active: bounded(env.GATEWAY_MAX_ACTIVE_REQUESTS, 0, 0, 64),
    pending: bounded(env.GATEWAY_MAX_QUEUED_REQUESTS, 8, 0, 32),
    waitMs: bounded(env.GATEWAY_QUEUE_DEADLINE_MS, 5000, 1, 60_000),
  };
}

// FIFO request admission, separate from model/key reservations. Holds at most
// one ticket per authenticated HTTP response, not a provider concurrency slot.
export class GatewayQueue {
  private active = 0;
  private readonly pending = new Set<Waiter>();
  constructor(private readonly config: QueueConfig) {}

  private releaseTicket(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      const next = this.pending.values().next().value;
      if (next) next.admit();
    };
  }

  acquire(signal: AbortSignal): Promise<Result> {
    if (signal.aborted) return Promise.resolve({ kind: 'aborted' });
    if (this.config.active === 0) return Promise.resolve({ kind: 'admitted', release: () => {} });
    if (this.active < this.config.active && this.pending.size === 0) {
      this.active++;
      return Promise.resolve({ kind: 'admitted', release: this.releaseTicket() });
    }
    if (this.pending.size >= this.config.pending) return Promise.resolve({ kind: 'full' });
    const expiresAt = performance.now() + this.config.waitMs;
    return new Promise(resolve => {
      const finish = (result: Result) => {
        this.pending.delete(waiter);
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve(result);
      };
      const abort = () => finish({ kind: 'aborted' });
      const waiter: Waiter = {
        admit: () => {
          if (signal.aborted) {
            abort();
            this.pending.values().next().value?.admit();
            return;
          }
          // Timer callbacks may be delayed by event-loop work. Check the
          // monotonic deadline at the admission boundary as well.
          if (performance.now() >= expiresAt) {
            finish({ kind: 'timeout' });
            this.pending.values().next().value?.admit();
            return;
          }
          this.active++;
          finish({ kind: 'admitted', release: this.releaseTicket() });
        },
      };
      const timer = setTimeout(() => finish({ kind: 'timeout' }), this.config.waitMs);
      timer.unref();
      this.pending.add(waiter);
      signal.addEventListener('abort', abort, { once: true });
    });
  }
}

const surfaces = new Set(['/chat/completions', '/completions', '/messages', '/responses']);

/** Mounted after the /v1 rate limiter, before the core routers. Authorization
 * is checked here solely for admission; the actual handler authenticates again
 * after waiting (a profile may be revoked while queued). */
export function createGatewayQueueMiddleware(authenticated: (req: Request) => boolean, config = gatewayQueueConfig()) {
  const queue = new GatewayQueue(config);
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    if (!config.active || req.method !== 'POST' || !surfaces.has(path) || !authenticated(req)) { next(); return; }
    const error = (status: number, code: string, message: string) => {
      const payload = { type: status === 429 ? 'rate_limit_error' : 'api_error', code, message };
      if (!res.destroyed && !res.headersSent) res.status(status).json(path === '/messages' ? { type: 'error', error: payload } : { error: payload });
    };
    if (gatewayTotalExpired()) { error(504, 'gateway_total_deadline_exceeded', 'Gateway total request deadline exceeded.'); return; }
    if (res.destroyed || res.writableEnded) return;
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once('close', onClose);
    const deadline = currentGatewayDeadline();
    const signal = deadline?.totalMs ? AbortSignal.any([controller.signal, deadline.controller.signal]) : controller.signal;
    let result: Result;
    try { result = await queue.acquire(signal); }
    finally { res.off('close', onClose); }
    if (result.kind !== 'admitted') {
      if (res.destroyed || controller.signal.aborted) return;
      if (gatewayTotalExpired()) error(504, 'gateway_total_deadline_exceeded', 'Gateway total request deadline exceeded.');
      else if (result.kind === 'full') error(429, 'gateway_queue_full', 'Gateway request queue is full.');
      else if (result.kind === 'timeout') error(504, 'gateway_queue_deadline_exceeded', 'Gateway queue deadline exceeded.');
      return;
    }
    if (res.destroyed || res.writableEnded || signal.aborted || gatewayTotalExpired()) {
      result.release();
      if (!res.destroyed && !res.writableEnded && !controller.signal.aborted) error(504, 'gateway_total_deadline_exceeded', 'Gateway total request deadline exceeded.');
      return;
    }
    const release = () => {
      res.off('finish', release);
      res.off('close', release);
      result.release();
    };
    res.once('finish', release);
    res.once('close', release);
    // The await resumes in this request's own async context, rather than
    // running its middleware from the previous request's release callback.
    next();
  };
}
