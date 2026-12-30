# DAEX on a DAEX Cloud Mac: where its files live. Sourced by boot.sh, by
# supervise.sh, and by every command the account server runs on the Mac
# (`MAC_EXEC_PRELUDE` in apps/account-directory/src/cloud/macProvider.ts).
#
# Only ~/drive outlives a stop (NoMac deletes the rest, the keychain
# included), so everything DAEX keeps is on it:
#   ~/drive/.daex/        these scripts, bin/ (timeout), the template's DAEX (ade/) and its baked agents (tools/)
#   ~/drive/.ade/         the brain's home (ADE_HOME, as ~/.ade): identity, databases, sign-ins, `ade brain update`'s DAEX
#   ~/drive/.daex/home/   the dotfiles agents keep in $HOME (linked back by boot.sh)
#   ~/drive/src/<repo>    the lane's repositories (NoMac's advice, so builds stay incremental)
#   ~/drive/.cache/       package and build caches (NoMac puts them there already)

daex_root="$HOME/drive/.daex"
daex_drive_home="$HOME/drive/.ade"
# Named as ~/.ade, the link boot.sh makes to the drive's home: DAEX runs
# machine sync (its check-ins with the account and its machine connection)
# only in the machine's default home, never in any other path.
export ADE_HOME="$HOME/.ade"
case "$(uname -m)" in
  arm64|aarch64) daex_target=darwin-arm64 ;;
  *) daex_target=darwin-x64 ;;
esac

# The DAEX to run: the template's, or the newer one `ade brain update` put in
# ADE_HOME (with its own runtime beside it). A prerelease's "-" becomes "~" so
# `sort -V` orders 1.2.3~beta.1 before 1.2.3.
daex_image_ade="$daex_root/ade/bin/ade"
daex_image_runtime="$daex_root/ade/runtime/$daex_target"
daex_home_ade="$ADE_HOME/bin/ade"
daex_home_runtime="$ADE_HOME/runtime/$daex_target"
# A binary's file number, size, and modified and changed times (seconds): a
# replaced or rewritten binary has another file number or a later change, even
# with its size and time kept. GNU stat's options first, because macOS's stat
# refuses them quietly, while GNU's reads macOS's as something else.
daex_stamp() {
  stat -c '%i:%s:%Y:%Z' "$1" 2>/dev/null || stat -f '%i:%z:%m:%c' "$1" 2>/dev/null
}
# The version of the binary $1 with the runtime $2. Starting DAEX to ask it
# takes 0.1 to 0.5 s, on every boot and every command the server runs, so the
# answer is kept beside the binary (bin/.version, "<version> <stamp>")
# and read while that binary is the one it was asked of. Anything else (no
# file, a binary replaced by any update) asks the binary and writes it again.
daex_version() {
  local cache="${1%/*}/.version" stamp="" kept="" kept_stamp="" found=""
  [ -x "$1" ] || return 0
  stamp=$(daex_stamp "$1") || stamp=""
  if [ -n "$stamp" ] && [ -f "$cache" ]; then
    read -r kept kept_stamp < "$cache" 2>/dev/null || true
    if [ -n "$kept" ] && [ "$kept_stamp" = "$stamp" ]; then
      printf '%s\n' "$kept"
      return 0
    fi
  fi
  found=$(ADE_RUNTIME_ROOT="$2" "$1" --version 2>/dev/null | sed -n -E 's/^(ade|daex) //p' | head -n 1) || found=""
  if [ -n "$found" ] && [ -n "$stamp" ]; then
    # With what a shell killed here before left behind.
    find "${cache%/*}" -maxdepth 1 -name '.version.*' -exec rm -f {} + 2>/dev/null || true
    { printf '%s %s\n' "$found" "$stamp" > "$cache.$$" && mv -f "$cache.$$" "$cache"; } 2>/dev/null || rm -f "$cache.$$" 2>/dev/null || true
  fi
  printf '%s\n' "$found"
}
# The next pick asks the binaries themselves: after an install, and after a
# brain that ended at once (a build that no longer runs must lose its turn).
daex_forget_versions() {
  rm -f "${daex_image_ade%/*}/.version" "${daex_home_ade%/*}/.version"
  find "${daex_image_ade%/*}" "${daex_home_ade%/*}" -maxdepth 1 -name '.version.*' -exec rm -f {} + 2>/dev/null || true
}
daex_newest() {
  printf '%s\n%s\n' "$1" "$2" | sed 's/-/~/' | sort -V | tail -n 1 | sed 's/~/-/'
}
# Sets daex_bin, daex_runtime and daex_running_version.
daex_pick() {
  daex_bin=$daex_image_ade daex_runtime=$daex_image_runtime
  daex_running_version=$(daex_version "$daex_image_ade" "$daex_image_runtime")
  [ -x "$daex_home_ade" ] && [ -d "$daex_home_runtime/node_modules" ] || return 0
  home_version=$(daex_version "$daex_home_ade" "$daex_home_runtime")
  [ -n "$home_version" ] || return 0
  if [ "$(daex_newest "$daex_running_version" "$home_version")" = "$home_version" ]; then
    daex_bin=$daex_home_ade daex_runtime=$daex_home_runtime daex_running_version=$home_version
    if [ ! -e "$ADE_HOME/bin/daex" ] && [ ! -L "$ADE_HOME/bin/daex" ]; then
      ln -s ade "$ADE_HOME/bin/daex" 2>/dev/null || true
    fi
  fi
  return 0
}
daex_pick
export ADE_RUNTIME_ROOT="$daex_runtime"
export ADE_RUNTIME_NODE_MODULES="$daex_runtime/node_modules"
export NODE_PATH="$daex_runtime/node_modules"
daex_bin_dir="${daex_bin%/ade}"
case ":$PATH:" in
  ":$daex_bin_dir:"*) ;;
  *) export PATH="$daex_bin_dir:$PATH" ;;
esac
# The drive's own small tools (`timeout` and `gtimeout`: macOS has none), last
# on PATH so anything the agent installs comes first.
case ":$PATH:" in
  *":$daex_root/bin:"*) ;;
  *) export PATH="$PATH:$daex_root/bin" ;;
esac

# The agents the template's DAEX pins, baked on the drive; the brain uses a
# baked copy only while its version is the pin. Later downloads go to
# ADE_HOME/tools, also on the drive. Only agents this computer ran are fetched
# at start.
export ADE_TOOLS_BAKED_ROOTS="$daex_root/tools"
export ADE_TOOLS_PREFETCH=used
# A DAEX Cloud Mac is a disposable sandbox (Claude Code's full-auto check).
export IS_SANDBOX=1
# The drive's loop (supervise.sh) supervises the brain: `ade brain update` and
# any restart, from the brain or from a command the account server runs, go
# through it and never install launchd's service (serviceManager/entrypointSupervisor.ts).
export ADE_BRAIN_SUPERVISOR=entrypoint
