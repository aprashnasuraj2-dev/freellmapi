import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { isLocalOnly, localOnlyMiddleware, localOnlyPolicy } from '../../lib/local-only-policy.js';
import { proxyFetch } from '../../lib/proxy.js';

function inLocalScope<T>(fn: () => Promise<T>, model = 'auto'): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = { method: 'POST', path: '/v1/chat/completions', headers: { 'x-freellm-routing-policy': 'local-only' }, body: { model } } as unknown as Request;
    const res = { setHeader: vi.fn() } as unknown as Response;
    localOnlyMiddleware(req, res, () => { fn().then(resolve, reject); });
  });
}

describe('local-only policy boundaries', () => {
  it('rejects generic provider transport before proxy resolution or network dispatch', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      await inLocalScope(async () => {
        for (const target of ['https://example.invalid/v1/chat/completions', 'http://127.0.0.1:12345/v1/chat/completions']) {
          await expect(proxyFetch(target, { method: 'POST' }, 'custom', 'chat')).rejects.toMatchObject({ status: 403, code: 'local_policy_denied' });
        }
      });
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it('preserves immutable policy over awaits without contaminating concurrent requests', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const local = inLocalScope(async () => {
      expect(localOnlyPolicy()).toEqual({ exactTag: 'qwen3:4b' });
      expect(Object.isFrozen(localOnlyPolicy())).toBe(true);
      await gate;
      expect(isLocalOnly()).toBe(true);
      return localOnlyPolicy()?.exactTag;
    }, 'qwen3:4b');
    expect(isLocalOnly()).toBe(false);
    const other = inLocalScope(async () => {
      expect(localOnlyPolicy()).toEqual({ exactTag: undefined });
      release();
      return isLocalOnly();
    });
    await expect(other).resolves.toBe(true);
    await expect(local).resolves.toBe('qwen3:4b');
    expect(isLocalOnly()).toBe(false);
  });
});
