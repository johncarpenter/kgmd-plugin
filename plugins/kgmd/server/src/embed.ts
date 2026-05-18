/**
 * Embedding backend: @huggingface/transformers for local CPU-based embeddings.
 */

import type { Database as DatabaseType } from "better-sqlite3";
import type { KgmdConfig } from "./config.js";
import { checkEmbeddingModel } from "./db.js";

export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
  getDimension(): number;
  modelId(): string;
}

export class TransformersEmbedder implements Embedder {
  private _pipeline: any = null;
  private _modelName: string;
  private _dim: number = 0;

  constructor(modelName: string = "BAAI/bge-small-en-v1.5") {
    this._modelName = modelName;
  }

  private async _getPipeline(): Promise<any> {
    if (!this._pipeline) {
      const { pipeline } = await import("@huggingface/transformers");
      this._pipeline = await pipeline("feature-extraction", this._modelName, {
        dtype: "fp32",
      });
      // Probe dimension
      const probe = await this._pipeline(["test"], { pooling: "mean", normalize: true });
      const probeVec = probe.tolist()[0] as number[];
      this._dim = probeVec.length;
    }
    return this._pipeline;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const pipe = await this._getPipeline();
    const results: number[][] = [];
    const batchSize = 64;
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      const output = await pipe(batch, { pooling: "mean", normalize: true });
      const vecs = output.tolist() as number[][];
      results.push(...vecs);
    }
    return results;
  }

  getDimension(): number {
    return this._dim;
  }

  modelId(): string {
    return this._modelName;
  }
}

export function getEmbedder(config: KgmdConfig): Embedder {
  const embCfg = config.embedding ?? {};
  const model = embCfg.model ?? "BAAI/bge-small-en-v1.5";
  return new TransformersEmbedder(model);
}

export async function embedNewChunks(db: DatabaseType, embedder: Embedder): Promise<number> {
  checkEmbeddingModel(db, embedder.modelId());
  const rows = db
    .prepare(
      `SELECT c.id, c.content FROM chunks c
       WHERE c.id NOT IN (SELECT chunk_id FROM vec_chunks)`
    )
    .all() as { id: number; content: string }[];

  if (rows.length === 0) return 0;

  const ids = rows.map((r) => r.id);
  const texts = rows.map((r) => r.content);

  const batchSize = 64;
  const insert = db.prepare("INSERT INTO vec_chunks (chunk_id, embedding) VALUES (?, ?)");
  for (let i = 0; i < texts.length; i += batchSize) {
    const batchTexts = texts.slice(i, i + batchSize);
    const batchIds = ids.slice(i, i + batchSize);
    const embeddings = await embedder.embed(batchTexts);
    for (let j = 0; j < batchIds.length; j++) {
      insert.run(BigInt(batchIds[j]), serializeVec(embeddings[j]));
    }
  }

  return ids.length;
}

export async function embedNewMentions(db: DatabaseType, embedder: Embedder): Promise<number> {
  checkEmbeddingModel(db, embedder.modelId());
  const rows = db
    .prepare(
      `SELECT em.id, em.surface_form FROM entity_mentions em
       WHERE em.id NOT IN (SELECT mention_id FROM vec_entity_mentions)`
    )
    .all() as { id: number; surface_form: string }[];

  if (rows.length === 0) return 0;

  const ids = rows.map((r) => r.id);
  const texts = rows.map((r) => r.surface_form);

  const batchSize = 64;
  const insert = db.prepare(
    "INSERT INTO vec_entity_mentions (mention_id, embedding) VALUES (?, ?)"
  );
  for (let i = 0; i < texts.length; i += batchSize) {
    const batchTexts = texts.slice(i, i + batchSize);
    const batchIds = ids.slice(i, i + batchSize);
    const embeddings = await embedder.embed(batchTexts);
    for (let j = 0; j < batchIds.length; j++) {
      insert.run(BigInt(batchIds[j]), serializeVec(embeddings[j]));
    }
  }

  return ids.length;
}

export function serializeVec(vec: number[]): Float32Array {
  return new Float32Array(vec);
}

export function deserializeVec(buf: Buffer, dim: number): number[] {
  const floats = new Float32Array(buf.buffer, buf.byteOffset, dim);
  return Array.from(floats);
}
