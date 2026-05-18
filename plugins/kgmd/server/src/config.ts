/**
 * Configuration loading and defaults.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import yaml from "js-yaml";

export interface KgmdConfig {
  corpus: { include: string[] | null };
  embedding: { backend: string; model: string };
  chunking: { max_chars: number; overlap_chars: number; split_on: string };
  resolution: { similarity_threshold: number; max_cluster_size: number };
  [key: string]: unknown;
}

const DEFAULT_CONFIG: KgmdConfig = {
  corpus: {
    include: null,
  },
  embedding: {
    backend: "transformers.js",
    model: "BAAI/bge-small-en-v1.5",
  },
  chunking: {
    max_chars: 4000,
    overlap_chars: 200,
    split_on: "paragraph",
  },
  resolution: {
    similarity_threshold: 0.85,
    max_cluster_size: 10,
  },
};

export function globalConfigDir(): string {
  return join(homedir(), ".config", "kgmd");
}

export function globalConfigPath(): string {
  return join(globalConfigDir(), "config.yaml");
}

export function loadConfig(corpusDir: string): KgmdConfig {
  let cfg = deepCopyDict(DEFAULT_CONFIG) as KgmdConfig;

  // Global config
  const gpath = globalConfigPath();
  if (existsSync(gpath)) {
    const glb = yaml.load(readFileSync(gpath, "utf-8")) as Record<string, unknown> | null;
    if (glb) deepMerge(cfg, glb);
  }

  // Corpus config
  const cpath = join(corpusDir, ".kgmd", "config.yaml");
  if (existsSync(cpath)) {
    const corp = yaml.load(readFileSync(cpath, "utf-8")) as Record<string, unknown> | null;
    if (corp) deepMerge(cfg, corp);
  }

  return cfg;
}

export function writeDefaultConfig(path: string): void {
  writeFileSync(path, yaml.dump(DEFAULT_CONFIG, { flowLevel: -1, sortKeys: false }), "utf-8");
}

function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(override)) {
    if (
      k in base &&
      typeof base[k] === "object" &&
      base[k] !== null &&
      !Array.isArray(base[k]) &&
      typeof v === "object" &&
      v !== null &&
      !Array.isArray(v)
    ) {
      deepMerge(base[k] as Record<string, unknown>, v as Record<string, unknown>);
    } else {
      base[k] = v;
    }
  }
}

function deepCopyDict(d: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(d)) {
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      out[k] = deepCopyDict(v as Record<string, unknown>);
    } else if (Array.isArray(v)) {
      out[k] = [...v];
    } else {
      out[k] = v;
    }
  }
  return out;
}
