# kgmd Cowork Plugin — Spec

Separate distribution of kgmd as a Claude Desktop Extension (.mcpb) for Cowork and Claude Desktop users who don't have CLI capabilities.

## Constraints

- **Must run locally.** No hosted service, no remote data, no user uploads.
- **Must not require a terminal.** One-click install via .mcpb, interaction through conversation.
- **Must not break the CLI.** This is a separate distribution, not a fork. Shares core code where possible.
- **Simplest viable version first.** Prove .mcpb packaging works before adding features.

## Architecture

### Current CLI Architecture

```
User runs `kgmd build` →
  ingest (chunk markdown) →
  extract (litellm calls external LLM) →
  embed (fastembed, local) →
  resolve (cosine clustering + LLM verification) →
  induce (LLM generates schema) →
  store (SQLite + sqlite-vec)

User runs `kgmd mcp` →
  FastMCP stdio server exposes 7 query tools
```

**Dependencies requiring native binaries:** sqlite-vec (C extension), fastembed (ONNX runtime)
**Dependencies requiring API keys:** litellm (extraction + resolution verification + induction)

### Plugin Architecture — Inverted Extraction

The key change: **Claude is the LLM.** The plugin doesn't call external LLMs. Claude (already running in Cowork/Desktop) does the extraction, resolution verification, and schema induction. The MCP server handles storage, embedding, clustering, and graph queries.

```
Claude reads documents (Cowork file access) →
  Claude extracts entities + relations (inline, no API key) →
  MCP tool: store_extractions(entities, relations) →
  MCP tool: resolve_entities() (local fastembed + clustering) →
  Claude verifies merge candidates (returned by MCP tool) →
  MCP tool: apply_merges(confirmed_merges) →
  Claude induces schema (from entity/relation stats returned by MCP tool) →
  MCP tool: store_schema(schema_yaml)

Query phase (same as CLI):
  search, get_entity, list_entities, get_neighbors, find_path, list_relations, get_schema
```

**What this removes:** litellm dependency, user-managed API keys, external LLM calls
**What this keeps:** fastembed (local embeddings), sqlite-vec (vector storage), all query tools
**What this adds:** storage tools for Claude-driven extraction, a skill to orchestrate the flow

## Phased Implementation

### Phase 1: Package existing MCP server as .mcpb

**Goal:** Prove the packaging works. Ship query-only tools against a pre-built graph.

This means: user builds the graph via CLI (`kgmd build`), then the .mcpb exposes the query tools in Cowork/Desktop. Not useful as a standalone product yet, but validates that sqlite-vec and fastembed load correctly inside the Desktop Extension runtime.

**Packaging approach — UV runtime (primary):**

The .mcpb manifest supports `"type": "uv"` which declares dependencies in pyproject.toml and lets the host install them via UV. This handles platform-specific binary wheels (sqlite-vec, fastembed/onnxruntime) without us bundling them manually.

```
kgmd-desktop.mcpb (ZIP):
├── manifest.json
├── pyproject.toml          # kgmd deps (subset — no click, no rich, no litellm)
└── server/
    └── main.py             # Entry point: runs FastMCP stdio server
```

**manifest.json:**

```json
{
  "manifest_version": "0.3",
  "name": "kgmd",
  "display_name": "Knowledge Graph for Markdown",
  "description": "Build and query a knowledge graph from your markdown files. Extract people, projects, companies, and the relationships between them.",
  "version": "0.1.0",
  "author": {
    "name": "John Carpenter",
    "url": "https://github.com/johncarpenter/kgmd"
  },
  "server": {
    "type": "uv",
    "entry_point": "server/main.py"
  },
  "tools_generated": true,
  "user_config": [
    {
      "name": "graph_path",
      "type": "directory",
      "description": "Folder containing your markdown files (must have a .kgmd/ subdirectory with a built graph)"
    }
  ],
  "compatibility": {
    "clients": ["claude_desktop"],
    "platforms": ["darwin", "win32", "linux"]
  }
}
```

**server/main.py:**

Thin wrapper that:
1. Reads `graph_path` from user config (environment variable set by host)
2. Sets working directory or passes path to kgmd's query functions
3. Runs the FastMCP stdio server with the 7 existing query tools

```python
import os
import sys
from pathlib import Path

# graph_path comes from user_config via environment variable
graph_dir = Path(os.environ.get("USER_CONFIG_GRAPH_PATH", "."))
os.chdir(graph_dir)

from kgmd.mcp_server import mcp
mcp.run(transport="stdio")
```

