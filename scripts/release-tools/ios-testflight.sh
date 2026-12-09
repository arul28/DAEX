#!/usr/bin/env bash
# Builds, uploads and distributes one TestFlight build of ADE, then tags it.
#
#   bash scripts/release-tools/ios-testflight.sh <marketing-version> <build-number> <release-sha>
#
# Run from the repo root with <release-sha> checked out, on macOS. Uploads the
# archive's dSYMs to Sentry and PostHog (upload-ios-dsyms.sh says where the tokens come
# from). The app's PostHog project token (public, phc_) is
# ADE_POSTHOG_PROJECT_TOKEN from the environment, else the ADE secret of that
# name; ADE_POSTHOG_HOST likewise, optional. A build without it sends no
# product analytics at all, so the archive stops without one
# (ADE_IOS_ALLOW_NO_ANALYTICS=1 builds anyway). Safe to rerun:
# an IPA already exported for this build is reused, and a build already in App
# Store Connect is not uploaded again. App Store Connect often answers with 5xx
# errors and timeouts; every ASC call is retried, so do not wrap this in
# `timeout` (macOS has none) and do not retype its steps by hand.
set -euo pipefail
MV="${1:?usage: ios-testflight.sh <marketing-version> <build-number> <release-sha>}"
BN="${2:?build number}"
SHA="${3:?release sha}"
APP=6762759870
BETA_APP=6829373114 # ADE Beta (com.ade.ios.beta), only read for its build numbers
OUT=".ade/tmp/ios-testflight-$MV-build$BN"
export ASC_TIMEOUT="${ASC_TIMEOUT:-120s}"
log() { echo "[ios $(date +%H:%M:%S)] $*" >&2; }

# retry <attempts> <cmd...>: reruns on any failure, 60 s apart. Output of the
# last attempt goes to stdout.
retry() {
  local n="$1"; shift
  local i out
  for i in $(seq 1 "$n"); do
    if out="$("$@" 2>&1)"; then echo "$out"; return 0; fi
    log "attempt $i/$n failed: $(echo "$out" | tail -1 | cut -c1-160)"
    [ "$i" -lt "$n" ] && sleep 60
  done
  echo "$out"; return 1
}

# with_secrets NAME... -- cmd...: runs cmd with those ADE secrets in its
# environment. An agent shell cannot `secrets get` (it answers nothing there),
# so cmd runs under `secrets exec`, given only the names this project has (it
# refuses a missing one, and the PostHog host and dSYM key are optional). That
# caps cmd at 60 minutes and exits 0 whatever cmd did, so only the archive and
# the dSYM upload run under it, never the waits for Apple, and cmd's own exit
# code is read from its report. Names already in the environment are not asked for.
secrets_cli() { command -v daex > /dev/null 2>&1 && echo daex || { command -v ade > /dev/null 2>&1 && echo ade; } || true; }
with_secrets() {
  local names=() pass=() cli listed name report
  while [ "$1" != "--" ]; do names+=("$1"); shift; done
  shift
  cli="$(secrets_cli)"
  if [ -n "$cli" ]; then
    listed="$("$cli" secrets list --json 2> /dev/null | jq -r '.. | objects | .name? // empty' 2> /dev/null || true)"
    for name in "${names[@]}"; do
      [ -z "${!name:-}" ] && grep -qxF "$name" <<< "$listed" && pass+=(--env "$name")
    done
  fi
  [ "${#pass[@]}" -eq 0 ] && { "$@"; return; }
  report="$("$cli" secrets exec --timeout 60m "${pass[@]}" -- "$@")" || return 1
  jq -j '.stdout // ""' <<< "$report"
  jq -j '.stderr // ""' <<< "$report" >&2
  [ "$(jq -r '.timedOut' <<< "$report")" = true ] && log "stopped after 60 minutes under secrets exec: $*"
  return "$(jq -r '.exitCode // 1' <<< "$report")"
}

