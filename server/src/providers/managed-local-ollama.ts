import { isRestrictedInference } from '../lib/local-only-policy.js';
import { Agent, fetch as undiciFetch } from 'undici';
import { OpenAICompatProvider } from './openai-compat.js';
import { ensureLocalOllamaReady, localOllamaPort, LocalOllamaError } from '../services/local-ollama.js';

// Never inherit the process/global dispatcher or a configured relay for the
// managed loopback data path. Limit this transport to one concurrent connection.
const direct = new Agent({ connections: 1, pipelining: 1 });

/** Reuse the established OpenAI-compatible stream/tool codec, but revalidate
 * the registered local revision immediately before each actual chat dispatch.
 * This is a guard against stale registrations, not an atomic tag lock or proof
 * of the daemon's own network egress policy. */
export class ManagedLocalOllamaProvider extends OpenAICompatProvider {
  constructor(private readonly endpoint: string, private readonly tag: string,
    private readonly digest: string, private readonly requiredTokens: number) {
    super({ platform: 'custom', name: 'Managed local Ollama', baseUrl: endpoint, keyless: true, timeoutMs: 120_000 });
  }

  protected override async providerFetch(url: string, init: RequestInit, _timeoutMs: number): Promise<Response> {
    const expectedEndpoint = 'http://127.0.0.1:' + localOllamaPort() + '/v1';
    if (this.endpoint !== expectedEndpoint || url !== expectedEndpoint + '/chat/completions' || init.method !== 'POST') {
      throw Object.assign(new Error('Managed local Ollama endpoint changed or unsupported operation.'), { status: 503, code: 'local_endpoint_changed' });
    }
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    if (!body || typeof body !== 'object' || (body as { model?: unknown }).model !== this.tag) {
      throw Object.assign(new Error('Managed local Ollama model identity mismatch.'), { status: 503, code: 'local_model_changed' });
    }
    if (isRestrictedInference()) {
      const messages = (body as { messages?: unknown }).messages;
      // Do not forward remote image URLs or unqualified media to the daemon.
      if (!Array.isArray(messages) || messages.some(message => {
        const content = message?.content;
        return content != null && typeof content !== 'string' && (!Array.isArray(content) || content.some(block => block?.type !== 'text' || typeof block.text !== 'string'));
      })) throw Object.assign(new Error('Restricted local inference currently supports text and tool history only.'), { status: 422, code: 'local_media_unsupported' });
    }
    try {
      const model = await ensureLocalOllamaReady(this.tag, this.digest, this.requiredTokens, init.signal ?? undefined);
      if (model.state !== 'resident' || model.contextWindow === undefined) {
        throw new LocalOllamaError(503, 'local_not_ready', 'Local model is not resident with a measured context. Warm it up first.');
      }
      if (this.requiredTokens > model.contextWindow) {
        throw new LocalOllamaError(413, 'local_context_exceeded', 'Request exceeds measured local context allocation.');
      }
      if (Array.isArray((body as { tools?: unknown }).tools)
        && ((body as { tools: unknown[] }).tools.length > 0) && !model.supportsTools) {
        throw new LocalOllamaError(422, 'local_tools_unsupported', 'Local model does not advertise tool support.');
      }
    } catch (err) {
      // Preserve the marked abort reason used by the shared fallback loop.
      if (init.signal?.aborted) throw init.signal.reason;
      if (err instanceof LocalOllamaError) {
        // A stale/missing/not-ready model is a route availability problem, not
        // a failed client key; other eligible routes may still serve.
        throw Object.assign(new Error(err.message), { status: err.status === 413 ? 413 : err.status === 422 ? 422 : 503, code: err.code });
      }
      throw err;
    }
    const headers = new Headers(init.headers);
    headers.delete('authorization');
    headers.delete('proxy-authorization');
    try {
      const response = await undiciFetch(url, { ...init, headers, redirect: 'manual', dispatcher: direct } as Parameters<typeof undiciFetch>[1]);
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw Object.assign(new Error('Managed local Ollama redirected; refusing to follow.'), { status: 502, code: 'local_redirect' });
      }
      return response as unknown as Response;
    } catch (err) {
      if (init.signal?.aborted) throw init.signal.reason;
      throw err;
    }
  }
}
