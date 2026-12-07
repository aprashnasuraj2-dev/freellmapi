import http from 'node:http';
import { localOllamaSlot, tryAcquireLocalOllamaSlot } from '../lib/local-ollama-slot.js';

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const text = (value: unknown): string => typeof value === 'string' ? value : '';
const digestOf = (value: unknown): string | undefined => {
  const digest = text(value).replace(/^sha256:/i, '').toLowerCase();
  return /^[a-f0-9]{64}$/.test(digest) ? digest : undefined;
};
const tagOf = (row: JsonObject): string => text(row.model) || text(row.name);
const remote = (row: JsonObject): boolean =>
  Boolean(row.remote_host || row.remote_model || row.remoteHost || row.remoteModel
    || object(row.details).remote_host || object(row.details).remote_model)
  || /(?:[-:]cloud)(?:$|:)/i.test(tagOf(row));

export class LocalOllamaError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = 'LocalOllamaError';
  }
}

export interface LocalOllamaModel {
  id: string;
  digest?: string;
  modelWindow?: number;
  runtimeContextWindow?: number;
  contextWindow?: number;
  supportsTools: boolean;
  supportsVision: boolean;
  state: 'cold' | 'resident' | 'loading' | 'busy' | 'excluded' | 'unverified';
  selectable: boolean;
  reason?: string;
  sizeBytes?: number;
  vramBytes?: number;
}

const MAX_BODY = 8 * 1024 * 1024;
const MAX_MODELS = 32;


export function localOllamaPort(): number {
  const raw = process.env.LOCAL_OLLAMA_PORT ?? '11434';
  const port = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LocalOllamaError(400, 'invalid_local_port', 'LOCAL_OLLAMA_PORT must be a valid TCP port.');
  }
  return port;
}

/** Fixed numeric loopback, no proxy, no credentials, no redirect following.
 * A local daemon is still a trust boundary: these checks describe its reported
 * inventory, not an OS-level proof that it cannot make external connections. */
function requestJson(port: number, path: string, signal: AbortSignal, body?: JsonObject): Promise<JsonObject> {
  return new Promise<JsonObject>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: payload === undefined ? 'GET' : 'POST',
      signal, agent: false,
      headers: payload === undefined ? { Accept: 'application/json' } : {
        Accept: 'application/json', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          reject(new LocalOllamaError(502, 'invalid_local_response', 'Ollama response exceeded the size limit.'));
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) {
          const missing = res.statusCode === 404 && path === '/api/show';
          reject(new LocalOllamaError(missing ? 404 : 502, missing ? 'missing_model' : 'local_http_error',
            'Ollama ' + path + ' returned HTTP ' + res.statusCode + '.'));
          return;
        }
        try {
          const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid envelope');
          resolve(object(parsed));
        } catch {
          reject(new LocalOllamaError(502, 'invalid_local_response', 'Ollama returned invalid JSON.'));
        }
      });
    });
    req.on('error', reject);
    req.end(payload);
  }).catch((err: unknown) => {
    if (err instanceof LocalOllamaError) throw err;
    if (signal.aborted) throw new LocalOllamaError(504, 'local_timeout', 'Local Ollama operation was cancelled or timed out.');
    throw new LocalOllamaError(503, 'local_offline', 'Cannot reach Ollama on this computer.');
  });
}

function rows(value: JsonObject): JsonObject[] {
  if (!Array.isArray(value.models)) {
    throw new LocalOllamaError(502, 'invalid_local_response', 'Ollama did not return a model list.');
  }
  return value.models.map(object);
}

function modelWindow(info: JsonObject): number | undefined {
  const architecture = text(info['general.architecture']);
  return architecture ? positiveInt(info[architecture + '.context_length']) : undefined;
}

