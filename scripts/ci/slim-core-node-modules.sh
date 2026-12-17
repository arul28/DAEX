#!/usr/bin/env bash
# Strips giant prebuilt native agent CLI binary payloads from the CI core
# node_modules cache (`apps/desktop/node_modules` and `apps/ade-cli/node_modules`).
#
# Why: `apps/desktop` and `apps/ade-cli` both depend on the agent CLI packages
# (`@openai/codex`, `@anthropic-ai/claude-agent-sdk`, `@microsoft/copilot-sdk`,
# `@opencode/cli`). Together those duplicate native binaries add >3 GB
# uncompressed (~2 GB compressed) to `nm-core`, which:
#   1) made every CI job spend 55-70 s downloading and extracting node_modules;
#   2) pushed the repository past GitHub Actions' 10 GB cache limit, evicting
#      the iOS build folder and Swift packages and forcing 45-minute cold iOS
#      builds.
#
# None of the CI jobs that restore `nm-core` (typecheck, lint, build, unit
# tests, web client deploy) execute those native CLI binaries. Packaging jobs
# (`build-runtime-binaries`, `beta`, `release-core`) run their own `npm ci`
# and never read `nm-core`.
#
# Every package.json, JS module, and .d.ts file is left intact so module
# resolution, bundling, typechecking, and manifest checks work identically.
set -euo pipefail

shopt -s nullglob
removed=0
for app in apps/desktop apps/ade-cli; do
  nm="$app/node_modules"
  [ -d "$nm" ] || continue
  targets=(
    "$nm"/@openai/codex-*/vendor
    "$nm"/@anthropic-ai/claude-agent-sdk-*/claude
    "$nm"/@anthropic-ai/claude-agent-sdk-*/claude.exe
    "$nm"/@microsoft/copilot-sdk-*/prebuilds
    "$nm"/@microsoft/copilot-sdk-*/tgrep
    "$nm"/@opencode/cli-*/bin
    "$nm"/@opencode/cli/bin/opencode
    "$nm"/@opencode/cli/bin/opencode.exe
  )
  for target in "${targets[@]}"; do
    rm -rf "$target"
    removed=$((removed + 1))
  done
done
echo "[slim-core-node-modules] stripped $removed native agent CLI binary path(s)"
