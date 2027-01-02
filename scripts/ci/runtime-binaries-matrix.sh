#!/usr/bin/env bash
# Single source of truth for the standalone ADE runtime binary matrix and the
# packaging-change gate shared by ci.yml and runtime-binaries-label.yml.
#
# Usage:
#   scripts/ci/runtime-binaries-matrix.sh              (ci.yml gate: writes matrix)
#   scripts/ci/runtime-binaries-matrix.sh --label-run  (runtime-binaries-label.yml:
#                                                       writes run=true|false and matrix)
set -euo pipefail

mode="${1:-ci}"
if [[ "$mode" != "ci" && "$mode" != "--label-run" ]]; then
  echo "usage: scripts/ci/runtime-binaries-matrix.sh [--label-run]" >&2
  exit 2
fi

entry() { printf '{"target":"%s","os":"%s","binary":"%s"}' "$1" "$2" "$3"; }
# A fixed Ubuntu, as release-core pins: native modules need the glibc of the image that built them.
linux_x64="$(entry linux-x64 ubuntu-24.04 ade-linux-x64)"
all="$(entry darwin-arm64 macos-15 ade-darwin-arm64),$(entry darwin-x64 macos-15 ade-darwin-x64),$linux_x64,$(entry linux-arm64 ubuntu-24.04-arm ade-linux-arm64),$(entry win32-x64 windows-latest ade-win32-x64.exe)"

packaging_re='^(apps/ade-cli/(package\.json|package-lock\.json|pnpm-workspace\.yaml|tsup\.config\.ts)$|apps/ade-cli/scripts/(build-static|darwin-x64-macho-sea|package-native-deps|native-deps-entry-filter|probe-runtime-crsqlite|verify-built-cli|build-runtime-npm-packages)\.mjs$|apps/desktop/scripts/release-retry\.mjs$|apps/desktop/scripts/packaged-ade-cli-resources\.cjs$|apps/desktop/vendor/crsqlite/|apps/desktop/resources/native/|scripts/build/|scripts/release-tools/(officialNodeBinary|lockedPackage)\.mjs$|\.github/workflows/(ci|runtime-binaries)\.yml$|scripts/ci/runtime-binaries-matrix\.sh$)'

emit_output() {
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    printf '%s\n' "$1" >> "$GITHUB_OUTPUT"
  else
    printf '%s\n' "$1"
  fi
}

pick() {
  emit_output "matrix={\"include\":[$1]}"
  echo "$2"
}

if [[ "$mode" == "--label-run" ]]; then
  # A packaging change normally gets all five targets from ci.yml. On npm
  # updates the website preflight can stop CI before the matrix starts.
  # Honor an explicit label in that case, even if it may duplicate a build.
  if changed="$(scripts/ci/changed-files.sh)" && [[ -n "$changed" ]]; then
    packaging="$(printf '%s\n' "$changed" | grep -E "$packaging_re" || true)"
    if [[ "${GITHUB_HEAD_REF:-}" == dependabot/npm_and_yarn/* ]] &&
      grep -Eq '^apps/web/package(-lock)?\.json$' <<< "$changed"; then
      echo "Website dependency update: CI may stop before building the runtime."
    elif [[ -n "$packaging" ]]; then
      emit_output "run=false"
      emit_output "matrix={\"include\":[]}"
      echo "Packaging files changed: ci.yml already builds all five targets, skipping duplicate label run."
      printf '%s\n' "$packaging" | sed 's/^/  /'
      exit 0
    fi
  fi
  emit_output "run=true"
  pick "$all" "runtime-binaries label added: building all five targets."
  exit 0
fi

EVENT_NAME="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
REF="${REF:-${GITHUB_REF:-}}"
HAS_LABEL="${HAS_LABEL:-false}"

if [[ "$EVENT_NAME" == "push" ]]; then
  pick "$all" "Event push: building all five targets."
  exit 0
elif [[ "$EVENT_NAME" == "pull_request" && "$HAS_LABEL" == "true" ]]; then
  pick "$all" "The pull request has the runtime-binaries label: building all five targets."
  exit 0
elif ! changed="$(scripts/ci/changed-files.sh)" || [[ -z "$changed" ]]; then
  # Also every dispatch that is not on a pins/* branch.
  pick "$all" "No diff to gate $EVENT_NAME on $REF: building all five targets."
  exit 0
fi

packaging="$(printf '%s\n' "$changed" | grep -E "$packaging_re" || true)"
if [[ -n "$packaging" ]]; then
  pick "$all" "Packaging files changed: building all five targets."
  printf '%s\n' "$packaging" | sed 's/^/  /'
  exit 0
fi

pick "$linux_x64" "No packaging files changed: building linux-x64 only. Add the runtime-binaries label to build all five."
