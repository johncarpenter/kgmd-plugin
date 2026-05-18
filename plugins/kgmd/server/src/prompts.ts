/**
 * MCP prompt resources — user-facing guided workflows.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

export function registerPrompts(server: McpServer): void {
  server.prompt(
    "build_graph",
    "Build a knowledge graph from markdown files in this directory.",
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "I'd like to build a knowledge graph from the markdown files in this project.",
          },
        },
      ],
    })
  );

  server.prompt(
    "reindex",
    "Re-ingest documents and update the graph with new or changed files.",
    () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "I've added or changed some markdown files. Please update my knowledge graph with the new content.",
          },
        },
      ],
    })
  );

  server.prompt(
    "search",
    "Search the knowledge graph for a topic or question.",
    { query: z.string().default("") },
    ({ query }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: query
              ? `Search my knowledge graph for: ${query}`
              : "I'd like to search my knowledge graph.",
          },
        },
      ],
    })
  );

  server.prompt(
    "explore_entity",
    "Explore an entity and its connections in the graph.",
    { name: z.string().default("") },
    ({ name }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: name
              ? `Tell me everything about "${name}" in my knowledge graph — its attributes, mentions, and connections.`
              : "I'd like to explore an entity in my knowledge graph.",
          },
        },
      ],
    })
  );

  server.prompt(
    "list_entities",
    "List all entities in the knowledge graph by type.",
    { type: z.string().default("") },
    ({ type }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: type
              ? `List all ${type} entities in my knowledge graph.`
              : "List all entities in my knowledge graph, organized by type.",
          },
        },
      ],
    })
  );

  server.prompt(
    "find_connections",
    "Find how two entities are connected.",
    { from_entity: z.string().default(""), to_entity: z.string().default("") },
    ({ from_entity, to_entity }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text:
              from_entity && to_entity
                ? `How are "${from_entity}" and "${to_entity}" connected in my knowledge graph?`
                : "I'd like to find how two entities are connected in my knowledge graph.",
          },
        },
      ],
    })
  );
}