async function describe(port: number, row: JsonObject, running: JsonObject[], signal: AbortSignal): Promise<LocalOllamaModel> {
  const id = tagOf(row);
  const digest = digestOf(row.digest);
  const base = { id, digest, supportsTools: false, supportsVision: false, sizeBytes: positiveInt(row.size) };
  if (remote(row) || !digest || !base.sizeBytes) {
    return { ...base, state: 'excluded', selectable: false, reason: 'Cloud-backed or unverified downloaded model.' };
  }
  let detail: JsonObject;
  try {
    detail = await requestJson(port, '/api/show', signal, { model: id, verbose: false });
  } catch (err) {
    if (signal.aborted) throw err;
    return { ...base, state: 'unverified', selectable: false, reason: 'Model details unavailable.' };
  }
  const capabilities = Array.isArray(detail.capabilities) ? detail.capabilities : [];
  if (remote(detail) || text(object(detail.details).format) !== 'gguf' || !capabilities.includes('completion')) {
    return { ...base, state: 'excluded', selectable: false, reason: 'Not a verified downloaded GGUF completion model.' };
  }
  const active = running.find(r => tagOf(r) === id && digestOf(r.digest) === digest);
  const ceiling = modelWindow(object(detail.model_info));
  const allocation = positiveInt(active?.context_length);
  return {
    ...base, supportsTools: capabilities.includes('tools'), supportsVision: capabilities.includes('vision'),
    modelWindow: ceiling, runtimeContextWindow: allocation,
    contextWindow: ceiling !== undefined && allocation !== undefined ? Math.min(ceiling, allocation) : undefined,
    vramBytes: positiveInt(active?.size_vram),
    state: localOllamaSlot(port)?.kind === 'warm' && localOllamaSlot(port)?.tag === id ? 'loading' : active ? 'resident' : 'cold',
    selectable: true,
  };
}

export async function discoverLocalOllama(signal?: AbortSignal) {
  const port = localOllamaPort();
  const deadline = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
  const [tags, ps] = await Promise.all([
    requestJson(port, '/api/tags', deadline), requestJson(port, '/api/ps', deadline),
  ]);
  const installed = rows(tags).filter(r => {
    const id = tagOf(r);
    return id.length > 0 && id.length <= 256;
  });
  const unique = [...new Map(installed.map(r => [tagOf(r), r])).values()];
  const running = rows(ps);
  const models: LocalOllamaModel[] = [];
  for (let i = 0; i < Math.min(unique.length, MAX_MODELS); i += 4) {
    models.push(...await Promise.all(unique.slice(i, Math.min(i + 4, MAX_MODELS)).map(r => describe(port, r, running, deadline))));
  }
  const slot = localOllamaSlot(port);
  // Only the UI inventory reports inference busy. Internal pre-dispatch
  // inspection must still report residency to the owner of that very slot.
  const inventory = models.map(model => slot?.kind === 'inference' && slot.tag === model.id && model.selectable
    ? { ...model, state: 'busy' as const } : model);
  return { baseUrl: 'http://127.0.0.1:' + port + '/v1', models: inventory, truncated: unique.length > MAX_MODELS };
}

async function exactModel(port: number, id: string, digest: string, signal: AbortSignal) {
  const [tags, ps] = await Promise.all([
    requestJson(port, '/api/tags', signal), requestJson(port, '/api/ps', signal),
  ]);
  const row = rows(tags).find(r => tagOf(r) === id);
  if (!row) throw new LocalOllamaError(404, 'missing_model', 'The exact installed Ollama tag is missing.');
  if (digestOf(row.digest) !== digest) throw new LocalOllamaError(409, 'model_changed', 'The model digest changed. Refresh discovery.');
  const model = await describe(port, row, rows(ps), signal);
  if (!model.selectable) throw new LocalOllamaError(422, 'local_model_unverified', model.reason ?? 'Model is not verified.');
  return model;
}

export async function inspectLocalOllamaModel(id: string, digest: string, signal?: AbortSignal) {
  return exactModel(localOllamaPort(), id, digest, AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]));
}

/** Optional cold-start recovery inside an existing managed inference lease.
 * Do not pull models, change tags, enlarge context automatically, or warm an
 * unrelated model. The daemon controls residency and may still evict it.
 */
