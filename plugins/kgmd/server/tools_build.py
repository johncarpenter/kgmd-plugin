"""Build tools — Phase 2: Claude-driven extraction, resolution, and induction."""

from __future__ import annotations

import json
import struct
from datetime import datetime, timezone
from pathlib import Path


def register_build_tools(mcp, get_conn, get_config, get_corpus_dir):
    """Register all build tools on the given FastMCP instance."""

    @mcp.tool()
    def init_graph(directory: str | None = None) -> dict:
        """Initialize a new knowledge graph in the specified directory.

        Creates a .kgmd/ subdirectory with an empty SQLite database ready for ingestion.
        If directory is not provided, uses the configured documents_path.
        """
        from db import init_db
        from config import write_default_config

        corpus_dir = Path(directory) if directory else get_corpus_dir()
        kgmd_dir = corpus_dir / ".kgmd"
        kgmd_dir.mkdir(parents=True, exist_ok=True)

        db_path = kgmd_dir / "graph.db"
        if db_path.exists():
            return {
                "status": "exists",
                "graph_path": str(db_path),
                "message": "Graph database already exists. Use ingest_documents to add new files.",
            }

        conn = init_db(db_path)
        conn.close()

        # Write default config if none exists
        config_path = kgmd_dir / "config.yaml"
        if not config_path.exists():
            write_default_config(config_path)

        return {
            "status": "created",
            "graph_path": str(db_path),
            "message": "Graph initialized. Next step: call ingest_documents() to chunk your markdown files.",
        }

    @mcp.tool()
    def ingest_documents(directory: str | None = None, pattern: str = "**/*.md") -> dict:
        """Scan directory for markdown files, chunk them, and store chunks in the database.

        This is a pure file I/O operation — no LLM calls needed. It finds markdown files,
        splits them into chunks, and stores them ready for extraction.

        Supports incremental updates: unchanged files are skipped automatically.
        """
        from ingest import ingest_documents as _ingest
        from embed import get_embedder, embed_new_chunks

        corpus_dir = Path(directory) if directory else get_corpus_dir()
        db_path = corpus_dir / ".kgmd" / "graph.db"

        if not db_path.exists():
            return {"error": "No graph database found. Call init_graph() first."}

        conn = get_conn(corpus_dir)
        config = get_config(corpus_dir)
        stats = _ingest(conn, corpus_dir, config)

        # Embed new chunks for semantic search
        embedder = get_embedder(config)
        chunks_embedded = embed_new_chunks(conn, embedder)
        stats["chunks_embedded"] = chunks_embedded

        conn.close()
        return {
            "documents_found": stats["new"] + stats["updated"] + stats["skipped"],
            "documents_new": stats["new"],
            "documents_updated": stats["updated"],
            "documents_skipped": stats["skipped"],
            "chunks_created": stats["chunks_created"],
            "chunks_embedded": chunks_embedded,
            "message": f"Ingested {stats['new'] + stats['updated']} documents ({stats['chunks_created']} chunks). Next: call get_chunks_for_extraction() to begin extraction.",
        }

    @mcp.tool()
    def get_chunks_for_extraction(batch_size: int = 10, offset: int = 0) -> list[dict]:
        """Return unprocessed chunks for Claude to extract entities and relations from.

        Returns chunk text, chunk_id, and document path. Read each chunk, extract entities
        and relations, then call store_extractions() with the results.

        Chunks are considered unprocessed if their parent document has not been fully extracted
        (last_extracted_hash differs from content_hash or is NULL).
        """
        conn = get_conn()

        rows = conn.execute(
            """SELECT c.id as chunk_id, c.content, c.chunk_index, d.path as document_path
               FROM chunks c
               JOIN documents d ON d.id = c.document_id
               WHERE d.last_extracted_hash IS NULL
                  OR d.last_extracted_hash != d.content_hash
               ORDER BY d.id, c.chunk_index
               LIMIT ? OFFSET ?""",
            (batch_size, offset),
        ).fetchall()

        conn.close()

        if not rows:
            return []

        return [
            {
                "chunk_id": r["chunk_id"],
                "chunk_index": r["chunk_index"],
                "document_path": r["document_path"],
                "text": r["content"],
            }
            for r in rows
        ]

    @mcp.tool()
    def store_extractions(extractions: list[dict]) -> dict:
        """Store entities and relations extracted by Claude from document chunks.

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

        After storing all chunks for a document, marks the document as fully extracted.
        """
        conn = get_conn()
        now = datetime.now(timezone.utc).isoformat()

        # Create an extraction run
        cur = conn.execute(
            "INSERT INTO extraction_runs (started_at, model, status, documents_processed) VALUES (?, ?, ?, ?)",
            (now, "claude-desktop", "completed", 0),
        )
        run_id = cur.lastrowid

        entities_stored = 0
        relations_stored = 0
        docs_seen = set()

        for extraction in extractions:
            chunk_id = extraction["chunk_id"]

            # Track which documents we're processing
            doc_row = conn.execute(
                "SELECT d.id, d.content_hash FROM documents d JOIN chunks c ON c.document_id = d.id WHERE c.id = ?",
                (chunk_id,),
            ).fetchone()
            if doc_row:
                docs_seen.add((doc_row["id"], doc_row["content_hash"]))

            # Store entities
            for ent in extraction.get("entities", []):
                ent_name = ent["name"]
                ent_type = ent.get("type", "Thing")
                attributes = json.dumps(ent.get("attributes", {}))

                # Upsert entity
                existing = conn.execute(
                    "SELECT id, attributes FROM entities WHERE canonical_name = ? AND entity_type = ?",
                    (ent_name, ent_type),
                ).fetchone()

                if existing:
                    entity_id = existing["id"]
                    # Merge attributes
                    old_attrs = json.loads(existing["attributes"])
                    new_attrs = ent.get("attributes", {})
                    old_attrs.update(new_attrs)
                    conn.execute(
                        "UPDATE entities SET attributes = ?, updated_at = ? WHERE id = ?",
                        (json.dumps(old_attrs), now, entity_id),
                    )
                else:
                    cur2 = conn.execute(
                        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
                        (ent_name, ent_type, attributes, now, now),
                    )
                    entity_id = cur2.lastrowid
                    entities_stored += 1

                # Store mention
                conn.execute(
                    "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)",
                    (entity_id, ent_name, chunk_id, run_id, ent.get("confidence", 1.0)),
                )

            # Store relations
            for rel in extraction.get("relations", []):
                subj_name = rel["subject"]
                pred = rel["predicate"]
                obj_name = rel["object"]
                confidence = rel.get("confidence", 0.8)

                # Resolve subject and object entity IDs
                subj_row = conn.execute(
                    "SELECT id FROM entities WHERE canonical_name = ?", (subj_name,)
                ).fetchone()
                obj_row = conn.execute(
                    "SELECT id FROM entities WHERE canonical_name = ?", (obj_name,)
                ).fetchone()

                if not subj_row or not obj_row:
                    continue

                # Insert relation (ignore duplicates)
                try:
                    conn.execute(
                        """INSERT INTO relations
                           (subject_id, predicate, object_id, evidence_chunk_id,
                            extraction_run_id, confidence, attributes, created_at)
                           VALUES (?, ?, ?, ?, ?, ?, '{}', ?)""",
                        (subj_row["id"], pred, obj_row["id"], chunk_id, run_id, confidence, now),
                    )
                    relations_stored += 1
                except Exception:
                    pass  # Duplicate relation

        # Mark documents as extracted
        for doc_id, content_hash in docs_seen:
            # Check if all chunks for this document have been processed
            unprocessed = conn.execute(
                """SELECT COUNT(*) as cnt FROM chunks c
                   JOIN documents d ON d.id = c.document_id
                   WHERE d.id = ? AND (d.last_extracted_hash IS NULL OR d.last_extracted_hash != d.content_hash)""",
                (doc_id,),
            ).fetchone()
            # Mark extracted
            conn.execute(
                "UPDATE documents SET last_extracted_hash = ? WHERE id = ?",
                (content_hash, doc_id),
            )

        # Update run stats
        conn.execute(
            "UPDATE extraction_runs SET finished_at = ?, documents_processed = ? WHERE id = ?",
            (datetime.now(timezone.utc).isoformat(), len(docs_seen), run_id),
        )

        conn.commit()
        conn.close()

        return {
            "entities_stored": entities_stored,
            "relations_stored": relations_stored,
            "documents_processed": len(docs_seen),
            "message": f"Stored {entities_stored} entities and {relations_stored} relations.",
        }

    @mcp.tool()
    def get_resolution_candidates() -> list[dict]:
        """Find potential duplicate entities using embedding similarity clustering.

        Runs local fastembed embeddings on entity mentions, then clusters by cosine similarity.
        Returns candidate merge groups for you to verify before applying.

        Review each cluster and decide which entities should be merged (same real-world entity)
        vs. kept separate (different entities with similar names).
        """
        from embed import get_embedder, embed_new_mentions, serialize_vec

        conn = get_conn()
        config = get_config()

        # Ensure all mentions are embedded
        embedder = get_embedder(config)
        embed_new_mentions(conn, embedder)

        threshold = config.get("resolution", {}).get("similarity_threshold", 0.85)
        max_cluster_size = config.get("resolution", {}).get("max_cluster_size", 10)

        # Get all entities with their embeddings (via mentions)
        rows = conn.execute(
            """SELECT e.id, e.canonical_name, e.entity_type,
                      AVG(v.distance) as avg_distance
               FROM entities e
               JOIN entity_mentions em ON em.entity_id = e.id
               LEFT JOIN vec_entity_mentions v ON v.mention_id = em.id
               GROUP BY e.id
               ORDER BY e.entity_type, e.canonical_name"""
        ).fetchall()

        # Get entity embeddings (average of mention embeddings)
        entity_embeddings = {}
        for row in rows:
            eid = row["id"]
            mention_rows = conn.execute(
                """SELECT v.embedding FROM vec_entity_mentions v
                   JOIN entity_mentions em ON em.id = v.mention_id
                   WHERE em.entity_id = ?""",
                (eid,),
            ).fetchall()

            if mention_rows:
                # Average embeddings
                dim = len(mention_rows[0]["embedding"]) // 4  # 4 bytes per float
                vecs = []
                for mr in mention_rows:
                    vec = list(struct.unpack(f"{dim}f", mr["embedding"]))
                    vecs.append(vec)
                avg_vec = [sum(v[i] for v in vecs) / len(vecs) for i in range(dim)]
                entity_embeddings[eid] = {
                    "name": row["canonical_name"],
                    "type": row["entity_type"],
                    "vec": avg_vec,
                }

        # Cluster by type then similarity
        candidates = []
        by_type: dict[str, list[int]] = {}
        for eid, info in entity_embeddings.items():
            by_type.setdefault(info["type"], []).append(eid)

        for entity_type, eids in by_type.items():
            if len(eids) < 2:
                continue

            # Pairwise cosine similarity within type
            clusters: list[set[int]] = []
            clustered: set[int] = set()

            for i, eid_a in enumerate(eids):
                if eid_a in clustered:
                    continue
                cluster = {eid_a}
                vec_a = entity_embeddings[eid_a]["vec"]
                norm_a = sum(x * x for x in vec_a) ** 0.5

                if norm_a == 0:
                    continue

                for eid_b in eids[i + 1 :]:
                    if eid_b in clustered:
                        continue
                    if len(cluster) >= max_cluster_size:
                        break

                    vec_b = entity_embeddings[eid_b]["vec"]
                    norm_b = sum(x * x for x in vec_b) ** 0.5
                    if norm_b == 0:
                        continue

                    dot = sum(a * b for a, b in zip(vec_a, vec_b))
                    similarity = dot / (norm_a * norm_b)

                    if similarity >= threshold:
                        cluster.add(eid_b)
                        clustered.add(eid_b)

                if len(cluster) > 1:
                    clusters.append(cluster)
                    clustered.update(cluster)

            for cluster_idx, cluster in enumerate(clusters):
                entities_in_cluster = []
                for eid in cluster:
                    mention_count = conn.execute(
                        "SELECT COUNT(*) as cnt FROM entity_mentions WHERE entity_id = ?",
                        (eid,),
                    ).fetchone()["cnt"]
                    entities_in_cluster.append({
                        "name": entity_embeddings[eid]["name"],
                        "type": entity_embeddings[eid]["type"],
                        "mention_count": mention_count,
                    })

                # Sort by mention count descending (most mentioned = likely canonical)
                entities_in_cluster.sort(key=lambda x: x["mention_count"], reverse=True)

                candidates.append({
                    "cluster_id": f"{entity_type}_{cluster_idx}",
                    "entity_type": entity_type,
                    "entities": entities_in_cluster,
                    "suggested_survivor": entities_in_cluster[0]["name"],
                })

        conn.close()
        return candidates

    @mcp.tool()
    def apply_merges(merges: list[dict]) -> dict:
        """Apply confirmed entity merges after resolution.

        Input format:
        [
          {"survivor": "Brian Anderson", "duplicates": ["B. Anderson", "the CTO"]}
        ]

        The survivor entity absorbs all mentions and relations from duplicates.
        Duplicate entities are then deleted.
        """
        conn = get_conn()
        now = datetime.now(timezone.utc).isoformat()
        merges_applied = 0

        for merge in merges:
            survivor_name = merge["survivor"]
            duplicates = merge.get("duplicates", [])

            # Find survivor entity
            survivor_row = conn.execute(
                "SELECT id FROM entities WHERE canonical_name = ?", (survivor_name,)
            ).fetchone()
            if not survivor_row:
                continue
            survivor_id = survivor_row["id"]

            for dup_name in duplicates:
                dup_row = conn.execute(
                    "SELECT id FROM entities WHERE canonical_name = ?", (dup_name,)
                ).fetchone()
                if not dup_row:
                    continue
                dup_id = dup_row["id"]

                # Redirect mentions
                conn.execute(
                    "UPDATE entity_mentions SET entity_id = ? WHERE entity_id = ?",
                    (survivor_id, dup_id),
                )

                # Redirect relations (subject)
                conn.execute(
                    "UPDATE OR IGNORE relations SET subject_id = ? WHERE subject_id = ?",
                    (survivor_id, dup_id),
                )
                # Redirect relations (object)
                conn.execute(
                    "UPDATE OR IGNORE relations SET object_id = ? WHERE object_id = ?",
                    (survivor_id, dup_id),
                )

                # Delete orphaned relations (duplicates from UNIQUE constraint)
                conn.execute("DELETE FROM relations WHERE subject_id = ?", (dup_id,))
                conn.execute("DELETE FROM relations WHERE object_id = ?", (dup_id,))

                # Delete duplicate entity
                conn.execute("DELETE FROM entities WHERE id = ?", (dup_id,))
                merges_applied += 1

            # Update survivor timestamp
            conn.execute(
                "UPDATE entities SET updated_at = ? WHERE id = ?", (now, survivor_id)
            )

        # Delete orphaned vec embeddings
        conn.execute(
            "DELETE FROM vec_entity_mentions WHERE mention_id NOT IN (SELECT id FROM entity_mentions)"
        )

        conn.commit()

        entities_remaining = conn.execute("SELECT COUNT(*) as cnt FROM entities").fetchone()["cnt"]
        conn.close()

        return {
            "merges_applied": merges_applied,
            "entities_remaining": entities_remaining,
            "message": f"Applied {merges_applied} merges. {entities_remaining} entities remain.",
        }

    @mcp.tool()
    def get_induction_stats() -> dict:
        """Get entity type counts, relation predicate frequencies, and attribute summaries.

        Use this data to generate a YAML schema that describes the types and relationships
        in the knowledge graph. Then call store_schema() with the generated schema.
        """
        conn = get_conn()

        # Entity type counts
        type_rows = conn.execute(
            """SELECT entity_type, COUNT(*) as count
               FROM entities GROUP BY entity_type ORDER BY count DESC"""
        ).fetchall()

        # Relation predicate counts with subject/object types
        pred_rows = conn.execute(
            """SELECT r.predicate, COUNT(*) as count,
                      GROUP_CONCAT(DISTINCT s.entity_type) as subject_types,
                      GROUP_CONCAT(DISTINCT o.entity_type) as object_types
               FROM relations r
               JOIN entities s ON s.id = r.subject_id
               JOIN entities o ON o.id = r.object_id
               GROUP BY r.predicate ORDER BY count DESC"""
        ).fetchall()

        # Top attributes per entity type
        attr_summary = {}
        for type_row in type_rows:
            etype = type_row["entity_type"]
            attr_rows = conn.execute(
                "SELECT attributes FROM entities WHERE entity_type = ? LIMIT 50",
                (etype,),
            ).fetchall()
            all_keys: dict[str, int] = {}
            for ar in attr_rows:
                attrs = json.loads(ar["attributes"])
                for k in attrs:
                    all_keys[k] = all_keys.get(k, 0) + 1
            attr_summary[etype] = sorted(all_keys.items(), key=lambda x: -x[1])[:10]

        conn.close()

        return {
            "entity_types": [
                {"type": r["entity_type"], "count": r["count"]} for r in type_rows
            ],
            "relation_predicates": [
                {
                    "predicate": r["predicate"],
                    "count": r["count"],
                    "subject_types": r["subject_types"].split(",") if r["subject_types"] else [],
                    "object_types": r["object_types"].split(",") if r["object_types"] else [],
                }
                for r in pred_rows
            ],
            "attribute_summary": {
                etype: [{"key": k, "count": c} for k, c in attrs]
                for etype, attrs in attr_summary.items()
            },
            "total_entities": sum(r["count"] for r in type_rows),
            "total_relations": sum(r["count"] for r in pred_rows),
        }

    @mcp.tool()
    def store_schema(schema_yaml: str, notes: str | None = None) -> dict:
        """Store a generated YAML schema as a new schema version.

        The schema should define entity types, their attributes, and relationship types.
        Generate this from the stats returned by get_induction_stats().

        Example YAML format:
        ```yaml
        entity_types:
          Person:
            attributes: [name, role, organization]
          Organization:
            attributes: [name, industry, location]
        relation_types:
          works_at:
            subject: Person
            object: Organization
          founded:
            subject: Person
            object: Organization
        ```
        """
        import yaml

        conn = get_conn()
        now = datetime.now(timezone.utc).isoformat()

        # Validate YAML
        try:
            parsed = yaml.safe_load(schema_yaml)
        except yaml.YAMLError as e:
            conn.close()
            return {"error": f"Invalid YAML: {e}"}

        entity_type_count = len(parsed.get("entity_types", {}))
        relation_type_count = len(parsed.get("relation_types", {}))

        conn.execute(
            """INSERT INTO schema_versions
               (created_at, llm_model, schema_yaml, entity_type_count, relation_type_count, notes)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (now, "claude-desktop", schema_yaml, entity_type_count, relation_type_count, notes),
        )
        conn.commit()

        version_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        conn.close()

        return {
            "version_id": version_id,
            "entity_types_count": entity_type_count,
            "relation_types_count": relation_type_count,
            "message": f"Schema v{version_id} stored with {entity_type_count} entity types and {relation_type_count} relation types.",
        }
