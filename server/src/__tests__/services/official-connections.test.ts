import { describe, expect, it, vi } from 'vitest';
import { officialProviderForKey, probeOfficialConnection, parseOpenRouterPriceCatalog, previewOpenRouterCatalog, parseVisibleCatalog, previewOfficialCatalog, parseFreeModelDailyRequests } from '../../services/official-connections.js';

const secret = 'fixture-secret-not-a-real-key';
const mock = (response: Response, google: boolean = true) => ({
  validateGemini: vi.fn(async () => google),
  fetchBalance: vi.fn(async () => response),
});

describe('official connection capability and account checks', () => {
  it('recognizes only direct DeepSeek origins and the existing Gemini adapter', () => {
    expect(officialProviderForKey('google', null)).toBe('gemini');
    expect(officialProviderForKey('custom', 'https://api.deepseek.com/v1')).toBe('deepseek');
    for (const url of ['https://api.deepseek.com.example.invalid', 'https://api.deepseek.com@relay.invalid', 'https://api.deepseek.com/v2', 'http://api.deepseek.com', 'https://api.deepseek.com?redirect=1']) {
      expect(officialProviderForKey('custom', url)).toBeUndefined();
    }
  });

  it('reuses Gemini validation without asserting inference permission', async () => {
    const deps = mock(new Response('{}'));
    const result = await probeOfficialConnection('gemini', secret, undefined, deps);
    expect(result).toMatchObject({ status: 'credential_accepted', inferencePermission: 'unverified', freeEligibility: 'unknown' });
    expect(deps.validateGemini).toHaveBeenCalledWith(secret);
    expect(deps.fetchBalance).not.toHaveBeenCalled();
    deps.validateGemini.mockRejectedValue(new Error(secret));
    const rejected = await probeOfficialConnection('gemini', secret, undefined, deps);
    expect(rejected.status).toBe('inconclusive');
    expect(JSON.stringify(rejected)).not.toContain(secret);
  });

  it('separates granted and paid balance without declaring free inference', async () => {
    const deps = mock(Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.50', granted_balance: '2.50', topped_up_balance: '10.00' }] }));
    const result = await probeOfficialConnection('deepseek', secret, undefined, deps);
    expect(result).toMatchObject({ status: 'balance_available', freeEligibility: 'unknown', inferencePermission: 'unverified',
      balances: [{ currency: 'USD', total: '12.50', granted: '2.50', toppedUp: '10.00' }] });
    expect(deps.validateGemini).not.toHaveBeenCalled();
  });

  it('distinguishes balance, authentication, permission and throttling errors without echoing response bodies', async () => {
    for (const [status, expected] of [[401, 'credential_rejected'], [402, 'insufficient_balance'], [403, 'permission_unverified'], [429, 'throttled'], [503, 'unavailable']] as const) {
      const result = await probeOfficialConnection('deepseek', secret, undefined, mock(new Response(secret, { status })));
      expect(result).toMatchObject({ status: expected, upstreamStatus: status });
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });

  it('does not trust malformed balance payloads or probe a cancelled request', async () => {
    const deps = mock(Response.json({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: secret }] }));
    expect((await probeOfficialConnection('deepseek', secret, undefined, deps)).status).toBe('inconclusive');
    const controller = new AbortController();
    controller.abort();
    deps.fetchBalance.mockClear();
    expect((await probeOfficialConnection('deepseek', secret, controller.signal, deps)).status).toBe('inconclusive');
    expect(deps.fetchBalance).not.toHaveBeenCalled();
  });
});


