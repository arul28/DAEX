#!/usr/bin/env bash
# Replaces giant prebuilt native agent CLI binary payloads in the CI core
# node_modules cache (`apps/desktop/node_modules` and `apps/ade-cli/node_modules`)
# with 18-byte executable stubs at the exact same file paths.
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
# Why in-place stubs instead of `rm -rf`: unit tests call `resolve*Binary()` /
# `isExecutablePath()` (or spawn a mocked/failing CLI) and assert that the
# bundled executable path exists and is executable. Keeping 18-byte `#!/bin/sh`
# stubs preserves directory layout, file existence, and `+x` bits while still
# eliminating 99.999% (~3.26 GB) of the binary payload.
#
# Packaging jobs (`build-runtime-binaries`, `beta`, `release-core`) run their
# own `npm ci` and never read `nm-core`.
set -euo pipefail

shopt -s nullglob
stubbed=0
for app in apps/desktop apps/ade-cli; do
  nm="$app/node_modules"
  [ -d "$nm" ] || continue
  roots=(
    "$nm"/@openai/codex-*
    "$nm"/@anthropic-ai/claude-agent-sdk-*
    "$nm"/@microsoft/copilot-sdk-*
    "$nm"/@opencode/cli-*
    "$nm"/@opencode/cli
  )
  for root in "${roots[@]}"; do
    [ -d "$root" ] || continue
    while IFS= read -r -d '' bin_file; do
      # A new file renamed over the old one, never a write into it: the binary
      # can be a hard link, and a write would reach every other name it has.
      stub="$bin_file.slim-stub"
      printf '#!/bin/sh\nexit 1\n' > "$stub"
      if [ -x "$bin_file" ]; then chmod +x "$stub"; fi
      # On Windows a virus scanner can hold the file for a moment.
      for attempt in 1 2 3 4 5; do
        mv -f "$stub" "$bin_file" && break
        [ "$attempt" -lt 5 ] || exit 1
        sleep "$attempt"
      done
      stubbed=$((stubbed + 1))
    done < <(find "$root" -type f -size +5M -print0)
  done
done
echo "[slim-core-node-modules] replaced $stubbed native agent CLI binary file(s) with tiny stubs"
