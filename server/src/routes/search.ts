import { Router } from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { listSearchEngines, updateSearchEngine, runSearch, searchStatus, SearchError } from '../services/search.js';
import { localSearchConfigured, runLocalSearch } from '../services/local-search.js';
import { browsePublicPage, localBrowserStatus } from '../services/local-browser.js';
import { isLoopbackRequest } from '../lib/loopback.js';
import { getSyncState } from '../services/catalog-sync.js';

// Dashboard: the Models → Search page (#1174). Engines come from the catalog's
// searchEngines registry (plus custom relays); this lists them with key and
// usage counts and lets the operator switch one off or change the order.
export const searchRouter = Router();

searchRouter.get('/local-browser', (req, res) => {
  if (!isLoopbackRequest(req)) { res.status(403).json({ error: { message: 'Local browser requires local access.' } }); return; }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...localBrowserStatus(), searchConfigured: localSearchConfigured() });
});
searchRouter.post('/local-browser/search', async (req, res) => {
  if (!isLoopbackRequest(req)) { res.status(403).json({ error: { message: 'Local search requires local access.' } }); return; }
  const parsed = z.object({ query: z.string().trim().min(1).max(400) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: { message: 'Provide a search query.' } }); return; }
  const ctrl = new AbortController();
  const close = () => { if (!res.writableEnded) ctrl.abort(); };
  res.once('close', close);
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await runLocalSearch(parsed.data.query, { signal: ctrl.signal })); }
  catch (err) { if (!res.destroyed && !res.headersSent) res.status(502).json({ error: { message: err instanceof Error ? err.message : 'Local search failed.' } }); }
  finally { res.off('close', close); }
});
searchRouter.post('/local-browser/read', async (req, res) => {
  if (!isLoopbackRequest(req)) { res.status(403).json({ error: { message: 'Local browser requires local access.' } }); return; }
  const parsed = z.object({ url: z.string().url().max(2048) }).safeParse(req.body);
  if (!parsed.success) { res.status(400).json({ error: { message: 'Provide a public website URL.' } }); return; }
  const ctrl = new AbortController();
  const close = () => { if (!res.writableEnded) ctrl.abort(); };
  res.once('close', close);
  try { res.setHeader('Cache-Control', 'no-store'); res.json(await browsePublicPage(parsed.data.url, ctrl.signal)); }
  catch (err) { if (!res.destroyed && !res.headersSent) res.status(502).json({ error: { message: err instanceof Error ? err.message : 'Browser failed.' } }); }
  finally { res.off('close', close); }
});

// Dashboard diagnostics only: local catalog/key/cooldown state. No provider
// probes, license changes, catalog enrollment or bypass of the 30-day gate.
searchRouter.get('/status', (_req: Request, res: Response) => {
  const { appliedVersion, appliedTier, lastSyncMs, lastError } = getSyncState();
  res.setHeader('Cache-Control', 'no-store');
  res.json({ ...searchStatus(), catalog: { appliedVersion, appliedTier, lastSyncMs, lastError } });
});

searchRouter.get('/engines', (_req: Request, res: Response) => {
  res.json(listSearchEngines());
});

searchRouter.post('/engines/:id/test', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const parsed = z.object({ query: z.string().trim().min(1).max(400) }).safeParse(req.body);
  if (!Number.isInteger(id) || id <= 0 || !parsed.success) {
    res.status(400).json({ error: { message: 'A valid engine and query are required' } });
    return;
  }
  try {
    res.json(await runSearch(parsed.data.query, { engineRowId: id, maxResults: 1, clientAgent: 'dashboard' }));
  } catch (err: unknown) {
    const status = err instanceof SearchError ? err.status : 502;
    res.status(status).json({ error: { message: err instanceof Error ? err.message : 'Search test failed' } });
  }
});

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  priority: z.number().int().min(0).optional(),
}).refine(p => p.enabled !== undefined || p.priority !== undefined, {
  message: 'Provide enabled and/or priority',
});

searchRouter.patch('/engines/:id', (req: Request, res: Response) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: { message: 'Invalid engine id' } });
    return;
  }
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: { message: parsed.error.issues.map(e => e.message).join(', ') } });
    return;
  }
  if (!updateSearchEngine(id, parsed.data)) {
    res.status(404).json({ error: { message: 'Search engine not found' } });
    return;
  }
  const engine = listSearchEngines().find(e => e.id === id);
  res.json(engine);
});
