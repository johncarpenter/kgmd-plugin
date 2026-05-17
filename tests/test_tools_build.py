"""Test build tools end-to-end."""

import json

import pytest


@pytest.fixture
def corpus_dir(tmp_path):
    """Create a temporary corpus with sample markdown files."""
    # Create markdown files
    (tmp_path / "people.md").write_text(
        "# People\n\n"
        "Brian Anderson is the CTO of Acme Corp. He founded the company in 2015.\n\n"
        "Sarah Chen works at Acme Corp as the lead engineer.\n\n"
        "Brian and Sarah collaborate on Project Alpha.\n"
    )
    (tmp_path / "projects.md").write_text(
        "# Projects\n\n"
        "Project Alpha is a machine learning platform built with Python and TensorFlow.\n\n"
        "It depends on the DataPipeline service maintained by Sarah Chen.\n"
    )
    return tmp_path


def test_init_graph(corpus_dir):
    from db import init_db

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)
    conn.close()

    assert db_path.exists()
    assert db_path.stat().st_size > 0


def test_init_graph_creates_schema(corpus_dir):
    from db import init_db, get_connection

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    init_db(db_path)

    conn = get_connection(db_path)
    # Check tables exist
    tables = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table'"
    ).fetchall()
    table_names = [t["name"] for t in tables]
    conn.close()

    assert "documents" in table_names
    assert "chunks" in table_names
    assert "entities" in table_names
    assert "relations" in table_names
    assert "entity_mentions" in table_names
    assert "kv" in table_names


def test_ingest_documents(corpus_dir):
    from db import init_db
    from config import load_config
    from ingest import ingest_documents

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)
    config = load_config(corpus_dir)

    stats = ingest_documents(conn, corpus_dir, config)
    conn.close()

    assert stats["new"] == 2
    assert stats["skipped"] == 0
    assert stats["chunks_created"] > 0


def test_ingest_incremental(corpus_dir):
    """Second ingest should skip unchanged files."""
    from db import init_db
    from config import load_config
    from ingest import ingest_documents

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)
    config = load_config(corpus_dir)

    # First ingest
    ingest_documents(conn, corpus_dir, config)
    # Second ingest (no changes)
    stats = ingest_documents(conn, corpus_dir, config)
    conn.close()

    assert stats["new"] == 0
    assert stats["skipped"] == 2


