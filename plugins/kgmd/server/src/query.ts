/**
 * Graph queries: entities, relations, neighbors, paths, semantic search.
 */

import type { Database as DatabaseType } from "better-sqlite3";
import graphology from "graphology";
import { toUndirected } from "graphology-operators";
import { bidirectional } from "graphology-shortest-path/unweighted.js";
import { serializeVec } from "./embed.js";
import yaml from "js-yaml";

// graphology is CJS with ESM default export — need type coercion for Node16 module resolution
const Graph = graphology as unknown as typeof graphology.default;
type GraphInstance = InstanceType<typeof Graph>;

export function searchChunks(
  db: DatabaseType,
  queryVec: number[],
  limit: number = 10
): Array<Record<string, unknown>> {
  const vecBytes = serializeVec(queryVec);
  const rows = db
    .prepare(
      `SELECT c.id, c.content, c.char_start, c.char_end,
              d.path, v.distance
       FROM vec_chunks v
       JOIN chunks c ON c.id = v.chunk_id
       JOIN documents d ON d.id = c.document_id
       WHERE v.embedding MATCH ?
       AND k = ?
       ORDER BY v.distance`
    )
    .all(vecBytes, limit) as Array<{
    id: number;
    content: string;
    char_start: number;
    char_end: number;
    path: string;
    distance: number;
  }>;

  const entityStmt = db.prepare(
    `SELECT DISTINCT e.canonical_name, e.entity_type
     FROM entity_mentions em
     JOIN entities e ON e.id = em.entity_id
     WHERE em.chunk_id = ?`
  );

  return rows.map((r) => {
    const entities = entityStmt.all(r.id) as Array<{
      canonical_name: string;
      entity_type: string;
    }>;
    return {
      chunk_id: r.id,
      chunk_text: r.content,
      char_start: r.char_start,
      char_end: r.char_end,
      document_path: r.path,
      distance: r.distance,
      entities: entities.map((e) => ({ name: e.canonical_name, type: e.entity_type })),
    };
  });
}

export function listEntities(
  db: DatabaseType,
  entityType?: string | null,
  search?: string | null,
  limit: number = 50
): Array<Record<string, unknown>> {
  let query = "SELECT id, canonical_name, entity_type, attributes FROM entities";
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (entityType) {
    conditions.push("entity_type = ?");
    params.push(entityType);
  }
  if (search) {
    conditions.push("canonical_name LIKE ?");
    params.push(`%${search}%`);
  }

  if (conditions.length > 0) {
    query += " WHERE " + conditions.join(" AND ");
  }
  query += " ORDER BY canonical_name LIMIT ?";
  params.push(limit);

  const rows = db.prepare(query).all(...params) as Array<{
    id: number;
    canonical_name: string;
    entity_type: string;
    attributes: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    name: r.canonical_name,
    type: r.entity_type,
    attributes: JSON.parse(r.attributes),
  }));
}

