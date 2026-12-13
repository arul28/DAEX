#!/bin/sh
set -eu

SOURCE=$0
while [ -L "$SOURCE" ]; do
  case "$SOURCE" in
    */*) SOURCE_PARENT=${SOURCE%/*}; [ -n "$SOURCE_PARENT" ] || SOURCE_PARENT=/ ;;
    *) SOURCE_PARENT=. ;;
  esac
  SOURCE_DIR=$(CDPATH= cd -P -- "$SOURCE_PARENT" && pwd)
  TARGET=$(readlink "$SOURCE")
  case "$TARGET" in
    /*) SOURCE=$TARGET ;;
    *) SOURCE=$SOURCE_DIR/$TARGET ;;
  esac
done

case "$SOURCE" in
  */*)
    SOURCE_PARENT=${SOURCE%/*}
    [ -n "$SOURCE_PARENT" ] || SOURCE_PARENT=/
    CLI_NAME=${SOURCE##*/}
    ;;
  *)
    SOURCE_PARENT=.
    CLI_NAME=$SOURCE
    ;;
esac

SCRIPT_DIR=$(CDPATH= cd -P -- "$SOURCE_PARENT" && pwd)
ADE_CLI_DIR=${SCRIPT_DIR%/*}
[ -n "$ADE_CLI_DIR" ] || ADE_CLI_DIR=/
RESOURCES_DIR=${ADE_CLI_DIR%/*}
[ -n "$RESOURCES_DIR" ] || RESOURCES_DIR=/
CLI_JS=${ADE_CLI_JS:-"$ADE_CLI_DIR/cli.cjs"}

read_trimmed_line() {
  READ_LINE=
  [ -f "$1" ] || return 1
  IFS= read -r READ_LINE < "$1" || [ -n "$READ_LINE" ] || return 1
  case "$READ_LINE" in
    *[!A-Za-z0-9._+-]*) READ_LINE=$(printf '%s' "$READ_LINE" | tr -d '[:space:]') ;;
  esac
  [ -n "$READ_LINE" ]
}

CHANNEL=${DAEX_PACKAGE_CHANNEL:-${ADE_PACKAGE_CHANNEL:-}}
if [ -z "$CHANNEL" ] && read_trimmed_line "$ADE_CLI_DIR/channel"; then
  CHANNEL=$READ_LINE
fi

UNAME_SM=$(uname -sm 2>/dev/null || echo unknown unknown)
OS_NAME=${UNAME_SM%% *}
ARCH_NAME=${UNAME_SM##* }

# The user's home as the CLI reads it: on Windows that is USERPROFILE, which
# Git Bash's $HOME need not match (the .cmd uses %USERPROFILE% too).
USER_HOME=$HOME
case "$OS_NAME" in
  MINGW*|MSYS*|CYGWIN*)
    if [ -n "${USERPROFILE:-}" ]; then USER_HOME=$(cygpath -u "$USERPROFILE" 2>/dev/null || printf '%s' "$USERPROFILE"); fi
    ;;
esac

# Same rule as resolveDefaultAdeHome / chooseAdeDirName (`adeDirNames.ts`):
# prefer `.daex*` unless only `.ade*` exists (real dir or working symlink),
# `.daex*` is a symlink pointing elsewhere beside a real `.ade*`, or both are
# real dirs and only `.ade*` holds machine state (`projects.json` or `secrets`).
# `-d` follows working links and skips dangling links.
home_holds_state() {
  [ -e "$1/projects.json" ] || [ -e "$1/secrets" ]
}

same_real_dir() {
  a=$(CDPATH= cd -P -- "$1" 2>/dev/null && pwd -P) || return 1
  b=$(CDPATH= cd -P -- "$2" 2>/dev/null && pwd -P) || return 1
  [ -n "$a" ] && [ "$a" = "$b" ]
}

_home_ambiguous=0
resolve_daex_home() {
  if [ -d "$USER_HOME/$1" ] && [ -d "$USER_HOME/$2" ]; then
    if [ ! -L "$USER_HOME/$2" ] || [ -L "$USER_HOME/$1" ]; then
      _home_ambiguous=1
    fi
  fi
  if [ -d "$USER_HOME/$1" ]; then
    if [ -L "$USER_HOME/$1" ]; then
      if [ -d "$USER_HOME/$2" ] && [ ! -L "$USER_HOME/$2" ] && ! same_real_dir "$USER_HOME/$1" "$USER_HOME/$2"; then
        RESOLVED_HOME="$USER_HOME/$2"
      else
        RESOLVED_HOME="$USER_HOME/$1"
      fi
    elif [ -d "$USER_HOME/$2" ] && [ ! -L "$USER_HOME/$2" ] \
      && { { ! home_holds_state "$USER_HOME/$1" && home_holds_state "$USER_HOME/$2"; } \
        || { [ ! -f "$USER_HOME/$1/projects.json" ] && [ -f "$USER_HOME/$2/projects.json" ]; }; }; then
      RESOLVED_HOME="$USER_HOME/$2"
    else
      RESOLVED_HOME="$USER_HOME/$1"
    fi
  elif [ -d "$USER_HOME/$2" ]; then
    RESOLVED_HOME="$USER_HOME/$2"
  else
    RESOLVED_HOME="$USER_HOME/$1"
  fi
}

case "$CLI_NAME:$CHANNEL" in
  ade-alpha:*|ade:alpha|daex-alpha:*|daex:alpha)
    export ADE_PACKAGE_CHANNEL=${ADE_PACKAGE_CHANNEL:-alpha}
    if [ -z "${DAEX_HOME:-}" ] && [ -z "${ADE_HOME:-}" ]; then
      resolve_daex_home .daex-alpha .ade-alpha
      export ADE_HOME="$RESOLVED_HOME"
    fi
    export ADE_DESKTOP_APP_NAME=${ADE_DESKTOP_APP_NAME:-"ADE Alpha"}
    ;;
  ade-beta:*|ade:beta|daex-beta:*|daex:beta)
    export ADE_PACKAGE_CHANNEL=${ADE_PACKAGE_CHANNEL:-beta}
    if [ -z "${DAEX_HOME:-}" ] && [ -z "${ADE_HOME:-}" ]; then
      if [ -d "$USER_HOME/.daex-beta" ] && [ -d "$USER_HOME/.ade-beta" ]; then
        if [ ! -L "$USER_HOME/.ade-beta" ] || [ -L "$USER_HOME/.daex-beta" ]; then
          _home_ambiguous=1
        fi
      fi
      if [ -d "$USER_HOME/.daex-beta" ]; then
        export ADE_HOME="$USER_HOME/.daex-beta"
      else
        export ADE_HOME="$USER_HOME/.ade-beta"
      fi
    fi
    export ADE_DESKTOP_APP_NAME=${ADE_DESKTOP_APP_NAME:-"ADE Beta"}
    ;;
esac

CACHE_HOME=${DAEX_HOME:-${ADE_HOME:-}}
if [ -z "$CACHE_HOME" ]; then
  resolve_daex_home .daex .ade
  CACHE_HOME=$RESOLVED_HOME
fi

# Extract a JSON string value for a unique key on its own line (`"key": "val"`),
# pure sh (0 forks). Returns 1 if missing, non-string, or ambiguous.
json_line_string_field() {
  JSON_VAL=
  [ -f "$1" ] || return 1
  _needle="\"$2\""
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      *"$_needle"*)
        _rest=${_line#*"$_needle"}
        _rest=${_rest#*:}
        case "$_rest" in
          *\"*\"*)
            _rest=${_rest#*\"}
            JSON_VAL=${_rest%%\"*}
            return 0
            ;;
          *) return 1 ;;
        esac
        ;;
    esac
  done < "$1"
  return 1
}

# True only when no active OTA brain layer can override this shell's version.
# Fails closed (returns 1 -> boots Electron) whenever state is ambiguous,
# corrupt, has a non-empty previousGood list, or matches this shell's hash.
brain_layer_cannot_override_shell() {
  [ -z "${ADE_LAYER_TEST_PUBLIC_KEY:-}" ] || return 1
  _state="$1/layers/brain/state.json"
  _lkg="$1/layers/brain/state.json.lkg"
  if [ ! -e "$_state" ]; then
    [ ! -e "$_lkg" ] && return 0
    return 1
  fi
  [ -f "$_state" ] || return 1
  _has_current=0
  _current_is_null=0
  _current=
  _prev_empty=0
  while IFS= read -r _line || [ -n "$_line" ]; do
    case "$_line" in
      *'"current"'*)
        _has_current=1
        _rest=${_line#*'"current"'}
        _rest=${_rest#*:}
        case "$_rest" in
          *\"*\"*)
            _rest=${_rest#*\"}
            _current=${_rest%%\"*}
            ;;
          *null*) _current_is_null=1 ;;
          *) return 1 ;;
        esac
        ;;
      *'"previousGood"'*)
        case "$_line" in
          *'[]'*) _prev_empty=1 ;;
          *) return 1 ;;
        esac
        ;;
    esac
  done < "$_state"
  [ "$_has_current" -eq 1 ] && [ "$_prev_empty" -eq 1 ] || return 1
  [ "$_current_is_null" -eq 1 ] && return 0
  case "$_current" in
    ""|"."|".."|*[!A-Za-z0-9._-]*) return 1 ;;
  esac
  _compat="$2/app.asar.unpacked/dist/shell-compat.json"
  [ -f "$_compat" ] || _compat="$2/ade-cli/shell-compat.json"
  json_line_string_field "$_compat" "shellNativeHash" || return 1
  _shell_hash=$JSON_VAL
  [ -n "$_shell_hash" ] || return 1
  _manifest="$1/layers/brain/$_current/layer.json"
  json_line_string_field "$_manifest" "shellNativeHash" || return 1
  _layer_hash=$JSON_VAL
  [ -n "$_layer_hash" ] && [ "$_layer_hash" != "$_shell_hash" ]
}

# Fast path for `daex --version` / `-v` / `version`: answers from the signed
# `ade-cli/version` stamp without booting Electron-as-node (~10 ms vs ~170 ms),
# failing closed to Electron whenever overrides, ambiguous dual homes, or
# potentially compatible OTA brain layers exist.
if [ "$#" -eq 1 ] && [ -z "${ADE_CLI_JS:-}" ] && [ -z "${ADE_CLI_NODE:-}" ]; then
  case "$1" in
    --version|-v|version)
      if [ -n "${DAEX_HOME:-}" ] && [ -n "${ADE_HOME:-}" ] && [ "$DAEX_HOME" != "$ADE_HOME" ]; then
        _home_ambiguous=1
      fi
      # Explicit legacy `.ade*` homes can be redirected to `.daex*` by
      # `currentSpellingOfDefaultHome`; fall back to the runtime so we never
      # inspect the pre-migration directory instead of the active `.daex*` home.
      case "${CACHE_HOME%/}" in
        */.ade|*/.ade-alpha|*/.ade-beta|*\\.ade|*\\.ade-alpha|*\\.ade-beta|*\\.ade\\|*\\.ade-alpha\\|*\\.ade-beta\\) _home_ambiguous=1 ;;
      esac
      if [ "$_home_ambiguous" -eq 0 ] \
        && read_trimmed_line "$ADE_CLI_DIR/version" \
        && [ "$READ_LINE" != "0.0.0" ] \
        && brain_layer_cannot_override_shell "$CACHE_HOME" "$RESOURCES_DIR"; then
        printf 'ade %s\n' "$READ_LINE"
        exit 0
      fi
      ;;
  esac
