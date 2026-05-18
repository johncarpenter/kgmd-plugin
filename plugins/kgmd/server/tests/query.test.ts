/**
 * Test query tools against a fixture database.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { initDb, getConnection } from "../src/db.js";
import {
  listEntities,
  getEntity,
  listRelations,
  getNeighbors,
  findPath,
  getCurrentSchema,
} from "../src/query.js";
import { serializeVec } from "../src/embed.js";
import type { Database as DatabaseType } from "better-sqlite3";

describe("Query tools", () => {
  let tmpPath: string;
  let conn: DatabaseType;

  beforeEach(() => {
    tmpPath = mkdtempSync(join(tmpdir(), "kgmd-test-"));
    const kgmdDir = join(tmpPath, ".kgmd");
    mkdirSync(kgmdDir, { recursive: true });
    const dbPath = join(kgmdDir, "graph.db");
    conn = initDb(dbPath);

    // Insert test documents
    conn
      .prepare(
        "INSERT INTO documents (path, content_hash, size_bytes, mtime, ingested_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("test.md", "abc123", 100, 1000.0, "2024-01-01T00:00:00");

    // Insert chunks
    conn
      .prepare(
        "INSERT INTO chunks (document_id, chunk_index, content, char_start, char_end, token_count) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(1, 0, "Brian Anderson is the CTO of Acme Corp.", 0, 40, 10);

    // Insert extraction run
    conn
      .prepare(
        "INSERT INTO extraction_runs (started_at, model, status) VALUES (?, ?, ?)"
      )
      .run("2024-01-01T00:00:00", "test", "completed");

    // Insert entities
    conn
      .prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Brian Anderson", "Person", JSON.stringify({ role: "CTO" }), "2024-01-01", "2024-01-01");
    conn
      .prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      )
      .run("Acme Corp", "Organization", JSON.stringify({ industry: "Tech" }), "2024-01-01", "2024-01-01");

    // Insert mentions
    conn
      .prepare(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)"
      )
      .run(1, "Brian Anderson", 1, 1, 0.95);
    conn
      .prepare(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)"
      )
      .run(2, "Acme Corp", 1, 1, 0.9);

    // Insert relations
    conn
      .prepare(
        `INSERT INTO relations (subject_id, predicate, object_id, evidence_chunk_id, extraction_run_id, confidence, attributes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(1, "works_at", 2, 1, 1, 0.9, "{}", "2024-01-01");

    // Insert chunk embeddings (dummy 384-dim vectors)
    const dim = 384;
    const dummyVec = new Array(dim).fill(0.1);
    conn
      .prepare("INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)")
      .run(BigInt(1), serializeVec(dummyVec));
  });

  it("list_entities returns all entities", () => {
    const results = listEntities(conn);
    expect(results).toHaveLength(2);
    const names = results.map((r) => r.name);
    expect(names).toContain("Brian Anderson");
    expect(names).toContain("Acme Corp");
  });

  it("get_entity returns full record", () => {
    const result = getEntity(conn, "Brian Anderson");
    expect(result).not.toBeNull();
    expect(result!.name).toBe("Brian Anderson");
    expect(result!.type).toBe("Person");
    expect((result!.attributes as any).role).toBe("CTO");
    const outgoing = result!.outgoing_relations as any[];
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0].predicate).toBe("works_at");
    expect(outgoing[0].object).toBe("Acme Corp");
  });

  it("get_entity returns null for nonexistent", () => {
    const result = getEntity(conn, "Nonexistent Person");
    expect(result).toBeNull();
  });

  it("list_relations returns relations", () => {
    const results = listRelations(conn);
    expect(results).toHaveLength(1);
    expect(results[0].subject).toBe("Brian Anderson");
    expect(results[0].predicate).toBe("works_at");
    expect(results[0].object).toBe("Acme Corp");
  });

  it("list_relations filtered returns empty", () => {
    const results = listRelations(conn, "founded");
    expect(results).toHaveLength(0);
  });

  it("get_neighbors returns subgraph", () => {
    const result = getNeighbors(conn, "Brian Anderson", 1);
    expect((result.nodes as any[]).length).toBe(2);
    expect((result.edges as any[]).length).toBe(1);
  });

  it("find_path returns edge sequence", () => {
    const result = findPath(conn, "Brian Anderson", "Acme Corp");
    expect(result).not.toBeNull();
    expect(result).toHaveLength(1);
    expect(result![0].predicate).toBe("works_at");
  });

  it("find_path returns null for nonexistent", () => {
    const result = findPath(conn, "Brian Anderson", "Nonexistent");
    expect(result).toBeNull();
  });

  it("get_current_schema returns null when empty", () => {
    const result = getCurrentSchema(conn);
    expect(result).toBeNull();
  });
});
