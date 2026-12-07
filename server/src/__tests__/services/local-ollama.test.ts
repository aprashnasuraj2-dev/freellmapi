import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverLocalOllama, inspectLocalOllamaModel, warmLocalOllama, ensureLocalOllamaReady } from '../../services/local-ollama.js';
import { createApp } from '../../app.js';
import { getDb, initDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { runCustomModelSync } from '../../services/custom-model-sync.js';
import { registerCustomModels } from '../../services/custom-model-register.js';
import { clearAllCooldowns, resetLeases, resetKeyLocalityCache } from '../../services/ratelimit.js';
import { localOllamaSlot, tryAcquireLocalOllamaSlot } from '../../lib/local-ollama-slot.js';
import { clearAllPenalties } from '../../services/router.js';
import { resetModelFailureWindows } from '../../lib/fallback-loop.js';

const DIGEST = 'a'.repeat(64);
const TAG = 'qwen3:4b';
const LOCAL = { model: TAG, digest: DIGEST, size: 123456789 };
let fixture: http.Server;
let resident = false;
let generationCount = 0;
let chatCount = 0;
let primaryCalls: Map<string, number>;
let primarySuccess = false;
let proxyCalls = 0;
let holdNextChat = false;
let holdStreamAfterFirst = false;
let runtimeContext = 4096;
let onChatStarted: (() => void) | undefined;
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
  primarySuccess = false;
  proxyCalls = 0;
  holdNextChat = false;
  holdStreamAfterFirst = false;
  runtimeContext = 4096;
  onChatStarted = undefined;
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
    if (req.url?.startsWith('http://') || req.url?.startsWith('https://')) {
      proxyCalls++;
      res.statusCode = 502;
      reply({ error: 'unexpected proxy request' });
      return;
    }
    if (redirect) { res.writeHead(302, { Location: '/api/generate' }); res.end(); return; }
    if (req.url === '/api/tags') {
      reply({ models: [{ ...LOCAL, digest: currentDigest }, { model: 'qwen:cloud', digest: DIGEST, size: 100 }, { model: 'remote-tag', digest: DIGEST, size: 100, remote_host: 'https://example.invalid' }, { model: 'unknown', size: 200 }] });
    } else if (req.url === '/api/ps') {
      reply({ models: resident ? [{ ...LOCAL, digest: currentDigest, context_length: runtimeContext, size_vram: 200 }] : [] });
    } else if (req.url === '/api/show' && body.model === TAG) {
      reply({ details: { format: 'gguf' }, capabilities: ['completion', 'tools'], model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 32768 } });
    } else if (req.url?.startsWith('/primary/') && req.url.endsWith('/v1/chat/completions')) {
      primaryCalls.set(req.url, (primaryCalls.get(req.url) ?? 0) + 1);
      if (primarySuccess) {
        reply({ id: 'primary-fixture', object: 'chat.completion', created: 1, model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'Primary fixture answer.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
        return;
      }
      res.statusCode = 429;
      res.setHeader('Retry-After', '60');
      reply({ error: { message: 'rate limit reached', type: 'rate_limit_error' } });
    } else if (req.url === '/v1/chat/completions') {
      chatCount++;
      lastChatAuthorization = req.headers.authorization;
      if (holdNextChat) {
        holdNextChat = false;
        onChatStarted?.();
        return; // client cancellation closes this deliberately stalled response
      }
      if (body.stream) {
        res.setHeader('Content-Type', 'text/event-stream');
        const frame = (delta: unknown, finish: string | null) => res.write('data: ' + JSON.stringify({
          id: 'local-stream-fixture', object: 'chat.completion.chunk', created: 1, model: TAG,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) + '\n\n');
        if (Array.isArray(body.tools) && body.tools.length) {
          frame({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name: 'get_status', arguments: '{"id":' } }] }, null);
          frame({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, null);
          frame({}, 'tool_calls');
        } else {
          frame({ role: 'assistant', content: 'Local stream answer.' }, null);
          if (holdStreamAfterFirst) return;
          frame({}, 'stop');
        }
        res.end('data: [DONE]\n\n');
        return;
      }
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
  async function withDashboard(run: (post: (path: string, body: unknown, token?: string, headers?: Record<string, string>, signal?: AbortSignal) => Promise<Response>, token: string) => Promise<void>) {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    // Each in-memory DB reuses numeric key IDs; runtime maps outlive it.
    // Clear the previous fixture's cooldowns before registering new keys.
    clearAllCooldowns();
    // Prior fixture model IDs are also reused, so their ranking penalties
    // and failure windows must not determine the next fixture's route order.
    clearAllPenalties();
    resetModelFailureWindows();
    resetLeases();
    resetKeyLocalityCache();
    const token = mintDashboardToken();
    const app = createApp();
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no dashboard port');
    const post = (path: string, body: unknown, auth?: string, headers?: Record<string, string>, signal?: AbortSignal) => fetch('http://127.0.0.1:' + address.port + (path.startsWith('/') ? path : '/api/keys/local-ollama/' + path), {
      method: 'POST', signal, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}), ...(path === '/v1/messages' ? { 'anthropic-version': '2023-06-01' } : {}), ...headers }, body: JSON.stringify(body),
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

  // Preserve the original 20 Messages cases above. Add four wire-shape
  // families (20 each), using real ingress, routing and loopback transports.
  // This is deterministic fixture qualification, not actual Qwen performance.
  it.each(['chat-json', 'responses-json', 'messages-tool-sse', 'chat-tool-sse'] as const)(
    'runs 20 independent primary 429 to managed local fallback cases: %s', async family => {
      await withDashboard(async (post, token) => {
        resident = true;
        const added = await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token);
        expect(added.status).toBe(201);
        const localId = (await added.json()).models[0].modelDbId;
        const db = getDb();
        const addr = fixture.address();
        if (!addr || typeof addr === 'string') throw new Error('missing fixture port');
        const toolStream = family.endsWith('tool-sse');
        const anthropic = family === 'messages-tool-sse';
        const responses = family === 'responses-json';
        const schema = { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] };
        for (let i = 0; i < 20; i++) {
          const suffix = family + '-' + i;
          const base = 'http://127.0.0.1:' + addr.port + '/primary/' + suffix + '/v1';
          const primary = registerCustomModels(db, base, 'no-key', 'Primary ' + suffix, undefined,
            [{ modelId: 'primary-' + suffix, displayName: null, supportsTools: toolStream,
              supportsVision: false, contextWindow: 4096 }]);
          // Profiles are limited to 20 characters; use a compact family ID.
          const familyId = { 'chat-json': 'cj', 'responses-json': 'rj', 'messages-tool-sse': 'mt', 'chat-tool-sse': 'ct' }[family];
          const name = 'fb-' + familyId + '-' + i;
          const profileResponse = await post('/api/profiles', { name, empty: true }, token);
          expect(profileResponse.status, suffix + ': ' + (profileResponse.status !== 201 ? await profileResponse.clone().text() : '')).toBe(201);
          const profile = await profileResponse.json();
          db.prepare("UPDATE profiles SET routing_strategy = 'priority' WHERE id = ?").run(profile.id);
          const entry = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)');
          entry.run(profile.id, primary.registered[0]!.modelDbId, 1);
          entry.run(profile.id, localId, 2);
          const model = 'auto:' + name;
          const prompt = 'Fixture ' + suffix + '. ' + 'context '.repeat(i * 3)
            + (toolStream ? ' Call get_status for id 1.' : ' Return an answer.');
          const path = responses ? '/v1/responses' : anthropic ? '/v1/messages' : '/v1/chat/completions';
          const request = responses
            ? { model, input: prompt, max_output_tokens: 64 }
            : { model, max_tokens: 128, stream: toolStream, messages: [{ role: 'user', content: prompt }],
                ...(toolStream ? { tools: anthropic
                  ? [{ name: 'get_status', input_schema: schema }]
                  : [{ type: 'function', function: { name: 'get_status', parameters: schema } }] } : {}) };
          const response = await post(path, request, getUnifiedApiKey());
          const raw = await response.text();
          expect(response.status, suffix + ': ' + raw.slice(0, 300)).toBe(200);
          if (!toolStream) {
            expect(response.headers.get('X-Routed-Via')).toContain(TAG);
            expect(raw).toContain('Local fixture answer.');
            expect(raw).not.toContain('Primary fixture answer.');
          } else {
            const frames = raw.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
            if (anthropic) {
              const starts = frames.filter(frame => frame.type === 'content_block_start' && frame.content_block?.type === 'tool_use');
              expect(starts).toHaveLength(1);
              expect(starts[0].content_block.name).toBe('get_status');
              const argumentsJson = frames.filter(frame => frame.type === 'content_block_delta' && frame.delta?.type === 'input_json_delta')
                .map(frame => frame.delta.partial_json).join('');
              expect(JSON.parse(argumentsJson)).toEqual({ id: 1 });
              expect(frames.filter(frame => frame.type === 'message_stop')).toHaveLength(1);
            } else {
              const choices = frames.flatMap(frame => frame.choices ?? []);
              const calls = choices.flatMap(choice => choice.delta?.tool_calls ?? []);
              expect(calls).toHaveLength(1);
              expect(calls[0].function.name).toBe('get_status');
              expect(JSON.parse(calls[0].function.arguments)).toEqual({ id: 1 });
              expect(choices.filter(choice => choice.finish_reason).map(choice => choice.finish_reason)).toEqual(['tool_calls']);
              expect(raw).toContain('data: [DONE]');
            }
          }
          expect(primaryCalls.get('/primary/' + suffix + '/v1/chat/completions'), suffix).toBe(1);
          expect(chatCount, suffix).toBe(i + 1);
          expect(localOllamaSlot(addr.port), suffix).toBeUndefined();
        }
        expect(primaryCalls.size).toBe(20);
        expect(chatCount).toBe(20);
        expect(lastChatAuthorization).toBeUndefined();
        expect(proxyCalls).toBe(0);
      });
    }, 45_000,
  );

  it.each(['local-only', 'free-only'])('isolates %s chat, Messages and Responses from an unchecked primary and replay caches', async policy => {
    await withDashboard(async (post, token) => {
      resident = true;
      primarySuccess = true;
      const registered = await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token);
      expect(registered.status).toBe(201);
      const localId = (await registered.json()).models[0].modelDbId;
      const db = getDb();
      const addr = fixture.address();
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port');
      const base = 'http://127.0.0.1:' + addr.port + '/primary/policy/v1';
      const primary = registerCustomModels(db, base, 'no-key', 'Unchecked primary', undefined,
        [{ modelId: 'unchecked-primary', displayName: null, supportsTools: false, supportsVision: false, contextWindow: 4096 }]);
      const profileResponse = await post('/api/profiles', { name: 'local-policy', empty: true }, token);
      expect(profileResponse.status).toBe(201);
      const profile = await profileResponse.json();
      db.prepare("UPDATE profiles SET routing_strategy = 'priority' WHERE id = ?").run(profile.id);
      const entry = db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)');
      entry.run(profile.id, primary.registered[0]!.modelDbId, 1);
      entry.run(profile.id, localId, 2);
      const preview = await post('/api/fallback/preflight', { model: 'auto:local-policy', mode: policy, minContext: 64, tools: false }, token);
      expect(preview.status).toBe(200);
      expect((await preview.json()).rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ modelId: 'unchecked-primary', result: 'excluded', reasons: expect.arrayContaining(['cost-policy-denied']) }),
        expect.objectContaining({ modelId: TAG, result: 'candidate' }),
      ]));
      expect(chatCount).toBe(0);
      expect(primaryCalls.size).toBe(0);
      expect(localOllamaSlot(addr.port)).toBeUndefined();
      const auth = getUnifiedApiKey();
      const body = { model: 'auto:local-policy', max_tokens: 64, temperature: 0,
        messages: [{ role: 'user', content: 'local policy replay isolation fixture ' + policy }] };
      const replay = { 'X-FreeLLM-Cache': 'force', 'Idempotency-Key': 'local-policy-fixture-' + policy };
      const strict = { ...replay, 'X-FreeLLM-Routing-Policy': policy, 'X-FreeLLM-Compress': 'aggressive' };
      const normal = await post('/v1/chat/completions', body, auth, replay);
      expect(normal.status, await normal.clone().text()).toBe(200);
      expect((await normal.json()).choices[0].message.content).toBe('Primary fixture answer.');
      expect(primaryCalls.get('/primary/policy/v1/chat/completions')).toBe(1);
      // Same body and same replay headers must not return the previous answer.
      const local = await post('/v1/chat/completions', body, auth, strict);
      expect(local.status, await local.clone().text()).toBe(200);
      expect(local.headers.get('X-FreeLLM-Routing-Policy')).toBe(policy);
      expect(local.headers.get('X-FreeLLM-Cache')).not.toBe('HIT');
      expect(local.headers.get('X-Routed-Via')).toContain(TAG);
      expect((await local.json()).choices[0].message.content).toBe('Local fixture answer.');
      const anthropic = await post('/v1/messages', { model: body.model, max_tokens: 64, messages: body.messages }, auth, strict);
      expect(anthropic.status, await anthropic.clone().text()).toBe(200);
      expect((await anthropic.json()).content).toEqual(expect.arrayContaining([{ type: 'text', text: 'Local fixture answer.' }]));
      const responses = await post('/v1/responses', { model: body.model, input: 'local policy Responses fixture ' + policy, max_output_tokens: 64 }, auth, strict);
      expect(responses.status, await responses.clone().text()).toBe(200);
      expect(responses.headers.get('X-Routed-Via')).toContain(TAG);
      expect(chatCount).toBe(3);
      expect(lastChatAuthorization).toBeUndefined();
      expect(primaryCalls.get('/primary/policy/v1/chat/completions')).toBe(1);
      // Exact local-only pins cannot silently substitute another local model.
      // Free-only allows safe fallback, but never the unproven custom route.
      if (policy === 'local-only') {
        const pinned = await post('/v1/chat/completions', { ...body, model: 'unchecked-primary' }, auth, strict);
        expect(pinned.status).toBe(503);
        expect((await pinned.json()).error.code).toBe('local_policy_no_route');
      }
      // A failed local model must not fall back to the unchecked primary.
      currentDigest = 'b'.repeat(64);
      const stale = await post('/v1/chat/completions', body, auth, strict);
      expect(stale.status).not.toBe(200);
      expect(chatCount).toBe(3);
      expect(primaryCalls.get('/primary/policy/v1/chat/completions')).toBe(1);
      // An ordinary request still uses the original cache and not local data.
      const replayed = await post('/v1/chat/completions', body, auth, replay);
      expect(replayed.status).toBe(200);
      expect((await replayed.json()).choices[0].message.content).toBe('Primary fixture answer.');
      expect(proxyCalls).toBe(0);
    });
  }, 30_000);

  it('admits one managed inference at a time, blocks warm-up and releases the slot on cancellation', async () => {
    await withDashboard(async (post, token) => {
      resident = true;
      expect((await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token)).status).toBe(201);
      const auth = getUnifiedApiKey();
      const addr = fixture.address();
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port');
      const strict = { 'X-FreeLLM-Routing-Policy': 'local-only' };
      const body = { model: TAG, max_tokens: 64, messages: [{ role: 'user', content: 'local cancellation fixture' }] };
      holdNextChat = true;
      const started = new Promise<void>(resolve => { onChatStarted = resolve; });
      const controller = new AbortController();
      const first = post('/v1/chat/completions', body, auth, strict, controller.signal).catch(err => err);
      try {
        await Promise.race([started, first.then(() => { throw new Error('first request terminated before dispatch'); })]);
        expect(localOllamaSlot(addr.port)).toMatchObject({ tag: TAG, kind: 'inference' });
        const busy = await post('discover', {}, token);
        expect((await busy.json()).models[0].state).toBe('busy');
        const blockedWarm = await post('warm', { id: TAG, digest: DIGEST, keepAliveSeconds: 300 }, token);
        expect(blockedWarm.status).toBe(409);
        const blockedChat = await post('/v1/chat/completions', body, auth, strict);
        expect(blockedChat.status, await blockedChat.clone().text()).toBe(429);
        expect(chatCount).toBe(1);
        expect(generationCount).toBe(0);
      } finally {
        controller.abort();
        await first;
      }
      await vi.waitFor(() => expect(localOllamaSlot(addr.port)).toBeUndefined(), { timeout: 2000, interval: 20 });
      const recovered = await post('/v1/chat/completions', body, auth, strict);
      expect(recovered.status, await recovered.clone().text()).toBe(200);
      expect(chatCount).toBe(2);
    });
  }, 15_000);

  it('preserves fragmented streamed function arguments and terminal tool-call framing', async () => {
    await withDashboard(async (post, token) => {
      resident = true;
      expect((await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token)).status).toBe(201);
      const response = await post('/v1/chat/completions', {
        model: TAG, stream: true, max_tokens: 128,
        messages: [{ role: 'user', content: 'Call get_status for id 1.' }],
        tools: [{ type: 'function', function: { name: 'get_status', parameters: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } } }],
      }, getUnifiedApiKey(), { 'X-FreeLLM-Routing-Policy': 'local-only' });
      expect(response.status).toBe(200);
      const sse = await response.text();
      expect(sse).toContain('data: [DONE]');
      const frames = sse.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      const choices = frames.flatMap(frame => frame.choices ?? []);
      const calls = choices.flatMap(choice => choice.delta?.tool_calls ?? []);
      expect(calls).toHaveLength(1);
      expect(calls[0].function.name).toBe('get_status');
      expect(JSON.parse(calls[0].function.arguments)).toEqual({ id: 1 });
      expect(choices.filter(choice => choice.finish_reason).map(choice => choice.finish_reason)).toEqual(['tool_calls']);
      expect(chatCount).toBe(1);
      expect(lastChatAuthorization).toBeUndefined();
      expect(proxyCalls).toBe(0);
    });
  });

  it('revalidates reduced runtime allocation before dispatch rather than trusting stored context', async () => {
    await withDashboard(async (post, token) => {
      resident = true;
      expect((await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token)).status).toBe(201);
      runtimeContext = 64;
      const response = await post('/v1/chat/completions', {
        model: TAG, max_tokens: 256, messages: [{ role: 'user', content: 'Context check.' }],
      }, getUnifiedApiKey(), { 'X-FreeLLM-Routing-Policy': 'local-only' });
      expect(response.status).not.toBe(200);
      expect(chatCount).toBe(0);
      expect(primaryCalls.size + proxyCalls).toBe(0);
    });
  });

  it('aborts a stalled local request at the total deadline and releases its slot', async () => {
    await withDashboard(async (post, token) => {
      resident = true;
      expect((await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token)).status).toBe(201);
      vi.stubEnv('GATEWAY_TOTAL_DEADLINE_MS', '1500');
      const auth = getUnifiedApiKey();
      const strict = { 'X-FreeLLM-Routing-Policy': 'local-only' };
      const body = { model: TAG, max_tokens: 64, messages: [{ role: 'user', content: 'Deadline fixture.' }] };
      holdNextChat = true;
      const response = await post('/v1/chat/completions', body, auth, strict, AbortSignal.timeout(8000));
      expect(response.status, await response.clone().text()).toBe(504);
      expect((await response.json()).error.code).toBe('gateway_total_deadline_exceeded');
      expect(chatCount).toBe(1);
      const addr = fixture.address();
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port');
      await vi.waitFor(() => expect(localOllamaSlot(addr.port)).toBeUndefined(), { timeout: 2000, interval: 20 });
      vi.stubEnv('GATEWAY_TOTAL_DEADLINE_MS', '0');
      const recovered = await post('/v1/chat/completions', body, auth, strict);
      expect(recovered.status, await recovered.clone().text()).toBe(200);
      expect(chatCount).toBe(2);
    });
  }, 15_000);

  it('reports a total deadline after streamed content without replay or success framing', async () => {
    await withDashboard(async (post, token) => {
      resident = true;
      expect((await post('register', { models: [{ id: TAG, digest: DIGEST }] }, token)).status).toBe(201);
      vi.stubEnv('GATEWAY_TOTAL_DEADLINE_MS', '1500');
      holdStreamAfterFirst = true;
      const response = await post('/v1/chat/completions', {
        model: TAG, stream: true, max_tokens: 64,
        messages: [{ role: 'user', content: 'Stream deadline fixture.' }],
      }, getUnifiedApiKey(), { 'X-FreeLLM-Routing-Policy': 'local-only' }, AbortSignal.timeout(8000));
      expect(response.status).toBe(200);
      const sse = await response.text();
      expect(sse).toContain('Local stream answer.');
      expect(sse).toContain('gateway_total_deadline_exceeded');
      expect(sse).not.toContain('"finish_reason":"stop"');
      expect(chatCount).toBe(1);
      expect(primaryCalls.size + proxyCalls).toBe(0);
      const addr = fixture.address();
      if (!addr || typeof addr === 'string') throw new Error('missing fixture port');
      await vi.waitFor(() => expect(localOllamaSlot(addr.port)).toBeUndefined(), { timeout: 2000, interval: 20 });
    });
  }, 15_000);

  it('rejects unsupported local-only routes, invalid policy values and Fusion before dispatch', async () => {
    await withDashboard(async (post) => {
      const auth = getUnifiedApiKey();
      const strict = { 'X-FreeLLM-Routing-Policy': 'local-only' };
      for (const path of ['/v1/embeddings', '/v1/completions', '/v1/search', '/v1/decisions', '/api/chat', '/v1beta/models/model:generateContent']) {
        const response = await post(path, {}, auth, strict);
        expect(response.status, path).toBe(403);
        expect((await response.json()).error.code).toBe('local_policy_unsupported');
      }
      const fusion = await post('/v1/chat/completions', { model: 'fusion', messages: [] }, auth, strict);
      expect(fusion.status).toBe(403);
      const invalid = await post('/v1/chat/completions', {}, auth, { 'X-FreeLLM-Routing-Policy': 'local-only, unrestricted' });
      expect(invalid.status).toBe(400);
      expect(chatCount + generationCount + primaryCalls.size + proxyCalls).toBe(0);
    });
  });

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


