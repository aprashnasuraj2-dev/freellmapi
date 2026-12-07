import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GatewayQueue, gatewayQueueConfig, createGatewayQueueMiddleware } from '../../lib/gateway-queue.js';
import { markGatewayIngress, gatewayDeadlineMiddleware, currentGatewayDeadline } from '../../lib/gateway-deadline.js';
import { localOnlyMiddleware, isLocalOnly } from '../../lib/local-only-policy.js';

function release(result: Awaited<ReturnType<GatewayQueue['acquire']>>) {
  if (result.kind !== 'admitted') throw new Error('not admitted');
  return result.release;
}

describe('bounded gateway admission', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
  it('bounds configuration and leaves the queue disabled by default', () => {
    expect(gatewayQueueConfig({})).toEqual({ active: 0, pending: 8, waitMs: 5000 });
    expect(gatewayQueueConfig({ GATEWAY_MAX_ACTIVE_REQUESTS: '100', GATEWAY_MAX_QUEUED_REQUESTS: '-1', GATEWAY_QUEUE_DEADLINE_MS: '0' }))
      .toEqual({ active: 0, pending: 8, waitMs: 5000 });
  });
  it('admits queued requests FIFO and rejects excess without a reservation', async () => {
    const q = new GatewayQueue({ active: 1, pending: 2, waitMs: 5000 });
    const s = new AbortController().signal;
    const first = release(await q.acquire(s));
    const order: number[] = [];
    const second = q.acquire(s).then(r => { order.push(2); return r; });
    const third = q.acquire(s).then(r => { order.push(3); return r; });
    expect(await q.acquire(s)).toEqual({ kind: 'full' });
    first(); first();
    const secondRelease = release(await second);
    expect(order).toEqual([2]);
    secondRelease();
    release(await third)();
    expect(order).toEqual([2, 3]);
    release(await q.acquire(s))();
  });
  it('removes canceled and expired waiters without stealing a later ticket', async () => {
    vi.useFakeTimers();
    const q = new GatewayQueue({ active: 1, pending: 2, waitMs: 1000 });
    const first = release(await q.acquire(new AbortController().signal));
    const controller = new AbortController();
    const canceled = q.acquire(controller.signal);
    const expired = q.acquire(new AbortController().signal);
    controller.abort();
    expect(await canceled).toEqual({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await expired).toEqual({ kind: 'timeout' });
    const later = q.acquire(new AbortController().signal);
    first();
    release(await later)();
    expect(await q.acquire(controller.signal)).toEqual({ kind: 'aborted' });
  });
  it('never admits a waiter whose monotonic deadline has passed, even before its timer runs', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    try {
      const q = new GatewayQueue({ active: 1, pending: 2, waitMs: 1000 });
      const first = release(await q.acquire(new AbortController().signal));
      const expired = q.acquire(new AbortController().signal);
      now.mockReturnValue(1001);
      const later = q.acquire(new AbortController().signal);
      now.mockReturnValue(1100);
      first();
      expect(await expired).toEqual({ kind: 'timeout' });
      release(await later)();
    } finally { now.mockRestore(); }
  });
  it('handles ten simultaneous clients within configured queue capacity', async () => {
    const q = new GatewayQueue({ active: 2, pending: 8, waitMs: 5000 });
    let current = 0;
    let max = 0;
    const order: number[] = [];
    await Promise.all(Array.from({ length: 10 }, (_, i) => (async () => {
      const done = release(await q.acquire(new AbortController().signal));
      current++;
      max = Math.max(max, current);
      order.push(i);
      await Promise.resolve();
      current--;
      done();
    })()));
    expect(max).toBe(2);
    expect(order).toEqual(Array.from({ length: 10 }, (_, i) => i));
  });
  it('preserves per-request policy and total deadlines after waiting on another request', async () => {
    vi.stubEnv('GATEWAY_TOTAL_DEADLINE_MS', '1000');
    const app = express();
    app.use(markGatewayIngress, express.json(), gatewayDeadlineMiddleware, localOnlyMiddleware);
    let queuedSeen!: () => void;
    const queuedReady = new Promise<void>(resolve => { queuedSeen = resolve; });
    app.use('/v1', createGatewayQueueMiddleware(req => {
      if (req.body.queued) queuedSeen();
      return req.headers.authorization === 'Bearer fixture';
    }, { active: 1, pending: 2, waitMs: 150 }));
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstReady = new Promise<void>(resolve => { firstStarted = resolve; });
    const hold = new Promise<void>(resolve => { releaseFirst = resolve; });
    let hits = 0;
    app.post('/v1/chat/completions', async (req, res) => {
      if (req.headers.authorization !== 'Bearer fixture') { res.sendStatus(401); return; }
      hits++;
      if (req.body.hold) { firstStarted(); await hold; }
      res.json({ local: isLocalOnly(), deadline: !!currentGatewayDeadline() });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    const post = (body: object, local = false, auth = 'Bearer fixture') => fetch('http://127.0.0.1:' + addr.port + '/v1/chat/completions', {
      method: 'POST', headers: { Authorization: auth, 'Content-Type': 'application/json', ...(local ? { 'X-FreeLLM-Routing-Policy': 'local-only' } : {}) },
      body: JSON.stringify(body),
    });
    try {
      const first = post({ hold: true });
      await firstReady;
      const bad = await post({}, false, 'invalid');
      expect(bad.status).toBe(401);
      const queued = await post({}, true);
      expect(queued.status).toBe(504);
      expect((await queued.json()).error.code).toBe('gateway_queue_deadline_exceeded');
      expect(hits).toBe(1);
      const admittedLater = post({ queued: true }, true);
      await queuedReady;
      releaseFirst();
      expect(await (await first).json()).toEqual({ local: false, deadline: true });
      expect(await (await admittedLater).json()).toEqual({ local: true, deadline: true });
      expect(hits).toBe(2);
    } finally {
      releaseFirst();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