**pyproject.toml (plugin-specific, minimal):**

```toml
[project]
name = "kgmd-desktop"
version = "0.1.0"
requires-python = ">=3.10"
dependencies = [
    "kgmd>=0.1.0",
]
```

Or, if we want to avoid pulling the full kgmd package (which includes litellm, click, rich):

```toml
dependencies = [
    "mcp>=1.0",
    "sqlite-vec>=0.1.6",
    "fastembed>=0.4",
    "networkx>=3.2",
    "pydantic>=2.6",
    "pyyaml>=6.0",
    "platformdirs>=4.0",
]
```

And vendor the specific kgmd modules needed (mcp_server.py, query.py, db.py, schema.py, config.py, embed.py).

**Fallback — Binary packaging (if UV runtime doesn't work):**

Use PyInstaller to compile the MCP server + all deps into a single executable per platform.

```bash
pyinstaller --onefile --name kgmd-mcp server/main.py
```

Manifest changes to `"type": "binary"`, entry_point becomes the compiled binary. Larger bundle (~100-200MB) but zero runtime deps.

**Phase 1 deliverables:**
- [ ] `kgmd-desktop/` directory alongside existing kgmd project
- [ ] manifest.json with UV runtime config
- [ ] server/main.py entry point
- [ ] pyproject.toml with minimal deps
- [ ] Makefile target: `make mcpb` → produces .mcpb ZIP
- [ ] Test: install in Claude Desktop, query a pre-built graph
- [ ] If UV fails: fall back to binary packaging via PyInstaller

**Phase 1 validates:**
- sqlite-vec loads in Desktop Extension runtime
- fastembed initializes and loads model cache
- MCP stdio transport works through Desktop Extension subprocess
- User config (directory picker) passes graph path correctly

---

### Phase 2: Claude-driven extraction (write tools)

**Goal:** Users can build a graph from scratch through conversation. No CLI, no API keys.

**New MCP tools to add:**

#### `init_graph(directory: str) -> dict`
Create `.kgmd/` directory with empty SQLite database in the specified folder.
Returns: `{status, graph_path, message}`

#### `ingest_documents(directory: str, pattern: str = "**/*.md") -> dict`
Scan directory for markdown files, chunk them, store chunks in SQLite.
No LLM calls — pure file I/O + text splitting.
Returns: `{documents_found, chunks_created, documents_skipped}`

#### `store_extractions(extractions: list[dict]) -> dict`
Accept entities and relations extracted by Claude and store them.
Input format matches kgmd's ExtractionResult schema:
```json
{
  "extractions": [
    {
      "chunk_id": 42,
      "entities": [
        {"name": "Brian Anderson", "type": "Person", "attributes": {}}
      ],
      "relations": [
        {"subject": "Brian Anderson", "predicate": "works_at", "object": "Acme Corp", "confidence": 0.9}
      ]
    }
  ]
}
```
Returns: `{entities_stored, relations_stored}`

#### `get_chunks_for_extraction(batch_size: int = 10, offset: int = 0) -> list[dict]`
Return unprocessed chunks for Claude to extract from.
Returns chunk text + chunk_id + document path. Claude reads these, extracts entities/relations, and calls `store_extractions`.

#### `get_resolution_candidates() -> list[dict]`
Run local fastembed + cosine clustering. Return candidate merge groups for Claude to verify.
Returns: `[{cluster_id, entities: [{name, type, mention_count}], similarity_score}]`

#### `apply_merges(merges: list[dict]) -> dict`
Apply Claude-confirmed entity merges.
Input: `[{survivor: "Brian Anderson", duplicates: ["B. Anderson", "the CTO"]}]`
Returns: `{merges_applied, entities_remaining}`

#### `get_induction_stats() -> dict`
Return entity type counts, relation predicate frequencies, attribute summaries.
Claude uses this to generate the schema.
Returns: `{entity_types: [{type, count}], relation_predicates: [{predicate, count, subject_types, object_types}]}`

#### `store_schema(schema_yaml: str) -> dict`
Store Claude-generated schema as a new schema version.
Returns: `{version_id, entity_types_count, relation_types_count}`

**Extraction prompt template:**

The skill (Phase 3) will include the extraction prompt, but the MCP server should also ship a resource or prompt that Claude can reference:

```
Given the following text chunk, extract all entities and their relationships.

For each entity, provide:
- name: the canonical name
- type: one of [Person, Organization, Project, Technology, Event, Concept] or a new type if none fit
- attributes: any notable attributes (role, location, date, etc.)

For each relationship, provide:
- subject: entity name
- predicate: relationship type (e.g., works_at, founded, uses, depends_on, presented_at)
- object: entity name
- confidence: 0.0-1.0

Return as JSON matching this schema: {entities: [...], relations: [...]}
```

**Phase 2 deliverables:**
- [ ] 7 new MCP tools (init, ingest, store_extractions, get_chunks, get_resolution_candidates, apply_merges, get_induction_stats, store_schema)
- [ ] Extraction prompt template as MCP prompt resource
- [ ] Updated manifest.json with new tools
- [ ] Test: build a graph from scratch via MCP tool calls (scripted, not through Cowork yet)
- [ ] Verify: graph built via plugin matches graph built via CLI on same corpus

---

### Phase 3: Skills for guided workflows

**Goal:** Non-technical user says "build a knowledge graph from my documents" and it just works.

**Plugin structure with skills:**

```
kgmd-desktop.mcpb (ZIP):
├── manifest.json
├── pyproject.toml
├── server/
│   └── main.py
└── skills/
    ├── build-graph/
    │   └── SKILL.md
    ├── explore-graph/
    │   └── SKILL.md
    └── email-crm/
        └── SKILL.md
```

Wait — .mcpb is a Desktop Extension, not a Claude Code plugin. Skills live in the plugin format (.claude-plugin/), not .mcpb.

**Two distribution artifacts:**

1. **kgmd.mcpb** — Desktop Extension for Claude Desktop / Cowork. Contains the MCP server only. Users interact through conversation; Claude knows how to use the tools from their descriptions.

2. **kgmd-plugin/** — Claude Code plugin (optional, for CLI users who also want skills). Contains `.claude-plugin/plugin.json` + `.mcp.json` (pointing to kgmd MCP server) + `skills/`.

For Cowork users, the MCP tool descriptions and the `instructions` field in the FastMCP server should be detailed enough that Claude knows the build workflow without a formal skill. The server instructions become:

```python
mcp = FastMCP(
    "kgmd",
    instructions="""Knowledge graph builder for markdown files.

BUILD WORKFLOW (when user wants to create a graph):
1. Call init_graph() with the user's document directory
2. Call ingest_documents() to chunk all markdown files
3. Call get_chunks_for_extraction() in batches
4. For each batch: read the chunk text, extract entities and relations, call store_extractions()
5. Call get_resolution_candidates() to find potential duplicates
6. Review each candidate cluster, confirm or reject merges
7. Call apply_merges() with confirmed merges
8. Call get_induction_stats() to see entity/relation distribution
9. Generate a YAML schema from the stats, call store_schema()

QUERY WORKFLOW (when user wants to explore):
Use search, get_entity, list_entities, get_neighbors, find_path, list_relations, get_schema.
""",
)
```

**Phase 3 deliverables:**
- [ ] Enhanced MCP server instructions with build + query workflows
- [ ] Claude Code plugin package (separate from .mcpb) with skills for guided workflows
- [ ] `build-graph` skill: orchestrates the full extract → resolve → induce pipeline
- [ ] `explore-graph` skill: guided exploration ("who is connected to X?", "map my network")
- [ ] `email-crm` skill: specific workflow for building a contact graph from email markdown

---

## Project Structure

```
kgmd/                           # Existing CLI project (unchanged)
├── kgmd/                       # Core Python package
│   ├── mcp_server.py           # Existing 7 query tools
│   ├── query.py, db.py, ...    # Core modules
│   └── ...
├── pyproject.toml
└── ...

kgmd-desktop/                   # New — Desktop Extension project
├── Makefile                    # build targets: pack, test-local, clean
├── manifest.json               # .mcpb manifest
├── pyproject.toml              # Minimal deps for UV runtime
├── server/
│   ├── main.py                 # Entry point — FastMCP server
│   ├── tools_query.py          # Query tools (extracted from kgmd.mcp_server)
│   ├── tools_build.py          # Build tools (new — Phase 2)
│   ├── db.py                   # Vendored from kgmd
│   ├── schema.py               # Vendored from kgmd
│   ├── query.py                # Vendored from kgmd
│   ├── embed.py                # Vendored from kgmd
│   ├── config.py               # Vendored from kgmd
│   └── ingest.py               # Vendored from kgmd (chunking only)
├── tests/
│   ├── test_packaging.py       # Verify .mcpb structure
│   ├── test_tools_query.py     # Query tools against fixture DB
│   └── test_tools_build.py     # Build tools end-to-end
└── README.md
```

**Code sharing strategy:** Vendor specific modules from kgmd rather than depending on the kgmd package. This avoids pulling in litellm, click, rich as transitive deps. The vendored modules are: db.py, schema.py, query.py, embed.py, config.py, ingest.py (chunking subset). Total ~800 lines.

If kgmd's core modules change, a Makefile target `make sync` copies the latest versions into kgmd-desktop/server/.

---

## Packaging

### Build .mcpb

```makefile
# kgmd-desktop/Makefile

MCPB_NAME = kgmd-desktop
VERSION = $(shell python -c "import tomllib; print(tomllib.load(open('pyproject.toml','rb'))['project']['version'])")

.PHONY: pack clean test-local

pack:
	@echo "Building $(MCPB_NAME)-$(VERSION).mcpb"
	cd .. && zip -r kgmd-desktop/$(MCPB_NAME)-$(VERSION).mcpb \
		kgmd-desktop/manifest.json \
		kgmd-desktop/pyproject.toml \
		kgmd-desktop/server/ \
		-x "*.pyc" "*__pycache__*" "*.egg-info*"

test-local:
	claude --plugin-dir .

clean:
	rm -f *.mcpb
```

Or use the official `mcpb` CLI:

```bash
npm install -g @anthropic-ai/mcpb
cd kgmd-desktop
mcpb pack
```

### Binary fallback

If UV runtime doesn't work (experimental status), fall back to PyInstaller:

```bash
pip install pyinstaller
cd kgmd-desktop
pyinstaller --onefile --name kgmd-mcp server/main.py \
    --hidden-import=sqlite_vec \
    --hidden-import=fastembed \
    --add-data="$(python -c 'import sqlite_vec; print(sqlite_vec.__path__[0])'):sqlite_vec"
```

Update manifest.json: `"server": {"type": "binary", "entry_point": "server/kgmd-mcp"}`

Build per platform (macOS arm64, macOS x86_64, Windows x64, Linux x64).

---

## User Configuration

### Phase 1 (query only)

```json
"user_config": [
  {
    "name": "graph_path",
    "type": "directory",
    "description": "Folder containing your markdown files with a .kgmd/ directory"
  }
]
```

### Phase 2+ (build + query)

```json
"user_config": [
  {
    "name": "documents_path",
    "type": "directory",
    "description": "Folder containing your markdown files"
  }
]
```

No API key config needed — Claude does the extraction.

---

## Open Questions

- [ ] **UV runtime availability in Cowork:** Is the UV runtime type actually supported in the current Cowork release, or only Claude Desktop? Need to test.
- [ ] **fastembed model download:** On first use, fastembed downloads ~100MB ONNX model to cache. Does this work inside the Desktop Extension sandbox? Does the user see progress? Need to test.
- [ ] **sqlite-vec extension loading:** `conn.enable_load_extension(True)` may be blocked in sandboxed Python. If so, need sqlite-vec compiled into the Python SQLite build itself, which complicates packaging significantly.
- [ ] **Working directory:** Desktop Extensions run as subprocesses. Is cwd the extension directory or the user's home? Need to verify and adjust path resolution.
- [ ] **Conversation token budget:** Claude-driven extraction means each chunk goes through the conversation. A 200-file corpus with ~1000 chunks at ~500 tokens each = ~500K tokens for extraction alone. Is this feasible within Cowork's session limits?
- [ ] **Incremental builds:** The CLI tracks file hashes for incremental builds. The plugin should too — user adds new documents, says "update my graph," and only new files get processed.
- [ ] **Should kgmd-desktop be a separate repo?** Or a subdirectory of kgmd? Separate repo is cleaner for distribution; subdirectory is easier for code sharing.

---

## Success Criteria

### Phase 1
- User installs .mcpb in Claude Desktop with one click
- User selects a directory containing a pre-built .kgmd/ graph
- User asks "who is connected to Brian Anderson?" and gets a correct traversal answer
- sqlite-vec and fastembed load without errors

### Phase 2
- User points at a directory of markdown files with no existing graph
- Through conversation, Claude builds the full graph (extract → resolve → induce)
- Resulting graph is comparable quality to CLI-built graph on same corpus
- No API keys or terminal interaction required

### Phase 3
- User says "build a CRM from my email notes" and gets a contact graph
- User says "map my project network" and gets entity relationships across documents
- Non-technical user can complete the full flow without understanding what a knowledge graph is
