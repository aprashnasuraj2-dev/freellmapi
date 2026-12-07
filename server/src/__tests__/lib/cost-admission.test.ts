import type { Request, Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { localOnlyMiddleware, hasBillableConsent, isFreeOnly, isLocalOnly } from '../../lib/local-only-policy.js';
import { freeCloudKeyAllowed, guardCostTransport, rememberFreeCatalog, invalidateFreeCatalog, withCostRoute } from '../../lib/cost-admission.js';
import { OPENROUTER_FREE_DAILY_POOL } from '../../lib/quota-account-groups.js';
import { recordQuotaObservation } from '../../services/provider-quota.js';
import { cacheActive } from '../../services/cache.js';

const endpoint = 'https://openrouter.ai/api/v1/chat/completions';
const model = 'fixture/model:free';
const secret = 'fixture-not-a-real-key';
const request = () => ({ method: 'POST', headers: { Authorization: 'Bearer ' + secret }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'fixture' }] }) });
const headers = { 'x-freellm-routing-policy': 'free-only' };

function enter(input: Record<string,string>, fn: () => unknown, path = '/v1/chat/completions', body: unknown = { model: 'auto' }) {
  let status = 200;
  let called = false;
  const res = { setHeader: vi.fn(), status: (value: number) => { status = value; return res; }, json: vi.fn() };
  localOnlyMiddleware({ method: 'POST', path, headers: input, body } as unknown as Request, res as unknown as Response,
    () => { called = true; fn(); });
  return { status, called };
}
function fixture() {
  const db = getDb();
  const e = encrypt(secret);
  const id = Number(db.prepare("INSERT INTO api_keys (platform, encrypted_key, iv, auth_tag, enabled, status) VALUES ('openrouter', ?, ?, ?, 1, 'unknown')").run(e.encrypted, e.iv, e.authTag).lastInsertRowid);
  const row = () => db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as Parameters<typeof freeCloudKeyAllowed>[1];
  vi.stubEnv('PROVIDER_QUOTA_ACCOUNT_GROUPS_OPENROUTER', JSON.stringify([[id]]));
  const catalog = (at = Date.now(), pricing = 'advertised_zero', truncated = false) => rememberFreeCatalog(db, row(), {
    provider: 'openrouter', checkedAt: new Date(at).toISOString(), truncated, models: [{ id: model, pricing }],
  });
  function quota(remaining = 5) {
    const now = new Date();
    const reset = new Date(now);
    reset.setUTCHours(24, 0, 0, 0);
    recordQuotaObservation({ platform: 'openrouter', keyId: id, quotaPoolKey: OPENROUTER_FREE_DAILY_POOL,
      metric: 'requests', limit: 50, remaining, resetAt: reset.toISOString(), resetStrategy: 'fixed_calendar', source: 'quota_api', observedAt: now.toISOString() });
  }
  return { db, id, row, catalog, quota, permit: { platform: 'openrouter', modelId: model, keyId: id } };
}
describe('strict spending boundaries', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    vi.stubEnv('FREELLMAPI_COST_POLICY', 'legacy');
    vi.stubEnv('FREELLMAPI_STRICT_OPENROUTER_FREE', '1');
  });
  afterEach(() => vi.unstubAllEnvs());
  it('does not authorize billable calls by a caller header alone', () => {
    const consent = { 'x-freellm-cost-consent': 'allow-billable' };
    expect(enter(consent, () => {})).toEqual({ status: 403, called: false });
    vi.stubEnv('FREELLMAPI_COST_POLICY', 'free-only');
    expect(enter(consent, () => {})).toEqual({ status: 403, called: false });
    vi.stubEnv('FREELLMAPI_COST_POLICY', 'consent');
    expect(enter(consent, () => { expect(hasBillableConsent()).toBe(true); expect(isFreeOnly()).toBe(false); })).toEqual({ status: 200, called: true });
    expect(enter({}, () => { expect(isFreeOnly()).toBe(true); })).toEqual({ status: 200, called: true });
    expect(enter({ ...headers, ...consent }, () => {})).toEqual({ status: 403, called: false });
    vi.stubEnv('FREELLMAPI_LOCAL_ONLY', '1');
    expect(enter(consent, () => {})).toEqual({ status: 403, called: false });
    expect(enter({}, () => { expect(isLocalOnly()).toBe(true); })).toEqual({ status: 200, called: true });
  });
  it('rejects unqualified ingress and disables replay under the free policy', () => {
    expect(enter(headers, () => {}, '/v1/search')).toEqual({ status: 403, called: false });
    expect(enter(headers, () => {}, '/v1/messages', { tools: [{ type: 'web_search_20250305' }] })).toEqual({ status: 403, called: false });
    expect(enter(headers, () => { expect(cacheActive('on')).toBe(false); })).toEqual({ status: 200, called: true });
  });
  it('rejects missing, stale, incomplete, paid and duplicate catalog evidence', () => {
    const f = fixture();
    f.quota();
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    f.catalog(Date.now() - 300_001);
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    f.catalog(Date.now(), 'advertised_zero', true);
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    f.catalog(Date.now(), 'advertised_nonzero');
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    rememberFreeCatalog(f.db, f.row(), { provider: 'openrouter', checkedAt: new Date().toISOString(), truncated: false,
      models: [{ id: model, pricing: 'advertised_zero' }, { id: model, pricing: 'unknown' }] });
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    f.catalog();
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(true);
    expect(freeCloudKeyAllowed(f.db, f.row(), 'openrouter/free')).toBe(false);
    expect(freeCloudKeyAllowed(f.db, f.row(), 'fixture/model')).toBe(false);
  });
  it('requires fresh account evidence, explicit shared grouping and matching credential revision', () => {
    const f = fixture();
    f.catalog();
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    f.quota();
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(true);
    vi.stubEnv('PROVIDER_QUOTA_ACCOUNT_GROUPS_OPENROUTER', '');
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
    vi.stubEnv('PROVIDER_QUOTA_ACCOUNT_GROUPS_OPENROUTER', JSON.stringify([[f.id]]));
    const changed = encrypt('fixture-new-secret');
    f.db.prepare('UPDATE api_keys SET encrypted_key=?, iv=?, auth_tag=? WHERE id=?').run(changed.encrypted, changed.iv, changed.authTag, f.id);
    f.quota();
    expect(freeCloudKeyAllowed(f.db, f.row(), model)).toBe(false);
  });
  it('injects an exact zero-price ceiling at transport and rejects a second dispatch', () => {
    const f = fixture(); f.catalog(); f.quota();
    enter(headers, () => {
      expect(() => guardCostTransport(endpoint, request(), 'openrouter')).toThrow();
      withCostRoute(f.permit, () => {
        const guarded = guardCostTransport(endpoint, request(), 'openrouter')!;
        expect(guarded.redirect).toBe('manual');
        expect(JSON.parse(String(guarded.body))).toMatchObject({ model, provider: { allow_fallbacks: false, max_price: { prompt: 0, completion: 0, request: 0, image: 0 } } });
        expect(() => guardCostTransport(endpoint, request(), 'openrouter')).toThrow();
      });
    });
  });
  it('denies unknown wire features, wrong destination, changed price and unauthorized credentials before transport', () => {
    const f = fixture(); f.catalog(); f.quota();
    enter(headers, () => withCostRoute(f.permit, () => {
      expect(() => guardCostTransport('https://example.invalid/chat/completions', request(), 'openrouter')).toThrow();
      expect(() => guardCostTransport(endpoint, { ...request(), headers: { Authorization: 'Bearer another' } }, 'openrouter')).toThrow();
      expect(() => guardCostTransport(endpoint, { ...request(), body: JSON.stringify({ model, messages: [], plugins: [{ id: 'web' }] }) }, 'openrouter')).toThrow();
      expect(() => guardCostTransport(endpoint, { ...request(), body: JSON.stringify({ model: 'fixture/paid', messages: [] }) }, 'openrouter')).toThrow();
      invalidateFreeCatalog(f.db, f.id);
      expect(() => guardCostTransport(endpoint, request(), 'openrouter')).toThrow();
    }));
  });
  it('blocks unconsented background generic inference while allowing bounded official metadata', () => {
    vi.stubEnv('FREELLMAPI_COST_POLICY', 'consent');
    expect(() => guardCostTransport(endpoint, request(), 'openrouter')).toThrow();
    expect(guardCostTransport('https://openrouter.ai/api/v1/key', { method: 'GET' }, 'openrouter')).toMatchObject({ redirect: 'manual' });
    expect(() => guardCostTransport('https://example.invalid/', { method: 'GET' }, 'custom')).toThrow();
  });
});
