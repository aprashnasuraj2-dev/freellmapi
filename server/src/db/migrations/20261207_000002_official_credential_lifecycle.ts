import type { Db } from '../types.js';

// A staged key is not a disabled legacy key. Require a deliberate per-key
// activation transition, and prohibit accidental activation at the DB boundary.
export function up(db: Db): void {
  const columns = db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[];
  if (!columns.some(column => column.name === 'activation_required')) {
    db.exec(`ALTER TABLE api_keys ADD COLUMN activation_required INTEGER NOT NULL DEFAULT 0
      CHECK (activation_required IN (0, 1) AND (activation_required = 0 OR enabled = 0))`);
  }

  // Rotation invalidates current evidence, never historical usage or the
  // observation audit trail. This also covers non-HTTP registration paths.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS api_keys_invalidate_credential_evidence
    AFTER UPDATE OF encrypted_key, iv, auth_tag, platform, base_url ON api_keys
    WHEN OLD.encrypted_key IS NOT NEW.encrypted_key OR OLD.iv IS NOT NEW.iv
      OR OLD.auth_tag IS NOT NEW.auth_tag OR OLD.platform IS NOT NEW.platform
      OR OLD.base_url IS NOT NEW.base_url
    BEGIN
      DELETE FROM provider_quota_state WHERE key_id = NEW.id;
      UPDATE api_keys SET verification_basis = NULL, last_healthy_at = NULL,
        last_checked_at = NULL, last_health_error = NULL, status = 'unknown'
        WHERE id = NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS api_keys_remove_credential_evidence
    AFTER DELETE ON api_keys
    BEGIN
      DELETE FROM provider_quota_state WHERE key_id = OLD.id;
    END;
  `);
}

export function down(db: Db): void {
  db.exec('DROP TRIGGER IF EXISTS api_keys_invalidate_credential_evidence; DROP TRIGGER IF EXISTS api_keys_remove_credential_evidence;');
  const columns = db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[];
  if (columns.some(column => column.name === 'activation_required')) {
    db.exec('ALTER TABLE api_keys DROP COLUMN activation_required');
  }
}
