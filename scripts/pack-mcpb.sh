#!/usr/bin/env bash
# Gera lab019-mcp.mcpb (extensão do Claude Desktop): dist + dependências de produção + manifest.json.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -R dist manifest.json package.json package-lock.json LICENSE README.md "$stage"/
(cd "$stage" && npm ci --omit=dev --ignore-scripts --silent)
npx --yes @anthropic-ai/mcpb@2.1.2 validate "$stage/manifest.json"
npx --yes @anthropic-ai/mcpb@2.1.2 pack "$stage" "${1:-lab019-mcp.mcpb}"
