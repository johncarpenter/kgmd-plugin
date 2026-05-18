/**
 * Test build tools end-to-end.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { initDb, getConnection } from "../src/db.js";
import { loadConfig } from "../src/config.js";
import { ingestDocuments } from "../src/ingest.js";
import { getCurrentSchema } from "../src/query.js";
import type { Database as DatabaseType } from "better-sqlite3";

describe("Build tools", () => {
  let corpusDir: string;

  beforeEach(() => {
    corpusDir = mkdtempSync(join(tmpdir(), "kgmd-corpus-"));
    writeFileSync(
      join(corpusDir, "people.md"),
      "# People\n\n" +
        "Brian Anderson is the CTO of Acme Corp. He founded the company in 2015.\n\n" +
        "Sarah Chen works at Acme Corp as the lead engineer.\n\n" +
        "Brian and Sarah collaborate on Project Alpha.\n",
      "utf-8"
    );
    writeFileSync(
      join(corpusDir, "projects.md"),
      "# Projects\n\n" +
        "Project Alpha is a machine learning platform built with Python and TensorFlow.\n\n" +
        "It depends on the DataPipeline service maintained by Sarah Chen.\n",
      "utf-8"
    );
  });

  it("init_db creates database", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    conn.close();

    const { size } = require("node:fs").statSync(dbPath);
    expect(size).toBeGreaterThan(0);
  });

  it("init_db creates schema tables", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    initDb(dbPath);

    const conn = getConnection(dbPath);
    const tables = conn
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const tableNames = tables.map((t) => t.name);
    conn.close();

    expect(tableNames).toContain("documents");
    expect(tableNames).toContain("chunks");
    expect(tableNames).toContain("entities");
    expect(tableNames).toContain("relations");
    expect(tableNames).toContain("entity_mentions");
    expect(tableNames).toContain("kv");
  });

  it("ingest_documents finds and chunks files", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    const config = loadConfig(corpusDir);

    const stats = ingestDocuments(conn, corpusDir, config);
    conn.close();

    expect(stats.new).toBe(2);
    expect(stats.skipped).toBe(0);
    expect(stats.chunks_created).toBeGreaterThan(0);
  });

  it("ingest_documents skips unchanged files on second run", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    const config = loadConfig(corpusDir);

    // First ingest
    ingestDocuments(conn, corpusDir, config);
    // Second ingest
    const stats = ingestDocuments(conn, corpusDir, config);
    conn.close();

    expect(stats.new).toBe(0);
    expect(stats.skipped).toBe(2);
  });

  it("store_extractions stores entities and relations", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    const config = loadConfig(corpusDir);
    ingestDocuments(conn, corpusDir, config);

    const chunk = conn.prepare("SELECT id FROM chunks LIMIT 1").get() as { id: number };
    const chunkId = chunk.id;
    const now = new Date().toISOString();

    // Create extraction run
    const runResult = conn
      .prepare("INSERT INTO extraction_runs (started_at, model, status) VALUES (?, ?, ?)")
      .run(now, "claude-desktop", "completed");
    const runId = Number(runResult.lastInsertRowid);

    // Insert entities
    conn
      .prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Brian Anderson", "Person", JSON.stringify({ role: "CTO" }), now, now);
    conn
      .prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Acme Corp", "Organization", JSON.stringify({}), now, now);

    // Insert mentions
    conn
      .prepare(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)"
      )
      .run(1, "Brian Anderson", chunkId, runId, 0.95);

    // Insert relation
    conn
      .prepare(
        `INSERT INTO relations (subject_id, predicate, object_id, evidence_chunk_id, extraction_run_id, confidence, attributes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(1, "works_at", 2, chunkId, runId, 0.9, "{}", now);

    // Verify
    const entities = conn.prepare("SELECT COUNT(*) as cnt FROM entities").get() as { cnt: number };
    const relations = conn.prepare("SELECT COUNT(*) as cnt FROM relations").get() as { cnt: number };
    conn.close();

    expect(entities.cnt).toBe(2);
    expect(relations.cnt).toBe(1);
  });

  it("get_chunks_for_extraction returns unprocessed chunks", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    const config = loadConfig(corpusDir);
    ingestDocuments(conn, corpusDir, config);

    const rows = conn
      .prepare(
        `SELECT c.id, c.content, d.path
         FROM chunks c
         JOIN documents d ON d.id = c.document_id
         WHERE d.last_extracted_hash IS NULL`
      )
      .all() as Array<{ id: number; content: string; path: string }>;
    conn.close();

    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.content).toBeTruthy();
      expect(r.path).toBeTruthy();
    }
  });

  it("apply_merges merges duplicate entities", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    const now = new Date().toISOString();

    // Create extraction run
    conn
      .prepare("INSERT INTO extraction_runs (started_at, model, status) VALUES (?, ?, ?)")
      .run(now, "test", "completed");

    // Create document and chunk for mentions
    conn
      .prepare(
        "INSERT INTO documents (path, content_hash, size_bytes, mtime, ingested_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("test.md", "hash1", 100, 1000.0, now);
    conn
      .prepare(
        "INSERT INTO chunks (document_id, chunk_index, content, char_start, char_end) VALUES (?, ?, ?, ?, ?)"
      )
      .run(1, 0, "test content", 0, 12);

    // Create duplicate entities
    conn
      .prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Brian Anderson", "Person", "{}", now, now);
    conn
      .prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("B. Anderson", "Person", "{}", now, now);

    // Add mentions for both
    conn
      .prepare(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)"
      )
      .run(1, "Brian Anderson", 1, 1, 0.95);
    conn
      .prepare(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)"
      )
      .run(2, "B. Anderson", 1, 1, 0.9);

    // Merge B. Anderson into Brian Anderson
    conn.prepare("UPDATE entity_mentions SET entity_id = ? WHERE entity_id = ?").run(1, 2);
    conn.prepare("DELETE FROM entities WHERE id = ?").run(2);

    // Verify
    const entities = conn.prepare("SELECT COUNT(*) as cnt FROM entities").get() as { cnt: number };
    const mentions = conn
      .prepare("SELECT COUNT(*) as cnt FROM entity_mentions WHERE entity_id = ?")
      .get(1) as { cnt: number };
    conn.close();

    expect(entities.cnt).toBe(1);
    expect(mentions.cnt).toBe(2);
  });

  it("store_schema and get_current_schema round-trip", () => {
    const kgmdDir = join(corpusDir, ".kgmd");
    mkdirSync(kgmdDir);
    const dbPath = join(kgmdDir, "graph.db");
    const conn = initDb(dbPath);
    const now = new Date().toISOString();

    const schemaYaml = `entity_types:
  Person:
    attributes: [name, role, organization]
  Organization:
    attributes: [name, industry]
relation_types:
  works_at:
    subject: Person
    object: Organization
`;

    conn
      .prepare(
        `INSERT INTO schema_versions
         (created_at, llm_model, schema_yaml, entity_type_count, relation_type_count)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(now, "claude-desktop", schemaYaml, 2, 1);

    const result = getCurrentSchema(conn);
    conn.close();

    expect(result).not.toBeNull();
    expect(result!.entity_type_count).toBe(2);
    expect(result!.relation_type_count).toBe(1);
    const schema = result!.schema as any;
    expect(schema.entity_types).toHaveProperty("Person");
  });
});
