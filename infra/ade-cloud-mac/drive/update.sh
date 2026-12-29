# DAEX on a DAEX Cloud Mac: its updates. Sourced by supervise.sh after env.sh;
# `daex_prepare_start` runs once before the first brain of a session starts.
#
# A person waits for each start, so only a drive below the server's floor
# (ADE_MIN_VERSION), or with no DAEX that runs, updates before its brain
# starts. Any other drive starts its brain at once: its channel's newer build is
# looked up beside it and installed at the brain's first idle moment, between
# two brain runs, so nothing is updated under a chat.
#
# - The channel is `ADE_CLOUD_CHANNEL` (passed by the server at boot after
#   following the account's track), falling back to the running build's channel
#   when unset (a beta build follows the Beta feed, a stable build the newest
#   stable release). Both feeds are plain release downloads: no GitHub API call
#   and no token.
# - It only moves forward. A feed that names the running build or an older one
#   changes nothing.
# - `brain update` downloads the release, checks it against the release's
#   SHA256SUMS and runs the new build once before it swaps anything in. Any
#   failure leaves the build that is there.
# - The target is the newer of the feed's build and ADE_MIN_VERSION (the
#   server's `mac_min_version_<channel>`), so a Mac never starts a brain below
#   the server's floor while the floor can be installed. When the feed can't
#   be read, the floor alone is the target.
# - It is bounded: the download gets DAEX_UPDATE_SECONDS (default 120). Once
#   the release is staged, the apply gets DAEX_UPDATE_APPLY_SECONDS (default
#   60) from that moment. Once it starts to swap files in ("applying") it is
#   never stopped: a stop first freezes the update and reads its state, so it
#   can't land in the swap.
#
# Every outcome starts a brain. `daex_update_at_start` returns 0 when the drive
# now runs the target (or already did) and the feed answered, 1 otherwise; then
# a target is noted for idle.

DAEX_BETA_FEED_URL="${DAEX_BETA_FEED_URL:-https://github.com/arul28/DAEX/releases/download/beta-feed/beta.json}"
DAEX_STABLE_FEED_URL="${DAEX_STABLE_FEED_URL:-https://github.com/arul28/DAEX/releases/latest/download/release-manifest.json}"

# A top-level string value of the JSON on stdin ($1 is its key). The feeds and
# the update status are small, flat files DAEX writes itself.
daex_json_string() {
  tr ',{}' '\n\n\n' | sed -n -E "s/^[[:space:]]*\"$1\"[[:space:]]*:[[:space:]]*\"([^\"]*)\".*/\\1/p" | head -n 1
}

# The channel's newest release (1.2.3 or 1.2.3-beta.4) for a running version,
# or nothing when the feed can't be read. `ADE_CLOUD_CHANNEL` (passed by the
# server at boot after following the account's track) takes precedence so a
# Beta Mac stays on Beta even across stable-numbered releases and a Stable Mac
# whose account moved to Beta switches immediately.
daex_channel_newest() {
  local url="$DAEX_STABLE_FEED_URL" tag
  case "${ADE_CLOUD_CHANNEL:-}" in
    beta) url="$DAEX_BETA_FEED_URL" ;;
    stable) url="$DAEX_STABLE_FEED_URL" ;;
    *) case "$1" in *-beta*) url="$DAEX_BETA_FEED_URL" ;; esac ;;
  esac
  tag=$(curl -fsSL --connect-timeout 5 --max-time 10 "$url" 2>/dev/null | daex_json_string tag)
  tag=${tag#v}
  printf '%s\n' "$tag" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
}

# 0 when $2 is a newer build than $1 (an empty $1 is older than anything).
daex_is_newer() {
  [ -n "$2" ] && [ "$2" != "$1" ] && [ "$(daex_newest "$1" "$2")" = "$2" ]
}