[ "$(uname -s)" = Darwin ] || { echo "iOS releases need a macOS host"; exit 1; }
[ "$(git rev-parse HEAD)" = "$(git rev-parse "$SHA")" ] || { echo "check out $SHA first"; exit 1; }
# The Duo layout and the other iOS 27 code sit behind `#if compiler(>=6.4)`.
# An older Xcode still builds the app, but without them, so stop here.
swift_version="$(xcrun swift -version 2>&1 | sed -nE 's/.*Apple Swift version ([0-9]+\.[0-9]+).*/\1/p' | head -1)"
awk -v v="${swift_version:-0.0}" 'BEGIN { split(v, a, "."); exit !(a[1] > 6 || (a[1] == 6 && a[2] >= 4)) }' \
  || { echo "Xcode builds with Swift ${swift_version:-?}; ADE needs Swift 6.4 or newer (Xcode 27). Older compilers leave out the Duo layout and the other iOS 27 code."; exit 1; }

C=~/.asc/config.json
KP="$(jq -r '.profiles.ade.keyPath // .keyPath // .privateKeyPath // .private_key_path // empty' "$C")"
KI="$(jq -r '.profiles.ade.keyId // .keyId // .key_id // empty' "$C")"
IS="$(jq -r '.profiles.ade.issuerId // .profiles.ade.issuer_id // .issuerId // .issuer_id // empty' "$C")"
[ -n "$KP" ] && [ -n "$KI" ] && [ -n "$IS" ] || { echo "ASC key path/id/issuer missing from $C"; exit 1; }
AUTH=(--xcodebuild-flag=-allowProvisioningUpdates
  --xcodebuild-flag=-authenticationKeyPath "--xcodebuild-flag=$KP"
  --xcodebuild-flag=-authenticationKeyID "--xcodebuild-flag=$KI"
  --xcodebuild-flag=-authenticationKeyIssuerID "--xcodebuild-flag=$IS")
mkdir -p "$OUT"

find_build() {
  asc builds list --app "$APP" --version "$MV" --platform IOS --limit 20 \
    | jq -r --arg b "$BN" '.data[] | select(.attributes.version == $b) | "\(.id) \(.attributes.processingState)"' | head -n 1
}
existing="$(retry 5 find_build || true)"

