import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discoverLocalOllama, inspectLocalOllamaModel, warmLocalOllama } from '../../services/local-ollama.js';

const DIGEST = 'a'.repeat(64);
const TAG = 'qwen3:4b';
const LOCAL = { model: TAG, digest: DIGEST, size: 123456789 };
let fixture: http.Server;
let resident = false;
let generationCount = 0;
let generationBody: Record<string, unknown>;
let currentDigest = DIGEST;
let returnEmptyGeneration = false;
let redirect = false;

beforeEach(async () => {
  resident = false;
  generationCount = 0;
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
