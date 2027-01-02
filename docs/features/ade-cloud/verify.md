# DAEX Verify

Reviews of GitHub pull requests that prove the bugs they report. A review runs
on the person's own computer with the model they picked, and `daex[bot]` posts
what it found. On the iPhone, its comments show as cards in a pull request.

## Where the code is

| Part | Path |
|---|---|
| Contract | `apps/desktop/src/shared/verify/`: `verifyTypes.ts` (settings, runs, findings, and the parsers every side uses), `verifyPolicy.ts` (what starts a review, what its computer may hold), `verifyGithubFormat.ts` (the hidden marker, the comments, and the plan of what to post), `verifyRoutes.ts` (routes and `type=verify` links), `verifyBridge.ts` (`window.ade.verify`), `verifyTrust.ts` (whether DAEX's App wrote a comment or made a check) |
| Server | `apps/account-directory/src/cloud/verify.ts` (`/cloud/verify/*`), `verifyGithubAccess.ts` (GitHub reads as the account), `verifyCredits.ts` (rates), migrations `0180_cloud_verify.sql` and `0181_cloud_verify_run_model.sql` |
| GitHub | `apps/webhook-relay/src/verifyGithub.ts` (events in, reviews out), `githubAppAuth.ts` (the App's key) |
| Engine | `apps/desktop/src/main/services/verify/`: `verifyService.ts` (takes runs, lanes, chats, reports), `verifyPipeline.ts` (one review), `verifyFindings.ts` (what counts as proof), `verifyPrompts.ts`, `verifyDiff.ts` (sharding and code-first priority), `verifyWorkspace.ts` (checkouts, commands, the app), `verifyEnvironment.ts` (finding out how a project starts, and 4-tier boot readiness), `verifyProof.ts` and `verifyProofMedia.ts` (live headless Chromium / owned iOS Simulator screenshot & video capture, scrubbing, validation, and hosted proof upload) |
| Brain | `apps/ade-cli/src/bootstrap.ts`, action domain `verify`, sync commands `verify.*`, `cliVerify.ts` (`daex verify`) |
| Page | `apps/desktop/src/renderer/components/verify/`: `VerifyPage.tsx` (routes), `VerifyHome.tsx` (overview + environments/snapshots), `VerifyFirstVisit.tsx`, `VerifyAddRepos.tsx` (fast searchable repo picker), `VerifyEnableSetup.tsx` (1-step setup sheet), `VerifyPrPicker.tsx` (on-demand searchable open PR picker), `VerifyRunDetail.tsx`, `VerifyChat.tsx`, `VerifyRepoConfig.tsx` and its four tabs, `verifyPickers.tsx` (machine/model pickers), `verifyProofMode.ts` (visual proof mode helper), `verifyWords.ts` (every label), `verify.css`; `state/verifyHomeStore.ts` (the one read both tabs share) |
| PRs tab | `prs/shared/PrVerifyCard.tsx`, `state/postedVerifyRuns.ts`, and the "Try DAEX Verify" banner in `GitHubTabView.tsx` |
| Preview | `browserMockVerify.ts` and `browserMockVerifyAround.ts`: `?mockVerify=new\|working\|stale\|clean\|offline\|no-github\|failed\|old-server` |

## How a review goes

1. GitHub tells the relay about a pull request (opened, pushed to, ready for
   review, or a comment `@daex verify` by someone who can write to the
   repository). The relay passes it to the server, which knows whether the
   repository has Verify on and whether its settings want this one. A newer
   commit ends the older review. GitHub may send events out of order, so the
   server keeps the newest it heard of each pull request (`cloud_verify_pulls`).
2. The brain of the computer named in the settings claims the run
   (`POST /cloud/verify/claim`). It asks when a GitHub event reaches it, when
   somebody asks for a review there, and every two minutes while it has a
   repository to watch. A run nobody claims in a day is skipped. One whose
   computer is silent for ten minutes fails.
3. Three reviewers read the change, each with its own question and its own order
   of files. A diff over 30,000 characters is split, production code files are
   prioritized ahead of tests/docs/lockfiles, and discovery shards run at most
   four at a time so large pull requests do not starve under contention. The
   same bug found twice counts once.
4. A scientist writes one script for each possible bug. The engine, not the agent,
   runs it twice with the pull request and twice without. According to the
   repository's `proofMode` (`auto` default, `always`, or `code_only`), the
   engine boots the app through its four-tier readiness check (`bootVerifyApp`)
   and captures live paired `HEAD` vs `BASE` screenshots (and optional short
   video clips) via headless Chromium or a booted macOS iOS Simulator, uploading
   scrubbed proof media for surviving findings through DAEX's hosted proof store
   with safe fallback if upload is unavailable.
5. A judge checks what is left.
6. The server asks the relay to post: a check, at most eight comments on lines,
   and one summary that is written over at the next push. A thread is resolved
   when its bug's script passes.

## Rules to keep

- **PROVEN means four runs that agree**: the bug twice with the pull request,
  and not once in two runs without it. Only a result line of its own on standard
  output counts, from a script that ended with exit code 0. Anything less is `VERIFIED_STATIC`, and
  that needs the judge's yes. The judge drops a proven bug only as
  `INTENDED_BEHAVIOR`, `UNREALISTIC_CALLER` or `BROKEN_HARNESS`. A proven
  `DUPLICATE` goes only when the bug it names is proven and stays. Of reports
  that name each other, the best one stays. An earlier bug that is reported
  again takes the new report and keeps its id, its thread and its feedback.
- **An earlier bug is fixed only when its script says so** with its dependencies
  installed. When they don't install, it stays open. When the script can no longer
  tell, such as when its code is gone, the judge reads it, and only its `FIXED`
  closes the bug.
- **An unfinished review is never a clean one.** When a reviewer or the judge
  did not get through its work and no bug was found, or a script could not run
  where only proven bugs are shown, the check is neutral (or
  stops the merge in blocking mode) and says so, and the next push is reviewed
  whole (`verifyIsIncomplete`). A review that failed leaves the earlier summary
  and its list of bugs alone.
- **A reviewer only reads its checkout** (`isReadOnlyChat` in
  `agentChatService.ts`). It gets no MCP server, web access, skill, `gh` or DAEX
  command, whatever the provider's mode allows, because the pull request it reads
  may tell it to use them. Claude, Pi, and every shell command DAEX is asked about,
  are also refused a path outside the checkout, a link to one included. Codex's
  commands stay offline, but its sandbox has no setting for what may be read, and
  another provider's own file tools may also read elsewhere on the computer. That
  is one more reason why forks are skipped unless the person changes that.
- **The pull request's own settings start nothing.** A reviewer's Claude loads
  only the person's settings, with their hooks off (one can name a script by a
  relative path, which here is the pull request's). The lane is checked out
  without git hooks, and DAEX does not mark its folder as trusted for the agent CLIs.
- **Nothing of a fork is run.** Its review reads the diff in a lane of the base
  commit, with no secret. GitHub says whether it is a fork, never a client.
- **No sign-in reaches the code under review.** Commands get only the
  variables named in `SHARED_ENV` (where tools are, and how to reach the network),
  with git and `gh` pointed away from the person's own. A project that needs
  another one lists it as a project secret, which only the start command gets. The
  project secrets a repository lists go only to the app's start command. The
  settings hold their names, never a value.
- That is not a sandbox. Code of a pull request from the repository itself runs
  as the person, as it would in their own terminal.
- **Findings are text from a model that read somebody's pull request.** What is
  posted has no HTML, mention or image of its own, and `publicText` takes out
  keys and this computer's folders. Anyone can type a marker, so a client checks
  that the App wrote the comment before it shows a card.
- **Only a push is read in part**, from the last whole review. Other path filters,
  another target branch, or one that was wound back make the next review read
  everything.
- **What Docker Compose started goes with its checkout.** Each copy has a Compose
  project name of its own, and `stopServices` removes what carries that label. A
  recipe that sets another name (`docker compose -p`) has to clean up itself.
- **One review of a pull request is posted at a time**, and the relay looks at the
  newest commit after that turn is taken, so an older one never writes last.
- **Reviews stay out of the person's work.** Their lanes have
  `createdBy.kind: "verify"` and their chats `surface: "verify"` and
  `verifyRunId`. The host leaves them out of every list. Only the newest ten
  lanes are kept.
- **The page reads only while someone looks at it.** `useVerifyHome` runs on
  `/verify`: when it opens, every few seconds while a review is live, and every
  30 seconds otherwise, since GitHub starts reviews too. GitHub is asked
  for the list of repositories at most every five minutes. The PRs tab asks the
  account, never GitHub, 1.5 s after its list is drawn, and keeps the answer ten
  minutes. Home and a cold start read nothing.
- **A review's lanes and chats show only in Verify.** The renderer keeps the lanes
  that runs named (`state/verifyLanes.ts`) and takes them out of every list in
  `state/upstreamLanes.ts`, in case an older host still sends them.
- **A card in the PRs tab needs GitHub's word** that the App wrote the comment
  (`trustedVerifyMarker`, read where the timeline is built). A login that looks
  like the App's is not enough, and such a comment stays plain text.
- **Any model may be used**, a Claude or ChatGPT plan too: the person picks it
  for this. DAEX Free Models can't.
- **One account reviews a repository at a time**, and only one that can push
  there, which is asked at GitHub again each day before a review starts, is handed
  out or is posted. An agent may ask for a review and read it. Turning Verify on, its
  settings and "this is intended" are the person's (`USER_SETTING_WRITES`).

## DAEX Cloud

Cloud sizes can be saved and are refused when Verify is turned on with one
(`VERIFY_CLOUD_COMPUTERS`). A Cloud computer is signed in with the person's
whole account, so a pull request's code there could read their vault. Reviews
can run there once those computers get a limited sign-in.

The price is set already (`verifyCredits.ts`). A review shows no ads, so every
size bills at its full rate, Small too (5 credits an hour, on every plan). The
server counts by its own clock. A live review holds its whole time cap of the
month's cap, and one that is stopped or lost is charged up to that. A review on the person's own computer uses no
credits.

`refreshSnapshotFromVerify` (`repoSnapshots.ts`) makes the shared snapshot again
when the default branch moved. It refuses a computer that ever checked out a
pull request. Nothing calls it until reviews run on DAEX Cloud.

## Deploy

Apply migrations `0180_cloud_verify.sql` and `0181_cloud_verify_run_model.sql`, then deploy the account directory, then
the relay. Both already share `CLOUD_EVENT_WAKE_SECRET`. The GitHub App needs
"Checks: write" and "Pull requests: write". Without the first, a review is
posted without its check and the run says `checksPermissionMissing`. Resolving a
fixed bug's thread may also need "Contents: write"; without it the thread stays
open and the relay logs `verify_threads_not_resolved`.