if [ -z "$existing" ]; then
  # ADE and ADE Beta share one build-number sequence
  # (docs/features/sync-and-multi-device/ios-companion.md),
  # so MIN_SUPPORTED_MOBILE_APP_BUILD means the same for both. A new build here
  # must not fall below an ADE Beta build.
  beta_json="$(retry 5 asc builds next-build-number --app "$BETA_APP" --version "$MV" --platform IOS --output json)" \
    || { echo "could not read ADE Beta's next build number: $(echo "$beta_json" | tail -1)"; exit 1; }
  beta_next="$(printf '%s' "$beta_json" | jq -r '.. | objects | select(has("nextBuildNumber")) | .nextBuildNumber' | tail -n1)"
  if [[ "$beta_next" =~ ^[0-9]+$ ]] && [ "$BN" -lt "$beta_next" ]; then
    echo "build $BN is below ADE Beta's next build number $beta_next; use the higher of both apps' next numbers"
    exit 1
  fi
  if [ ! -s "$OUT/ADE.ipa" ] && [ -z "${ADE_POSTHOG_PROJECT_TOKEN:-}" ] && [ -z "${IOS_TESTFLIGHT_ARCHIVE_ONLY:-}" ] && [ -n "$(secrets_cli)" ]; then
    # Archive and export in a second run of this script, with the PostHog
    # secrets passed in (see with_secrets); it stops once the IPA is made.
    with_secrets ADE_POSTHOG_PROJECT_TOKEN ADE_POSTHOG_HOST -- env IOS_TESTFLIGHT_ARCHIVE_ONLY=1 bash "$0" "$MV" "$BN" "$SHA"       || { echo "the archive step failed (logs: $OUT/archive.log, $OUT/export.log)"; exit 1; }
    [ -s "$OUT/ADE.ipa" ] || { echo "the archive step made no IPA (logs: $OUT/archive.log, $OUT/export.log)"; exit 1; }
  fi
  if [ ! -s "$OUT/ADE.ipa" ]; then
    # PostHog, the same scheme as ios-testflight-ci.sh: the values stay in
    # environment variables and the xcconfig only names them.
    ade_secret() { command -v ade > /dev/null 2>&1 && ade secrets get "$1" --text 2> /dev/null || true; }
    [ -n "${ADE_POSTHOG_PROJECT_TOKEN:-}" ] || ADE_POSTHOG_PROJECT_TOKEN="$(ade_secret ADE_POSTHOG_PROJECT_TOKEN)"
    [ -n "${ADE_POSTHOG_HOST:-}" ] || ADE_POSTHOG_HOST="$(ade_secret ADE_POSTHOG_HOST)"
    if [ -z "${ADE_POSTHOG_PROJECT_TOKEN:-}" ]; then
      if [ "${ADE_IOS_ALLOW_NO_ANALYTICS:-}" != 1 ]; then
        echo "no ADE_POSTHOG_PROJECT_TOKEN (environment or ADE secret): this build would send no product analytics. Set it, or ADE_IOS_ALLOW_NO_ANALYTICS=1 to build anyway"
        exit 1
      fi
      # The validator refuses a host with no token.
      ADE_POSTHOG_HOST=""
    fi
    printf '%s\n%s\n' "${ADE_POSTHOG_PROJECT_TOKEN:-}" "${ADE_POSTHOG_HOST:-}" \
      | /bin/sh apps/ios/Scripts/validate-posthog-project-token.sh --stdin
    export ADE_POSTHOG_PROJECT_TOKEN_SECRET="${ADE_POSTHOG_PROJECT_TOKEN:-}" ADE_POSTHOG_HOST_SECRET="${ADE_POSTHOG_HOST:-}"
    POSTHOG_XCCONFIG="$OUT/posthog.xcconfig"
    # shellcheck disable=SC2016 # Xcode expands these, not the shell.
    {
      printf '%s\n' 'ADE_POSTHOG_PROJECT_TOKEN = $(ADE_POSTHOG_PROJECT_TOKEN_SECRET)'
      printf '%s\n' 'ADE_POSTHOG_HOST = $(ADE_POSTHOG_HOST_SECRET)'
    } > "$POSTHOG_XCCONFIG"
    log "archiving (logs: $OUT/archive.log)"
    asc xcode archive --project apps/ios/ADE.xcodeproj --scheme ADE --configuration Release --clean \
      --archive-path "$OUT/ADE.xcarchive" --overwrite --output json \
      --xcodebuild-flag=-destination --xcodebuild-flag=generic/platform=iOS "${AUTH[@]}" \
      --xcodebuild-flag=-xcconfig "--xcodebuild-flag=$POSTHOG_XCCONFIG" \
      "--xcodebuild-flag=CURRENT_PROJECT_VERSION=$BN" "--xcodebuild-flag=MARKETING_VERSION=$MV" \
      > "$OUT/archive.log" 2>&1
    rm -f "$POSTHOG_XCCONFIG"
    unset ADE_POSTHOG_PROJECT_TOKEN_SECRET ADE_POSTHOG_HOST_SECRET
    log "exporting (logs: $OUT/export.log)"
    asc xcode export --archive-path "$OUT/ADE.xcarchive" --export-options apps/ios/ExportOptions.auto.plist \
      --ipa-path "$OUT/ADE.ipa" --overwrite --output json "${AUTH[@]}" > "$OUT/export.log" 2>&1
  fi
  [ -n "${IOS_TESTFLIGHT_ARCHIVE_ONLY:-}" ] && exit 0

  log "inspecting the IPA"
  T="$OUT/ipa-check"; rm -rf "$T"; mkdir -p "$T"; ditto -x -k "$OUT/ADE.ipa" "$T"
  for p in Payload/ADE.app Payload/ADE.app/AppClips/ADEClip.app Payload/ADE.app/PlugIns/ADEWidgets.appex; do
    [ -f "$T/$p/Info.plist" ] || { echo "IPA is missing $p"; exit 1; }
    got="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$T/$p/Info.plist") $(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$T/$p/Info.plist")"
    [ "$got" = "$MV $BN" ] || { echo "$p is $got, expected $MV $BN"; exit 1; }
  done
  # The App Store app shipped for weeks with an empty token and sent nothing.
  if [ "${ADE_IOS_ALLOW_NO_ANALYTICS:-}" != 1 ]; then
    ph_token="$(/usr/libexec/PlistBuddy -c 'Print :ADEPostHogProjectToken' "$T/Payload/ADE.app/Info.plist" 2> /dev/null || true)"
    [[ "$ph_token" == phc_* ]] || { echo "the IPA's ADEPostHogProjectToken is not a phc_ token: it would send no product analytics (delete $OUT/ADE.ipa and rerun with the token set)"; exit 1; }
  fi
  rm -rf "$T"

  log "validating with Apple"
  validate() {
    API_PRIVATE_KEYS_DIR="$(dirname "$KP")" xcrun altool --validate-app --type ios \
      --file "$OUT/ADE.ipa" --apiKey "$KI" --apiIssuer "$IS"
  }
  retry 5 validate > "$OUT/validate.log" || { tail -20 "$OUT/validate.log"; exit 1; }

  log "uploading"
  retry 8 asc builds upload --app "$APP" --ipa "$OUT/ADE.ipa" | tail -2
fi

# Every rerun uploads again: that is how a failed upload is retried.
with_secrets SENTRY_AUTH_TOKEN ADE_POSTHOG_FULL_ACCESS_ACCOUNT_TOKEN -- bash scripts/release-tools/upload-ios-dsyms.sh "$OUT/ADE.xcarchive" || true

log "waiting for processing"
for i in $(seq 1 60); do
  existing="$(find_build 2>/dev/null || true)"
  case "$existing" in
    *" VALID") break ;;
    *INVALID|*FAILED) echo "build $BN processing: $existing"; exit 1 ;;
  esac
  sleep 45