# Stops an update that ran out of time, unless it has started to swap files
# in: the update is frozen first and its state read, so the check and the stop
# can't straddle the swap. 0 when it was stopped (what it left is dropped: its
# status would read "staging" forever, and a partial download is never used
# again); 1 when it is swapping and was let go on.
daex_stop_update() {
  local pid="$1" status="$ADE_HOME/runtime/update-status.json"
  kill -STOP "$pid" 2>/dev/null || return 0
  local state=""
  if [ -f "$status" ]; then
    state=$(daex_json_string state < "$status" 2>/dev/null)
  fi
  case "$state" in
    applying|restarting|succeeded) kill -CONT "$pid" 2>/dev/null; return 1 ;;
  esac
  pkill -KILL -P "$pid" 2>/dev/null
  kill -KILL "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  rm -rf "$ADE_HOME/runtime/updates" "$status"
  return 0
}

# `brain update --version <v>`, bounded as above. 0 when it installed.
daex_install_bounded() {
  local version="$1" log="$2"
  local limit="${DAEX_UPDATE_SECONDS:-120}" apply="${DAEX_UPDATE_APPLY_SECONDS:-60}"
  local status="$ADE_HOME/runtime/update-status.json" waited=0 pid staged_at="" swapping=""
  rm -rf "$ADE_HOME/runtime/updates" "$status"
  ADE_RUNTIME_ROOT="$daex_runtime" ADE_RUNTIME_NODE_MODULES="$daex_runtime/node_modules" \
    NODE_PATH="$daex_runtime/node_modules" \
    "$daex_bin" brain update --version "$version" --no-restart --foreground >> "$log" 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ -z "$swapping" ]; then
      if [ -z "$staged_at" ] && [ -f "$status" ]; then
        case "$(daex_json_string state < "$status" 2>/dev/null)" in
          staged|applying|restarting|succeeded) staged_at=$waited ;;
        esac
      fi
      if { [ -n "$staged_at" ] && [ "$waited" -ge $((staged_at + apply)) ]; } \
        || { [ -z "$staged_at" ] && [ "$waited" -ge "$limit" ]; }; then
        daex_stop_update "$pid" && return 124
        swapping=1
      fi
    fi
    sleep 1
    waited=$((waited + 1))
  done
  wait "$pid"
}

daex_update_at_start() {
  local log="$1" newest target result
  if [ -z "${daex_bin:-}" ] || [ -z "${daex_running_version:-}" ]; then
    daex_pick
  fi
  newest=$(daex_channel_newest "$daex_running_version")
  [ -n "$newest" ] || echo "$(date -u +%FT%TZ) could not read the channel's newest build" >> "$log"
  target=$newest
  # The server's floor wins when it is newer than the feed's build (or there is none).
  if daex_is_newer "$target" "${ADE_MIN_VERSION:-}"; then target=$ADE_MIN_VERSION; fi
  if [ -z "$target" ] || ! daex_is_newer "$daex_running_version" "$target"; then
    echo "$(date -u +%FT%TZ) DAEX ${daex_running_version:-none} is current (channel ${newest:-unknown}, floor ${ADE_MIN_VERSION:-none})" >> "$log"
    [ -n "$newest" ]
    return
  fi
  echo "$(date -u +%FT%TZ) updating DAEX ${daex_running_version:-none} to ${target}" >> "$log"
  daex_install_bounded "$target" "$log"
  result=$?
  daex_forget_versions
  daex_pick
  if [ "$result" = 0 ] && [ "$daex_running_version" = "$target" ]; then
    echo "$(date -u +%FT%TZ) DAEX ${target} installed" >> "$log"
    [ -n "$newest" ]
    return
  fi
  echo "$(date -u +%FT%TZ) the update to ${target} did not finish (exit ${result}); keeping ${daex_running_version:-the DAEX on this drive}" >> "$log"
  # The feed's build could not be had: the floor still can.
  if [ "$target" != "${ADE_MIN_VERSION:-}" ] && daex_is_newer "$daex_running_version" "${ADE_MIN_VERSION:-}"; then
    echo "$(date -u +%FT%TZ) installing DAEX $ADE_MIN_VERSION (this drive has ${daex_running_version:-none})" >> "$log"
    daex_install_bounded "$ADE_MIN_VERSION" "$log" \
      || echo "$(date -u +%FT%TZ) installing DAEX $ADE_MIN_VERSION failed; starting ${daex_running_version:-the DAEX on this drive}" >> "$log"
    daex_forget_versions
    daex_pick
  fi
  return 1
}

