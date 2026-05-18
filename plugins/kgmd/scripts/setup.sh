#!/bin/bash
set -euo pipefail

# kgmd MCP server — SessionStart bootstrap
# Installs npm deps and compiles TypeScript into ${CLAUDE_PLUGIN_DATA}
# so the MCP server is ready before Cowork tries to spawn it.

PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
DATA_DIR="${CLAUDE_PLUGIN_DATA:?CLAUDE_PLUGIN_DATA must be set}"
SERVER_SRC="$PLUGIN_ROOT/server"

mkdir -p "$DATA_DIR"

# --- Dependency install (hash-gated) ---
PKG_HASH=$(shasum "$SERVER_SRC/package.json" | cut -d' ' -f1)
CACHED_HASH=""
[ -f "$DATA_DIR/.pkg-hash" ] && CACHED_HASH=$(cat "$DATA_DIR/.pkg-hash")

if [ "$PKG_HASH" != "$CACHED_HASH" ]; then
  echo "[kgmd] Installing dependencies..." >&2
  cp "$SERVER_SRC/package.json" "$DATA_DIR/"
  cp "$SERVER_SRC/package-lock.json" "$DATA_DIR/" 2>/dev/null || true
  cp "$SERVER_SRC/tsconfig.json" "$DATA_DIR/"
  (cd "$DATA_DIR" && npm ci --ignore-scripts=false 2>&1) >&2
  echo "$PKG_HASH" > "$DATA_DIR/.pkg-hash"
  # Force rebuild after dep change
  rm -f "$DATA_DIR/.src-hash"
fi

# --- TypeScript build (hash-gated) ---
SRC_HASH=$(find "$SERVER_SRC/src" -name '*.ts' -exec shasum {} + | sort | shasum | cut -d' ' -f1)
CACHED_SRC_HASH=""
[ -f "$DATA_DIR/.src-hash" ] && CACHED_SRC_HASH=$(cat "$DATA_DIR/.src-hash")

if [ "$SRC_HASH" != "$CACHED_SRC_HASH" ]; then
  echo "[kgmd] Building server..." >&2
  rm -rf "$DATA_DIR/src"
  cp -r "$SERVER_SRC/src" "$DATA_DIR/src"
  cp "$SERVER_SRC/tsconfig.json" "$DATA_DIR/"
  (cd "$DATA_DIR" && npx tsc 2>&1) >&2
  echo "$SRC_HASH" > "$DATA_DIR/.src-hash"
fi

echo "[kgmd] Server ready at $DATA_DIR/dist/index.js" >&2