done
case "$existing" in *" VALID") ;; *) echo "build $BN not VALID after 45 min: '$existing'"; exit 1 ;; esac
BID="${existing%% *}"
log "build $BN is VALID ($BID)"

retry 10 asc builds update --build-id "$BID" --uses-non-exempt-encryption=false > /dev/null

groups="$(retry 10 asc testflight groups list --app "$APP" --paginate)"
# An internal group with access to every build gets the build from Apple by
# itself, sometimes 30 minutes after it is VALID, and refuses an explicit add
# (as "no resource of type 'builds'" until then). Do the other groups first,
# so a slow link never holds them up, and give those up to 45 minutes.
for gid in $(echo "$groups" | jq -r '[.data[] | {id, auto: (.attributes.hasAccessToAllBuilds == true)}] | sort_by(.auto) | .[].id'); do
  name="$(echo "$groups" | jq -r --arg g "$gid" '.data[] | select(.id == $g) | .attributes.name')"
  auto="$(echo "$groups" | jq -r --arg g "$gid" '.data[] | select(.id == $g) | .attributes.hasAccessToAllBuilds == true')"
  group_has_build() {
    asc testflight groups links view --group-id "$gid" --type builds --paginate 2>/dev/null \
      | jq --arg b "$BID" '[.data[] | select(.id == $b)] | length' 2>/dev/null || echo 0
  }
  has="$(group_has_build)"
  if [ "${has:-0}" -lt 1 ] && [ "$auto" = true ]; then
    log "waiting for Apple to give $name the build (it has access to every build)"
    for i in $(seq 1 90); do
      has="$(group_has_build)"; [ "${has:-0}" -ge 1 ] && break; sleep 30
    done
  elif [ "${has:-0}" -lt 1 ]; then
    # An internal group that receives every build refuses an explicit add; that is fine.
    for i in $(seq 1 10); do
      out="$(asc builds add-groups --build-id "$BID" --group "$gid" --submit --confirm 2>&1 || true)"
      echo "$out" | grep -qE '"action":"added"|Cannot add internal group' && break
      log "add $name attempt $i: $(echo "$out" | tail -1 | cut -c1-160)"; sleep 45
    done
    for i in $(seq 1 10); do
      has="$(group_has_build)"; [ "${has:-0}" -ge 1 ] && break; sleep 30
    done
  fi
  testers="$(retry 5 asc testflight groups links view --group-id "$gid" --type betaTesters --paginate | jq '.data | length')"
  [ "${has:-0}" -ge 1 ] || { echo "group $name does not have build $BN"; exit 1; }
  log "group $name: testers=$testers has build"
done
retry 5 asc builds build-beta-detail view --build-id "$BID" | jq -c '.data.attributes'

TAG="ios-v$MV-build$BN"
git rev-parse -q --verify "refs/tags/$TAG" > /dev/null || git tag -a "$TAG" "$SHA" -m "iOS $MV build $BN"
git push -q origin "$TAG" 2>&1 | grep -v '^remote' || true
log "IOS DONE: $MV ($BN) build $BID, tagged $TAG"
