"""Query tools — Phase 1: expose the 7 existing kgmd query operations."""

from __future__ import annotations

from query import (
    find_path,
    get_current_schema,
    get_entity,
    get_neighbors,
    list_entities,
    list_relations,
    search_chunks,
)


def register_query_tools(mcp, get_conn, get_config):
    """Register all query tools on the given FastMCP instance."""

    @mcp.tool()
    def search(query: str, limit: int = 10) -> list[dict]:
        """Semantic search over the markdown corpus. Returns matching text chunks with associated entities.

        Use this to find documents and entities related to a topic or question.
        """
        from embed import get_embedder

        conn = get_conn()
        config = get_config()
        embedder = get_embedder(config)
        query_vec = embedder.embed([query])[0]
        results = search_chunks(conn, query_vec, limit)
        conn.close()

        return [
            {
                "chunk_text": r["chunk_text"],
                "document_path": r["document_path"],
                "entities": r["entities"],
            }
            for r in results
        ]

    @mcp.tool()
    def get_entity_tool(name: str, type: str | None = None) -> dict | str:
        """Get full entity record including attributes, mentions, and relations.

        Returns all known information about an entity: where it was mentioned,
        what it's connected to, and its attributes.
        """
        conn = get_conn()
        result = get_entity(conn, name, type)
        conn.close()
        if not result:
            return f"Entity '{name}' not found."
        return result

    @mcp.tool()
    def list_entities_tool(type: str | None = None, limit: int = 50) -> list[dict]:
        """List entities in the knowledge graph, optionally filtered by type.

        Entity types include: Person, Organization, Project, Technology, Event, Concept, etc.
        """
        conn = get_conn()
        results = list_entities(conn, entity_type=type, limit=limit)
        conn.close()
        return results

    @mcp.tool()
    def get_neighbors_tool(name: str, depth: int = 1) -> dict:
        """Get the subgraph around an entity up to a given depth.

        Returns nodes and edges within N hops of the named entity.
        Useful for understanding an entity's context and connections.
        """
        conn = get_conn()
        result = get_neighbors(conn, name, depth)
        conn.close()
        return result

    @mcp.tool()
    def find_path_tool(from_name: str, to_name: str, max_depth: int = 5) -> list[dict] | str:
        """Find the shortest path between two entities in the knowledge graph.

        Returns the sequence of edges (relationships) connecting the two entities.
        """
        conn = get_conn()
        result = find_path(conn, from_name, to_name, max_depth)
        conn.close()
        if result is None:
            return f"No path found between '{from_name}' and '{to_name}'."
        return result

    @mcp.tool()
    def list_relations_tool(
        predicate: str | None = None,
        subject: str | None = None,
        object: str | None = None,
        limit: int = 50,
    ) -> list[dict]:
        """List relations (edges) in the knowledge graph with optional filters.

        Filter by predicate type (e.g. 'works_at', 'founded'), subject entity, or object entity.
        """
        conn = get_conn()
        results = list_relations(
            conn, predicate=predicate, subject=subject, object_name=object, limit=limit
        )
        conn.close()
        return results

    @mcp.tool()
    def get_schema_tool() -> dict | str:
        """Get the current induced schema describing entity types and relationship types.

        The schema summarizes what kinds of entities and relationships exist in the graph.
        """
        conn = get_conn()
        result = get_current_schema(conn)
        conn.close()
        if not result:
            return "No schema has been induced yet."
        return result
