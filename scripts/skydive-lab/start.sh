#!/usr/bin/env bash
set -euo pipefail

LAB_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$LAB_DIR/../.." && pwd)"
if [[ -n "${SKYDIVE_LAB_OUT_DIR:-}" ]]; then
  OUT_DIR="$SKYDIVE_LAB_OUT_DIR"
elif [[ -d "/Volumes/Dev" && -w "/Volumes/Dev" ]]; then
  OUT_DIR="/Volumes/Dev/scratch/skydive-lab"
else
  OUT_DIR="$REPO_ROOT/.skydive-lab-out"
fi
mkdir -p "$OUT_DIR"
export SKYDIVE_LAB_OUT_DIR="$OUT_DIR"

resolve_bin() {
  local name="$1"
  for cand in \
    "$REPO_ROOT/apps/desktop/node_modules/.bin/$name" \
    "$HOME/ADE/apps/desktop/node_modules/.bin/$name" \
    "$HOME/Projects/ADE/apps/desktop/node_modules/.bin/$name"; do
    if [[ -x "$cand" ]]; then
      echo "$cand"
      return 0
    fi
  done
  command -v "$name" || true
}

resolve_node_modules() {
  for cand in \
    "$REPO_ROOT/apps/desktop/node_modules" \
    "$HOME/ADE/apps/desktop/node_modules" \
    "$HOME/Projects/ADE/apps/desktop/node_modules"; do
    if [[ -d "$cand" ]]; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}

DESKTOP_NODE_MODULES="$(resolve_node_modules || true)"
if [[ -n "$DESKTOP_NODE_MODULES" ]]; then
  export NODE_PATH="$DESKTOP_NODE_MODULES${NODE_PATH:+:$NODE_PATH}"
fi

ESBUILD="$(resolve_bin esbuild)"
ELECTRON="$(resolve_bin electron)"
if [[ -z "$ESBUILD" || -z "$ELECTRON" ]]; then
  echo "[skydive-lab] ERROR: missing esbuild ($ESBUILD) or electron ($ELECTRON)" >&2
  exit 1
fi
NOTCH_BIN="$REPO_ROOT/apps/desktop/resources/native/ade-notch-helper"
VISION_SRC="$REPO_ROOT/scripts/cua-bench/bench-vision-helper.swift"
VISION_BIN="$OUT_DIR/vision-helper"

# Rebuild ade-notch-helper if missing OR if any Swift source is newer (unless pre-pushed via SKYDIVE_LAB_SKIP_NOTCH_BUILD=1)
NOTCH_SRC_DIR="$REPO_ROOT/apps/desktop/native/ADENotchHelper/Sources"
NEED_NOTCH_REBUILD=0
if [[ ! -x "$NOTCH_BIN" ]]; then
  NEED_NOTCH_REBUILD=1
elif [[ "${SKYDIVE_LAB_SKIP_NOTCH_BUILD:-0}" != "1" && -n "$(find "$NOTCH_SRC_DIR" -name '*.swift' -newer "$NOTCH_BIN" -print -quit 2>/dev/null || true)" ]]; then
  NEED_NOTCH_REBUILD=1
fi
if [[ "$NEED_NOTCH_REBUILD" -eq 1 ]]; then
  echo "[skydive-lab] Building ade-notch-helper (sources updated)..."
  SCRATCH_BUILD="$OUT_DIR/ade-notch-build"
  swift build --package-path "$REPO_ROOT/apps/desktop/native/ADENotchHelper" \
    --scratch-path "$SCRATCH_BUILD" -c release --product ade-notch-helper
  mkdir -p "$(dirname "$NOTCH_BIN")"
  cp "$SCRATCH_BUILD/release/ade-notch-helper" "$NOTCH_BIN"
  rm -rf "$SCRATCH_BUILD"
fi
echo "[skydive-lab] ade-notch-helper sha256=$(shasum -a 256 "$NOTCH_BIN" | awk '{print substr($1,1,16)}')"

# Compile CoreGraphics Set-of-Marks + JPEG helper on /Volumes/Dev if missing or updated
if [[ -f "$VISION_SRC" && ( ! -x "$VISION_BIN" || "$VISION_SRC" -nt "$VISION_BIN" ) ]]; then
  echo "[skydive-lab] Building Set-of-Marks vision-helper..."
  /usr/bin/swiftc -O "$VISION_SRC" -o "$VISION_BIN"
fi

# Bundle lab main.ts -> /Volumes/Dev/scratch/skydive-lab/main.cjs (~80ms)
"$ESBUILD" "$LAB_DIR/main.ts" \
  --bundle \
  --platform=node \
  --format=cjs \
  --target=node22 \
  --external:electron \
  --external:better-sqlite3 \
  --external:node-pty \
  --outfile="$OUT_DIR/main.cjs"

DAEX_BIN="${DAEX_CLI_PATH:-$(command -v daex || command -v ade || true)}"
export SKYDIVE_LAB_DIR="$LAB_DIR"
export DAEX_SCREEN_CONTROL_STAGE_HELPER="$NOTCH_BIN"

if [[ -n "$DAEX_BIN" && -z "${GEMINI_API_KEY:-}" ]]; then
  cd "$REPO_ROOT"
  exec "$DAEX_BIN" secrets exec --raw --timeout 60m --env GEMINI_API_KEY -- "$ELECTRON" "$OUT_DIR/main.cjs" "$@" || exec "$ELECTRON" "$OUT_DIR/main.cjs" "$@"
else
  exec "$ELECTRON" "$OUT_DIR/main.cjs" "$@"
fi
