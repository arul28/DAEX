# What stays off a DAEX Cloud Mac's drive. Sourced by supervise.sh, which runs
# `daex_layout` once, before the session's first brain.
#
# ~/drive is a fixed 20 GiB and the only place that outlives a stop. It keeps
# what makes the first build after a wake quick: the repositories, their
# dependencies, Xcode's DerivedData and Swift package checkouts. What a tool
# downloads or makes again by itself belongs on the Mac's own disk (/), which a
# stop erases: Xcode's preview data, the simulator's caches, logs and crash
# reports, and the npm, Yarn and pnpm download caches. Temporary files are
# there already ($TMPDIR).
#
# The provider links some of these folders from $HOME to ~/drive/.cache. Only
# such a link is changed; a real folder is on the Mac's own disk already.
# Never touched: pnpm's store at the drive's root (node_modules are hard links
# into it) and Yarn Berry's cache (a project may run from it).

# The folder in the drive's own .cache that the link $1 points to; nothing for
# anything else: a .cache that is itself a link, or a repository or a folder
# inside one.
daex_drive_cache_of() {
  local at="$1" cache real dir
  [ -L "$at" ] || return 1
  cache="$(cd "$HOME/drive" 2>/dev/null && pwd -P)/.cache"
  [ "$(cd "$cache" 2>/dev/null && pwd -P)" = "$cache" ] || return 1
  real=$(cd "$at" 2>/dev/null && pwd -P) || return 1
  case "$real" in "$cache"/?*) ;; *) return 1 ;; esac
  dir=$real
  while [ "$dir" != "$cache" ]; do
    [ -e "$dir/.git" ] && return 1
    dir=${dir%/*}
  done
  printf '%s\n' "$real"
}

# A build folder on the drive can hold links to build data on the last
# session's disk (buildDataOverflow.ts names each one in scratch-links before
# it makes it). Xcode can't write through a link to nothing: those go. One that
# still resolves is this session's own. A link that can't be removed stays named,
# and a list that can't be written whole (a full drive) leaves the old one.
daex_drop_dead_links() {
  local list="$HOME/drive/.daex/scratch-links" at ok=1
  [ -f "$list" ] || return 0
  : > "$list.new" || return 0
  while IFS= read -r at || [ -n "$at" ]; do
    [ -L "$at" ] || continue
    case "$(readlink "$at" 2>/dev/null)" in "$HOME/.daex-scratch/"*) ;; *) continue ;; esac
    if [ -e "$at" ]; then
      printf '%s\n' "$at" >> "$list.new" || ok=0
    elif ! rm -f "$at" || [ -L "$at" ]; then
      printf '%s\n' "$at" >> "$list.new" || ok=0
    fi
  done < "$list"
  if [ "$ok" = 1 ]; then
    mv -f "$list.new" "$list" || rm -f "$list.new"
  else
    rm -f "$list.new"
  fi
}

daex_layout() {
  local log="$1" name real moved=""
  daex_drop_dead_links
  for name in Library/Developer/Xcode/UserData/Previews Library/Developer/CoreSimulator/Caches \
    Library/Logs Library/Caches/Yarn Library/Caches/pnpm Library/Caches/com.apple.dt.Xcode; do
    real=$(daex_drive_cache_of "$HOME/$name") || continue
    rm -f "$HOME/$name" && mkdir -p "$HOME/$name" || continue
    moved="$moved $name"
    # The drive's old copy, beside the start: nobody waits for it.
    rm -rf "$real" >/dev/null 2>&1 &
  done
  # npm keeps its downloads and what `npx` installed in one folder. The installs
  # stay on the drive, so an MCP server that runs with npx starts at once after a wake.
  if real=$(daex_drive_cache_of "$HOME/.npm"); then
    if rm -f "$HOME/.npm" && mkdir -p "$HOME/.npm" "$real/_npx" && ln -s "$real/_npx" "$HOME/.npm/_npx"; then
      moved="$moved .npm"
      rm -rf "$real/_cacache" "$real/_logs" >/dev/null 2>&1 &
    fi
  fi
  case "${npm_config_cache:-}" in "$HOME/drive/"*) export npm_config_cache="$HOME/.npm" ;; esac
  [ -z "$moved" ] || echo "$(date -u +%FT%TZ) caches on the Mac's own disk:$moved" >> "$log"
  return 0
}
