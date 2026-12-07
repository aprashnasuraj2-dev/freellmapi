import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localSearchConfigured, runLocalSearch } from '../../services/local-search.js';

describe('independent local search', () => {
  let server: http.Server;
  let mode: 'ok' | 'redirect' | 'oversize' | 'stall' = 'ok';
  let lastUrl = '';
  beforeEach(async () => {
    mode = 'ok';
    lastUrl = '';
    server = http.createServer((req, res) => {
      lastUrl = req.url ?? '';
      if (mode === 'stall') return;
      if (mode === 'redirect') { res.writeHead(302, { Location: 'https://example.invalid/' }); res.end(); return; }
      if (mode === 'oversize') { res.end('x'.repeat(1024 * 1024 + 1)); return; }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ results: [
        { title: 'Fixture A', url: 'https://example.invalid/a', content: 'a', score: 1 },
        { title: 'Duplicate', url: 'https://example.invalid/a', content: 'dup' },
        { title: 'Unsupported', url: 'file:///example' },
        { title: 'Fixture B', url: 'https://example.invalid/b', content: 'b' },
      ] }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing fixture address');
    vi.stubEnv('FREELLMAPI_SEARXNG_URL', 'http://127.0.0.1:' + address.port + '/search');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  it('uses JSON on the configured loopback service, deduplicates and bounds output', async () => {
    expect(localSearchConfigured()).toBe(true);
    const result = await runLocalSearch('fixture query', { maxResults: 2 });
    expect(result).toMatchObject({ provider: 'local-searxng', engine: 'searxng', query: 'fixture query' });
    expect(result.results.map(r => r.title)).toEqual(['Fixture A', 'Fixture B']);
    const url = new URL(lastUrl, 'http://127.0.0.1');
    expect(url.searchParams.get('q')).toBe('fixture query');
    expect(url.searchParams.get('format')).toBe('json');
  });
  it('does not follow redirects, and rejects oversized responses without losing capacity', async () => {
    mode = 'redirect';
    await expect(runLocalSearch('fixture')).rejects.toThrow('HTTP 302');
    mode = 'oversize';
    await expect(runLocalSearch('fixture')).rejects.toThrow('size limit');
    mode = 'ok';
    expect((await runLocalSearch('fixture')).results.length).toBe(2);
  });
  it('cancels a stalled operation and does not consume a slot afterward', async () => {
    mode = 'stall';
    const controller = new AbortController();
    const pending = runLocalSearch('fixture', { signal: controller.signal });
    const rejected = expect(pending).rejects.toThrow();
    controller.abort();
    await rejected;
    mode = 'ok';
    expect((await runLocalSearch('fixture')).results.length).toBe(2);
  });
  it('refuses a non-loopback search configuration', async () => {
    vi.stubEnv('FREELLMAPI_SEARXNG_URL', 'https://example.invalid/search');
    expect(localSearchConfigured()).toBe(false);
    await expect(runLocalSearch('fixture')).rejects.toThrow('numeric loopback');
  });
});
