import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { getProvider } from '../../providers/index.js';
import { checkKeyHealth, probeKeyValidity } from '../../services/health.js';
import type { KeyValidationResult } from '../../providers/base.js';

function insert(activationRequired = 0): number {
  const secret = encrypt('fixture-old-key');
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, encrypted_key, iv, auth_tag, enabled, activation_required)
    VALUES ('groq', ?, ?, ?, ?, ?)
  `).run(secret.encrypted, secret.iv, secret.authTag, activationRequired ? 0 : 1, activationRequired).lastInsertRowid);
}

function rotate(id: number): void {
  const secret = encrypt('fixture-replacement-key');
  getDb().prepare('UPDATE api_keys SET encrypted_key = ?, iv = ?, auth_tag = ? WHERE id = ?')
    .run(secret.encrypted, secret.iv, secret.authTag, id);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('health evidence follows credential identity', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });
  afterEach(() => vi.restoreAllMocks());

  it('never invokes the generic health validator for a staged key', async () => {
    const id = insert(1);
    const validate = vi.spyOn(getProvider('groq')!, 'validateKey').mockResolvedValue(true);
    expect(await checkKeyHealth(id)).toBe('unknown');
    expect(validate).not.toHaveBeenCalled();
    expect(await probeKeyValidity(id)).toBe('error');
    expect(validate).not.toHaveBeenCalled();
  });

  it.each([true, false])('discards a late %s verdict for a replaced credential', async verdict => {
    const id = insert();
    const pending = deferred<KeyValidationResult>();
    const validate = vi.spyOn(getProvider('groq')!, 'validateKey').mockReturnValue(pending.promise);
    const run = checkKeyHealth(id);
    expect(validate).toHaveBeenCalledTimes(1);
    rotate(id);
    pending.resolve(verdict);
    expect(await run).toBe('error');
    expect(getDb().prepare('SELECT status, verification_basis, last_checked_at, enabled FROM api_keys WHERE id = ?').get(id))
      .toEqual({ status: 'unknown', verification_basis: null, last_checked_at: null, enabled: 1 });
  });

  it('does not attach a late transport error to a replacement credential', async () => {
    const id = insert();
    const pending = deferred<KeyValidationResult>();
    vi.spyOn(getProvider('groq')!, 'validateKey').mockReturnValue(pending.promise);
    const run = checkKeyHealth(id);
    rotate(id);
    pending.reject(Object.assign(new Error('fixture throttle'), { status: 429 }));
    expect(await run).toBe('error');
    expect(getDb().prepare('SELECT last_checked_at, last_health_error FROM api_keys WHERE id = ?').get(id))
      .toEqual({ last_checked_at: null, last_health_error: null });
  });

  it('does not clear a cooldown using a verdict that predates disabling the key', async () => {
    const id = insert();
    const pending = deferred<KeyValidationResult>();
    vi.spyOn(getProvider('groq')!, 'validateKey').mockReturnValue(pending.promise);
    const run = probeKeyValidity(id);
    getDb().prepare('UPDATE api_keys SET enabled = 0 WHERE id = ?').run(id);
    pending.resolve(true);
    expect(await run).toBe('error');
  });
});
