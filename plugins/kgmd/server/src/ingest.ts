/**
 * Markdown reading, chunking, and hashing.
 */

import { createHash } from "node:crypto";
import { readFileSync, statSync, readdirSync } from "node:fs";
import { join, relative, extname } from "node:path";
import type { Database as DatabaseType } from "better-sqlite3";
import type { KgmdConfig } from "./config.js";

export interface Chunk {
  content: string;
  charStart: number;
  charEnd: number;
  chunkIndex: number;
  tokenCount: number;
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

export function chunkMarkdown(
  text: string,
  maxChars: number = 4000,
  overlapChars: number = 200,
  splitOn: string = "paragraph"
): Chunk[] {
  if (!text.trim()) return [];

  if (splitOn === "fixed") {
    return chunkFixed(text, maxChars, overlapChars);
  } else if (splitOn === "heading") {
    return chunkByPattern(text, maxChars, /(?=^#{1,6}\s)/m);
  } else {
    return chunkByPattern(text, maxChars, /\n\s*\n/);
  }
}

const PARAGRAPH_PATTERN = /\n\s*\n/;

function chunkByPattern(text: string, maxChars: number, pattern: RegExp): Chunk[] {
  const segments = text.split(pattern);
  const offsets: Array<[number, number]> = [];
  let pos = 0;
  for (const seg of segments) {
    const start = text.indexOf(seg, pos);
    offsets.push([start, start + seg.length]);
    pos = start + seg.length;
  }

  const chunks: Chunk[] = [];
  let currentSegs: number[] = [];
  let currentLen = 0;

  for (let i = 0; i < segments.length; i++) {
    const segLen = segments[i].length;
    if (currentLen + segLen > maxChars && currentSegs.length > 0) {
      const cStart = offsets[currentSegs[0]][0];
      const cEnd = offsets[currentSegs[currentSegs.length - 1]][1];
      const content = text.slice(cStart, cEnd);
      chunks.push({
        content,
        charStart: cStart,
        charEnd: cEnd,
        chunkIndex: chunks.length,
        tokenCount: Math.floor(content.length / 4),
      });
      currentSegs = [];
      currentLen = 0;
    }

    currentSegs.push(i);
    currentLen += segLen;
  }

  if (currentSegs.length > 0) {
    const cStart = offsets[currentSegs[0]][0];
    const cEnd = offsets[currentSegs[currentSegs.length - 1]][1];
    const content = text.slice(cStart, cEnd);
    chunks.push({
      content,
      charStart: cStart,
      charEnd: cEnd,
      chunkIndex: chunks.length,
      tokenCount: Math.floor(content.length / 4),
    });
  }

  return chunks;
}

function chunkFixed(text: string, maxChars: number, overlapChars: number): Chunk[] {
  const chunks: Chunk[] = [];
  let start = 0;
  while (start < text.length) {
    const end = Math.min(start + maxChars, text.length);
    const content = text.slice(start, end);
    chunks.push({
      content,
      charStart: start,
      charEnd: end,
      chunkIndex: chunks.length,
      tokenCount: Math.floor(content.length / 4),
    });
    if (end >= text.length) break;
    start = end - overlapChars;
  }
  return chunks;
}

export function findMarkdownFiles(root: string, include?: string[] | null): string[] {
  if (include && include.length > 0) {
    const files: Set<string> = new Set();
    for (const pattern of include) {
      const sub = join(root, pattern);
      try {
        const stat = statSync(sub);
        if (stat.isDirectory()) {
          for (const f of walkDir(sub)) {
            if (extname(f) === ".md") files.add(f);
          }
        } else if (stat.isFile() && extname(sub) === ".md") {
          files.add(sub);
        }
      } catch {
        // Path doesn't exist, skip
      }
    }
    return [...files].sort();
  }
  return walkDir(root)
    .filter((f) => extname(f) === ".md")
    .sort();
}

function walkDir(dir: string): string[] {
  const results: string[] = [];
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkDir(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function isDotpath(filepath: string, root: string): boolean {
  const rel = relative(root, filepath);
  return rel.split("/").some((part) => part.startsWith("."));
}

export function ingestDocuments(
  db: DatabaseType,
  corpusDir: string,
  config: KgmdConfig
): { new: number; updated: number; skipped: number; chunks_created: number } {
  const include = config.corpus?.include ?? null;
  let mdFiles = findMarkdownFiles(corpusDir, include);
  mdFiles = mdFiles.filter((f) => !isDotpath(f, corpusDir));

  const chunking = config.chunking ?? {};
  const maxChars = chunking.max_chars ?? 4000;
  const overlapChars = chunking.overlap_chars ?? 200;
  const splitOn = chunking.split_on ?? "paragraph";

  const stats = { new: 0, updated: 0, skipped: 0, chunks_created: 0 };
  const now = new Date().toISOString();

  const selectDoc = db.prepare("SELECT id, content_hash FROM documents WHERE path = ?");
  const updateDoc = db.prepare(
    "UPDATE documents SET content_hash=?, size_bytes=?, mtime=?, ingested_at=?, last_extracted_hash=NULL WHERE id=?"
  );
  const deleteChunks = db.prepare("DELETE FROM chunks WHERE document_id = ?");
  const insertDoc = db.prepare(
    "INSERT INTO documents (path, content_hash, size_bytes, mtime, ingested_at) VALUES (?, ?, ?, ?, ?)"
  );
  const insertChunk = db.prepare(
    "INSERT INTO chunks (document_id, chunk_index, content, char_start, char_end, token_count) VALUES (?, ?, ?, ?, ?, ?)"
  );

  for (const fpath of mdFiles) {
    const relPath = relative(corpusDir, fpath);
    const content = readFileSync(fpath, "utf-8");
    const contentHash = hashContent(content);
    const mtime = statSync(fpath).mtimeMs / 1000;
    const sizeBytes = Buffer.byteLength(content, "utf-8");

    const row = selectDoc.get(relPath) as { id: number; content_hash: string } | undefined;

    if (row && row.content_hash === contentHash) {
      stats.skipped++;
      continue;
    }

    let docId: number;
    if (row) {
      docId = row.id;
      updateDoc.run(contentHash, sizeBytes, mtime, now, docId);
      deleteChunks.run(docId);
      stats.updated++;
    } else {
      const result = insertDoc.run(relPath, contentHash, sizeBytes, mtime, now);
      docId = Number(result.lastInsertRowid);
      stats.new++;
    }

    const chunks = chunkMarkdown(content, maxChars, overlapChars, splitOn);
    for (const chunk of chunks) {
      insertChunk.run(docId, chunk.chunkIndex, chunk.content, chunk.charStart, chunk.charEnd, chunk.tokenCount);
      stats.chunks_created++;
    }
  }

  return stats;
}
