// Explicit operator declarations of credentials sharing an upstream quota.
// A key ID is not an account identity. Never infer an account from a provider,
// key prefix or display label. Configure one partition per platform; singleton
// groups declare independently metered credentials.
const MAX_CONFIG_LENGTH = 16384;
const MAX_GROUP_SIZE = 32;
const MAX_KEYS = 256;

type Partition = ReadonlyMap<number, readonly number[]>;
type Parsed = { valid: true; groups: Partition } | { valid: false };

export function parseQuotaAccountGroups(raw: string): Parsed {
  if (raw.length > MAX_CONFIG_LENGTH) return { valid: false };
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return { valid: false }; }
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_KEYS) return { valid: false };
  const groups = new Map<number, readonly number[]>();
  for (const group of input) {
    if (!Array.isArray(group) || group.length === 0 || group.length > MAX_GROUP_SIZE) return { valid: false };
    if (!group.every(id => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)) return { valid: false };
    const ids: readonly number[] = Object.freeze([...group] as number[]);
    for (const id of ids) {
      if (groups.has(id) || groups.size >= MAX_KEYS) return { valid: false };
      groups.set(id, ids);
    }
  }
  return { valid: true, groups };
}

const cache = new Map<string, { raw: string; parsed: Parsed }>();

// Unset configuration preserves legacy per-key behavior. Once a partition is
// supplied, an invalid partition or an undeclared key fails closed for capped
// admission. Keep old key IDs in the partition until their usage windows expire.
export function quotaAccountKeyIds(platform: string, keyId: number): readonly number[] | null {
  const raw = process.env['PROVIDER_QUOTA_ACCOUNT_GROUPS_' + platform.toUpperCase()];
  if (raw === undefined) return [keyId];
  let entry = cache.get(platform);
  if (!entry || entry.raw !== raw) {
    entry = { raw, parsed: parseQuotaAccountGroups(raw) };
    cache.set(platform, entry);
  }
  return entry.parsed.valid ? entry.parsed.groups.get(keyId) ?? null : null;
}

// Dedicated account-wide free request counter; not the generic credit pool.
export const OPENROUTER_FREE_DAILY_POOL = 'openrouter::free-daily-requests';
