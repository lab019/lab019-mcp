#!/usr/bin/env bash
# Builds lab019-mcp.mcpb (Claude Desktop extension): dist + production dependencies + manifest.json.
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp -R dist manifest.json package.json package-lock.json LICENSE README.md "$stage"/
(cd "$stage" && npm ci --omit=dev --ignore-scripts --silent)
# The keychain binary is an optional dependency per platform and npm only installs the one of this machine. The .mcpb is
# one file for macOS, Windows and Linux (the session saved by `login` is read from the keychain of whoever runs it), so
# the binaries of the platforms Claude Desktop runs on (macOS and Windows, x64 and arm64), same version as
# `@napi-rs/keyring` declares, are added (~5 MB each); anywhere else (Linux) the session falls back to the file.
(cd "$stage" && node -e 'const o=require("./node_modules/@napi-rs/keyring/package.json").optionalDependencies||{}; console.log(Object.entries(o).filter(([n])=>/-(darwin-(arm64|x64)|win32-(x64|arm64)-msvc)$/.test(n)).map(([n,v])=>n+"@"+v).join("\n"))' \
  | xargs npm install --omit=dev --no-save --no-package-lock --ignore-scripts --force --silent)
for platform in darwin-arm64 darwin-x64 win32-x64-msvc win32-arm64-msvc; do
  test -d "$stage/node_modules/@napi-rs/keyring-$platform" || { echo "the keychain binary for $platform is missing from the .mcpb" >&2; exit 1; }
done
test ! -e "$stage/node_modules/vitest" -a ! -e "$stage/node_modules/typescript" || { echo "dev dependencies leaked into the .mcpb" >&2; exit 1; }
npx --yes @anthropic-ai/mcpb@2.1.2 validate "$stage/manifest.json"
npx --yes @anthropic-ai/mcpb@2.1.2 pack "$stage" "${1:-lab019-mcp.mcpb}"
