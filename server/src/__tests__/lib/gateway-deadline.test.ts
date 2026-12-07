import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import { markGatewayIngress, gatewayDeadlineMiddleware, parseTotalDeadline, currentGatewayDeadline, withGatewayDeadlineSignal } from '../../lib/gateway-deadline.js';

afterEach(() => vi.unstubAllEnvs());

describe('gateway total deadline', () => {
  it('accepts only bounded nonnegative integer millisecond budgets', () => {
    expect(parseTotalDeadline('300')).toBe(300);
    for (const raw of [undefined, '', '-1', '1.5', 'Infinity', '86400001']) expect(parseTotalDeadline(raw)).toBe(0);
  });

  it('propagates a request deadline through asynchronous work and preserves caller cancellation', async () => {
    vi.stubEnv('GATEWAY_TOTAL_DEADLINE_MS', '100');
    const app = express();
    app.use(markGatewayIngress);
    app.use(express.json());
    app.use(gatewayDeadlineMiddleware);
    app.post('/v1/chat/completions', async (_req, res) => {
      const caller = new AbortController();
      const combined = withGatewayDeadlineSignal(caller.signal)!;
      const separate = new AbortController();
      const cancelled = withGatewayDeadlineSignal(separate.signal)!;
      separate.abort('caller');
      const deadline = currentGatewayDeadline();
      if (!combined.aborted) await new Promise<void>(resolve => combined.addEventListener('abort', () => resolve(), { once: true }));
      res.json({ budget: deadline?.totalMs, code: combined.reason?.code, caller: cancelled.reason });
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing port');
      const response = await fetch('http://127.0.0.1:' + address.port + '/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(await response.json()).toEqual({ budget: 100, code: 'gateway_total_deadline_exceeded', caller: 'caller' });
      expect(currentGatewayDeadline()).toBeUndefined();
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
