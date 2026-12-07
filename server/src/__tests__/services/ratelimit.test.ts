import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  canMakeRequest,
  canUseTokens,
  recordRequest,
  recordRequestAttempt,
  recordTokens,
  getRateLimitStatus,
  getNextCooldownDuration,
  getCooldownDurationForLimit,
  recentHitCount,
  canUseProvider,
  canUseProviderMinute,
  canUseProviderTokens,
  acquireLease,
  releaseLease,
  providerDailyRequestCount,
  getProviderDailyRequestCap,
  providerDailyTokenCount,
  getProviderDailyTokenCap,
} from '../../services/ratelimit.js';
import { parseRetryAfterMs } from '../../providers/base.js';
import { recordQuotaObservation } from '../../services/provider-quota.js';
import { OPENROUTER_FREE_DAILY_POOL } from '../../lib/quota-account-groups.js';

function removeDbFile(dbPath: string) {
  for (const suffix of ['', '-shm', '-wal']) {
    try {
      fs.unlinkSync(`${dbPath}${suffix}`);
    } catch {
      // Best-effort cleanup for temp SQLite files.
    }
  }
}

describe('Rate Limiter', () => {
  // Use unique identifiers per test to avoid cross-contamination
  let testId: number;

  beforeEach(() => {
    testId = Math.floor(Math.random() * 1_000_000);
  });

  describe('canMakeRequest', () => {
    it('should allow request when under RPM limit', () => {
      expect(canMakeRequest('groq', 'llama-70b', testId, {
        rpm: 30, rpd: null, tpm: null, tpd: null,
      })).toBe(true);
    });

    it('should deny request when RPM limit reached', () => {
      const limits = { rpm: 2, rpd: null, tpm: null, tpd: null };
      recordRequest('groq', 'llama-70b', testId);
      recordRequest('groq', 'llama-70b', testId);
      expect(canMakeRequest('groq', 'llama-70b', testId, limits)).toBe(false);
    });

    it('should deny request when RPD limit reached', () => {
      const limits = { rpm: null, rpd: 1, tpm: null, tpd: null };
      recordRequest('google', 'gemini', testId);
      expect(canMakeRequest('google', 'gemini', testId, limits)).toBe(false);
    });

    it('should allow request when limits are null (unlimited)', () => {
      expect(canMakeRequest('nvidia', 'nemotron', testId, {
        rpm: null, rpd: null, tpm: null, tpd: null,
      })).toBe(true);
    });
  });

  describe('canUseTokens', () => {
    it('should allow tokens when under TPM limit', () => {
      expect(canUseTokens('groq', 'llama-70b', testId, 500, {
        tpm: 6000, tpd: null,
      })).toBe(true);
    });

    it('should deny tokens when TPM limit would be exceeded', () => {
      recordTokens('cerebras', 'qwen3', testId, 50000);
      expect(canUseTokens('cerebras', 'qwen3', testId, 20000, {
        tpm: 60000, tpd: null,
      })).toBe(false);
    });

    it('should allow when limit is null', () => {
      expect(canUseTokens('nvidia', 'nemotron', testId, 100000, {
        tpm: null, tpd: null,
      })).toBe(true);
    });
  });

  describe('getRateLimitStatus', () => {
    it('should return current usage counts', () => {
      const limits = { rpm: 30, rpd: 1000, tpm: 6000, tpd: null };
      recordRequest('groq', 'test-model', testId);
      recordRequest('groq', 'test-model', testId);
      recordTokens('groq', 'test-model', testId, 500);

      const status = getRateLimitStatus('groq', 'test-model', testId, limits);
      expect(status.rpm.used).toBe(2);
      expect(status.rpm.limit).toBe(30);
      expect(status.rpd.used).toBe(2);
      expect(status.tpm.used).toBe(500);
    });
  });

  describe('escalating cooldown', () => {
    it('escalates the 2nd/3rd/4th hit within 24h to 10m / 1h / 24h', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const args = ['cerebras', `escalating-model-${id}`, id] as const;
      // 1st: 2 minutes
      expect(getNextCooldownDuration(...args)).toBe(2 * 60 * 1000);
      // 2nd: 10 minutes
      expect(getNextCooldownDuration(...args)).toBe(10 * 60 * 1000);
      // 3rd: 1 hour
      expect(getNextCooldownDuration(...args)).toBe(60 * 60 * 1000);
      // 4th: 24 hours
      expect(getNextCooldownDuration(...args)).toBe(24 * 60 * 60 * 1000);
      // 5th+ stays at 24h (quarantined until next quota window)
      expect(getNextCooldownDuration(...args)).toBe(24 * 60 * 60 * 1000);
    });

    it('counts independently per (platform, model, key)', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      // Different keys for the same model should each start at 2m, not share state.
      expect(getNextCooldownDuration('groq', `m-${id}`, id)).toBe(2 * 60 * 1000);
      expect(getNextCooldownDuration('groq', `m-${id}`, id + 1)).toBe(2 * 60 * 1000);
      expect(getNextCooldownDuration('groq', `m-${id}-other`, id)).toBe(2 * 60 * 1000);
    });
  });

  describe('getCooldownDurationForLimit (daily vs transient 429)', () => {
    it('uses a short, non-escalating cooldown when the daily quota is NOT exhausted', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const args = ['groq', `transient-${id}`, id] as const;
      // groq-like: large daily quota, no requests recorded yet → transient (TPM/RPM)
      // 429s must stay at the short fixed cooldown and never escalate.
      expect(getCooldownDurationForLimit(...args, { rpd: 1000, tpd: null })).toBe(90 * 1000);
      expect(getCooldownDurationForLimit(...args, { rpd: 1000, tpd: null })).toBe(90 * 1000);
      expect(getCooldownDurationForLimit(...args, { rpd: 1000, tpd: null })).toBe(90 * 1000);
    });

    it('stays transient for the first 429 with null daily limits (heuristic threshold)', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      // 1st 429 → transient (no signal yet). Subsequent 429s stay transient
      // until the threshold is crossed.
      expect(
        getCooldownDurationForLimit('mistral', `nolimit-${id}`, id, { rpd: null, tpd: null }),
      ).toBe(90 * 1000);
    });

    it('escalates null-limit 429s only as far as the unknown-limit 10m cap', () => {
      // Documented RPD path (see "escalates only once the daily request limit
      // is actually reached"): 1st call after counter ≥ limit → 2min (idx=0),
      // 2nd → 10min (idx=1), 3rd → HOUR (idx=2), 4th+ → DAY (idx=3).
      //
      // Null-limit path enters that ladder at the 2nd 429 (1st is transient —
      // no signal yet) but is capped at 10min: with no published RPD/TPD the
      // "exhausted" verdict is inferred from repeated 429s alone, and RPM
      // jitter is indistinguishable from a spent daily quota, so the guess is
      // never allowed to reach the 1h/24h quarantine steps.
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'ollama';
      const model = `nolimit-esc-${id}`;
      // 1st 429 — no history → transient
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(90 * 1000);
      // 2nd 429 — heuristic threshold (2) crossed → 2min (ladder idx=0)
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(2 * 60 * 1000);
      // 3rd 429 → 10min (idx=1)
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
      // 4th 429 — ladder says HOUR, cap holds it at 10min
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
      // 5th 429 — ladder says DAY, cap holds it at 10min
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
      // 6th+ stays at the cap, never the 24h quarantine
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(10 * 60 * 1000);
    });

    it('keeps the full 24h ladder for a model with a real, exhausted RPD', () => {
      // The cap is for GUESSED exhaustion only. A published rpd whose counter
      // is spent is measured evidence, so the quarantine steps stay reachable.
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'openrouter';
      const model = `daily-esc-${id}`;
      for (let i = 0; i < 3; i++) recordRequest(platform, model, id);
      const limits = { rpd: 3, tpd: null };
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(2 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(10 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(60 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, limits)).toBe(24 * 60 * 60 * 1000);
    });

    it('does NOT trigger the heuristic when limits are known (even after 5+ hits)', () => {
      // rpd=1000 known: counters track it, daily-exhausted check uses the
      // counter, not the hit count. The null-limits heuristic only fires
      // when BOTH rpd AND tpd are null. With a known cap, repeated 429s
      // stay transient (the counter-based path takes over instead).
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'openrouter';
      const model = `known-${id}`;
      for (let i = 0; i < 5; i++) {
        expect(getCooldownDurationForLimit(platform, model, id, { rpd: 1000, tpd: null })).toBe(90 * 1000);
      }
      expect(recentHitCount(platform, model, id, Date.now())).toBe(0);
    });

    it('clears null-limit hit history after a successful request', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'ollama';
      const model = `nolimit-success-${id}`;

      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(90 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(2 * 60 * 1000);
      expect(recentHitCount(platform, model, id, Date.now())).toBe(2);

      recordRequest(platform, model, id);

      expect(recentHitCount(platform, model, id, Date.now())).toBe(0);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: null, tpd: null })).toBe(90 * 1000);
    });

    it('escalates only once the daily request limit is actually reached', () => {
      const id = Math.floor(Math.random() * 1_000_000);
      const platform = 'openrouter';
      const model = `daily-${id}`;
      // Below the daily limit → still transient.
      recordRequest(platform, model, id);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: 5, tpd: null })).toBe(90 * 1000);
      // Reach the daily limit → now it escalates (2m, then 10m, ...).
      for (let i = 0; i < 5; i++) recordRequest(platform, model, id);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: 5, tpd: null })).toBe(2 * 60 * 1000);
      expect(getCooldownDurationForLimit(platform, model, id, { rpd: 5, tpd: null })).toBe(10 * 60 * 1000);
    });
  });

  describe('persistent state', () => {
    it('preserves per-key usage and cooldowns after the limiter module reloads', async () => {
      process.env.ENCRYPTION_KEY = '0'.repeat(64);
      const dbPath = `/tmp/freeapi-ratelimit-${Date.now()}-${Math.random()}.db`;
      const keyId = 4242;
      let db: { close: () => void } | undefined;

      try {
        vi.resetModules();
        const dbModule = await import('../../db/index.js');
        db = dbModule.initDb(dbPath);
        const limiter = await import('../../services/ratelimit.js');

        limiter.recordRequest('groq', 'persistent-model', keyId);
        limiter.recordTokens('groq', 'persistent-model', keyId, 950);
        limiter.setCooldown('groq', 'persistent-model', keyId, 60_000);
        db.close();
        db = undefined;

        vi.resetModules();
        const dbModuleAfterReload = await import('../../db/index.js');
        db = dbModuleAfterReload.initDb(dbPath);
        const limiterAfterReload = await import('../../services/ratelimit.js');

        expect(limiterAfterReload.canMakeRequest('groq', 'persistent-model', keyId, {
          rpm: null, rpd: 1, tpm: null, tpd: null,
        })).toBe(false);
        expect(limiterAfterReload.canUseTokens('groq', 'persistent-model', keyId, 100, {
          tpm: null, tpd: 1000,
        })).toBe(false);
        expect(limiterAfterReload.isOnCooldown('groq', 'persistent-model', keyId)).toBe(true);
      } finally {
        db?.close();
        removeDbFile(dbPath);
      }
    });
  });

  describe('provider-wide daily request cap (#162)', () => {
    const ENV = 'PROVIDER_DAILY_REQUEST_CAP_OPENROUTER';
    let original: string | undefined;

    beforeEach(() => { original = process.env[ENV]; });
    afterEach(() => {
      if (original === undefined) delete process.env[ENV];
      else process.env[ENV] = original;
    });

    it('defaults to OpenRouter ~1000/day and allows env override / disable', () => {
      delete process.env[ENV];
      expect(getProviderDailyRequestCap('openrouter')).toBe(1000);
      // ModelScope: ~250 魔粒/day ÷ 2 per request ≈ 125/day upstream, shipped as 100 for margin.
      expect(getProviderDailyRequestCap('modelscope')).toBe(100);
      // Requesty: 200/day across all free models, shipped as 180 for margin.
      expect(getProviderDailyRequestCap('requesty')).toBe(180);
      expect(getProviderDailyRequestCap('groq')).toBeNull(); // no shared cap
      process.env[ENV] = '50';
      expect(getProviderDailyRequestCap('openrouter')).toBe(50);
      process.env[ENV] = '0'; // 0 disables the cap
      expect(getProviderDailyRequestCap('openrouter')).toBeNull();
    });

    it('counts requests across ALL of a provider\'s models for one key', () => {
      recordRequest('openrouter', 'deepseek/deepseek-v3.1:free', testId);
      recordRequest('openrouter', 'deepseek/deepseek-v3.1:free', testId);
      recordRequest('openrouter', 'qwen/qwen3-coder:free', testId);
      // Same key on a different provider must not bleed into the count.
      recordRequest('groq', 'llama-70b', testId);
      expect(providerDailyRequestCount('openrouter', testId)).toBe(3);
    });

    it('blocks the whole provider once the shared daily cap is hit', () => {
      process.env[ENV] = '3';
      recordRequest('openrouter', 'model-a', testId);
      recordRequest('openrouter', 'model-b', testId);
      expect(canUseProvider('openrouter', testId)).toBe(true); // 2 < 3
      recordRequest('openrouter', 'model-c', testId);
      expect(canUseProvider('openrouter', testId)).toBe(false); // 3 >= 3
    });

    it('shares the Requesty daily cap across its free models by default', () => {
      for (let i = 0; i < 179; i++) {
        recordRequest('requesty', i % 2 ? 'google/gemma-4-31b-it' : 'nvidia/nemotron-3-super-120b-a12b', testId);
      }
      expect(canUseProvider('requesty', testId)).toBe(true); // 179 < 180
      recordRequest('requesty', 'mistral/leanstral-1-5', testId);
      expect(canUseProvider('requesty', testId)).toBe(false); // 180 >= 180
    });
  });

  describe('OpenRouter free allowance admission', () => {
    const groupEnv = 'PROVIDER_QUOTA_ACCOUNT_GROUPS_OPENROUTER';
    const capEnv = 'OPENROUTER_FREE_DAILY_REQUEST_CAP';
    const limits = { rpm: null, rpd: null, tpm: null, tpd: null };
    const first = 920001;
    const second = 920002;
    const separate = 920003;
    const free = 'fixture/model:free';
    beforeEach(() => {
      initDb(':memory:');
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-07T10:00:00Z'));
      vi.stubEnv(groupEnv, JSON.stringify([[first, second], [separate]]));
      vi.stubEnv(capEnv, undefined);
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    it('shares the 20-per-minute cap across free models and credentials', () => {
      for (let i = 0; i < 19; i++) recordRequestAttempt('openrouter', free, first);
      for (let i = 0; i < 25; i++) recordRequestAttempt('openrouter', 'fixture/paid', second);
      expect(canMakeRequest('openrouter', 'openrouter/free', second, limits)).toBe(true);
      const lease = acquireLease('openrouter', 'openrouter/free', second, 10);
      try {
        expect(canMakeRequest('openrouter', free, first, limits)).toBe(false);
        expect(canMakeRequest('openrouter', free, separate, limits)).toBe(true);
        expect(canMakeRequest('openrouter', 'fixture/paid', second, limits)).toBe(true);
      } finally { releaseLease(lease); }
      expect(canMakeRequest('openrouter', free, first, limits)).toBe(true);
    });

    it('reconciles the authenticated remaining allowance with subsequent attempts and leases', () => {
      // Ten gateway attempts are already reflected in an upstream snapshot
      // reporting three remaining. External usage must constrain admission.
      for (let i = 0; i < 10; i++) recordRequestAttempt('openrouter', free, first);
      vi.advanceTimersByTime(61_000);
      const observedAt = new Date().toISOString();
      recordQuotaObservation({
        platform: 'openrouter', keyId: first, quotaPoolKey: OPENROUTER_FREE_DAILY_POOL,
        metric: 'requests', limit: 50, remaining: 3, source: 'quota_api',
        observedAt, resetAt: '2026-12-08T00:00:00.000Z', resetStrategy: 'fixed_calendar',
      });
      expect(canMakeRequest('openrouter', free, second, limits)).toBe(true);
      vi.advanceTimersByTime(1);
      recordRequestAttempt('openrouter', free, second);
      const lease = acquireLease('openrouter', free, first, 10);
      try {
        expect(canMakeRequest('openrouter', free, second, limits)).toBe(true);
        recordRequestAttempt('openrouter', 'openrouter/free', second);
        expect(canMakeRequest('openrouter', free, first, limits)).toBe(false);
        expect(canMakeRequest('openrouter', free, separate, limits)).toBe(true);
      } finally { releaseLease(lease); }
      expect(canMakeRequest('openrouter', free, second, limits)).toBe(true);
      recordRequestAttempt('openrouter', free, second);
      expect(canMakeRequest('openrouter', free, first, limits)).toBe(false);
      vi.setSystemTime(new Date('2026-12-08T00:02:00Z'));
      expect(canMakeRequest('openrouter', free, first, limits)).toBe(true);
    });

    it('does not let a generous reported allowance increase the local ceiling', () => {
      recordQuotaObservation({
        platform: 'openrouter', keyId: first, quotaPoolKey: OPENROUTER_FREE_DAILY_POOL,
        metric: 'requests', limit: 1000, remaining: 1000, source: 'quota_api',
        observedAt: new Date().toISOString(), resetAt: '2026-12-08T00:00:00.000Z', resetStrategy: 'fixed_calendar',
      });
      vi.stubEnv(capEnv, '1');
      recordRequestAttempt('openrouter', free, first);
      expect(canMakeRequest('openrouter', free, second, limits)).toBe(false);
    });

    it('retains failed-write debt after the quota database becomes available again', () => {
      const key = 920099;
      vi.stubEnv(groupEnv, JSON.stringify([[key]]));
      const db = getDb();
      const prepare = db.prepare.bind(db);
      const broken = vi.spyOn(db, 'prepare').mockImplementation(sql => {
        if (sql.includes('INSERT INTO rate_limit_usage')) throw new Error('fixture: write unavailable');
        return prepare(sql);
      });
      try {
        for (let i = 0; i < 20; i++) recordRequestAttempt('openrouter', free, key);
      } finally { broken.mockRestore(); }
      expect(canMakeRequest('openrouter', free, key, limits)).toBe(false);
      vi.advanceTimersByTime(61_000);
      expect(canMakeRequest('openrouter', free, key, limits)).toBe(true);
      vi.stubEnv(capEnv, '20');
      expect(canMakeRequest('openrouter', free, key, limits)).toBe(false);
      vi.setSystemTime(new Date('2026-12-08T00:02:00Z'));
      expect(canMakeRequest('openrouter', free, key, limits)).toBe(true);
    });

    it('defaults to a conservative 50 daily attempts and excludes paid usage', () => {
      for (let block = 0; block < 2; block++) {
        for (let i = 0; i < 20; i++) recordRequestAttempt('openrouter', free, first);
        vi.advanceTimersByTime(61_000);
      }
      for (let i = 0; i < 10; i++) recordRequestAttempt('openrouter', 'openrouter/free', second);
      vi.advanceTimersByTime(61_000);
      expect(canMakeRequest('openrouter', free, first, limits)).toBe(false);
      expect(canMakeRequest('openrouter', free, separate, limits)).toBe(true);
      expect(canMakeRequest('openrouter', 'fixture/paid', second, limits)).toBe(true);
      for (const invalid of ['0', '1001', 'NaN', '']) {
        vi.stubEnv(capEnv, invalid);
        expect(canMakeRequest('openrouter', free, second, limits)).toBe(false);
      }
      vi.stubEnv(capEnv, '1000'); // setting alone cannot establish entitlement
      expect(canMakeRequest('openrouter', free, second, limits)).toBe(false);
      recordQuotaObservation({
        platform: 'openrouter', keyId: first, quotaPoolKey: OPENROUTER_FREE_DAILY_POOL,
        metric: 'requests', limit: 1000, remaining: 950, source: 'quota_api',
        observedAt: new Date().toISOString(), resetAt: '2026-12-08T00:00:00.000Z', resetStrategy: 'fixed_calendar',
      });
      expect(canMakeRequest('openrouter', free, second, limits)).toBe(true);
      vi.stubEnv(capEnv, undefined);
      vi.setSystemTime(new Date('2026-12-08T00:02:00Z'));
      expect(canMakeRequest('openrouter', free, second, limits)).toBe(true);
    });
  });

  describe('explicit shared upstream account partitions', () => {
    const groupEnv = 'PROVIDER_QUOTA_ACCOUNT_GROUPS_NVIDIA';
    const minuteEnv = 'PROVIDER_MINUTE_REQUEST_CAP_NVIDIA';
    const dailyEnv = 'PROVIDER_DAILY_REQUEST_CAP_NVIDIA';
    const tokenEnv = 'PROVIDER_DAILY_TOKEN_CAP_NVIDIA';
    const envs = [groupEnv, minuteEnv, dailyEnv, tokenEnv];
    let saved: (string | undefined)[];
    let first: number;
    let second: number;
    let separate: number;
    const model = 'shared-account-fixture';
    const limits = { rpm: 2, rpd: 2, tpm: 1000, tpd: 1000 };
    beforeEach(() => {
      saved = envs.map(env => process.env[env]);
      first = testId * 4 + 1;
      second = first + 1;
      separate = first + 2;
      process.env[groupEnv] = JSON.stringify([[first, second], [separate]]);
      process.env[minuteEnv] = '2';
      process.env[dailyEnv] = '2';
      process.env[tokenEnv] = '1000';
    });
    afterEach(() => envs.forEach((env, i) => {
      if (saved[i] === undefined) delete process.env[env];
      else process.env[env] = saved[i];
    }));

    it('shares settled and provisional usage across siblings but not separate accounts', () => {
      recordRequest('nvidia', model, first);
      recordTokens('nvidia', model, first, 400);
      const lease = acquireLease('nvidia', model, first, 400);
      try {
        for (const id of [first, second]) {
          expect(canMakeRequest('nvidia', model, id, limits)).toBe(false);
          expect(canUseTokens('nvidia', model, id, 201, limits)).toBe(false);
          expect(canUseTokens('nvidia', model, id, 200, limits)).toBe(true);
          expect(canUseProvider('nvidia', id)).toBe(false);
          expect(canUseProviderMinute('nvidia', id)).toBe(false);
          expect(canUseProviderTokens('nvidia', id, model, 201)).toBe(false);
          expect(canUseProviderTokens('nvidia', id, model, 200)).toBe(true);
        }
        expect(canMakeRequest('nvidia', model, separate, limits)).toBe(true);
        expect(canUseProviderMinute('nvidia', separate)).toBe(true);
        expect(canUseProviderTokens('nvidia', separate, model, 1000)).toBe(true);
      } finally { releaseLease(lease); }
      expect(canUseProvider('nvidia', second)).toBe(true);
      expect(canUseProviderTokens('nvidia', second, model, 600)).toBe(true);
    });

    it('counts across models only for provider-wide caps', () => {
      const a = acquireLease('nvidia', 'other-model', first, 900);
      try {
        expect(canMakeRequest('nvidia', model, second, { ...limits, rpm: 1 })).toBe(true);
        expect(canUseTokens('nvidia', model, second, 1000, limits)).toBe(true);
        expect(canUseProviderTokens('nvidia', second, model, 101)).toBe(false);
      } finally { releaseLease(a); }
    });

    it('denies ambiguous partitions and undeclared credentials without falling back', () => {
      expect(canMakeRequest('nvidia', model, separate + 1, limits)).toBe(false);
      for (const raw of ['not-json', '[]', JSON.stringify([[first, second], [second]]), '[[0]]', '[[1.5]]', '[["1"]]']) {
        process.env[groupEnv] = raw;
        expect(canMakeRequest('nvidia', model, first, limits)).toBe(false);
        expect(canUseTokens('nvidia', model, first, 1, limits)).toBe(false);
        expect(canUseProvider('nvidia', first)).toBe(false);
        expect(canUseProviderMinute('nvidia', first)).toBe(false);
        expect(canUseProviderTokens('nvidia', first, model, 1)).toBe(false);
      }
      delete process.env[groupEnv];
      expect(canMakeRequest('nvidia', model, first, limits)).toBe(true);
    });
  });

  describe('provider-wide daily token cap (NavyAI)', () => {
    const ENV = 'PROVIDER_DAILY_TOKEN_CAP_NAVY';
    let original: string | undefined;
    let dbReady = false;

    function ensureDb() {
      if (dbReady) return;
      process.env.ENCRYPTION_KEY = '0'.repeat(64);
      initDb(':memory:');
      dbReady = true;
    }

    function seedNavyModel(modelId: string, tpdLimit: number, monthlyTokenBudget: string) {
      getDb().prepare(`
        INSERT INTO models (
          platform, model_id, display_name, intelligence_rank, speed_rank,
          size_label, rpm_limit, rpd_limit, tpm_limit, tpd_limit,
          monthly_token_budget, context_window, enabled, supports_vision,
          supports_tools
        ) VALUES (
          'navy', ?, ?, 1, 1, 'Large', 20, NULL, NULL, ?,
          ?, NULL, 1, 0, 1
        )
        ON CONFLICT(platform, model_id, endpoint_scope) DO UPDATE SET
          tpd_limit = excluded.tpd_limit,
          monthly_token_budget = excluded.monthly_token_budget
      `).run(modelId, `${modelId} (NavyAI)`, tpdLimit, monthlyTokenBudget);
    }

    beforeEach(() => {
      ensureDb();
      original = process.env[ENV];
      getDb().prepare('DELETE FROM rate_limit_usage').run();
      getDb().prepare("DELETE FROM models WHERE platform = 'navy'").run();
      delete process.env[ENV];
    });

    afterEach(() => {
      if (original === undefined) delete process.env[ENV];
      else process.env[ENV] = original;
    });

    it('defaults to NavyAI 150K tokens/day and allows env override / disable', () => {
      expect(getProviderDailyTokenCap('navy')).toBe(150_000);
      expect(getProviderDailyTokenCap('groq')).toBeNull();
      process.env[ENV] = '5000';
      expect(getProviderDailyTokenCap('navy')).toBe(5000);
      process.env[ENV] = '0';
      expect(getProviderDailyTokenCap('navy')).toBeNull();
    });

    it('counts NavyAI tokens across all models using catalog multiplier hints', () => {
      seedNavyModel('gpt-5.4', 33_333, '150K/day shared \u00b7 4.5x');
      seedNavyModel('llama-3.3-70b-instruct', 150_000, '150K/day shared \u00b7 1x');

      recordTokens('navy', 'gpt-5.4', testId, 1000);
      recordTokens('navy', 'llama-3.3-70b-instruct', testId, 1000);

      expect(providerDailyTokenCount('navy', testId)).toBe(5500);
    });

    it('meters heterogeneous concurrent leases at their individual model multipliers', () => {
      process.env[ENV] = '5000';
      seedNavyModel('fixture-high', 1000, '5K/day shared · 4.5x');
      seedNavyModel('fixture-low', 5000, '5K/day shared · 1x');
      const high = acquireLease('navy', 'fixture-high', testId, 1000);
      try {
        expect(canUseProviderTokens('navy', testId, 'fixture-low', 500)).toBe(true);
        expect(canUseProviderTokens('navy', testId, 'fixture-low', 501)).toBe(false);
      } finally { releaseLease(high); }
      const low = acquireLease('navy', 'fixture-low', testId, 1000);
      try {
        expect(canUseProviderTokens('navy', testId, 'fixture-high', 800)).toBe(true);
        expect(canUseProviderTokens('navy', testId, 'fixture-high', 900)).toBe(false);
      } finally { releaseLease(low); }
      expect(canUseProviderTokens('navy', testId, 'fixture-high', 1000)).toBe(true);
    });

    it('blocks the provider key when multiplier-adjusted tokens would exceed the shared cap', () => {
      process.env[ENV] = '5000';
      seedNavyModel('gemini-2.5-flash', 75_000, '150K/day shared \u00b7 2x');

      recordTokens('navy', 'gemini-2.5-flash', testId, 2000);

      expect(canUseProviderTokens('navy', testId, 'gemini-2.5-flash', 400)).toBe(true);
      expect(canUseProviderTokens('navy', testId, 'gemini-2.5-flash', 600)).toBe(false);
    });
  });
});

