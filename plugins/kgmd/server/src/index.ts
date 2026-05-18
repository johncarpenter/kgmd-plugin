/**
 * kgmd Desktop Extension — MCP server entry point.
 *
 * Exposes knowledge graph build and query tools for Claude Desktop / Cowork.
 * Claude acts as the LLM for extraction, resolution verification, and schema induction.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { getConnection } from "./db.js";
import { loadConfig, type KgmdConfig } from "./config.js";
import { registerQueryTools } from "./tools-query.js";
import { registerBuildTools } from "./tools-build.js";
import { registerPrompts } from "./prompts.js";
import type { Database as DatabaseType } from "better-sqlite3";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const envPath = (process.env.USER_CONFIG_DOCUMENTS_PATH ?? "").trim();
const corpusDir =
  envPath.startsWith("${") || !envPath ? process.cwd() : envPath;

function getCorpusDir(): string {
  return corpusDir;
}

function getConn(directory?: string): DatabaseType {
  const base = directory ?? corpusDir;
  const dbPath = join(base, ".kgmd", "graph.db");
  if (!existsSync(dbPath)) {
    throw new Error(
      `No kgmd database found at ${dbPath}. Call init_graph() first.`
    );
  }
  return getConnection(dbPath);
}

function getConfig(directory?: string): KgmdConfig {
  const base = directory ?? corpusDir;
  return loadConfig(base);
}

// ---------------------------------------------------------------------------
// MCP Server
// ---------------------------------------------------------------------------

const server = new McpServer(
  { name: "kgmd", version: "0.4.1" },
  {
    instructions: `Knowledge Graph for Markdown — build and query a knowledge graph from your documents.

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
\`\`\`json
{
  "chunk_id": <from get_chunks_for_extraction>,
  "entities": [{"name": "...", "type": "...", "attributes": {...}}],
  "relations": [{"subject": "...", "predicate": "...", "object": "...", "confidence": 0.9}]
}
\`\`\`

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
`,
  }
);

// Register tool and prompt modules
registerQueryTools(server, getConn, getConfig);
registerBuildTools(server, getConn, getConfig, getCorpusDir);
registerPrompts(server);

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("kgmd MCP server running on stdio");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
