/**
 * Query tools — expose the 7 kgmd query operations as MCP tools.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Database as DatabaseType } from "better-sqlite3";
import type { KgmdConfig } from "./config.js";
import {
  searchChunks,
  listEntities,
  getEntity,
  getNeighbors,
  findPath,
  listRelations,
  getCurrentSchema,
} from "./query.js";
import { getEmbedder } from "./embed.js";

type GetConn = (directory?: string) => DatabaseType;
type GetConfig = (directory?: string) => KgmdConfig;

export function registerQueryTools(
  server: McpServer,
  getConn: GetConn,
  getConfig: GetConfig
): void {
  server.tool(
    "search",
    "Semantic search over the markdown corpus. Returns matching text chunks with associated entities. Use this to find documents and entities related to a topic or question.",
    { query: z.string(), limit: z.number().default(10) },
    async ({ query, limit }) => {
      const conn = getConn();
      try {
        const config = getConfig();
        const embedder = getEmbedder(config);
        const queryVec = (await embedder.embed([query]))[0];
        const results = searchChunks(conn, queryVec, limit);

        const cleaned = results.map((r) => ({
          chunk_text: r.chunk_text,
          document_path: r.document_path,
          entities: r.entities,
        }));
        return { content: [{ type: "text" as const, text: JSON.stringify(cleaned, null, 2) }] };
      } finally {
        conn.close();
      }
    }
  );

  server.tool(
    "get_entity_tool",
    "Get full entity record including attributes, mentions, and relations. Returns all known information about an entity: where it was mentioned, what it's connected to, and its attributes.",
    { name: z.string(), type: z.string().optional() },
    async ({ name, type }) => {
      const conn = getConn();
      const result = getEntity(conn, name, type);
      conn.close();
      if (!result) {
        return { content: [{ type: "text" as const, text: `Entity '${name}' not found.` }] };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "list_entities_tool",
    "List entities in the knowledge graph, optionally filtered by type. Entity types include: Person, Organization, Project, Technology, Event, Concept, etc.",
    { type: z.string().optional(), limit: z.number().default(50) },
    async ({ type, limit }) => {
      const conn = getConn();
      const results = listEntities(conn, type, null, limit);
      conn.close();
      return { content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }] };
    }
  );

  server.tool(
    "get_neighbors_tool",
    "Get the subgraph around an entity up to a given depth. Returns nodes and edges within N hops of the named entity. Useful for understanding an entity's context and connections.",
    { name: z.string(), depth: z.number().default(1) },
    async ({ name, depth }) => {
      const conn = getConn();
      const result = getNeighbors(conn, name, depth);
      conn.close();
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "find_path_tool",
    "Find the shortest path between two entities in the knowledge graph. Returns the sequence of edges (relationships) connecting the two entities.",
    { from_name: z.string(), to_name: z.string(), max_depth: z.number().default(5) },
    async ({ from_name, to_name, max_depth }) => {
      const conn = getConn();
      const result = findPath(conn, from_name, to_name, max_depth);
      conn.close();
      if (result === null) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No path found between '${from_name}' and '${to_name}'.`,
            },
          ],
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "list_relations_tool",
    "List relations (edges) in the knowledge graph with optional filters. Filter by predicate type (e.g. 'works_at', 'founded'), subject entity, or object entity.",
    {
      predicate: z.string().optional(),
      subject: z.string().optional(),
      object: z.string().optional(),
      limit: z.number().default(50),
    },
    async ({ predicate, subject, object: obj, limit }) => {
      const conn = getConn();
      const results = listRelations(conn, predicate, subject, obj, limit);
      conn.close();
      return { content: [{ type: "text" as const, text: JSON.stringify(results, null, 2) }] };
    }
  );

  server.tool(
    "get_schema_tool",
    "Get the current induced schema describing entity types and relationship types. The schema summarizes what kinds of entities and relationships exist in the graph.",
    {},
    async () => {
      const conn = getConn();
      const result = getCurrentSchema(conn);
      conn.close();
      if (!result) {
        return {
          content: [{ type: "text" as const, text: "No schema has been induced yet." }],
        };
      }
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );
}
