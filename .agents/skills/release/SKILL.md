---
name: release
description: 'DAEX release conductor: detect whether desktop, iOS, and/or the Cloudflare web tier actually changed, bump desktop patch versions, give each stable that ships iOS the next iPhone marketing version (one build to every TestFlight group and to App Store review), ship desktop through the GitHub Actions release workflow, distribute TestFlight builds to all beta users, and reconcile every Cloudflare surface (Pages web client, the six Workers, D1 migrations, R2 buckets and lifecycle rules, Durable Object migration tags, cron triggers, vars and secrets) against what actually exists in the Cloudflare account.'
---

# DAEX Release

## Linux desktop release evidence

For a desktop release, verify the Linux AppImage and deb for both architectures,
checksums and architecture-specific updater metadata. Follow the installed-host
evidence matrix in `docs/development/linux-support.md`; report missing real-host
proof, and do not treat an extracted AppImage container smoke as FUSE, sandbox,
Wayland or installed-package proof. The deb update path offers a download.


DAEX ships three independent tiers: **desktop** (GitHub Actions, macOS, Windows and Linux),
**iOS** (TestFlight, built on this Mac), and **Cloudflare** (the web client and
six Workers, deployed by `deploy-web.yml` on every push to `main`).

The mechanical steps are scripts. **Run them; do not retype their commands.**
Every hand-typed step in past releases is where the mistakes came from.

| Script | Does |
|---|---|
| `bash scripts/release-tools/scope.sh` | What each tier needs to ship, and `main`'s `ci-pass` |
| `bash scripts/release-tools/betas.sh` | Optional Sentry diagnostics across published betas. Ignore its promotion recommendation for release selection. |
| `node scripts/release-tools/beta-gate.mjs <beta tag>` | Optional Sentry diagnostics for one beta. Exit 0 means pass, 1 means findings and 2 means unavailable. |
| `bash scripts/release-tools/verify-desktop-draft.sh <version>` | Checks the desktop draft; prints `DRAFT OK` or each problem |
| `bash scripts/release-tools/ios-testflight.sh <mv> <build> <sha>` | Archive → export → inspect → validate → upload → dSYMs to Sentry → wait → groups → tag. Resumable; retries every App Store Connect call. The dSYM upload needs an `ade-app` Sentry token (`SENTRY_AUTH_TOKEN` env or DAEX secret); a `WARNING: Sentry dSYM upload FAILED` line means iOS reports for that build stay unsymbolicated, so rerun. The archive needs the public PostHog token (`ADE_POSTHOG_PROJECT_TOKEN` env or DAEX secret) and stops without it; the IPA check refuses an app with no `phc_` token |
| `ios-testflight.yml` (CI, `scripts/release-tools/ios-testflight-ci.sh`) | Runs by itself after each beta that changed iOS: builds the separate **DAEX Beta** app (`com.ade.ios.beta`, `Beta` configuration) on a GitHub Mac, gives it to that app's Internal Testers and, after Apple's beta review, its Public Beta link, tags `ios-beta-v<mv>-build<n>`. It never touches the normal app. A failure opens the "iOS TestFlight failed" issue and never blocks the desktop beta. `gh workflow run ios-testflight.yml -f dry_run=true` archives and exports without uploading |

`reference.md` in this folder is the long form: incident history, the full
Cloudflare account checklist, and recovery detail. Read the section named below
only when a step goes off the happy path.

## Hard rules

- **Nothing changed → do nothing.** No release just to bump numbers.
- **Tiers are independent.** Ship only the tiers that changed. Never wait on one
  tier to start another; run long waits in the background and keep going.
