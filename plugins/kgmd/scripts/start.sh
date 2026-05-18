#!/bin/bash
set -euo pipefail

# kgmd MCP server — bootstrap and launch.
# Installs deps + compiles TypeScript in-place on first run,
# then exec's the server. Subsequent launches skip straight to exec.

SERVER_DIR="$(cd "$(dirname "$0")/../server" && pwd)"
cd "$SERVER_DIR"

# Install deps if missing or outdated
if [ ! -d "node_modules" ] || ! cmp -s "package.json" ".pkg-installed" 2>/dev/null; then
  echo "[kgmd] Installing dependencies..." >&2
  npm ci >&2
  cp package.json .pkg-installed
fi

# Build if missing or source changed
SRC_HASH=$(find src -name '*.ts' -exec shasum {} + | sort | shasum | cut -d' ' -f1)
CACHED_SRC_HASH=""
[ -f ".src-hash" ] && CACHED_SRC_HASH=$(cat ".src-hash")

if [ ! -f "dist/index.js" ] || [ "$SRC_HASH" != "$CACHED_SRC_HASH" ]; then
  echo "[kgmd] Building server..." >&2
  npx tsc >&2
  echo "$SRC_HASH" > ".src-hash"
fi

exec node dist/index.js
