/**
 * SQLite + sqlite-vec connection management.
 */

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";
import { SCHEMA_SQL, KV_DEFAULTS, vecTablesSql } from "./schema.js";

export function getConnection(dbPath: string): DatabaseType {
  const db = new Database(dbPath);
  sqliteVec.load(db);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  return db;
}

export function initDb(dbPath: string, embeddingDim: number = 384): DatabaseType {
  const db = getConnection(dbPath);
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version === 0) {
    db.exec(SCHEMA_SQL);
    db.exec(vecTablesSql(embeddingDim));
    // Seed kv defaults
    const insert = db.prepare("INSERT OR IGNORE INTO kv (key, value) VALUES (?, ?)");
    for (const [k, v] of Object.entries(KV_DEFAULTS)) {
      const val = k === "embedding_dim" ? String(embeddingDim) : v;
      insert.run(k, val);
    }
    db.pragma(`user_version = 1`);
  }
  return db;
}

export function checkEmbeddingModel(db: DatabaseType, modelId: string): void {
  const row = db.prepare("SELECT value FROM kv WHERE key = 'embedding_model'").get() as
    | { value: string }
    | undefined;
  if (row && row.value !== modelId) {
    throw new Error(
      `Database was initialized with embedding model '${row.value}', ` +
        `but config specifies '${modelId}'. Changing embedding models ` +
        `mid-corpus is not supported. To re-embed, delete .kgmd/graph.db ` +
        `and rebuild.`
    );
  }
}