- **Desktop bumps the patch only** (`v1.2.108 → v1.2.109`).
- **Each stable that ships iOS bumps the iPhone marketing version itself**
  (`1.1.11 → 1.1.12`), with no owner sign-off. Apple closes a version to new
  builds once it is approved (upload errors 90062 and 90186), so only a new
  version takes a new build. The build number is App Store Connect's next
  one. Build once; that one build goes to every TestFlight group (the public
  link group goes to Apple's beta review) and to App Store review. The one
  exception: when the newest version is still waiting for review or in review
  (step 1), keep its version, give TestFlight the build only, and never touch
  that submission.
- **Pin a green desktop commit.** Normally promote a published beta. When
  the owner requests an immediate or forced stable cut, pin the requested
  fixes on green `origin/main` and proceed immediately. Neither path requires
  Sentry diagnostics, a beta launch or a waiting period.
- **Desktop builds only in GitHub Actions.** Never build, sign or upload desktop
  assets from this machine.
- **Never publish a draft that `verify-desktop-draft.sh` rejects.** npm versions
  published on undraft are permanent.
- **Every iOS build includes the app, widgets and App Clip.** The script refuses
  an IPA missing any of them.
- **The iPhone minimum never passes the normal app.** Machines refuse iPhone
  builds older than `MIN_SUPPORTED_MOBILE_APP_VERSION` /
  `MIN_SUPPORTED_MOBILE_APP_BUILD` (`apps/desktop/src/shared/syncMobileCompatibility.ts`).
  A raise reaches Beta machines first, but the normal DAEX app only gets builds
  here. A minimum above its newest build locks it out of every machine running
  that code until its next build. Step 1 checks it.
- **A blocked tier is reported as blocked**, with the failing check and the
  recovery command. Never call it skipped, and never call the release done.

## The run

### 1. Scope (2 min)

```bash
git checkout main && git pull --ff-only
bash scripts/release-tools/scope.sh
```

- desktop `changed_files > 0` → desktop is in scope; the next tag is printed.
- ios `changed_files > 0` → iOS is in scope. First find the newest DAEX
  version on App Store Connect, `<previous mv>`, and its state. The list is
  not sorted, so sort it:
  `asc versions list --app 6762759870 --platform IOS --limit 200 --output json | jq -c '[.data[].attributes | {v: .versionString, state: .appStoreState}] | sort_by(.v | split(".") | map(tonumber)) | last'`.
  If Apple approved it (`READY_FOR_SALE`, `PENDING_DEVELOPER_RELEASE`,
  `PROCESSING_FOR_APP_STORE`), the marketing version `<mv>` is the patch
  above it. Otherwise that version is still open and `<mv>` is
  `<previous mv>` itself: in `WAITING_FOR_REVIEW` or `IN_REVIEW`, give its
  TestFlight groups a build only, skip the App Store steps in step 3, and
  never touch the submission in review; in any other state (not submitted
  yet, or rejected), step 3 attaches the new build to it and submits it.
  The build number is the higher of `asc builds next-build-number ... --platform IOS`
  for DAEX (`6762759870`) at `<previous mv>` and DAEX Beta (`6829373114`) at
  the Xcode project's `MARKETING_VERSION`: both apps share one sequence, so
  the minimum check below works for both. Never ask for a version with no
  builds yet: it answers 1.
- **iPhone minimum check.** Read `MIN_SUPPORTED_MOBILE_APP_VERSION` and
  `MIN_SUPPORTED_MOBILE_APP_BUILD` in the commit you release. The normal app's
  newest build is the highest processed, unexpired one (`next-build-number`
  also counts uploads that never finished, so do not subtract one from it):
  `asc builds list --app 6762759870 --version <previous mv> --platform IOS --processing-state VALID --limit 50 --output json | jq '[.data[] | select(.attributes.expired | not) | .attributes.version | tonumber] | max'`.
  If the minimum is above it (a newer marketing version, or the same one with
  a higher build), iOS is in scope even when `scope.sh` says otherwise, the
  build must be at least the minimum, and the desktop draft stays a draft
  until that build reached every group (the one exception to independent
  tiers). Machines running a beta with that minimum already refuse the normal
  app, so do this release soon.
- any cloudflare line with `undeployed_commits > 0` or `UNKNOWN` → Cloudflare
  needs work (step 5).
- Nothing in scope → stop. Changes only under `docs/`, `changelog/`, `sdk/` do
  not count. SDK page or README updates ride on the SDK PR, never a desktop tag.

### 1b. Pin the desktop release commit

Fetch main and tags from origin. Use the desktop `since` and `next` tags
from `scope.sh` for the previous stable and the new patch version.
Resolve the previous stable to `PREV_SHA`. Resolve every stable tag matching
`^v[0-9]+\.[0-9]+\.[0-9]+$` and each candidate beta tag to its commit with
`git rev-parse --verify "refs/tags/$TAG^{commit}"` so annotated tags work too.

Apply these checks to every candidate before sorting betas or accepting a
specific tag. They also apply to an immediate cut from main.

- Exclude any commit with a stable tag. Require `CANDIDATE_SHA` to differ
  from `PREV_SHA` and `git merge-base --is-ancestor "$PREV_SHA" "$CANDIDATE_SHA"`
  to succeed.
- Require a nonempty diff from `PREV_SHA` to `CANDIDATE_SHA` over the exact
  `desktop_changes` paths in `scripts/release-tools/scope.sh`. Substitute
  the candidate for `origin/main` in that comparison. Only exit 1 from
  `git diff --quiet` indicates changes. Stop desktop selection on a lookup
  or comparison error.

Choose the release source before preparing the notes.

- **Immediate or forced stable cut requested by the owner.** Pin the eligible
  `RELEASE_SHA=$(git rev-parse --verify origin/main)`. Confirm the requested
  fixes are included. Proceed without waiting for a beta build or publication.
- **Normal release.** Fetch all pages with
  `gh api "repos/arul28/DAEX/releases?per_page=100" --paginate`. Keep only
  non-draft releases with a `published_at` timestamp whose entire `tag_name`
  matches `^v[0-9]+\.[0-9]+\.[0-9]+-beta\.[0-9]+$` and starts with the
  exact next tag from `scope.sh` followed by `-beta.`. This excludes previews
  such as `v1.2.156-beta.0.preview.1` and all other suffixes.
  Choose the newest eligible commit by `published_at` across all pages.
  An explicit owner selection must belong to the same eligible set.
  Pin the selected beta's commit as `RELEASE_SHA`.

If no eligible source exists or the requested source is ineligible, report
the reason and continue only with the other tiers.

For either source, verify `git merge-base --is-ancestor "$RELEASE_SHA" origin/main`
and check the latest main CI run on that exact SHA for a completed, successful
`ci-pass`. Stop desktop packaging if either check fails or is unavailable.
Keep the same SHA through the notes merge and tagging. Report the source,
commit and included PRs. Sentry diagnostics are optional and never gate the
release. Keep error reporting and symbol uploads enabled.

### 2. Release notes and docs drift (desktop only, ~10 min)

Write `changelog/v<V>.mdx` (copy the previous one's shape). The changelog nav
lists months, not versions, so also add the release to `changelog/<YYYY-MM>.mdx`
for the release month (create that page if this is the month's first release).
Update the "Latest release" card in `changelog/index.mdx`, and add the `## [<V>]`
section plus compare links to `CHANGELOG.md`.
Copy the shape, not the name: pages from before 2026-11-28 say "ADE". New
notes say "DAEX" (description `"Release notes for DAEX v<V>, <Month D, YYYY>"`,
first line `DAEX <V> ...`, feature names like "DAEX Cloud"), link
`github.com/arul28/DAEX`, and use no em or en dashes.

Then check the product docs, not just the changelog:

```bash
node scripts/docs-areas.mjs --changed --base v<previous-release>
```

It prints every docs area the release touched and the pages that belong to it.
For each area, update its pages or write one line in the release notes commit
message saying why it needs no change. A changelog entry is not a substitute:
the release gate exists because feature pages drift while changelogs stay
current.

These notes ship inside the app. On the first launch after a user installs
the update on that computer, What's new shows up to 3 catalogue pages they
have not seen, then an "And more" page with these notes for every version
since the one they came from (sections merged, an icon per section). A
stable build takes only `changelog/` from `main` and builds the code at
`$RELEASE_SHA`. **Merge the notes before step 3** so they reach this build.

- Use `## New`, `## Improved`, `## Fixed`, then platform sections
  (`## iOS`, `## Windows`). Other names still show, with a plain mark.
- One plain sentence per bullet, ending in its PR number, e.g. `(#1896)`.
  The app turns the numbers into links.
- Pages are optional. A release with no new page still shows the notes.
- New pages: list the merged PRs with a demo video or clean screenshots and
  tell the owner which would make a page. A page is an entry in
  `apps/desktop/src/renderer/components/announcements/announcementPages.ts`
  (its `added` date is the day it ships) plus a short file in `pages/`. Use
  real captures from the dev app, cropped to the feature, GIF or WebP in
  `pages/assets/`. Pages show by themselves for 45 days. Pages ship as app code. Merge new pages to `main`
  in a separate PR. They ship in the first stable build whose pinned commit
  includes that PR.

List the PRs from `git log v<previous-release>..$RELEASE_SHA`. Code merged
after the pinned commit waits for the next release.

```bash
node scripts/validate-docs.mjs
git commit -m "docs(release): v<V> release notes" && git push origin main
```

### 3. Start the release (desktop only)

Recheck the pinned commit's green `ci-pass` and confirm the notes are on
`main`. Push the stable tag once to start `release.yml`.

```bash
git tag v<V> "$RELEASE_SHA" && git push origin v<V>
```

Do not dispatch `release.yml` instead: the tag rule ("Protect release tags")
lets only an admin create a stable `v*` tag, so the workflow's own token is
refused (HTTP 422) at the publish step, and dispatching as well as pushing
starts two runs.

Right after (or right away on an iOS-only release), start iOS in the
background. It does not need the desktop draft. Betas go to the separate DAEX
Beta app from CI (`ios-testflight.yml`, `ios-beta-v*` tags). The normal app
(`com.ade.ios`) gets builds only here, from a stable release, and this script
gives the build to every group (Internal Testers, Friends, Public Beta).
`scope.sh` counts iOS changes since the newest `ios-v*-build*` tag, which only
the normal app's builds make.

```bash
IOS_SHA=$(git rev-parse origin/main)   # iOS is not promoted from a beta yet: main's head, the code scope.sh counted
git checkout $IOS_SHA
bash scripts/release-tools/ios-testflight.sh <mv> <build> $IOS_SHA   # run_in_background, timeout 120 min
```

Run it bare, not under `secrets exec`. The script passes in the secrets it
needs itself, around only the archive and the dSYM upload: `secrets exec`
stops a command after at most 60 minutes, and the waits for Apple can take
longer. A slow run can still outlast 120 minutes (up to 45 for processing and
30 for Apple to give an all-builds group the build); rerun the same command,
which picks up where it stopped. On a Windows machine, run it on a Mac with
`daex shell start --machine "<Mac>" --clone -- bash -lc '...'`.

The script passes `MARKETING_VERSION=<mv>` to the app, widgets and App Clip,
so the build does not wait for the version bump in the Xcode project. Upload
once; never upload a second build of the same release.

When the build is processed, send that same build to App Store review
(skip this when step 1 found `<previous mv>` still in review).
`release stage` makes the version, copies the previous version's text and
URLs and attaches the build. App Store Connect carries the screenshots, the
review details and the release setting over by itself; check them. A new
version also needs its own App Clip default experience, or the submit fails
with "You must provide a value for the relationship
'appClipDefaultExperience'". Copy the previous one's action, subtitle and
header image (`header-images view` gives the image URL). Put `asc`'s
checkpoint file outside the repository.

```bash
asc release stage --app 6762759870 --version <mv> --build <build id> \
  --copy-metadata-from <previous mv> --exclude-fields whatsNew --confirm \
  --checkpoint-file <scratch folder>/asc-stage.json
asc localizations list --version <version id> --output json   # its locales
asc localizations update --version <version id> --locale <locale> --whats-new "<the iOS release notes>"
asc app-clips default-experiences create --app-clip-id <clip id> --action OPEN --release-version-id <version id>
asc app-clips default-experiences localizations create --experience-id <new experience id> --locale en-US --subtitle "<previous subtitle>"
asc app-clips header-images create --localization-id <new localization id> --file <previous header image>.png
asc review submit --app 6762759870 --version-id <version id> --build <build id> --confirm   # prints the submission id
```

Then bump the version in a small PR (`/quality`, `/test`, `/ship`): set every
`MARKETING_VERSION` in `apps/ios/ADE.xcodeproj/project.pbxproj` to `<mv>`
(the project's Debug, Release and Beta, which the app and widgets inherit,
and the App Clip's own three). Betas after the stable build
that new version on the separate DAEX Beta app, which never goes to App
Review, so a version is always open for them. `scope.sh` does not count a
change to the Xcode project that only sets `MARKETING_VERSION`, so the bump
does not start another iOS release.

### 4. Desktop workflow (~30 min)

```bash
gh run list --repo arul28/DAEX --workflow release.yml --limit 2 --json databaseId,headBranch,status,conclusion
```

Poll it in the background. **The moment any job fails, read its log and act;
do not wait for the rest of the run.**

- Apple network errors (`NSURLErrorDomain`, `-1005`, staple `Error 68`, notary
  timeouts) are transient: `gh run rerun <id> --failed` once the run finishes.
  One narrow rerun; if it fails again, stop and report the job URL.
- Anything else is a real failure: stop and report it.

When the run is green:

```bash
bash scripts/release-tools/verify-desktop-draft.sh <V>                 # must print DRAFT OK
gh release edit v<V> --repo arul28/DAEX --draft=false --latest
```

Undraft also starts `cloud-template.yml`, which builds the DAEX Cloud computer template from this tag; it changes nothing else and a failure there blocks nothing. Undraft also starts `release-sync-rings.yml`, which runs `rollout-rings.mjs sync-auto-ring stable default <V>` (moves Stable's `default` only if a pin is marked auto; who gets fast layers is `policy --track stable --layer-percent N`, 0 by default) and never fails the release. Undraft starts `publish-runtime-packages.yml` and `update-brew-tap.yml`. Both
must succeed. npm can take ~10 minutes to show new versions after a successful
publish; the run log's `+ @daex-dev/runtime@<V>` lines are the proof. Done when
`npm view @daex-dev/runtime@<V> version` answers `<V>`.

A web or server feature that needs a newer cloud computer stays off until this
release's template is live for Stable: a merge puts the web app and the server
live at once, a new cloud computer still runs the last release. Claude and
ChatGPT plans on Cloud wait by themselves (`apps/account-directory/src/cloud/planSwitch.ts`).

DAEX Cloud Macs update themselves from their channel's feed (stable for a stable
release, the Beta feed for a beta) at their first idle moment. Rebuilding the channel's Mac
template is optional; it lets a new lane skip that first update and get the
release's drive scripts: `daex secrets exec --env nomac_key -- sh -c 'NOMAC_API_KEY="$nomac_key" node infra/ade-cloud-mac/build-template.mjs --drive adem:template:<channel> --version <V>'`,
then `daex secrets exec --env CLOUD_OWNER_TOKEN -- node scripts/cloud-owner.mjs mac-template <channel> --drive adem:template:<channel>` (owner's call: it changes a server setting). Leave `--min-version` out: it raises the floor that makes every older Mac update before it starts, while the person waits. Raise it only when a breaking change needs it, never for a routine release.

### 5. Cloudflare

The public site (`website`) deploys independently of the Pages client
(`webclient`). Use the root Wrangler install and the separate `apps/web`
lockfile. Run production through `deploy-web.yml` on main so only that build
gets the marketing analytics settings. Verify the homepage, `/docs/welcome`,
`/download/windows`, `/open` and the Apple association file on the serving
hosts. See [site deployment and rollback](../../../apps/web/README.md#cloudflare-deployment).

When `scope.sh` shows every surface at `undeployed_commits=0`, CI already
deployed everything. Spot-check and move on:

```bash
for w in ade-account-directory-production ade-github-webhook-relay ade-tunnel-relay ade-push-relay; do
  echo "$w $(curl -fsS -m 10 https://$w.arulsharma1028.workers.dev/health | head -c 160)"; done
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://ade-account-directory-production.arulsharma1028.workers.dev/diagnostics/upload   # 400 = R2 bound
```

When a surface has undeployed commits or an `UNKNOWN` baseline, find its
failed `deploy-web.yml` job and rerun it (`gh run rerun <id> --failed`), or
dispatch a full reconcile with `gh workflow run deploy-web.yml`. Then follow
**reference.md → Phase 5.5** (account drift checks, migrations, verification,
rollback). Never deploy with raw `wrangler deploy`; the package scripts own the
migrations and preflights.

### 6. Report

One short block:

- desktop: tag, promoted beta or pinned main SHA, release URL, asset count, `DRAFT OK`,
  npm + brew status
- iOS: `<mv> (<build>)`, build id, each group with testers and the build,
  the public group's beta review state, the App Store submission id, and the
  version bump PR
- Cloudflare: one line per surface — deployed by CI / rerun / unchanged, and
  what was checked
- anything blocked: the failing check and the recovery command
- repo clean and on `main`

## When something fails

| Symptom | Do |
|---|---|
| `main`'s `ci-pass` red before notes | Read the failed job. Flaky → rerun it. Secret-scan false positive → allowlist it in `.gitleaks.toml` in a PR. Real → stop. |
| Release `verify` job fails | Get `ci-pass` green on the same SHA, then `gh run rerun <id> --failed`. |
| A failed release left its tag behind | `release-publish.yml` creates the tag before the draft. To build again at a different commit, delete the private draft and the tag first: `gh release delete v<V> --repo arul28/DAEX --yes` (drafts only; never a public release), then `git push origin :refs/tags/v<V>`. |
| No beta to promote | For a normal release check the **Beta build failed** issue. Run `gh workflow run beta.yml -f force=true` only when asked to force a beta. An owner-requested immediate stable cut uses green main directly. |
| Optional `beta-gate.mjs` exits 2 | Report diagnostics unavailable. Continue the release. |
| Publish step: `Reference update failed (HTTP 422)` | The run tried to create the stable tag itself. Push `v<V>` at the run's commit (step 3), then `gh run rerun <id> --failed`. |
| Mac job: Apple network error | `gh run rerun <id> --failed`, once. |
| Notarization stuck > 15 min | `gh run cancel <id>`, then `gh run rerun <id> --failed`. |
| `verify-desktop-draft.sh` fails | Keep the draft private. reference.md → "Draft release verification". |
| npm publish run fails | Rerun `publish-runtime-packages.yml` for the same tag; it skips what already landed. |
| `ios-testflight.sh` fails or is killed | Rerun the same command. It reuses the IPA and skips the upload if App Store Connect has the build. |
| "needs too much main-thread stack" | `scripts/ci/ios-main-stack.sh` stops both TestFlight scripts before the archive: its log names each screen. "uses N KB": that screen would crash phones; split its largest view (docs/features/sync-and-multi-device/ios-companion.md, "Main-thread stack") and never raise the limit to get a build out. "gave no steady reading": the app crashed, froze or did not start on the simulator; run the check for that screen on a Mac, and rerun the job when it passes there. |
| "iOS TestFlight failed" issue open | Read the run's step log; it names the stage. Signing errors: "reached the maximum number of certificates" means `IOS_SIGNING_P12_BASE64` is missing, so runners made "Created via API" development certificates until the team's limit filled; revoke those and restore the secret. "has no Apple Development identity" or a p12 import error means the stored p12 or `IOS_SIGNING_P12_PASSWORD` is wrong or the CI certificate expired: renew it and set both secrets. The export's cloud-managed distribution certificate needs an Admin-role API key. See docs/plans/beta-track.md, "iOS TestFlight from CI". Rerun with `gh workflow run ios-testflight.yml -f git_ref=<beta sha> -f force=true`. It never blocks a desktop release. |
| Signing fails with "Authentication failed" and no profiles for a new bundle ID, while the normal app signs | Cloud signing cannot register a new App Group. The owner creates it on developer.apple.com (Identifiers → App Groups) and ticks it on every app ID that uses it, then rerun. DAEX Beta needed this for `group.com.ade.ios.beta`. |
| App Clip / signing error in the archive | Fix the signing; never drop a target. reference.md → Phase 5. |
| A Worker misbehaves after deploy | reference.md → Phase 5.5, Step 7 (rollback). |
| Smoking a packaged beta or draft on a Mac that has DAEX installed | Never open the packaged app there, even with a scratch `HOME`, `DAEX_HOME` and `ADE_DESKTOP_USER_DATA_PATH`. Its launchd labels (`com.ade.runtime`, `com.ade.watchdog`) live in the per-user `gui/<uid>` domain, which ignores `HOME`, so it replaces the installed brain's service, restarts it (every running chat turn ends) and takes the `ade://` and `daex://` links. Run only the brain by hand: `"<app>/Contents/Resources/.../cli.cjs" serve --socket <scratch sock> --no-sync` with a non-default `DAEX_HOME`, no `--install-service`. Do UI checks on a DAEX Cloud Mac lane on the right channel, or on another machine. If it already happened: kill only the scratch PIDs, `launchctl bootout gui/$UID/com.ade.watchdog`, then `launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.ade.watchdog.plist`, `lsregister -u <scratch app>` and `lsregister -f <installed app>`. |

Credentials: `gh` is signed in; App Store Connect keys are in `~/.asc/config.json`;
Cloudflare uses `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` from DAEX secrets.
Never print their values.