describe('Cooldown duration with upstream Retry-After', () => {
  const noLimits = { rpd: null, tpd: null };
  let testId: number;
  beforeEach(() => { testId = Math.floor(Math.random() * 1_000_000); });

  it('uses the transient cooldown when no Retry-After is given', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits)).toBe(90_000);
  });

  it('never benches shorter than the heuristic (ignores a shorter Retry-After)', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits, 30_000)).toBe(90_000);
  });

  it('honors a Retry-After longer than the heuristic', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits, 300_000)).toBe(300_000);
  });

  it('caps an absurd Retry-After at a day', () => {
    expect(getCooldownDurationForLimit('groq', 'm', testId, noLimits, 5 * 86_400_000)).toBe(86_400_000);
  });
});

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds', () => {
    expect(parseRetryAfterMs('120')).toBe(120_000);
    expect(parseRetryAfterMs('0')).toBe(0);
  });

  it('parses fractional delta-seconds instead of reading them as a date', () => {
    expect(parseRetryAfterMs('1.5')).toBe(1_500);
    expect(parseRetryAfterMs('0.25')).toBe(250);
  });

  it('parses an HTTP-date into a positive future delay', () => {
    const ms = parseRetryAfterMs(new Date(Date.now() + 60_000).toUTCString());
    expect(ms).toBeGreaterThan(50_000);
    expect(ms).toBeLessThanOrEqual(60_000);
  });

  it('returns undefined for absent or unparseable values', () => {
    expect(parseRetryAfterMs(null)).toBeUndefined();
    expect(parseRetryAfterMs('')).toBeUndefined();
    expect(parseRetryAfterMs('soon')).toBeUndefined();
  });

  const DAY_MS = 24 * 60 * 60 * 1000;

  it('clamps an absurd delta-seconds value to 24h', () => {
    // Feeds the cooldown expiry directly, so an unclamped value benches the key
    // effectively forever.
    expect(parseRetryAfterMs('99999999999')).toBe(DAY_MS);
    expect(parseRetryAfterMs(String(DAY_MS / 1000 + 1))).toBe(DAY_MS);
  });

  it('clamps a far-future HTTP-date to 24h', () => {
    expect(parseRetryAfterMs(new Date(Date.now() + 30 * DAY_MS).toUTCString())).toBe(DAY_MS);
  });

  it('leaves values at or under 24h untouched', () => {
    expect(parseRetryAfterMs(String(DAY_MS / 1000))).toBe(DAY_MS);
    expect(parseRetryAfterMs('3600')).toBe(3_600_000);
  });
});
