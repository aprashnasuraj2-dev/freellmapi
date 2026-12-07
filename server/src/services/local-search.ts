import http from 'node:http';
import type { SearchHit, SearchOptions, SearchResponse } from './search.js';

// Self-hosted SearXNG is a separate search-index layer. Obscura reads pages;
// it is not itself a search engine. No provider credential leaves this app.
let active = 0;
function endpoint(): URL | undefined {
  const raw = process.env.FREELLMAPI_SEARXNG_URL;
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port
      || url.pathname !== '/search' || url.username || url.password || url.search || url.hash) return undefined;
    return url;
  } catch { return undefined; }
}
export function localSearchConfigured(): boolean { return !!endpoint(); }

export async function runLocalSearch(raw: string, opts: SearchOptions = {}): Promise<SearchResponse> {
  const url = endpoint();
  if (!url) throw Error('Configure a self-hosted SearXNG JSON endpoint on numeric loopback.');
  const query = raw.trim();
  if (!query || query.length > 400) throw Error('Search query must contain 1–400 characters.');
  if (active >= 2) throw Error('Local search is busy.');
  const requested = opts.maxResults ?? 5;
  const max = Number.isFinite(requested) ? Math.max(1, Math.min(20, Math.floor(requested))) : 5;
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('categories', opts.topic === 'news' ? 'news' : 'general');
  const signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(opts.signal ? [opts.signal] : [])]);
  signal.throwIfAborted();
  active++;
  try {
    const data = await new Promise<unknown>((resolve, reject) => {
      const req = http.get(url, { agent: false, signal, headers: { Accept: 'application/json' } }, res => {
        res.once('aborted', () => reject(Error('Local search response was interrupted.')));
        res.once('error', reject);
        if (res.statusCode !== 200) {
          res.resume();
          reject(Error('Local search returned HTTP ' + res.statusCode + '. Enable JSON output in SearXNG.'));
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 1024 * 1024) { reject(Error('Local search response exceeded the size limit.')); res.destroy(); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
          catch { reject(Error('Invalid JSON from local search.')); }
        });
      });
      req.on('error', reject);
    });
    const rows = (data as { results?: unknown } | null)?.results;
    if (!Array.isArray(rows)) throw Error('Local search did not return a result list.');
    const results: SearchHit[] = [];
    const seen = new Set<string>();
    for (const item of rows.slice(0, 100)) {
      if (!item || typeof item.url !== 'string' || item.url.length > 2048) continue;
      let link: URL;
      try { link = new URL(item.url); } catch { continue; }
      if (!['http:', 'https:'].includes(link.protocol) || link.username || link.password || seen.has(link.href)) continue;
      seen.add(link.href);
      results.push({ title: typeof item.title === 'string' ? item.title.slice(0, 300) : link.hostname, url: link.href,
        content: typeof item.content === 'string' ? item.content.slice(0, 1200) : '',
        score: typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0 });
      if (results.length >= max) break;
    }
    return { query, results, provider: 'local-searxng', engine: 'searxng' };
  } finally { active--; }
}
