import { describe, expect, it, vi } from 'vitest';
import { officialProviderForKey, probeOfficialConnection } from '../../services/official-connections.js';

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
