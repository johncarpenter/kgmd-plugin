# kgmd — Knowledge Graph for Markdown

Build and query knowledge graphs from your markdown files — no terminal, no API keys required.

Claude acts as the LLM directly: it reads your documents, extracts entities and relationships, resolves duplicates, and induces a typed schema. The MCP server handles storage, embeddings, clustering, and graph queries.

## Getting Started

### Cowork

In Cowork, open **Settings → Plugins → Add plugin** and either:

- **Paste this repo URL** — `https://github.com/johncarpenter/kgmd-plugin` — then select the kgmd plugin from the list, or
- **Upload a zip** — zip the `plugins/kgmd/` directory and drop it in.

### Claude Code

```bash
# Add the marketplace
claude plugin marketplace add johncarpenter/kgmd-plugin

# Install the plugin
claude plugin install kgmd@kgmd
```

### Desktop Extension only (.mcpb)

If you only need the MCP server without skills/commands (query-only against a pre-built graph):

1. Download `kgmd-desktop-0.2.0.mcpb` from releases
2. Open Claude Desktop → Settings → Extensions → Install from file

## Usage

Once installed, skills fire automatically when relevant, and slash commands are available:

| Command | Description |
|---------|-------------|
| `/build-graph` | Build a knowledge graph from your markdown files |
| `/reindex` | Update the graph with new or changed files |
| `/search <query>` | Semantic search across entities and documents |
| `/explore <entity>` | Deep dive on an entity and its connections |
| `/entities` | List all entities organized by type |
| `/connections <A> and <B>` | Trace how two entities are connected |

Or just ask naturally:
> "Build a knowledge graph from my documents"
> "Who is connected to Brian Anderson?"
> "Find the path between Project Alpha and Acme Corp"

## Repository Layout

```
.claude-plugin/
  marketplace.json              # Plugin marketplace manifest
plugins/
  kgmd/
    .claude-plugin/plugin.json  # Plugin metadata
    .mcp.json                   # MCP server configuration (local Python)
    commands/                   # Slash commands (/search, /explore, /entities, /connections)
    skills/                     # Guided workflows (build-graph, reindex, explore-graph)
    server/                     # MCP server implementation (bundled with plugin)
      main.py                   # Entry point + workflow instructions
      tools_query.py            # 7 query tools
      tools_build.py            # 8 build tools (Claude-driven extraction)
      db.py                     # SQLite + sqlite-vec
      schema.py                 # SQL DDL + Pydantic models
      query.py                  # Graph queries
      embed.py                  # fastembed embeddings (local)
      config.py                 # YAML config loading
      ingest.py                 # Markdown chunking
tests/                          # Test suite
```

## Available MCP Tools

| Tool | Phase | Description |
|------|-------|-------------|
| `search` | Query | Semantic search over chunks |
| `get_entity_tool` | Query | Full entity with mentions and relations |
| `list_entities_tool` | Query | Browse entities by type |
| `get_neighbors_tool` | Query | Subgraph around an entity |
| `find_path_tool` | Query | Shortest path between entities |
| `list_relations_tool` | Query | Browse relationships |
| `get_schema_tool` | Query | Induced type schema |
| `init_graph` | Build | Create .kgmd/ database |
| `ingest_documents` | Build | Chunk markdown files |
| `get_chunks_for_extraction` | Build | Get unprocessed chunks |
| `store_extractions` | Build | Store Claude's extractions |
| `get_resolution_candidates` | Build | Find duplicate entities |
| `apply_merges` | Build | Merge confirmed duplicates |
| `get_induction_stats` | Build | Entity/relation statistics |
| `store_schema` | Build | Store generated schema |

## Development

### Prerequisites

- Python 3.10+
- [uv](https://github.com/astral-sh/uv) (recommended) or pip

### Setup

```bash
git clone https://github.com/johncarpenter/kgmd-plugin.git
cd kgmd-plugin
pip install -e ".[dev]"
```

### Run tests

```bash
make test
```

### Build the .mcpb package

```bash
make pack
```

### Lint

```bash
ruff check plugins/kgmd/server/ tests/
ruff format plugins/kgmd/server/ tests/
```

## Contributing

1. Fork the repository
2. Create a feature branch: `git checkout -b feature/my-change`
3. Make your changes
4. Run tests: `make test`
5. Run linter: `ruff check plugins/kgmd/server/ tests/`
6. Commit with a clear message explaining *why*
7. Push and open a pull request

### Guidelines

- Keep the plugin dependency-free from litellm — Claude is the LLM
- All new tools need tests in `tests/`
- Vendored modules should stay close to upstream kgmd — minimize divergence
- Test against a real install in Cowork before releasing

## Architecture

The key insight: **Claude is already running** in Desktop/Cowork. Instead of calling an external LLM for extraction, the plugin inverts the flow:

```
Claude reads documents →
  Claude extracts entities + relations →
  MCP: store_extractions() →
  MCP: get_resolution_candidates() (local embeddings + clustering) →
  Claude verifies merge candidates →
  MCP: apply_merges() →
  Claude induces schema →
  MCP: store_schema()
```

This removes the need for API keys, litellm, and external LLM calls entirely.

## License

MIT
