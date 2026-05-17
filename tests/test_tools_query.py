"""Test query tools against a fixture database."""

import json
import struct

import pytest


@pytest.fixture
def fixture_db(tmp_path):
    """Create a test database with sample data."""
    from db import init_db

    db_path = tmp_path / ".kgmd" / "graph.db"
    db_path.parent.mkdir(parents=True)
    conn = init_db(db_path)

    # Insert test documents
    conn.execute(
        "INSERT INTO documents (path, content_hash, size_bytes, mtime, ingested_at) VALUES (?, ?, ?, ?, ?)",
        ("test.md", "abc123", 100, 1000.0, "2024-01-01T00:00:00"),
    )

    # Insert chunks
    conn.execute(
        "INSERT INTO chunks (document_id, chunk_index, content, char_start, char_end, token_count) VALUES (?, ?, ?, ?, ?, ?)",
        (1, 0, "Brian Anderson is the CTO of Acme Corp.", 0, 40, 10),
    )

    # Insert extraction run
    conn.execute(
        "INSERT INTO extraction_runs (started_at, model, status) VALUES (?, ?, ?)",
        ("2024-01-01T00:00:00", "test", "completed"),
    )

    # Insert entities
    conn.execute(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ("Brian Anderson", "Person", json.dumps({"role": "CTO"}), "2024-01-01", "2024-01-01"),
    )
    conn.execute(
        "INSERT INTO entities (canonical_name, entity_type, attributes, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        ("Acme Corp", "Organization", json.dumps({"industry": "Tech"}), "2024-01-01", "2024-01-01"),
    )

    # Insert mentions
    conn.execute(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)",
        (1, "Brian Anderson", 1, 1, 0.95),
    )
    conn.execute(
        "INSERT INTO entity_mentions (entity_id, surface_form, chunk_id, extraction_run_id, confidence) VALUES (?, ?, ?, ?, ?)",
        (2, "Acme Corp", 1, 1, 0.90),
    )

    # Insert relations
    conn.execute(
        """INSERT INTO relations (subject_id, predicate, object_id, evidence_chunk_id, extraction_run_id, confidence, attributes, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (1, "works_at", 2, 1, 1, 0.9, "{}", "2024-01-01"),
    )

    # Insert chunk embeddings (dummy 384-dim vectors)
    dim = 384
    dummy_vec = [0.1] * dim
    vec_bytes = struct.pack(f"{dim}f", *dummy_vec)
    conn.execute(
        "INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)",
        (1, vec_bytes),
    )

    conn.commit()
    return tmp_path


def test_list_entities(fixture_db):
    from db import get_connection
    from query import list_entities

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    results = list_entities(conn)
    conn.close()

    assert len(results) == 2
    names = [r["name"] for r in results]
    assert "Brian Anderson" in names
    assert "Acme Corp" in names


def test_get_entity(fixture_db):
    from db import get_connection
    from query import get_entity

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    result = get_entity(conn, "Brian Anderson")
    conn.close()

    assert result is not None
    assert result["name"] == "Brian Anderson"
    assert result["type"] == "Person"
    assert result["attributes"]["role"] == "CTO"
    assert len(result["outgoing_relations"]) == 1
    assert result["outgoing_relations"][0]["predicate"] == "works_at"
    assert result["outgoing_relations"][0]["object"] == "Acme Corp"


def test_get_entity_not_found(fixture_db):
    from db import get_connection
    from query import get_entity

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    result = get_entity(conn, "Nonexistent Person")
    conn.close()
    assert result is None


def test_list_relations(fixture_db):
    from db import get_connection
    from query import list_relations

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    results = list_relations(conn)
    conn.close()

    assert len(results) == 1
    assert results[0]["subject"] == "Brian Anderson"
    assert results[0]["predicate"] == "works_at"
    assert results[0]["object"] == "Acme Corp"


def test_list_relations_filtered(fixture_db):
    from db import get_connection
    from query import list_relations

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    results = list_relations(conn, predicate="founded")
    conn.close()
    assert len(results) == 0


def test_get_neighbors(fixture_db):
    from db import get_connection
    from query import get_neighbors

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    result = get_neighbors(conn, "Brian Anderson", depth=1)
    conn.close()

    assert len(result["nodes"]) == 2
    assert len(result["edges"]) == 1


def test_find_path(fixture_db):
    from db import get_connection
    from query import find_path

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    result = find_path(conn, "Brian Anderson", "Acme Corp")
    conn.close()

    assert result is not None
    assert len(result) == 1
    assert result[0]["predicate"] == "works_at"


def test_find_path_not_found(fixture_db):
    from db import get_connection
    from query import find_path

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    result = find_path(conn, "Brian Anderson", "Nonexistent")
    conn.close()
    assert result is None


def test_get_current_schema_empty(fixture_db):
    from db import get_connection
    from query import get_current_schema

    conn = get_connection(fixture_db / ".kgmd" / "graph.db")
    result = get_current_schema(conn)
    conn.close()
    assert result is None
