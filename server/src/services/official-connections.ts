import { getProvider } from '../providers/index.js';
import { proxyFetch } from '../lib/proxy.js';
import type { KeyValidationResult } from '../providers/base.js';

export type OfficialProvider = 'gemini' | 'deepseek';
export const OFFICIAL_PROVIDERS = [
  { id: 'gemini', name: 'Gemini Developer API', auth: 'api-key', inferenceAdapter: 'google',
    setupUrl: 'https://aistudio.google.com/apikey', docsUrl: 'https://ai.google.dev/gemini-api/docs/api-key',
    accountProbe: 'models', consumerLoginSupported: false },
  { id: 'deepseek', name: 'DeepSeek API', auth: 'api-key', inferenceAdapter: 'custom',
    setupUrl: 'https://platform.deepseek.com/api_keys', docsUrl: 'https://api-docs.deepseek.com/',
    accountProbe: 'balance', consumerLoginSupported: false },
] as const;

export function officialProviderForKey(platform: string, baseUrl: string | null): OfficialProvider | undefined {
  if (platform === 'google') return 'gemini';
  // Never identify a lookalike host, userinfo, query, arbitrary path or relay
  // as a direct official account. Only existing exact custom API origins.
  if (platform === 'custom' && baseUrl && [
    'https://api.deepseek.com', 'https://api.deepseek.com/', 'https://api.deepseek.com/v1', 'https://api.deepseek.com/v1/',
  ].includes(baseUrl)) return 'deepseek';
  return undefined;
}

type ProbeStatus = 'credential_accepted' | 'credential_rejected' | 'balance_available' | 'insufficient_balance'
  | 'throttled' | 'permission_unverified' | 'inconclusive' | 'unavailable';
interface Balance { currency: 'CNY' | 'USD'; total: string; granted: string; toppedUp: string }
export interface OfficialProbe {
  provider: OfficialProvider;
  status: ProbeStatus;
  checkedAt: string;
  // A models/balance check never establishes actual inference permission,
  // a free plan, or consent to spend. Do not promote routes based on it.
  inferencePermission: 'unverified';
  freeEligibility: 'unknown';
  balances?: Balance[];
  upstreamStatus?: number;
}

interface ProbeDependencies {
  validateGemini(secret: string): Promise<KeyValidationResult>;
  fetchBalance(secret: string, signal: AbortSignal): Promise<Response>;
}
const defaults: ProbeDependencies = {
  async validateGemini(secret) {
    const provider = getProvider('google');
    if (!provider) throw new Error('Gemini provider is not available');
    return provider.validateKey(secret);
  },
  fetchBalance(secret, signal) {
    return proxyFetch('https://api.deepseek.com/user/balance', {
      method: 'GET', headers: { Authorization: 'Bearer ' + secret, Accept: 'application/json' },
      redirect: 'manual', signal,
    }, 'custom', 'unknown', 10_000);
  },
};

const amount = (v: unknown): v is string =>
  typeof v === 'string' && /^-?\d{1,18}(?:\.\d{1,12})?$/.test(v);

function balanceRows(value: unknown): Balance[] | undefined {
  if (!Array.isArray(value) || value.length > 16) return undefined;
  const rows: Balance[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined;
    const { currency, total_balance, granted_balance, topped_up_balance } = item as Record<string, unknown>;
    if ((currency !== 'CNY' && currency !== 'USD') || !amount(total_balance) || !amount(granted_balance) || !amount(topped_up_balance)) return undefined;
    rows.push({ currency, total: total_balance, granted: granted_balance, toppedUp: topped_up_balance });
  }
  return rows;
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Missing response body');
  const pieces: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 64 * 1024) throw new Error('Balance response too large');
      pieces.push(part.value);
    }
    return JSON.parse(Buffer.concat(pieces).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); }
}

export async function probeOfficialConnection(provider: OfficialProvider, secret: string, signal?: AbortSignal,
  dependencies: ProbeDependencies = defaults): Promise<OfficialProbe> {
  const result = (status: ProbeStatus, extra: Partial<Pick<OfficialProbe, 'balances' | 'upstreamStatus'>> = {}): OfficialProbe => ({
    provider, status, checkedAt: new Date().toISOString(), inferencePermission: 'unverified', freeEligibility: 'unknown', ...extra,
  });
  try {
    if (signal?.aborted) return result('inconclusive');
    if (provider === 'gemini') {
      // Reuse the native adapter's existing 401/invalid-key vs ambiguous
      // 403/region/service-disabled classification. Never return raw errors.
      const validation = await dependencies.validateGemini(secret);
      return result(validation === true ? 'credential_accepted' : 'credential_rejected');
    }
    const deadline = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
    const response = await dependencies.fetchBalance(secret, deadline);
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const status = response.status;
      return result(status === 401 ? 'credential_rejected' : status === 402 ? 'insufficient_balance'
        : status === 429 ? 'throttled' : status === 403 ? 'permission_unverified'
        : status >= 500 ? 'unavailable' : 'inconclusive', { upstreamStatus: status });
    }
    const body = await boundedJson(response) as { is_available?: unknown; balance_infos?: unknown } | null;
    const balances = balanceRows(body?.balance_infos);
    if (typeof body?.is_available !== 'boolean' || !balances) return result('inconclusive', { upstreamStatus: response.status });
    return result(body.is_available ? 'balance_available' : 'insufficient_balance', { balances, upstreamStatus: response.status });
  } catch {
    // Do not echo provider response/error payloads: they may contain a key.
    return result('inconclusive');
  }
}
