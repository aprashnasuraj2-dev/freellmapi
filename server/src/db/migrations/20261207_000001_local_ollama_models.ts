import type { Db } from '../types.js';

// Identity and observation are deliberately separate from the advertised
// context column. A tag is mutable; the digest records the revision observed
// when the operator explicitly registered it.
export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_ollama_models (
      model_db_id INTEGER PRIMARY KEY REFERENCES models(id) ON DELETE CASCADE,
      digest TEXT NOT NULL,
      model_context_window INTEGER,
      runtime_context_window INTEGER,
      observed_at TEXT NOT NULL
    )
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS local_ollama_models');
}