def test_store_extractions(corpus_dir):
    """Test storing Claude-generated extractions."""
    from db import init_db, get_connection
    from config import load_config
    from ingest import ingest_documents

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)
    config = load_config(corpus_dir)
    ingest_documents(conn, corpus_dir, config)

    # Get a chunk ID
    chunk = conn.execute("SELECT id FROM chunks LIMIT 1").fetchone()
    chunk_id = chunk["id"]

    # Simulate Claude extraction
    from datetime import datetime, timezone

    now = datetime.now(timezone.utc).isoformat()

    # Create extraction run
    cur = conn.execute(
        "INSERT INTO extraction_runs (started_at, model, status) VALUES (?, ?, ?)",
        (now, "claude-desktop", "completed"),
    )
    run_id = cur.lastrowid

    # Insert entities
    conn.execute(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ("Brian Anderson", "Person", json.dumps({"role": "CTO"}), now, now),
    )
    conn.execute(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ("Acme Corp", "Organization", json.dumps({}), now, now),
    )

    # Insert mentions
    conn.execute(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)",
        (1, "Brian Anderson", chunk_id, run_id, 0.95),
    )

    # Insert relation
    conn.execute(
        """INSERT INTO relations (subject_id, predicate, object_id, evidence_chunk_id, extraction_run_id, confidence, attributes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (1, "works_at", 2, chunk_id, run_id, 0.9, "{}", now),
    )
    conn.commit()

    # Verify
    entities = conn.execute("SELECT COUNT(*) as cnt FROM entities").fetchone()
    relations = conn.execute("SELECT COUNT(*) as cnt FROM relations").fetchone()
    conn.close()

    assert entities["cnt"] == 2
    assert relations["cnt"] == 1


def test_get_chunks_for_extraction(corpus_dir):
    """Test retrieving unprocessed chunks."""
    from db import init_db
    from config import load_config
    from ingest import ingest_documents

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)
    config = load_config(corpus_dir)
    ingest_documents(conn, corpus_dir, config)

    # All chunks should be unprocessed
    rows = conn.execute(
        """SELECT c.id, c.content, d.path
           FROM chunks c
           JOIN documents d ON d.id = c.document_id
           WHERE d.last_extracted_hash IS NULL"""
    ).fetchall()
    conn.close()

    assert len(rows) > 0
    for r in rows:
        assert r["content"]
        assert r["path"]


def test_apply_merges(corpus_dir):
    """Test entity merging."""
    from db import init_db
    from datetime import datetime, timezone

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)

    now = datetime.now(timezone.utc).isoformat()

    # Create extraction run
    conn.execute(
        "INSERT INTO extraction_runs (started_at, model, status) VALUES (?, ?, ?)",
        (now, "test", "completed"),
    )

    # Create document and chunk for mentions
    conn.execute(
        "INSERT INTO documents (path, content_hash, size_bytes, mtime, ingested_at) VALUES (?, ?, ?, ?, ?)",
        ("test.md", "hash1", 100, 1000.0, now),
    )
    conn.execute(
        "INSERT INTO chunks (document_id, chunk_index, content, char_start, char_end) VALUES (?, ?, ?, ?, ?)",
        (1, 0, "test content", 0, 12),
    )

    # Create duplicate entities
    conn.execute(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ("Brian Anderson", "Person", "{}", now, now),
    )
    conn.execute(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ("B. Anderson", "Person", "{}", now, now),
    )

    # Add mentions for both
    conn.execute(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)",
        (1, "Brian Anderson", 1, 1, 0.95),
    )
    conn.execute(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)",
        (2, "B. Anderson", 1, 1, 0.90),
    )
    conn.commit()

    # Merge B. Anderson into Brian Anderson
    survivor_id = 1
    dup_id = 2

    # Redirect mentions
    conn.execute(
        "UPDATE entity_mentions SET entity_id = ? WHERE entity_id = ?",
        (survivor_id, dup_id),
    )
    # Delete duplicate
    conn.execute("DELETE FROM entities WHERE id = ?", (dup_id,))
    conn.commit()

    # Verify
    entities = conn.execute("SELECT COUNT(*) as cnt FROM entities").fetchone()
    mentions = conn.execute(
        "SELECT COUNT(*) as cnt FROM entity_mentions WHERE entity_id = ?", (survivor_id,)
    ).fetchone()
    conn.close()

    assert entities["cnt"] == 1
    assert mentions["cnt"] == 2


def test_store_schema(corpus_dir):
    """Test schema storage."""
    from db import init_db
    from query import get_current_schema
    from datetime import datetime, timezone

    kgmd_dir = corpus_dir / ".kgmd"
    kgmd_dir.mkdir()
    db_path = kgmd_dir / "graph.db"
    conn = init_db(db_path)

    now = datetime.now(timezone.utc).isoformat()
    schema_yaml = """entity_types:
  Person:
    attributes: [name, role, organization]
  Organization:
    attributes: [name, industry]
relation_types:
  works_at:
    subject: Person
    object: Organization
"""

    conn.execute(
        """INSERT INTO schema_versions
           (created_at, llm_model, schema_yaml, entity_type_count, relation_type_count)
           VALUES (?, ?, ?, ?, ?)""",
        (now, "claude-desktop", schema_yaml, 2, 1),
    )
    conn.commit()

    result = get_current_schema(conn)
    conn.close()

    assert result is not None
    assert result["entity_type_count"] == 2
    assert result["relation_type_count"] == 1
    assert "Person" in result["schema"]["entity_types"]
