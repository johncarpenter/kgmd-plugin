"""MCP prompt resources — user-facing guided workflows."""

from __future__ import annotations


def register_prompts(mcp):
    """Register all prompt resources on the given FastMCP instance."""

    @mcp.prompt()
    def build_graph() -> str:
        """Build a knowledge graph from markdown files in this directory."""
        return "I'd like to build a knowledge graph from the markdown files in this project."

    @mcp.prompt()
    def reindex() -> str:
        """Re-ingest documents and update the graph with new or changed files."""
        return "I've added or changed some markdown files. Please update my knowledge graph with the new content."

    @mcp.prompt()
    def search(query: str = "") -> str:
        """Search the knowledge graph for a topic or question."""
        if query:
            return f"Search my knowledge graph for: {query}"
        return "I'd like to search my knowledge graph."

    @mcp.prompt()
    def explore_entity(name: str = "") -> str:
        """Explore an entity and its connections in the graph."""
        if name:
            return f"Tell me everything about \"{name}\" in my knowledge graph — its attributes, mentions, and connections."
        return "I'd like to explore an entity in my knowledge graph."

    @mcp.prompt()
    def list_entities(type: str = "") -> str:
        """List all entities in the knowledge graph by type."""
        if type:
            return f"List all {type} entities in my knowledge graph."
        return "List all entities in my knowledge graph, organized by type."

    @mcp.prompt()
    def find_connections(from_entity: str = "", to_entity: str = "") -> str:
        """Find how two entities are connected."""
        if from_entity and to_entity:
            return f"How are \"{from_entity}\" and \"{to_entity}\" connected in my knowledge graph?"
        return "I'd like to find how two entities are connected in my knowledge graph."
