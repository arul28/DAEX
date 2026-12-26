#!/usr/bin/env bash
# Prints what an ADE release needs to ship, and whether main's CI lets it tag.
#
#   bash scripts/release-tools/scope.sh
#   bash scripts/release-tools/scope.sh --log <surface> <baseline commit>
#
# Read-only. Prints one block per tier plus the ci-pass state of origin/main.
# With --log it lists the commits that a Cloudflare surface has not deployed.
set -ufo pipefail   # -f: the paths below hold * for git, not for the shell
REPO="${GH_REPO:-arul28/DAEX}"

# A surface's inputs are its filter in main's deploy-web.yml, one per line.
surface_paths() {
  git show origin/main:.github/workflows/deploy-web.yml | awk -v surface="$1:" '
    done { next }
    inside && $1 == "-" { gsub(/["\047]/, "", $2); print ":(glob)" $2; next }
    inside && NF && $1 !~ /^#/ { done = 1 }
    /^ +filters:/ { filters = 1 }
    filters && NF == 1 && $1 == surface { inside = 1 }'
}
if [ "${1:-}" = --log ]; then
  paths="$(surface_paths "${2:?name a surface}")"
  [ -n "$paths" ] || { echo "deploy-web.yml has no filter named $2" >&2; exit 1; }
  git log --oneline "${3:?name the baseline commit}..origin/main" -- $paths
  exit
fi

git fetch origin --tags --prune -q

# Desktop: product files changed since the newest stable tag. Beta tags
# (vX.Y.Z-beta.N) are not releases of the stable tier, and git's version sort
# puts v1.2.127-beta.3 above v1.2.127, so they are filtered out.
DESKTOP_LAST_TAG="$(git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1)"
desktop_changes="$(git diff --name-only "$DESKTOP_LAST_TAG..origin/main" -- \
  apps/desktop apps/ade-cli packages \
  .github/workflows/release.yml .github/workflows/release-core.yml \
  .github/workflows/release-publish.yml .github/workflows/update-brew-tap.yml \
  .github/workflows/publish-runtime-packages.yml \
  package.json | wc -l | tr -d ' ')"
next_desktop="$(echo "${DESKTOP_LAST_TAG#v}" | awk -F. '{printf "v%d.%d.%d", $1, $2, $3 + 1}')"

# iOS: files changed since the newest ios-v*-build* tag.
IOS_LAST_TAG="$(git tag --list 'ios-v*-build*' --sort=-creatordate | head -n 1)"
# A change to the Xcode project that only sets MARKETING_VERSION is the
# version bump each stable makes after its build: bookkeeping, not a change
# to ship, so it does not count.
ios_files="$(git diff --name-only "$IOS_LAST_TAG..origin/main" -- apps/ios)"
PBXPROJ=apps/ios/ADE.xcodeproj/project.pbxproj
# Capture the whole diff first: under pipefail, an early `grep -q` exit can
# SIGPIPE the writer, and the negated pipeline would read that as "version
# only". An empty or failed diff keeps the project counted.
if grep -qxF "$PBXPROJ" <<< "$ios_files"; then
  pbx_lines="$(git diff -U0 "$IOS_LAST_TAG..origin/main" -- "$PBXPROJ" \
    | grep -E '^[-+]' | grep -vE '^(\+\+\+|---) ')"
  if [ -n "$pbx_lines" ] && ! grep -qv 'MARKETING_VERSION = ' <<< "$pbx_lines"; then
    ios_files="$(grep -vxF "$PBXPROJ" <<< "$ios_files")"
  fi
fi
ios_changes="$(grep -c . <<< "$ios_files")"

echo "desktop: changed_files=$desktop_changes since=$DESKTOP_LAST_TAG next=$next_desktop"
echo "ios:     changed_files=$ios_changes since=$IOS_LAST_TAG"

# Cloudflare: each surface's baseline is the newest deploy-web.yml run on main
# whose job for that surface succeeded. A surface with no successful job in
# the scanned runs has not changed in that window (its job is path-filtered),
# so its baseline is the run of the last commit that changed it: deployed
# there means unchanged since. A failed or missing job there stays UNKNOWN.
surfaces="website webclient account-directory webhook-relay tunnel-relay password-key-service push-relay"
found=""   # "name=sha" pairs; bash 3.2 (macOS) has no associative arrays
base_of() { for p in $found; do [ "${p%%=*}" = "$1" ] && { echo "${p#*=}"; return; }; done; }
for run in $(gh run list --repo "$REPO" --workflow deploy-web.yml --branch main \
  --json databaseId,headSha --limit 60 --jq '.[] | "\(.databaseId)=\(.headSha)"'); do
  id="${run%%=*}"
  ok="$(gh run view "$id" --repo "$REPO" --json headSha,jobs \
    --jq '.headSha as $s | [.jobs[] | select(.conclusion=="success") | .name + "=" + $s] | join(" ")')"
  for pair in $ok; do
    name="${pair%%=*}"
    [ -z "$(base_of "$name")" ] && found="$found $pair"
  done
  all=1
  for s in $surfaces; do [ -z "$(base_of "$s")" ] && all=0; done
  [ "$all" = 1 ] && break
done
for s in $surfaces; do
  paths="$(surface_paths "$s")"
  if [ -z "$paths" ]; then
    echo "cloudflare $s: no filter in deploy-web.yml -> reconcile (gh workflow run deploy-web.yml)"
    continue
  fi
  b="$(base_of "$s")"
  if [ -z "$b" ]; then
    last="$(git log -n 1 --format=%H origin/main -- $paths)"
    if [ -n "$last" ]; then
      for id in $(gh run list --repo "$REPO" --workflow deploy-web.yml --commit "$last" \
        --json databaseId --jq '.[].databaseId' 2>/dev/null); do
        if [ "$(gh run view "$id" --repo "$REPO" --json jobs \
          --jq "[.jobs[] | select(.name==\"$s\" and .conclusion==\"success\")] | length")" != 0 ]; then
          b="$last"
          break
        fi
      done
    fi
  fi
  if [ -z "$b" ]; then
    echo "cloudflare $s: baseline=UNKNOWN -> reconcile (gh workflow run deploy-web.yml)"
  else
    n="$(git log --oneline "$b..origin/main" -- $paths | wc -l | tr -d ' ')"
    echo "cloudflare $s: baseline=${b:0:9} undeployed_commits=$n"
  fi
done

# The tag borrows the last code commit's ci-pass. Check it before writing notes.
main_sha="$(git rev-parse origin/main)"
ci="$(gh api "repos/$REPO/commits/$main_sha/check-runs" \
  --jq '[.check_runs[] | select(.name=="ci-pass")] | last | "\(.status) \(.conclusion)"' 2>/dev/null)"
echo "main ${main_sha:0:9} ci-pass: ${ci:-missing}"
