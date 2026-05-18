/**
 * Build tools — Claude-driven extraction, resolution, and induction.
 */

import { z } from "zod";
import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database as DatabaseType } from "better-sqlite3";
import type { KgmdConfig } from "./config.js";
import { initDb } from "./db.js";
import { writeDefaultConfig } from "./config.js";
import { ingestDocuments } from "./ingest.js";
import { getEmbedder, embedNewChunks, embedNewMentions, deserializeVec } from "./embed.js";
import yaml from "js-yaml";

type GetConn = (directory?: string) => DatabaseType;
type GetConfig = (directory?: string) => KgmdConfig;
type GetCorpusDir = () => string;

export function registerBuildTools(
  server: McpServer,
  getConn: GetConn,
  getConfig: GetConfig,
  getCorpusDir: GetCorpusDir
): void {
  server.tool(
    "init_graph",
    "Initialize a new knowledge graph in the specified directory. Creates a .kgmd/ subdirectory with an empty SQLite database ready for ingestion. If directory is not provided, uses the configured documents_path.",
    { directory: z.string().optional() },
    async ({ directory }) => {
      const corpusDir = directory ?? getCorpusDir();
      const kgmdDir = join(corpusDir, ".kgmd");
      mkdirSync(kgmdDir, { recursive: true });

      const dbPath = join(kgmdDir, "graph.db");
      if (existsSync(dbPath)) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                status: "exists",
                graph_path: dbPath,
                message:
                  "Graph database already exists. Use ingest_documents to add new files.",
              }),
            },
          ],
        };
      }

      const conn = initDb(dbPath);
      conn.close();

      const configPath = join(kgmdDir, "config.yaml");
      if (!existsSync(configPath)) {
        writeDefaultConfig(configPath);
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              status: "created",
              graph_path: dbPath,
              message:
                "Graph initialized. Next step: call ingest_documents() to chunk your markdown files.",
            }),
          },
        ],
      };
    }
  );

  server.tool(
    "ingest_documents",
    "Scan directory for markdown files, chunk them, and store chunks in the database. This is a pure file I/O operation — no LLM calls needed. It finds markdown files, splits them into chunks, and stores them ready for extraction. Supports incremental updates: unchanged files are skipped automatically.",
    { directory: z.string().optional() },
    async ({ directory }) => {
      const corpusDir = directory ?? getCorpusDir();
      const dbPath = join(corpusDir, ".kgmd", "graph.db");

      if (!existsSync(dbPath)) {
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: "No graph database found. Call init_graph() first.",
              }),
            },
          ],
        };
      }

      const conn = getConn(corpusDir);
      const config = getConfig(corpusDir);
      const stats = ingestDocuments(conn, corpusDir, config);

      // Embed new chunks for semantic search
      const embedder = getEmbedder(config);
      const chunksEmbedded = await embedNewChunks(conn, embedder);

      conn.close();

      const result = {
        documents_found: stats.new + stats.updated + stats.skipped,
        documents_new: stats.new,
        documents_updated: stats.updated,
        documents_skipped: stats.skipped,
        chunks_created: stats.chunks_created,
        chunks_embedded: chunksEmbedded,
        message: `Ingested ${stats.new + stats.updated} documents (${stats.chunks_created} chunks). Next: call get_chunks_for_extraction() to begin extraction.`,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "get_chunks_for_extraction",
    "Return unprocessed chunks for Claude to extract entities and relations from. Returns chunk text, chunk_id, and document path. Read each chunk, extract entities and relations, then call store_extractions() with the results. Chunks are considered unprocessed if their parent document has not been fully extracted.",
    { batch_size: z.number().default(10), offset: z.number().default(0) },
    async ({ batch_size, offset }) => {
      const conn = getConn();
      const rows = conn
        .prepare(
          `SELECT c.id as chunk_id, c.content, c.chunk_index, d.path as document_path
           FROM chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.last_extracted_hash IS NULL
              OR d.last_extracted_hash != d.content_hash
           ORDER BY d.id, c.chunk_index
           LIMIT ? OFFSET ?`
        )
        .all(batch_size, offset) as Array<{
        chunk_id: number;
        content: string;
        chunk_index: number;
        document_path: string;
      }>;
      conn.close();

      if (rows.length === 0) {
        return { content: [{ type: "text" as const, text: "[]" }] };
      }

      const result = rows.map((r) => ({
        chunk_id: r.chunk_id,
        chunk_index: r.chunk_index,
        document_path: r.document_path,
        text: r.content,
      }));
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "store_extractions",
    `Store entities and relations extracted by Claude from document chunks.

Input format:
[
  {
    "chunk_id": 42,
    "entities": [
      {"name": "Brian Anderson", "type": "Person", "attributes": {"role": "CTO"}}
    ],
    "relations": [
      {"subject": "Brian Anderson", "predicate": "works_at", "object": "Acme Corp", "confidence": 0.9}
    ]
  }
]

After storing all chunks for a document, marks the document as fully extracted.`,
    {
      extractions: z.array(
        z.object({
          chunk_id: z.number(),
          entities: z
            .array(
              z.object({
                name: z.string(),
                type: z.string().default("Thing"),
                attributes: z.record(z.unknown()).default({}),
                confidence: z.number().optional(),
              })
            )
            .default([]),
          relations: z
            .array(
              z.object({
                subject: z.string(),
                predicate: z.string(),
                object: z.string(),
                confidence: z.number().default(0.8),
              })
            )
            .default([]),
        })
      ),
    },
    async ({ extractions }) => {
      const conn = getConn();
      const now = new Date().toISOString();

      // Create an extraction run
      const runResult = conn
        .prepare(
          "INSERT INTO extraction_runs (started_at, model, status, documents_processed) VALUES (?, ?, ?, ?)"
        )
        .run(now, "claude-desktop", "completed", 0);
      const runId = Number(runResult.lastInsertRowid);

      let entitiesStored = 0;
      let relationsStored = 0;
      const docsSeen = new Map<number, string>();

      const selectDoc = conn.prepare(
        "SELECT d.id, d.content_hash FROM documents d JOIN chunks c ON c.document_id = d.id WHERE c.id = ?"
      );
      const selectEntity = conn.prepare(
        "SELECT id, attributes FROM entities WHERE canonical_name = ? AND entity_type = ?"
      );
      const updateEntity = conn.prepare(
        "UPDATE entities SET attributes = ?, updated_at = ? WHERE id = ?"
      );
      const insertEntity = conn.prepare(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
      );
      const insertMention = conn.prepare(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)"
      );
      const selectEntityByName = conn.prepare(
        "SELECT id FROM entities WHERE canonical_name = ?"
      );
      const insertRelation = conn.prepare(
        `INSERT INTO relations
         (subject_id, predicate, object_id, evidence_chunk_id, extraction_run_id, confidence, attributes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`
      );

      const doExtraction = conn.transaction(() => {
        for (const extraction of extractions) {
          const chunkId = extraction.chunk_id;

          // Track which documents we're processing
          const docRow = selectDoc.get(chunkId) as
            | { id: number; content_hash: string }
            | undefined;
          if (docRow) {
            docsSeen.set(docRow.id, docRow.content_hash);
          }

          // Store entities
          for (const ent of extraction.entities) {
            const entName = ent.name;
            const entType = ent.type;
            const attributes = JSON.stringify(ent.attributes ?? {});

            const existing = selectEntity.get(entName, entType) as
              | { id: number; attributes: string }
              | undefined;

            let entityId: number;
            if (existing) {
              entityId = existing.id;
              const oldAttrs = JSON.parse(existing.attributes);
              const newAttrs = ent.attributes ?? {};
              Object.assign(oldAttrs, newAttrs);
              updateEntity.run(JSON.stringify(oldAttrs), now, entityId);
            } else {
              const result = insertEntity.run(entName, entType, attributes, now, now);
              entityId = Number(result.lastInsertRowid);
              entitiesStored++;
            }

            insertMention.run(entityId, entName, chunkId, runId, ent.confidence ?? 1.0);
          }

          // Store relations
          for (const rel of extraction.relations) {
            const subjRow = selectEntityByName.get(rel.subject) as { id: number } | undefined;
            const objRow = selectEntityByName.get(rel.object) as { id: number } | undefined;

            if (!subjRow || !objRow) continue;

            try {
              insertRelation.run(
                subjRow.id,
                rel.predicate,
                objRow.id,
                chunkId,
                runId,
                rel.confidence,
                now
              );
              relationsStored++;
            } catch {
              // Duplicate relation — ignore
            }
          }
        }

        // Only mark a document as extracted when ALL its chunks have been processed
        const updateDocHash = conn.prepare(
          "UPDATE documents SET last_extracted_hash = ? WHERE id = ?"
        );
        const submittedChunkIds = new Set(extractions.map((e) => e.chunk_id));
        const getDocChunkIds = conn.prepare(
          "SELECT id FROM chunks WHERE document_id = ?"
        );
        const chunkHasMentions = conn.prepare(
          "SELECT 1 FROM entity_mentions WHERE chunk_id = ? LIMIT 1"
        );
        for (const [docId, contentHash] of docsSeen) {
          const docChunks = getDocChunkIds.all(docId) as Array<{ id: number }>;
          const allProcessed = docChunks.every(
            (c) => submittedChunkIds.has(c.id) || chunkHasMentions.get(c.id) != null
          );
          if (allProcessed) {
            updateDocHash.run(contentHash, docId);
          }
        }

        // Update run stats
        conn
          .prepare(
            "UPDATE extraction_runs SET finished_at = ?, documents_processed = ? WHERE id = ?"
          )
          .run(new Date().toISOString(), docsSeen.size, runId);
      });

      doExtraction();

      conn.close();

      const result = {
        entities_stored: entitiesStored,
        relations_stored: relationsStored,
        documents_processed: docsSeen.size,
        message: `Stored ${entitiesStored} entities and ${relationsStored} relations.`,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "get_resolution_candidates",
    "Find potential duplicate entities using embedding similarity clustering. Runs local embeddings on entity mentions, then clusters by cosine similarity. Returns candidate merge groups for you to verify before applying. Review each cluster and decide which entities should be merged vs. kept separate.",
    {},
    async () => {
      const conn = getConn();
      try {
        const config = getConfig();

        // Ensure all mentions are embedded
        const embedder = getEmbedder(config);
        await embedNewMentions(conn, embedder);

        const threshold = config.resolution?.similarity_threshold ?? 0.85;
        const maxClusterSize = config.resolution?.max_cluster_size ?? 10;

        // Get all entities
        const rows = conn
          .prepare(
            `SELECT e.id, e.canonical_name, e.entity_type
             FROM entities e
             ORDER BY e.entity_type, e.canonical_name`
          )
          .all() as Array<{
          id: number;
          canonical_name: string;
          entity_type: string;
        }>;

        // Get entity embeddings (average of mention embeddings)
        const entityEmbeddings = new Map<
          number,
          { name: string; type: string; vec: number[] }
        >();

        const getMentionEmbeddings = conn.prepare(
          `SELECT v.embedding FROM vec_entity_mentions v
           JOIN entity_mentions em ON em.id = v.mention_id
           WHERE em.entity_id = ?`
        );

        for (const row of rows) {
          const mentionRows = getMentionEmbeddings.all(row.id) as Array<{
            embedding: Buffer;
          }>;

          if (mentionRows.length > 0) {
            const dim = mentionRows[0].embedding.byteLength / 4;
            const vecs = mentionRows.map((mr) => deserializeVec(mr.embedding, dim));
            const avgVec = new Array(dim).fill(0);
            for (const vec of vecs) {
              for (let i = 0; i < dim; i++) avgVec[i] += vec[i];
            }
            for (let i = 0; i < dim; i++) avgVec[i] /= vecs.length;

            entityEmbeddings.set(row.id, {
              name: row.canonical_name,
              type: row.entity_type,
              vec: avgVec,
            });
          }
        }

        // Cluster by type then similarity
        const candidates: Array<Record<string, unknown>> = [];
        const byType = new Map<string, number[]>();
        for (const [eid, info] of entityEmbeddings) {
          const list = byType.get(info.type) ?? [];
          list.push(eid);
          byType.set(info.type, list);
        }

        const getMentionCount = conn.prepare(
          "SELECT COUNT(*) as cnt FROM entity_mentions WHERE entity_id = ?"
        );

        for (const [entityType, eids] of byType) {
          if (eids.length < 2) continue;

          const clusters: Array<Set<number>> = [];
          const clustered = new Set<number>();

          for (let i = 0; i < eids.length; i++) {
            const eidA = eids[i];
            if (clustered.has(eidA)) continue;

            const cluster = new Set([eidA]);
            const vecA = entityEmbeddings.get(eidA)!.vec;
            const normA = Math.sqrt(vecA.reduce((s, x) => s + x * x, 0));
            if (normA === 0) continue;

            for (let j = i + 1; j < eids.length; j++) {
              const eidB = eids[j];
              if (clustered.has(eidB)) continue;
              if (cluster.size >= maxClusterSize) break;

              const vecB = entityEmbeddings.get(eidB)!.vec;
              const normB = Math.sqrt(vecB.reduce((s, x) => s + x * x, 0));
              if (normB === 0) continue;

              let dot = 0;
              for (let k = 0; k < vecA.length; k++) dot += vecA[k] * vecB[k];
              const similarity = dot / (normA * normB);

              if (similarity >= threshold) {
                cluster.add(eidB);
                clustered.add(eidB);
              }
            }

            if (cluster.size > 1) {
              clusters.push(cluster);
              for (const id of cluster) clustered.add(id);
            }
          }

          for (let clusterIdx = 0; clusterIdx < clusters.length; clusterIdx++) {
            const cluster = clusters[clusterIdx];
            const entitiesInCluster: Array<Record<string, unknown>> = [];

            for (const eid of cluster) {
              const info = entityEmbeddings.get(eid)!;
              const mentionCount = (getMentionCount.get(eid) as { cnt: number }).cnt;
              entitiesInCluster.push({
                name: info.name,
                type: info.type,
                mention_count: mentionCount,
              });
            }

            entitiesInCluster.sort(
              (a, b) => (b.mention_count as number) - (a.mention_count as number)
            );

            candidates.push({
              cluster_id: `${entityType}_${clusterIdx}`,
              entity_type: entityType,
              entities: entitiesInCluster,
              suggested_survivor: entitiesInCluster[0].name,
            });
          }
        }

        return {
          content: [{ type: "text" as const, text: JSON.stringify(candidates, null, 2) }],
        };
      } finally {
        conn.close();
      }
    }
  );

  server.tool(
    "apply_merges",
    `Apply confirmed entity merges after resolution.

Input format:
[
  {"survivor": "Brian Anderson", "duplicates": ["B. Anderson", "the CTO"]}
]

The survivor entity absorbs all mentions and relations from duplicates. Duplicate entities are then deleted.`,
    {
      merges: z.array(
        z.object({
          survivor: z.string(),
          duplicates: z.array(z.string()).default([]),
        })
      ),
    },
    async ({ merges }) => {
      const conn = getConn();
      try {
        const now = new Date().toISOString();
        let mergesApplied = 0;

        const selectEntity = conn.prepare("SELECT id FROM entities WHERE canonical_name = ?");
        const redirectMentions = conn.prepare(
          "UPDATE entity_mentions SET entity_id = ? WHERE entity_id = ?"
        );
        const redirectRelSubject = conn.prepare(
          "UPDATE OR IGNORE relations SET subject_id = ? WHERE subject_id = ?"
        );
        const redirectRelObject = conn.prepare(
          "UPDATE OR IGNORE relations SET object_id = ? WHERE object_id = ?"
        );
        const deleteOrphanRelsSubj = conn.prepare(
          "DELETE FROM relations WHERE subject_id = ?"
        );
        const deleteOrphanRelsObj = conn.prepare(
          "DELETE FROM relations WHERE object_id = ?"
        );
        const deleteEntity = conn.prepare("DELETE FROM entities WHERE id = ?");
        const updateTimestamp = conn.prepare(
          "UPDATE entities SET updated_at = ? WHERE id = ?"
        );

        const doMerges = conn.transaction(() => {
          for (const merge of merges) {
            const survivorRow = selectEntity.get(merge.survivor) as { id: number } | undefined;
            if (!survivorRow) continue;
            const survivorId = survivorRow.id;

            for (const dupName of merge.duplicates) {
              const dupRow = selectEntity.get(dupName) as { id: number } | undefined;
              if (!dupRow) continue;
              const dupId = dupRow.id;

              redirectMentions.run(survivorId, dupId);
              redirectRelSubject.run(survivorId, dupId);
              redirectRelObject.run(survivorId, dupId);
              deleteOrphanRelsSubj.run(dupId);
              deleteOrphanRelsObj.run(dupId);
              deleteEntity.run(dupId);
              mergesApplied++;
            }

            updateTimestamp.run(now, survivorId);
          }

          // Delete orphaned vec embeddings
          conn.exec(
            "DELETE FROM vec_entity_mentions WHERE mention_id NOT IN (SELECT id FROM entity_mentions)"
          );
        });

        doMerges();

        const entitiesRemaining = (
          conn.prepare("SELECT COUNT(*) as cnt FROM entities").get() as { cnt: number }
        ).cnt;

        const result = {
          merges_applied: mergesApplied,
          entities_remaining: entitiesRemaining,
          message: `Applied ${mergesApplied} merges. ${entitiesRemaining} entities remain.`,
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
      } finally {
        conn.close();
      }
    }
  );

  server.tool(
    "get_induction_stats",
    "Get entity type counts, relation predicate frequencies, and attribute summaries. Use this data to generate a YAML schema that describes the types and relationships in the knowledge graph. Then call store_schema() with the generated schema.",
    {},
    async () => {
      const conn = getConn();

      const typeRows = conn
        .prepare(
          `SELECT entity_type, COUNT(*) as count
           FROM entities GROUP BY entity_type ORDER BY count DESC`
        )
        .all() as Array<{ entity_type: string; count: number }>;

      const predRows = conn
        .prepare(
          `SELECT r.predicate, COUNT(*) as count,
                  GROUP_CONCAT(DISTINCT s.entity_type) as subject_types,
                  GROUP_CONCAT(DISTINCT o.entity_type) as object_types
           FROM relations r
           JOIN entities s ON s.id = r.subject_id
           JOIN entities o ON o.id = r.object_id
           GROUP BY r.predicate ORDER BY count DESC`
        )
        .all() as Array<{
        predicate: string;
        count: number;
        subject_types: string | null;
        object_types: string | null;
      }>;

      const attrSummary: Record<string, Array<{ key: string; count: number }>> = {};
      for (const typeRow of typeRows) {
        const etype = typeRow.entity_type;
        const attrRows = conn
          .prepare("SELECT attributes FROM entities WHERE entity_type = ? LIMIT 50")
          .all(etype) as Array<{ attributes: string }>;

        const allKeys: Record<string, number> = {};
        for (const ar of attrRows) {
          const attrs = JSON.parse(ar.attributes);
          for (const k of Object.keys(attrs)) {
            allKeys[k] = (allKeys[k] ?? 0) + 1;
          }
        }
        attrSummary[etype] = Object.entries(allKeys)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([key, count]) => ({ key, count }));
      }

      conn.close();

      const result = {
        entity_types: typeRows.map((r) => ({ type: r.entity_type, count: r.count })),
        relation_predicates: predRows.map((r) => ({
          predicate: r.predicate,
          count: r.count,
          subject_types: r.subject_types ? r.subject_types.split(",") : [],
          object_types: r.object_types ? r.object_types.split(",") : [],
        })),
        attribute_summary: attrSummary,
        total_entities: typeRows.reduce((sum, r) => sum + r.count, 0),
        total_relations: predRows.reduce((sum, r) => sum + r.count, 0),
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "store_schema",
    `Store a generated YAML schema as a new schema version.

The schema should define entity types, their attributes, and relationship types.
Generate this from the stats returned by get_induction_stats().

Example YAML format:
\`\`\`yaml
entity_types:
  Person:
    attributes: [name, role, organization]
  Organization:
    attributes: [name, industry, location]
relation_types:
  works_at:
    subject: Person
    object: Organization
\`\`\``,
    { schema_yaml: z.string(), notes: z.string().optional() },
    async ({ schema_yaml, notes }) => {
      const conn = getConn();
      const now = new Date().toISOString();

      let parsed: Record<string, unknown>;
      try {
        parsed = yaml.load(schema_yaml) as Record<string, unknown>;
      } catch (e) {
        conn.close();
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ error: `Invalid YAML: ${e}` }) }],
        };
      }

      const entityTypeCount = Object.keys(
        (parsed.entity_types as Record<string, unknown>) ?? {}
      ).length;
      const relationTypeCount = Object.keys(
        (parsed.relation_types as Record<string, unknown>) ?? {}
      ).length;

      conn
        .prepare(
          `INSERT INTO schema_versions
           (created_at, llm_model, schema_yaml, entity_type_count, relation_type_count, notes)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(now, "claude-desktop", schema_yaml, entityTypeCount, relationTypeCount, notes ?? null);

      const versionId = (
        conn.prepare("SELECT last_insert_rowid() as id").get() as { id: number }
      ).id;
      conn.close();

      const result = {
        version_id: versionId,
        entity_types_count: entityTypeCount,
        relation_types_count: relationTypeCount,
        message: `Schema v${versionId} stored with ${entityTypeCount} entity types and ${relationTypeCount} relation types.`,
      };
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );
}