export async function ensureLocalOllamaReady(id: string, digest: string, requiredTokens: number, signal?: AbortSignal) {
  const port = localOllamaPort();
  const model = await inspectLocalOllamaModel(id, digest, signal);
  if (model.state === 'resident' || process.env.LOCAL_OLLAMA_AUTO_WARM !== '1') return model;
  const slot = localOllamaSlot(port);
  if (slot?.kind !== 'inference' || slot.tag !== id || model.state !== 'cold') return model;
  const raw = process.env.LOCAL_OLLAMA_AUTO_WARM_CONTEXT ?? '4096';
  const numCtx = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(numCtx) || numCtx < 512 || numCtx > 131072
    || model.modelWindow === undefined || numCtx > model.modelWindow || numCtx < requiredTokens) {
    throw new LocalOllamaError(413, 'local_context_exceeded', 'Configured local warm-up context is insufficient or unverified.');
  }
  const deadline = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
  const loaded = await requestJson(port, '/api/generate', deadline, {
    model: id, stream: false, keep_alive: 3600, options: { num_ctx: numCtx },
  });
  if (loaded.done !== true || localOllamaSlot(port) !== slot) {
    throw new LocalOllamaError(503, 'local_not_ready', 'Local model load did not complete under its inference lease.');
  }
  const after = await exactModel(port, id, digest, deadline);
  if (localOllamaSlot(port) !== slot || after.state !== 'resident' || after.contextWindow === undefined || after.contextWindow < requiredTokens) {
    throw new LocalOllamaError(503, 'local_not_ready', 'Local model residency or context could not be confirmed after loading.');
  }
  return after;
}

/** Explicit opt-in, a fixed harmless probe, never a user prompt. Check the
 * tag/digest before and after; resident state alone is not an inference pass. */
export async function warmLocalOllama(id: string, digest: string, keepAliveSeconds: number, numCtx?: number, signal?: AbortSignal) {
  const port = localOllamaPort();
  const release = tryAcquireLocalOllamaSlot(port, id, 'warm');
  if (!release) throw new LocalOllamaError(409, 'local_busy', 'Local Ollama is already serving an inference or warm-up request.');
  const deadline = AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
  try {
    const before = await exactModel(port, id, digest, deadline);
    if (numCtx !== undefined && (before.modelWindow === undefined || numCtx > before.modelWindow)) {
      throw new LocalOllamaError(422, 'invalid_local_context', 'Requested context exceeds the known model ceiling or the ceiling is unknown.');
    }
    const result = await requestJson(port, '/api/generate', deadline, {
      model: id, prompt: 'Reply with OK.', stream: false, keep_alive: keepAliveSeconds,
      options: { num_predict: 64, ...(numCtx === undefined ? {} : { num_ctx: numCtx }) },
    });
    const count = positiveInt(result.eval_count);
    if (result.done !== true || count === undefined) {
      throw new LocalOllamaError(502, 'local_probe_failed', 'Ollama did not report completed token generation.');
    }
    const after = await exactModel(port, id, digest, deadline);
    if (after.runtimeContextWindow === undefined) {
      throw new LocalOllamaError(502, 'local_probe_failed', 'Generation completed but active context could not be verified.');
    }
    const evalDurationNs = positiveInt(result.eval_duration);
    const promptTokens = positiveInt(result.prompt_eval_count);
    const promptDurationNs = positiveInt(result.prompt_eval_duration);
    return { ...after, state: 'resident' as const, generatedTokens: count, loadDurationNs: positiveInt(result.load_duration),
      totalDurationNs: positiveInt(result.total_duration), evalDurationNs, promptTokens, promptDurationNs,
      generationTokensPerSecond: evalDurationNs ? count * 1e9 / evalDurationNs : undefined,
      promptTokensPerSecond: promptTokens && promptDurationNs ? promptTokens * 1e9 / promptDurationNs : undefined,
      requestedContext: numCtx };
  } finally {
    release();
  }
}
