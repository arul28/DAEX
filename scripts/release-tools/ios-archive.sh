#!/usr/bin/env bash
# Archives and exports one App Store build of ADE to <out>/ADE.ipa. Run by
# ios-testflight.sh, under `secrets exec` when the PostHog token has to come
# from a DAEX secret (see with_secrets in ios-release-lib.sh).
#
#   bash scripts/release-tools/ios-archive.sh <marketing-version> <build-number> <out-dir>
#
# The app's PostHog project token (public, phc_) is ADE_POSTHOG_PROJECT_TOKEN
# from the environment, else the ADE secret of that name; ADE_POSTHOG_HOST
# likewise, optional. A build without it sends no product analytics at all, so
# this stops without one (ADE_IOS_ALLOW_NO_ANALYTICS=1 builds anyway).
set -euo pipefail
MV="${1:?usage: ios-archive.sh <marketing-version> <build-number> <out-dir>}"
BN="${2:?build number}"
OUT="${3:?out dir}"
# shellcheck source=scripts/release-tools/ios-release-lib.sh
. "$(dirname "$0")/ios-release-lib.sh"
asc_auth_flags
mkdir -p "$OUT"

# PostHog, the same scheme as ios-testflight-ci.sh: the values stay in
# environment variables and the xcconfig only names them.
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
  --xcodebuild-flag=-destination --xcodebuild-flag=generic/platform=iOS "${ASC_AUTH[@]}" \
  --xcodebuild-flag=-xcconfig "--xcodebuild-flag=$POSTHOG_XCCONFIG" \
  "--xcodebuild-flag=CURRENT_PROJECT_VERSION=$BN" "--xcodebuild-flag=MARKETING_VERSION=$MV" \
  > "$OUT/archive.log" 2>&1
rm -f "$POSTHOG_XCCONFIG"
log "exporting (logs: $OUT/export.log)"
asc xcode export --archive-path "$OUT/ADE.xcarchive" --export-options apps/ios/ExportOptions.auto.plist \
  --ipa-path "$OUT/ADE.ipa" --overwrite --output json "${ASC_AUTH[@]}" > "$OUT/export.log" 2>&1
