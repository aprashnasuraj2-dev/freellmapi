import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverLocalOllama, inspectLocalOllamaModel, warmLocalOllama } from '../../services/local-ollama.js';
import { createApp } from '../../app.js';
import { getDb, initDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { runCustomModelSync } from '../../services/custom-model-sync.js';
import { registerCustomModels } from '../../services/custom-model-register.js';

const DIGEST = 'a'.repeat(64);
const TAG = 'qwen3:4b';
const LOCAL = { model: TAG, digest: DIGEST, size: 123456789 };
let fixture: http.Server;
let resident = false;
let generationCount = 0;
let chatCount = 0;
let primaryCalls: Map<string, number>;
let lastChatAuthorization: string | undefined;
let generationBody: Record<string, unknown>;
let currentDigest = DIGEST;
let returnEmptyGeneration = false;
let redirect = false;

beforeEach(async () => {
  resident = false;
  generationCount = 0;
  chatCount = 0;
  primaryCalls = new Map();
  lastChatAuthorization = undefined;
  generationBody = {};
  currentDigest = DIGEST;
  returnEmptyGeneration = false;
  redirect = false;
  fixture = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const part of req) chunks.push(Buffer.from(part));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const reply = (value: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
    if (redirect) { res.writeHead(302, { Location: '/api/generate' }); res.end(); return; }
    if (req.url === '/api/tags') {
      reply({ models: [{ ...LOCAL, digest: currentDigest }, { model: 'qwen:cloud', digest: DIGEST, size: 100 }, { model: 'remote-tag', digest: DIGEST, size: 100, remote_host: 'https://example.invalid' }, { model: 'unknown', size: 200 }] });
    } else if (req.url === '/api/ps') {
      reply({ models: resident ? [{ ...LOCAL, digest: currentDigest, context_length: 4096, size_vram: 200 }] : [] });
    } else if (req.url === '/api/show' && body.model === TAG) {
      reply({ details: { format: 'gguf' }, capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 32768 } });
    } else if (req.url?.startsWith('/primary/') && req.url.endsWith('/v1/chat/completions')) {
      primaryCalls.set(req.url, (primaryCalls.get(req.url) ?? 0) + 1);
      res.statusCode = 429;
      res.setHeader('Retry-After', '60');
      reply({ error: { message: 'rate limit reached', type: 'rate_limit_error' } });
    } else if (req.url === '/v1/chat/completions') {
      chatCount++;
      lastChatAuthorization = req.headers.authorization;
      reply({ id: 'local-fixture', object: 'chat.completion', created: 1, model: TAG,
        choices: [{ index: 0, message: { role: 'assistant', content: 'Local fixture answer.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    } else if (req.url === '/api/generate') {
      generationCount++;
      generationBody = body;
      resident = true;
      reply({ done: true, eval_count: returnEmptyGeneration ? 0 : 3, load_duration: 42 });
    } else { res.statusCode = 404; reply({ error: 'missing' }); }
  });
  await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
  const addr = fixture.address();
  if (!addr || typeof addr === 'string') throw new Error('no fixture port');
  vi.stubEnv('LOCAL_OLLAMA_PORT', String(addr.port));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  fixture.closeAllConnections();
  await new Promise<void>(resolve => fixture.close(() => resolve()));
});

describe('native Ollama dashboard integration', () => {
  async function withDashboard(run: (post: (path: string, body: unknown, token?: string) => Promise<Response>, token: string) => Promise<void>) {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    const token = mintDashboardToken();
    const app = createApp();
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no dashboard port');
    const post = (path: string, body: unknown, auth?: string) => fetch('http://127.0.0.1:' + address.port + (path.startsWith('/') ? path : '/api/keys/local-ollama/' + path), {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}), ...(path === '/v1/messages' ? { 'anthropic-version': '2023-06-01' } : {}) }, body: JSON.stringify(body),
    });
    try { await run(post, token); } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }

  it('requires dashboard authorization and rejects stale/cloud identities before registration', async () => {
    await withDashboard(async (post, token) => {
      expect((await post('discover', {})).status).toBe(401);
      expect((await post('discover', {}, getUnifiedApiKey())).status).toBe(401);
      expect((await post('register', { models: [{ id: TAG, digest: 'b'.repeat(64) }] }, token)).status).toBe(409);
      expect((await post('register', { models: [{ id: 'qwen:cloud', digest: DIGEST }] }, token)).status).toBe(422);
      expect(getDb().prepare('SELECT COUNT(*) AS n FROM local_ollama_models').get()).toEqual({ n: 0 });
    });
  });

  it('runs 20 independent controlled primary 429 to managed local fallback turns through the real Messages API', async () => {
    await withDashboard(async (post, token) => {
      resident = true;
      const added = await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token);
      expect(added.status).toBe(201);
      const local = await added.json();
      const localId = local.models[0].modelDbId;
      const db = getDb();
      const addr = fixture.address();
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port');
      for (let i = 0; i < 20; i++) {
        // Independent fixture routes isolate quota cooldowns. The real router,
        // provider HTTP transport, unified auth and Anthropic codec all run.
        const base = 'http://127.0.0.1:' + addr.port + '/primary/' + i + '/v1';
        const primary = registerCustomModels(db, base, 'no-key', 'Fixture primary ' + i, undefined,
          [{ modelId: 'primary-fixture-' + i, displayName: null, supportsTools: false, supportsVision: false, contextWindow: 4096 }]);
        const name = 'local-fb-' + i;
        const profileResponse = await post('/api/profiles', { name, empty: true }, token);
        expect(profileResponse.status, 'profile ' + i + ': ' + (profileResponse.status !== 201 ? await profileResponse.clone().text() : '')).toBe(201);
        const profile = await profileResponse.json();
        db.prepare("UPDATE profiles SET routing_strategy = 'priority' WHERE id = ?").run(profile.id);
        const entry = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)');
        entry.run(profile.id, primary.registered[0]!.modelDbId, 1);
        entry.run(profile.id, localId, 2);
        const response = await post('/v1/messages', { model: 'auto:' + name, max_tokens: 64,
          messages: [{ role: 'user', content: 'Fixture request ' + i }] }, getUnifiedApiKey());
        expect(response.status, 'fixture ' + i + ': ' + (response.status !== 200 ? await response.clone().text() : '')).toBe(200);
        expect(response.headers.get('X-Routed-Via')).toContain(TAG);
        const body = await response.json();
        expect(body.content).toEqual(expect.arrayContaining([{ type: 'text', text: 'Local fixture answer.' }]));
        expect(primaryCalls.get('/primary/' + i + '/v1/chat/completions')).toBe(1);
      }
      expect(chatCount).toBe(20);
      expect(lastChatAuthorization).toBeUndefined();
      // A changed revision must not be forwarded to the local chat endpoint.
      currentDigest = 'b'.repeat(64);
      const denied = await post('/v1/messages', { model: TAG, max_tokens: 64,
        messages: [{ role: 'user', content: 'Do not send to a replaced model.' }] }, getUnifiedApiKey());
      expect(denied.status).not.toBe(200);
      expect(chatCount).toBe(20);
    });
  }, 30_000);

  it('persists the exact revision, updates measured context after warm-up, and skips generic discovery', async () => {
    await withDashboard(async (post, token) => {
      const discovered = await post('discover', {}, token);
      expect(discovered.status).toBe(200);
      expect((await discovered.json()).models[0]).toMatchObject({ id: TAG, digest: DIGEST, registered: false });
      const response = await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ created: 1 });
      const row = () => getDb().prepare(`
        SELECT l.digest, l.model_context_window, l.runtime_context_window, m.context_window, m.supports_tools, m.supports_vision
        FROM local_ollama_models l JOIN models m ON m.id = l.model_db_id WHERE m.model_id = ?
      `).get(TAG);
      expect(row()).toEqual({ digest: DIGEST, model_context_window: 32768, runtime_context_window: null, context_window: null, supports_tools: 1, supports_vision: 0 });
      const warmed = await post('warm', { id: TAG, digest: DIGEST, keepAliveSeconds: 300 }, token);
      expect(warmed.status).toBe(200);
      expect(row()).toMatchObject({ runtime_context_window: 4096, context_window: 4096 });
      expect(await runCustomModelSync(getDb())).toMatchObject({ endpoints: 1, added: 0, failures: [] });
      currentDigest = 'b'.repeat(64);
      const changed = await post('discover', {}, token);
      expect((await changed.json()).models[0]).toMatchObject({ registered: true, identityChanged: true, selectable: false, registeredDigest: DIGEST });
      expect(row()).toMatchObject({ digest: DIGEST });
    });
  });
});

