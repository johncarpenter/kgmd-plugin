"""kgmd Desktop Extension — MCP server entry point.

Exposes knowledge graph build and query tools for Claude Desktop / Cowork.
Claude acts as the LLM for extraction, resolution verification, and schema induction.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

# When run directly as a script (not as a package), add the server directory
# to sys.path so sibling modules can be imported without relative imports.
_server_dir = Path(__file__).parent
if str(_server_dir) not in sys.path:
    sys.path.insert(0, str(_server_dir))

from mcp.server.fastmcp import FastMCP

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# documents_path comes from user_config via environment variable.
# Falls back to cwd (the Cowork project directory) if not set or unresolved.
_env_path = os.environ.get("USER_CONFIG_DOCUMENTS_PATH", "").strip()
# Detect unresolved template literals (host didn't substitute)
if _env_path.startswith("${") or not _env_path:
    _corpus_dir = Path.cwd()
else:
    _corpus_dir = Path(_env_path)


def _get_corpus_dir() -> Path:
    return _corpus_dir


def _get_conn(directory: Path | None = None):
    """Get a database connection from .kgmd/graph.db.

    Uses the provided directory, or falls back to the configured _corpus_dir.
    """
    from db import get_connection

    base = directory if directory else _corpus_dir
    db_path = base / ".kgmd" / "graph.db"
    if not db_path.exists():
        raise FileNotFoundError(
            f"No kgmd database found at {db_path}. Call init_graph() first."
        )
    return get_connection(db_path)


def _get_config(directory: Path | None = None) -> dict:
    """Load config from the corpus directory."""
    from config import load_config

    base = directory if directory else _corpus_dir
    return load_config(base)


# ---------------------------------------------------------------------------
# MCP Server
# ---------------------------------------------------------------------------

mcp = FastMCP(
    "kgmd",
    instructions="""Knowledge Graph for Markdown — build and query a knowledge graph from your documents.

No API keys needed. You (Claude) perform the extraction directly.

## BUILD WORKFLOW

When the user wants to create a knowledge graph from their documents:

1. **Initialize**: Call init_graph() to create the .kgmd/ database
2. **Ingest**: Call ingest_documents() to find and chunk all markdown files
3. **Extract** (iterative):
   a. Call get_chunks_for_extraction(batch_size=10) to get unprocessed chunks
   b. For each chunk, read the text and extract entities and relations
   c. Call store_extractions() with the results
   d. Repeat until get_chunks_for_extraction() returns empty
4. **Resolve duplicates**:
   a. Call get_resolution_candidates() to find similar entities
   b. Review each cluster — decide which are the same real-world entity
   c. Call apply_merges() with confirmed merges
5. **Induce schema**:
   a. Call get_induction_stats() to see entity/relation distribution
   b. Generate a YAML schema describing the types and relationships
   c. Call store_schema() with the YAML

### Extraction Guidelines

When extracting from chunks, identify:
- **Entities**: People, organizations, projects, technologies, events, concepts
- **Relations**: How entities connect (works_at, founded, uses, depends_on, presented_at, etc.)
- **Attributes**: Notable properties (role, location, date, industry, etc.)

Return each extraction as:
```json
{
  "chunk_id": <from get_chunks_for_extraction>,
  "entities": [{"name": "...", "type": "...", "attributes": {...}}],
  "relations": [{"subject": "...", "predicate": "...", "object": "...", "confidence": 0.9}]
}
```

Use canonical names (e.g., "Brian Anderson" not "Brian" or "Mr. Anderson").
Assign confidence 0.7-1.0 based on how explicit the relationship is in the text.

## QUERY WORKFLOW

When the user wants to explore an existing knowledge graph:

- **search**: Semantic search for relevant chunks and entities
- **get_entity_tool**: Full details on a specific entity
- **list_entities_tool**: Browse entities by type
- **get_neighbors_tool**: See what's connected to an entity
- **find_path_tool**: How are two entities connected?
- **list_relations_tool**: Browse relationships
- **get_schema_tool**: What types of entities and relations exist?

## TIPS

- Start with search() or list_entities_tool() to orient yourself
- Use get_neighbors_tool(depth=2) for broader context
- The graph is built from markdown files — entity names match what's in the documents
""",
)

# Register tool and prompt modules
from tools_query import register_query_tools
from tools_build import register_build_tools
from prompts import register_prompts

register_query_tools(mcp, _get_conn, _get_config)
register_build_tools(mcp, _get_conn, _get_config, _get_corpus_dir)
register_prompts(mcp)

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

if __name__ == "__main__":
    mcp.run(transport="stdio")