describe('expanded official API-key metadata probes', () => {
  it('recognizes built-in providers and exact OpenAI origin only', () => {
    for (const provider of ['groq', 'nvidia', 'openrouter'] as const) {
      expect(officialProviderForKey(provider, null)).toBe(provider);
      expect(officialProviderForKey(provider, 'https://relay.invalid/v1')).toBeUndefined();
    }
    expect(officialProviderForKey('custom', 'https://api.openai.com/v1')).toBe('openai');
    for (const base of ['https://api.openai.com.evil.invalid/v1', 'https://api.openai.com@relay.invalid/v1', 'https://api.openai.com/v1?x=1', 'http://api.openai.com/v1']) expect(officialProviderForKey('custom', base)).toBeUndefined();
  });
  it.each(['openai', 'groq', 'nvidia'] as const)('reports only the visible catalog count for %s', async provider => {
    const deps = { ...mock(new Response('{}')), fetchMetadata: vi.fn(async () => Response.json({ data: [{ id: secret }, { id: 'another-model' }] })) };
    const result = await probeOfficialConnection(provider, secret, undefined, deps);
    expect(deps.fetchMetadata).toHaveBeenCalledWith(provider, secret, expect.any(AbortSignal));
    expect(result).toMatchObject({ status: 'credential_accepted', visibleModelCount: 2, inferencePermission: 'unverified', freeEligibility: 'unknown' });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(deps.fetchBalance).not.toHaveBeenCalled();
  });
  it('reports an authenticated free daily counter independently of credit and permissions', async () => {
    const deps = { ...mock(new Response('{}')), fetchMetadata: vi.fn(async () => Response.json({ data: {
      limit: 12, limit_remaining: 3, label: secret, free_model_daily_requests: { limit: 50, used: 38, remaining: 12 },
    } })) };
    const result = await probeOfficialConnection('openrouter', secret, undefined, deps);
    expect(result).toMatchObject({ status: 'credential_accepted', freeEligibility: 'unknown', inferencePermission: 'unverified',
      freeModelDailyRequests: { limit: 50, used: 38, remaining: 12, observedFrom: expect.any(String) } });
    expect(JSON.stringify(result)).not.toContain(secret);
  });
  it('rejects malformed, inconsistent or cross-midnight free allowance snapshots', () => {
    const start = Date.parse('2026-12-07T12:00:00Z');
    for (const row of [null, { limit: 50, used: 1, remaining: 50 }, { limit: '50', used: 1, remaining: 49 },
      { limit: 50, used: -1, remaining: 51 }, { limit: 50, used: 0.5, remaining: 49.5 }]) {
      expect(parseFreeModelDailyRequests(row, start, start + 100)).toBeUndefined();
    }
    expect(parseFreeModelDailyRequests({ limit: 50, used: 51, remaining: 0 }, start, start + 100)).toEqual({
      limit: 50, used: 51, remaining: 0, observedFrom: new Date(start).toISOString(),
    });
    expect(parseFreeModelDailyRequests({ limit: 50, used: 1, remaining: 49 }, start, start + 86400000)).toBeUndefined();
  });
  it('keeps OpenRouter key budget distinct from free eligibility', async () => {
    const deps = { ...mock(new Response('{}')), fetchMetadata: vi.fn(async () => Response.json({ data: { limit: 12, limit_remaining: 3, label: secret, is_free_tier: true } })) };
    const result = await probeOfficialConnection('openrouter', secret, undefined, deps);
    expect(result).toMatchObject({ status: 'credential_accepted', keyLimitUsd: 12, keyRemainingUsd: 3, freeEligibility: 'unknown' });
    expect(JSON.stringify(result)).not.toContain(secret);
  });
  it('rejects malformed catalogs, classifies errors and never follows redirects as success', async () => {
    for (const [response, status] of [[Response.json({ data: [{ missing: true }] }), 'inconclusive'], [new Response(secret, { status: 401 }), 'credential_rejected'], [new Response(secret, { status: 429 }), 'throttled'], [new Response(secret, { status: 302 }), 'inconclusive']] as const) {
      const deps = { ...mock(new Response('{}')), fetchMetadata: vi.fn(async () => response) };
      const result = await probeOfficialConnection('groq', secret, undefined, deps);
      expect(result.status).toBe(status);
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  });
});


describe('OpenRouter catalog pricing preview', () => {
  const model = (id: string, pricing: unknown) => ({ id, pricing, context_length: 32768,
    supported_parameters: ['tools'], top_provider: { max_completion_tokens: 4096 } });
  const zero = { prompt: '0', completion: '0.000', request: '0' };
  it('uses explicit decimals, not names or floating-point rounding, to classify prices', () => {
    const parsed = parseOpenRouterPriceCatalog({ data: [
      model('fixture/free:free', { ...zero, completion: '0.00000000000000000000000000000001' }),
      model('fixture/zero', zero),
      model('fixture/extra', { ...zero, web_search: '0.01' }),
      model('fixture/missing', { prompt: '0', completion: '0' }),
      model('fixture/invalid', { ...zero, image: null }),
      model('fixture/dup', zero), model('fixture/dup', { ...zero, request: '0.1' }),
    ] });
    expect(Object.fromEntries(parsed.models.map(m => [m.id, m.pricing]))).toEqual({
      'fixture/free:free': 'advertised_nonzero', 'fixture/zero': 'advertised_zero', 'fixture/extra': 'advertised_nonzero',
      'fixture/missing': 'unknown', 'fixture/invalid': 'unknown', 'fixture/dup': 'unknown',
    });
    expect(parsed.models.find(m => m.id === 'fixture/zero')).toMatchObject({ contextWindow: 32768, maxOutputTokens: 4096, advertisedTools: true });
  });
  it('bounds catalog size and rejects an invalid envelope', () => {
    const parsed = parseOpenRouterPriceCatalog({ data: Array.from({ length: 1001 }, (_, i) => model('fixture/m' + i, zero)) });
    expect(parsed.models).toHaveLength(1000);
    expect(parsed.truncated).toBe(true);
    expect(() => parseOpenRouterPriceCatalog({ error: secret })).toThrow('Catalog is not a model list');
  });
  it('does not infer account permission or free eligibility from a zero catalog price', async () => {
    const request = vi.fn(async () => Response.json({ data: [model('fixture/zero', zero), model('fixture/' + secret, zero)] }));
    const result = await previewOpenRouterCatalog(secret, undefined, request);
    expect(result).toMatchObject({ provider: 'openrouter', inferencePermission: 'unverified', freeEligibility: 'unknown',
      models: [expect.objectContaining({ pricing: 'advertised_zero' })] });
    expect(JSON.stringify(result)).not.toContain(secret);
    const controller = new AbortController();
    controller.abort();
    request.mockClear();
    await expect(previewOpenRouterCatalog(secret, controller.signal, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});


describe('official visible model previews', () => {
  it.each(['openai', 'groq', 'nvidia', 'deepseek'] as const)('keeps %s visibility distinct from price and capability', async provider => {
    const request = vi.fn(async () => Response.json({ data: [
      { id: 'provider/model', pricing: { prompt: '0', completion: '0' }, supports_tools: true },
      { id: 'provider/' + secret }, { id: 'bad model id' },
    ], has_more: true }));
    const result = await previewOfficialCatalog(provider, secret, undefined, request);
    expect(request).toHaveBeenCalledWith(provider, secret, expect.any(AbortSignal));
    expect(result).toMatchObject({ provider, truncated: true, inferencePermission: 'unverified', freeEligibility: 'unknown',
      models: [{ id: 'provider/model', pricing: 'unknown', advertisedTools: false }] });
    expect(result.models).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('preserves exact Gemini resource names, output limits and pagination uncertainty', () => {
    const result = parseVisibleCatalog('gemini', { models: [
      { name: 'models/gemini-test', inputTokenLimit: 100000, outputTokenLimit: 4096 },
      { name: 'models/duplicate', outputTokenLimit: 20 },
      { name: 'models/duplicate', outputTokenLimit: 40 },
      { name: 'invalid' },
    ], nextPageToken: 'opaque-token' });
    expect(result.truncated).toBe(true);
    expect(result.models).toEqual([
      { id: 'models/duplicate', pricing: 'unknown', advertisedTools: false },
      { id: 'models/gemini-test', pricing: 'unknown', advertisedTools: false, maxOutputTokens: 4096 },
    ]);
    expect(result.models[1]?.contextWindow).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('opaque-token');
  });

  it('bounds entries and fails closed on bad envelopes, redirects and cancellation', async () => {
    expect(parseVisibleCatalog('groq', { data: Array.from({ length: 1001 }, (_, i) => ({ id: 'm' + i })) })).toMatchObject({ truncated: true });
    expect(() => parseVisibleCatalog('groq', { error: secret })).toThrow('Catalog is not a model list');
    const redirect = vi.fn(async () => new Response(secret, { status: 302 }));
    await expect(previewOfficialCatalog('nvidia', secret, undefined, redirect)).rejects.toThrow('Catalog request failed');
    const controller = new AbortController();
    controller.abort();
    redirect.mockClear();
    await expect(previewOfficialCatalog('nvidia', secret, controller.signal, redirect)).rejects.toThrow();
    expect(redirect).not.toHaveBeenCalled();
  });
});
