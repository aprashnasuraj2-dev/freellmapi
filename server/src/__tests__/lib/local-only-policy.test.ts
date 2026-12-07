import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { isLocalOnly, localOnlyMiddleware, localOnlyPolicy } from '../../lib/local-only-policy.js';
import { proxyFetch, openProviderWebSocket } from '../../lib/proxy.js';
import { hasSearchCapability, performWebSearch } from '../../lib/web-search-tool.js';
import { cacheActive, getCachedResponse, getCachedStreamResponse } from '../../services/cache.js';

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

  it('denies auxiliary network transports and cache lookups within the policy scope', async () => {
    await inLocalScope(async () => {
      await expect(openProviderWebSocket('wss://example.invalid/', 'custom')).rejects.toMatchObject({ status: 403, code: 'local_policy_denied' });
      expect(hasSearchCapability()).toBe(false);
      await expect(performWebSearch('private prompt')).resolves.toMatchObject({ ok: false, query: '', errorCode: 'unavailable' });
      expect(cacheActive('on')).toBe(false);
      expect(getCachedResponse('any-key')).toBeNull();
      expect(getCachedStreamResponse('any-key')).toBeNull();
    });
  });

  it('requires the policy on supported gateway paths when configured and refuses unqualified tools', () => {
    vi.stubEnv('FREELLMAPI_LOCAL_ONLY', '1');
    function run(path: string, body: unknown, headers: Record<string, string> = {}) {
      const result = { status: 200, body: undefined as unknown, local: false };
      const res = { setHeader: vi.fn(), status: (status: number) => { result.status = status; return res; },
        json: (value: unknown) => { result.body = value; } };
      localOnlyMiddleware({ method: 'POST', path, headers, body } as unknown as Request, res as unknown as Response,
        () => { result.local = isLocalOnly(); });
      return result;
    }
    try {
      expect(run('/v1/chat/completions', { model: 'auto' })).toMatchObject({ status: 200, local: true });
      expect(run('/V1/MESSAGES/', { model: 'auto', tools: [{ type: 'custom', name: 'lookup' }] })).toMatchObject({ status: 200, local: true });
      expect(run('/v1/messages', { tools: [{ type: 'web_search_20250305' }] })).toMatchObject({ status: 403, local: false, body: { type: 'error', error: { code: 'local_policy_unsupported' } } });
      expect(run('/v1/responses', { tools: [{ type: 'web_search_preview' }] })).toMatchObject({ status: 403, local: false });
      expect(run('/v1/search', {})).toMatchObject({ status: 403, local: false });
      expect(run('/v1/chat/completions', {}, { 'x-freellm-routing-policy': 'default' })).toMatchObject({ status: 400, local: false });
      expect(run('/api/health/check-all', {})).toMatchObject({ status: 200, local: false });
      expect(isLocalOnly()).toBe(false);
    } finally { vi.unstubAllEnvs(); }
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