export function getEntity(
  db: DatabaseType,
  name: string,
  entityType?: string | null
): Record<string, unknown> | null {
  let query = "SELECT * FROM entities WHERE canonical_name = ?";
  const params: unknown[] = [name];
  if (entityType) {
    query += " AND entity_type = ?";
    params.push(entityType);
  }

  const row = db.prepare(query).get(...params) as
    | {
        id: number;
        canonical_name: string;
        entity_type: string;
        attributes: string;
      }
    | undefined;

  if (!row) return null;

  const eid = row.id;

  const mentions = db
    .prepare(
      `SELECT em.surface_form, em.confidence, c.content as chunk_text, d.path
       FROM entity_mentions em
       JOIN chunks c ON c.id = em.chunk_id
       JOIN documents d ON d.id = c.document_id
       WHERE em.entity_id = ?`
    )
    .all(eid) as Array<{
    surface_form: string;
    confidence: number | null;
    chunk_text: string;
    path: string;
  }>;

  const outgoing = db
    .prepare(
      `SELECT r.predicate, e.canonical_name as object_name, e.entity_type as object_type,
              r.confidence, r.attributes
       FROM relations r
       JOIN entities e ON e.id = r.object_id
       WHERE r.subject_id = ?`
    )
    .all(eid) as Array<{
    predicate: string;
    object_name: string;
    object_type: string;
    confidence: number | null;
    attributes: string;
  }>;

  const incoming = db
    .prepare(
      `SELECT r.predicate, e.canonical_name as subject_name, e.entity_type as subject_type,
              r.confidence, r.attributes
       FROM relations r
       JOIN entities e ON e.id = r.subject_id
       WHERE r.object_id = ?`
    )
    .all(eid) as Array<{
    predicate: string;
    subject_name: string;
    subject_type: string;
    confidence: number | null;
    attributes: string;
  }>;

  return {
    id: eid,
    name: row.canonical_name,
    type: row.entity_type,
    attributes: JSON.parse(row.attributes),
    mentions: mentions.map((m) => ({
      surface_form: m.surface_form,
      confidence: m.confidence,
      document: m.path,
      chunk_text: m.chunk_text.slice(0, 200),
    })),
    outgoing_relations: outgoing.map((r) => ({
      predicate: r.predicate,
      object: r.object_name,
      object_type: r.object_type,
      confidence: r.confidence,
      attributes: JSON.parse(r.attributes),
    })),
    incoming_relations: incoming.map((r) => ({
      predicate: r.predicate,
      subject: r.subject_name,
      subject_type: r.subject_type,
      confidence: r.confidence,
      attributes: JSON.parse(r.attributes),
    })),
  };
}

export function listRelations(
  db: DatabaseType,
  predicate?: string | null,
  subject?: string | null,
  objectName?: string | null,
  limit: number = 50
): Array<Record<string, unknown>> {
  let query = `SELECT r.id, r.predicate, r.confidence, r.attributes,
                      s.canonical_name as subject_name, s.entity_type as subject_type,
                      o.canonical_name as object_name, o.entity_type as object_type
               FROM relations r
               JOIN entities s ON s.id = r.subject_id
               JOIN entities o ON o.id = r.object_id`;
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (predicate) {
    conditions.push("r.predicate = ?");
    params.push(predicate);
  }
  if (subject) {
    conditions.push("s.canonical_name = ?");
    params.push(subject);
  }
  if (objectName) {
    conditions.push("o.canonical_name = ?");
    params.push(objectName);
  }

  if (conditions.length > 0) {
    query += " WHERE " + conditions.join(" AND ");
  }
  query += " LIMIT ?";
  params.push(limit);

  const rows = db.prepare(query).all(...params) as Array<{
    id: number;
    predicate: string;
    confidence: number | null;
    attributes: string;
    subject_name: string;
    subject_type: string;
    object_name: string;
    object_type: string;
  }>;

  return rows.map((r) => ({
    id: r.id,
    subject: r.subject_name,
    subject_type: r.subject_type,
    predicate: r.predicate,
    object: r.object_name,
    object_type: r.object_type,
    confidence: r.confidence,
    attributes: JSON.parse(r.attributes),
  }));
}

function buildGraph(db: DatabaseType): GraphInstance {
  const G = new Graph({ type: "directed" });

  const entities = db
    .prepare("SELECT id, canonical_name, entity_type, attributes FROM entities")
    .all() as Array<{
    id: number;
    canonical_name: string;
    entity_type: string;
    attributes: string;
  }>;

  for (const e of entities) {
    G.addNode(e.canonical_name, {
      entity_id: e.id,
      entity_type: e.entity_type,
      attributes: JSON.parse(e.attributes),
    });
  }

  const relations = db
    .prepare(
      `SELECT s.canonical_name as subject, r.predicate, o.canonical_name as object,
              r.confidence, r.attributes
       FROM relations r
       JOIN entities s ON s.id = r.subject_id
       JOIN entities o ON o.id = r.object_id`
    )
    .all() as Array<{
    subject: string;
    predicate: string;
    object: string;
    confidence: number | null;
    attributes: string;
  }>;

  for (const r of relations) {
    // graphology allows multiple edges between same nodes via auto-generated keys
    G.addEdge(r.subject, r.object, {
      predicate: r.predicate,
      confidence: r.confidence,
      attributes: JSON.parse(r.attributes),
    });
  }

  return G;
}