# Before a session's first brain: only a drive with no DAEX that runs, or one
# below the server's floor, waits for its update. Every other start is noted
# in the background, so the feed's answer never holds the brain.
daex_prepare_start() {
  local log="$1"
  if [ -z "${daex_running_version:-}" ] || daex_is_newer "$daex_running_version" "${ADE_MIN_VERSION:-}"; then
    daex_update_at_start "$log" && return 0
  fi
  ( daex_note_update_target "$log" ) >/dev/null 2>&1 &
}

# Run in the background by `daex_prepare_start`: the newer of the
# channel's newest build and the server's floor, when it is newer than the
# drive's, goes to $ADE_HOME/runtime/mac-update-due. The brain reads it at an
# idle moment (no chat turn, launch or terminal work) and then stops itself for
# `daex_update_when_asked` (`cloudComputerReports.ts`). No newer build: the
# file goes.
daex_note_update_target() {
  local log="$1" newest target due="$ADE_HOME/runtime/mac-update-due"
  newest=$(daex_channel_newest "$daex_running_version")
  target=$newest
  if daex_is_newer "$target" "${ADE_MIN_VERSION:-}"; then target=$ADE_MIN_VERSION; fi
  mkdir -p "$ADE_HOME/runtime"
  if [ -n "$target" ] && daex_is_newer "$daex_running_version" "$target"; then
    printf '%s\n' "$target" > "$due.tmp" && mv -f "$due.tmp" "$due"
    echo "$(date -u +%FT%TZ) DAEX ${target} is out (this drive runs ${daex_running_version:-none}); the brain updates at its first idle moment" >> "$log"
  else
    rm -f "$due"
  fi
}

# Between two brain runs: the brain stopped itself for an update at an idle
# moment and left the version in $ADE_HOME/runtime/mac-update-now. Installed
# with the same bounds as at start (the brain isn't running, so nothing is
# swapped under it); any failure keeps the drive's build. A failed install is
# tried once more at a later idle moment (the due file stays), then not again
# this session (`mac-update-tries`, cleared at each start), so a release that
# can't be had never restarts the brain over and over. Forward only.
daex_update_when_asked() {
  local log="$1" asked="$ADE_HOME/runtime/mac-update-now" due="$ADE_HOME/runtime/mac-update-due"
  local tries_file="$ADE_HOME/runtime/mac-update-tries" target tries
  [ -f "$asked" ] || return 0
  target=$(head -n 1 "$asked" | grep -E '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$')
  rm -f "$asked"
  daex_pick
  if [ -z "$target" ] || ! daex_is_newer "$daex_running_version" "$target"; then
    rm -f "$due"
    return 0
  fi
  echo "$(date -u +%FT%TZ) updating DAEX ${daex_running_version:-none} to ${target} (the brain was idle)" >> "$log"
  if daex_install_bounded "$target" "$log"; then
    rm -f "$due" "$tries_file"
    daex_forget_versions
    daex_pick
    return 0
  fi
  daex_forget_versions
  daex_pick
  tries=$(( $(cat "$tries_file" 2>/dev/null | grep -E '^[0-9]+$' || echo 0) + 1 ))
  echo "$tries" > "$tries_file"
  if [ "$tries" -lt 2 ]; then
    echo "$(date -u +%FT%TZ) the update to ${target} did not finish; keeping ${daex_running_version:-the DAEX on this drive} and trying again at a later idle moment" >> "$log"
  else
    rm -f "$due"
    echo "$(date -u +%FT%TZ) the update to ${target} did not finish twice; keeping ${daex_running_version:-the DAEX on this drive} until the next start" >> "$log"
  fi
  return 0
}
