Find how two entities are connected in the knowledge graph.

The entities to connect: $ARGUMENTS

Use the kgmd MCP tools to:

1. Call find_path_tool() with the two entity names
2. For each entity along the path, call get_entity_tool() for context
3. Call get_neighbors_tool() on both to find alternative connections

Present: the shortest path with relationship types, any alternative connections, and context from document mentions.