describe('managed cold-model recovery', () => {
  it('loads an evicted exact tag only under its active inference slot', async () => {
    vi.stubEnv('LOCAL_OLLAMA_AUTO_WARM', '1');
    vi.stubEnv('LOCAL_OLLAMA_AUTO_WARM_CONTEXT', '4096');
    const address = fixture.address();
    if (!address || typeof address === 'string') throw Error('missing fixture port');
    expect((await ensureLocalOllamaReady(TAG, DIGEST, 512)).state).toBe('cold');
    expect(generationCount).toBe(0);
    const release = tryAcquireLocalOllamaSlot(address.port, TAG, 'inference');
    expect(release).toBeDefined();
    try {
      expect(await ensureLocalOllamaReady(TAG, DIGEST, 512)).toMatchObject({ state: 'resident', contextWindow: 4096 });
      expect(generationBody).toMatchObject({ model: TAG, stream: false, options: { num_ctx: 4096 } });
      expect(generationCount).toBe(1);
      expect(localOllamaSlot(address.port)?.kind).toBe('inference');
      await ensureLocalOllamaReady(TAG, DIGEST, 512);
      expect(generationCount).toBe(1);
    } finally { release?.(); }
    expect(localOllamaSlot(address.port)).toBeUndefined();
  });
});