export function getNeighbors(
  db: DatabaseType,
  name: string,
  depth: number = 1,
  entityType?: string | null
): Record<string, unknown> {
  const G = buildGraph(db);
  if (!G.hasNode(name)) {
    return { nodes: [], edges: [] };
  }

  const visited = new Set<string>([name]);
  let frontier = new Set<string>([name]);

  for (let d = 0; d < depth; d++) {
    const nextFrontier = new Set<string>();
    for (const node of frontier) {
      // Get both successors and predecessors
      const neighbors = new Set([
        ...G.outNeighbors(node),
        ...G.inNeighbors(node),
      ]);
      for (const neighbor of neighbors) {
        if (!visited.has(neighbor)) {
          if (entityType && G.getNodeAttribute(neighbor, "entity_type") !== entityType) {
            continue;
          }
          nextFrontier.add(neighbor);
          visited.add(neighbor);
        }
      }
    }
    frontier = nextFrontier;
  }

  const nodes = [...visited].map((n) => ({
    name: n,
    type: G.getNodeAttribute(n, "entity_type"),
    attributes: G.getNodeAttribute(n, "attributes") ?? {},
  }));

  const edges: Array<Record<string, unknown>> = [];
  G.forEachEdge(
    (_edge: string, attrs: Record<string, unknown>, source: string, target: string) => {
      if (visited.has(source) && visited.has(target)) {
        edges.push({
          source,
          target,
          predicate: attrs.predicate,
          confidence: attrs.confidence,
        });
      }
    }
  );

  return { nodes, edges };
}

export function findPath(
  db: DatabaseType,
  fromName: string,
  toName: string,
  maxDepth: number = 5
): Array<Record<string, unknown>> | null {
  const G = buildGraph(db);
  if (!G.hasNode(fromName) || !G.hasNode(toName)) {
    return null;
  }

  // bidirectional shortest path on the graph treated as undirected
  const UG = toUndirected(G);
  const pathNodes = bidirectional(UG, fromName, toName);
  if (!pathNodes) return null;
  if (pathNodes.length - 1 > maxDepth) return null;

  const edges: Array<Record<string, unknown>> = [];
  for (let i = 0; i < pathNodes.length - 1; i++) {
    const u = pathNodes[i];
    const v = pathNodes[i + 1];
    const uvEdges = G.edges(u, v);
    const vuEdges = G.edges(v, u);
    if (uvEdges.length > 0) {
      const attrs = G.getEdgeAttributes(uvEdges[0]);
      edges.push({ source: u, target: v, predicate: attrs.predicate });
    } else if (vuEdges.length > 0) {
      const attrs = G.getEdgeAttributes(vuEdges[0]);
      edges.push({ source: v, target: u, predicate: attrs.predicate });
    }
  }
  return edges;
}

export function getCurrentSchema(db: DatabaseType): Record<string, unknown> | null {
  const row = db.prepare("SELECT * FROM current_schema").get() as
    | {
        id: number;
        created_at: string;
        llm_model: string;
        schema_yaml: string;
        entity_type_count: number;
        relation_type_count: number;
        notes: string | null;
      }
    | undefined;

  if (!row) return null;

  return {
    id: row.id,
    created_at: row.created_at,
    llm_model: row.llm_model,
    entity_type_count: row.entity_type_count,
    relation_type_count: row.relation_type_count,
    schema: yaml.load(row.schema_yaml),
    notes: row.notes,
  };
}
