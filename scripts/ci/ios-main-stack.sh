#!/usr/bin/env bash
# Fails when a screen of the iPhone app needs close to all of the main thread's
# stack: 1008 KB on a phone, and the app is killed when it is passed. The
# simulator allows 8 MB, so tests and simulator runs never show it; that is how
# a chat that needed 1042 KB reached testers (Sentry ADE-IOS-3W).
#
# It builds the app optimized (unoptimized code needs several times the stack),
# opens fixture screens on a simulator and reads the peak each one reports
# (apps/ios/ADE/Services/MainStackMonitor.swift).
# Both TestFlight scripts (scripts/release-tools/ios-testflight*.sh) run it
# before they archive. On a Mac:
#
#   scripts/ci/ios-main-stack.sh                    # the largest screens
#   scripts/ci/ios-main-stack.sh work-list pr-detail
#
# IOS_SIM_ID          simulator to use (default: its own, deleted at the end)
# IOS_STACK_DD        build folder (default: a temporary one)
# IOS_STACK_APP       a built ADE.app to measure instead of building one
# IOS_CLONED_SOURCE_PACKAGES_DIR  shared Swift packages folder
set -euo pipefail
cd "$(dirname "$0")/../.."

# Below the 800 KB at which a phone reports itself: a real chat holds more than
# a fixture does. The largest screen needed 448 KB when this was set.
limit_kb=640

screens=("$@")
if (( ${#screens[@]} == 0 )); then
  screens=(
    duo-work duo-work-tools duo-work-new work-list work-list-groups chat-scroll chat-info new-chat
    duo-shell duo-home hub-composer duo-lanes duo-lane lanes-state
    prs-list pr-detail pr-conversation pr-files
    duo-files cto-thread bot-screen
    settings-machines settings-chat duo-cloud activity-hub
  )
fi
# The app opens its normal root for a name it does not know, which would pass.
for screen in "${screens[@]}"; do
  grep -rqF --include='*.swift' "\"$screen\"" apps/ios/ADE/Views \
    || { echo "::error::No fixture screen named $screen."; exit 1; }
done

work="$(mktemp -d)"
sim="${IOS_SIM_ID:-}"
own_sim=""
cleanup() {
  [[ -z "$own_sim" ]] || xcrun simctl delete "$own_sim" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

# Its own, so a release never replaces the app on a simulator someone uses.
if [[ -z "$sim" ]]; then
  own_sim="$(xcrun simctl create ade-main-stack com.apple.CoreSimulator.SimDeviceType.iPhone-17)"
  sim="$own_sim"
fi

app="${IOS_STACK_APP:-}"
if [[ -z "$app" ]]; then
  dd="${IOS_STACK_DD:-$work/dd}"
  packages=()
  [[ -n "${IOS_CLONED_SOURCE_PACKAGES_DIR:-}" ]] && packages=(-clonedSourcePackagesDirPath "$IOS_CLONED_SOURCE_PACKAGES_DIR")
  log="$work/build.log"
  echo "Building the optimized app..."
  if ! (cd apps/ios && xcodebuild \
    -project ADE.xcodeproj -scheme ADE -configuration Debug \
    -destination "platform=iOS Simulator,id=$sim" \
    -derivedDataPath "$dd" ${packages[@]+"${packages[@]}"} \
    -skipMacroValidation -skipPackagePluginValidation \
    COMPILER_INDEX_STORE_ENABLE=NO ONLY_ACTIVE_ARCH=YES \
    ENABLE_PREVIEWS=NO ENABLE_DEBUG_DYLIB=NO \
    SWIFT_OPTIMIZATION_LEVEL=-O SWIFT_COMPILATION_MODE=wholemodule \
    build) > "$log" 2>&1; then
    grep -E ': error: |^error: ' "$log" | sort -u | head -50 || true
    tail -n 40 "$log"
    exit 1
  fi
  app="$(find "$dd/Build/Products" -maxdepth 2 -name ADE.app | head -n 1)"
fi
bundle="$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$app/Info.plist")"

xcrun simctl bootstatus "$sim" -b >/dev/null
xcrun simctl install "$sim" "$app"
# simctl resolves an output path inside the simulator's own disk.
out="$(xcrun simctl getenv "$sim" SIMULATOR_SHARED_RESOURCES_DIRECTORY)/tmp/ade-main-stack.txt"

# Prints the screen's peak in KB, or nothing when the app never answered. The
# peak only grows, so the reading is done once it has held for 4 seconds.
measure() {
  local last="" held=0 now
  rm -f "$out"
  xcrun simctl launch --terminate-running-process --stdout=/tmp/ade-main-stack.txt "$sim" "$bundle" \
    -adePreviewScreen "$1" -adeReportStack >/dev/null || return 0
  for _ in $(seq 1 30); do
    sleep 1
    [[ -f "$out" ]] || continue
    now="$(sed -nE 's/^ADE_MAIN_STACK_KB=([0-9]+)$/\1/p' "$out" | tail -n 1)"
    if [[ -n "$now" && "$now" == "$last" ]]; then held=$((held + 1)); else held=0; fi
    last="$now"
    (( held >= 4 )) && break
  done
  echo "$last"
}

failed=0
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
printf '### iPhone main-thread stack (limit %s KB of 1008)\n\n| Screen | Peak |\n|---|---|\n' "$limit_kb" >> "$summary"
for screen in "${screens[@]}"; do
  peak="$(measure "$screen")"
  # A busy runner can fail one launch; a crash fails both.
  [[ -n "$peak" ]] || peak="$(measure "$screen")"
  # 0 is "could not read", never a small stack.
  if [[ -z "$peak" || "$peak" == 0 ]]; then
    failed=1
    echo "::error::$screen gave no reading: the app crashed, or did not start."
    peak="no reading"
  elif (( peak > limit_kb )); then
    failed=1
    echo "::error::$screen uses $peak KB of main-thread stack (limit $limit_kb KB). Build its largest view in separate parts: see WorkSessionDestinationContent.body."
    peak="$peak KB, too much"
  else
    peak="$peak KB"
  fi
  printf '%-22s %s\n' "$screen" "$peak"
  echo "| $screen | $peak |" >> "$summary"
done
xcrun simctl terminate "$sim" "$bundle" >/dev/null 2>&1 || true
exit "$failed"