fi

# Node's compile cache stops the ~19 MB cli.cjs bundle from being re-parsed on every launch.
# Node ignores a cache directory it cannot use, so a bad path only loses the speedup.
# An explicit NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE from the caller wins.
if [ -z "${NODE_COMPILE_CACHE:-}" ] && [ -z "${NODE_DISABLE_COMPILE_CACHE:-}" ]; then
  export NODE_COMPILE_CACHE="$CACHE_HOME/cache/node-compile"
fi

case "$OS_NAME" in
  MINGW*|MSYS*|CYGWIN*)
    # Git Bash on Windows. This file ships in the Windows package too, as
    # resources/ade-cli/bin/ade, and the PATH installer puts an `ade` next to
    # `ade.cmd` that runs it. `ade.cmd` goes through cmd.exe, which ends an
    # argument at its first line break; here "$@" reaches the CLI whole. The
    # defaults match ade-cli-windows-wrapper.cmd. Paths go to Windows programs
    # in the C:/x form, which they read and Git Bash leaves alone.
    winpath() { cygpath -m "$1" 2>/dev/null || printf '%s' "$1"; }
    BUNDLED_CHANNEL=
    if read_trimmed_line "$ADE_CLI_DIR/channel"; then
      BUNDLED_CHANNEL=$READ_LINE
    fi
    case "$BUNDLED_CHANNEL" in
      beta) APP_EXE="$RESOURCES_DIR/../ADE Beta.exe" ;;
      alpha) APP_EXE="$RESOURCES_DIR/../ADE Alpha.exe" ;;
      *) APP_EXE="$RESOURCES_DIR/../ADE.exe" ;;
    esac
    # The homes above are spelled the Git Bash way; Windows programs need the
    # drive form.
    if [ -n "${ADE_HOME:-}" ]; then ADE_HOME=$(winpath "$ADE_HOME"); export ADE_HOME; fi
    if [ -n "${NODE_COMPILE_CACHE:-}" ]; then NODE_COMPILE_CACHE=$(winpath "$NODE_COMPILE_CACHE"); export NODE_COMPILE_CACHE; fi
    if [ -z "${ADE_AGENT_SKILLS_DIRS:-}" ] && [ -d "$RESOURCES_DIR/agent-skills" ]; then
      ADE_AGENT_SKILLS_DIRS=$(winpath "$RESOURCES_DIR/agent-skills")
      export ADE_AGENT_SKILLS_DIRS
    fi
    CLI_JS=$(winpath "$CLI_JS")
    NODE_PATH_VALUE="$(winpath "$RESOURCES_DIR/app.asar.unpacked/node_modules");$(winpath "$RESOURCES_DIR/app.asar/node_modules")"
    if [ -n "${NODE_PATH:-}" ]; then
      NODE_PATH_VALUE="$NODE_PATH_VALUE;$NODE_PATH"
    fi
    if [ -n "${ADE_CLI_NODE:-}" ]; then
      # A Windows environment sets this in its own spelling (C:\Program Files\…);
      # cygpath turns either form into one this shell can run. A bare `node`
      # stays a name for PATH to resolve.
      case "$ADE_CLI_NODE" in
        */*|*\\*|*:*) ADE_CLI_NODE=$(winpath "$ADE_CLI_NODE") ;;
      esac
      NODE_PATH="$NODE_PATH_VALUE" exec "$ADE_CLI_NODE" "$CLI_JS" "$@"
    fi
    node_is_22() {
      command -v node >/dev/null 2>&1 || return 1
      [ "$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)" -ge 22 ]
    }
    if [ -f "$APP_EXE" ]; then
      ELECTRON_RUN_AS_NODE=1 NODE_PATH="$NODE_PATH_VALUE" exec "$APP_EXE" "$CLI_JS" "$@"
    fi
    if node_is_22; then
      NODE_PATH="$NODE_PATH_VALUE" exec node "$CLI_JS" "$@"
    fi
    echo "$CLI_NAME: Node.js 22+ or the packaged DAEX app runtime is required to run this CLI." >&2
    exit 127
    ;;
esac

if [ "$OS_NAME" = Linux ]; then
  case "$CHANNEL" in
    alpha|beta) APP_EXE="$RESOURCES_DIR/../ade-desktop-$CHANNEL" ;;
    *) APP_EXE="$RESOURCES_DIR/../ade-desktop" ;;
  esac
  if [ -z "${ADE_AGENT_SKILLS_DIRS:-}" ] && [ -d "$RESOURCES_DIR/agent-skills" ]; then
    export ADE_AGENT_SKILLS_DIRS="$RESOURCES_DIR/agent-skills"
  fi
  NODE_PATH_VALUE="$RESOURCES_DIR/app.asar.unpacked/node_modules:$RESOURCES_DIR/app.asar/node_modules${NODE_PATH:+:$NODE_PATH}"
  if [ -n "${ADE_CLI_NODE:-}" ]; then
    NODE_PATH="$NODE_PATH_VALUE" exec "$ADE_CLI_NODE" "$CLI_JS" "$@"
  fi
  if [ -x "$APP_EXE" ]; then
    ELECTRON_RUN_AS_NODE=1 NODE_PATH="$NODE_PATH_VALUE" exec "$APP_EXE" "$CLI_JS" "$@"
  fi
  echo "$CLI_NAME: the packaged DAEX app runtime is missing: $APP_EXE" >&2
  exit 127
fi

if [ -n "${ADE_CLI_NODE:-}" ]; then
  exec "$ADE_CLI_NODE" "$CLI_JS" "$@"
fi

CONTENTS_DIR=${RESOURCES_DIR%/*}
[ -n "$CONTENTS_DIR" ] || CONTENTS_DIR=/
APP_EXE="$CONTENTS_DIR/MacOS/ADE"

if [ -z "${ADE_AGENT_SKILLS_DIRS:-}" ] && [ -d "$RESOURCES_DIR/agent-skills" ]; then
  export ADE_AGENT_SKILLS_DIRS="$RESOURCES_DIR/agent-skills"
fi

if [ ! -x "$APP_EXE" ] && [ -d "$CONTENTS_DIR/MacOS" ]; then
  for CANDIDATE in "$CONTENTS_DIR"/MacOS/*; do
    if [ -x "$CANDIDATE" ] && [ ! -d "$CANDIDATE" ]; then
      APP_EXE=$CANDIDATE
      break
    fi
  done
fi

if [ -x "$APP_EXE" ]; then
  case "$ARCH_NAME" in
    arm64) ARCH_ASAR="app-arm64.asar" ;;
    *) ARCH_ASAR="app-x64.asar" ;;
  esac
  NODE_PATH_VALUE="$RESOURCES_DIR/$ARCH_ASAR.unpacked/node_modules:$RESOURCES_DIR/app.asar.unpacked/node_modules:$RESOURCES_DIR/$ARCH_ASAR/node_modules:$RESOURCES_DIR/app.asar/node_modules"
  if [ -n "${NODE_PATH:-}" ]; then
    NODE_PATH_VALUE="$NODE_PATH_VALUE:$NODE_PATH"
  fi
  ELECTRON_RUN_AS_NODE=1 NODE_PATH="$NODE_PATH_VALUE" exec "$APP_EXE" "$CLI_JS" "$@"
fi

if command -v node >/dev/null 2>&1; then
  NODE_MAJOR=$(node -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)
  if [ "$NODE_MAJOR" -ge 22 ]; then
    exec node "$CLI_JS" "$@"
  fi
fi

echo "$CLI_NAME: Node.js 22+ or the packaged DAEX app runtime is required to run this CLI." >&2
exit 127