describe('native local Ollama', () => {
  it('distinguishes model ceiling from active allocation and excludes cloud/unknown tags', async () => {
    const cold = await discoverLocalOllama();
    expect(cold.models[0]).toMatchObject({ id: TAG, digest: DIGEST, state: 'cold', modelWindow: 32768, supportsTools: true, supportsVision: false, selectable: true });
    expect(cold.models[0]?.contextWindow).toBeUndefined();
    expect(cold.models.slice(1).map(m => m.selectable)).toEqual([false, false, false]);
    resident = true;
    const loaded = await discoverLocalOllama();
    expect(loaded.models[0]).toMatchObject({ state: 'resident', runtimeContextWindow: 4096, contextWindow: 4096, modelWindow: 32768 });
  });

  it('performs a real generation probe, passes keep-alive and reports actual context', async () => {
    const result = await warmLocalOllama(TAG, DIGEST, 600, 8192);
    expect(generationBody).toMatchObject({ model: TAG, stream: false, keep_alive: 600, options: { num_ctx: 8192, num_predict: 64 } });
    expect(result).toMatchObject({ generatedTokens: 3, requestedContext: 8192, runtimeContextWindow: 4096, contextWindow: 4096, state: 'resident' });
  });

  it('rejects stale digests, missing tags and cloud models before generation', async () => {
    currentDigest = 'b'.repeat(64);
    await expect(warmLocalOllama(TAG, DIGEST, 300)).rejects.toMatchObject({ code: 'model_changed' });
    await expect(warmLocalOllama('missing', DIGEST, 300)).rejects.toMatchObject({ code: 'missing_model' });
    await expect(warmLocalOllama('qwen:cloud', DIGEST, 300)).rejects.toMatchObject({ code: 'local_model_unverified' });
    expect(generationCount).toBe(0);
  });

  it('rejects a load-only response and releases the warm-up slot', async () => {
    returnEmptyGeneration = true;
    await expect(warmLocalOllama(TAG, DIGEST, 300)).rejects.toMatchObject({ code: 'local_probe_failed' });
    returnEmptyGeneration = false;
    await expect(warmLocalOllama(TAG, DIGEST, 300)).resolves.toMatchObject({ generatedTokens: 3 });
  });

  it('does not follow redirects', async () => {
    redirect = true;
    await expect(discoverLocalOllama()).rejects.toMatchObject({ code: 'local_http_error' });
    expect(generationCount).toBe(0);
  });

  it('refuses context beyond the known model ceiling and handles cancelled operations', async () => {
    await expect(warmLocalOllama(TAG, DIGEST, 300, 65536)).rejects.toMatchObject({ code: 'invalid_local_context' });
    const controller = new AbortController();
    controller.abort();
    await expect(inspectLocalOllamaModel(TAG, DIGEST, controller.signal)).rejects.toMatchObject({ code: 'local_timeout' });
    expect(generationCount).toBe(0);
  });
});
