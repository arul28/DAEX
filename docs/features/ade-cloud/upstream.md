# DAEX Upstream

People use their own AI plan on the open issues of open source projects that
joined. A task is a normal DAEX Cloud chat: the page only picks the issue and
fills in the first message, and it shows what happened afterwards.

Who sees it: the `upstream` switch and its testers list
([account test tool](account-test-tool.md)). For any other account every route
is a 404, and no app shows an entry. The website's page is public in every
position of the switch, so open the switch to everyone (`set upstream all`)
together with the first release of that page.

## Where the code is

| Part | Path |
|---|---|
| Server | `apps/account-directory/src/cloud/upstream.ts` (routes, tasks, the join of a project, owner route), `upstreamGithub.ts` (GitHub's public API, kept in D1), `upstreamPublic.ts` (the website's two routes and the owner's email), `upstreamGithubAccount.ts` (Connect GitHub), `upstreamRules.ts` (the rules file, also read by the form), `store.ts` / `credits.ts` / `routes.ts` / `cron.ts` / `macProvider.ts` (monthly free Upstream cloud credits), migrations `0145_cloud_upstream.sql`, `0147_cloud_upstream_public.sql`, `0148_upstream_github_sign_in.sql`, `0151_cloud_upstream_file_watch.sql`, `0152_cloud_upstream_credits.sql` |
| Contract | `CloudUpstream*` in `apps/account-directory/src/cloud/contract.ts` |
| Page | `apps/desktop/src/renderer/components/upstream/`, shared by the desktop and the web app (`/upstream`, `/upstream/tasks`, `/upstream/add`, `/upstream/:owner/:name/:number`, and the chat of a task) |
| Form for a project | `apps/desktop/src/shared/upstreamJoin/`, one form for the app (`UpstreamAdd.tsx`) and the website (`UpstreamPage.tsx`) |
| A computer's GitHub | `apps/desktop/src/main/services/github/githubUpstreamCredential.ts`, read by `githubSessionEnv.ts` and `apps/ade-cli/src/headlessLinearServices.ts` |
| Website | `daex.dev/upstream`: `apps/web/src/app/pages/product/Upstream*.tsx`, `lib/upstream.ts`, `styles/upstream.css` |
| Mark | `apps/desktop/src/shared/upstreamMark.ts`, one drawing for the app and the website |
| Preview | `browserMockUpstream.ts` (`?mockCloud=pro&mockUpstream=new\|working\|few\|one\|taken\|empty\|waiting\|failed\|year`, or `is:<state>` for one task in that state of `upstreamTaskState.ts`; `&mockGithub=none\|ended\|connected\|unconfirmed\|own`) |

## Rules to keep

- **Projects are approved by hand** (`cloud-owner.mjs upstream-project`). The
  server refuses one that is private, archived, or closed to issues or to pull
  requests from everyone.
- **An issue's text goes to an agent.** Only issues opened by a person who
  already has work in the project are offered. GitHub shows a private member of
  an organization as `CONTRIBUTOR` to a reader with no sign-in, so the server
  cannot ask for "member".
- **Only DAEX's own projects for now.** A DAEX Cloud computer is signed in with
  the person's whole DAEX account. Do not approve another project before those
  computers get a limited sign-in that the server enforces.
- **GitHub is read behind the reply.** Kept answers are served at once and
  renewed after it; one caller asks at a time, and a refused read waits. With
  no `UPSTREAM_GITHUB_CLIENT_SECRET` GitHub allows 60 reads an hour. The list
  of issues brings each issue's whole text along, so an issue's page opens at
  once and also while GitHub refuses. Only its comments are a read of their own.
- **Use DAEX's own parts.** The list and the issue are the GitHub Issues pane's
  (`GitHubIssueRowContent`, `IssueFilterSelect`, `IssueViewerFrame`,
  `GitHubIssueView`), the start page's widgets are the Home page's
  (`WelcomeCardHead`, `FitList`, `ContributionSkyline`), a task's status and
  words come from Activity (`ActivityColumnMark`, `WorkCardLines`), and
  the pickers are the composer's. A second version of one of these drifts from
  the first.
- **The start page is a dashboard, not a list of issues.** The otter and the
  start buttons lie on the picture, above the cards. The widgets show only this person's work: Merged, Contributions, Working now.
  The list of issues has its own page.
- **An empty widget says what comes and how to start.** Working now offers a
  few tasks: drawn for each visit, so not everyone gets the same ones, and from
  as many projects as there are, so the page is never about one project. It
  offers them below a single active task too.
- **Monthly free Upstream credits.** Every account in good standing gets 100
  free cloud credits each month (`CLOUD_UPSTREAM_INCLUDED_MILLI = 10_000`
  thousandths under Pricing v3, stored in `cloud_upstream_credits` keyed by
  `(user_id, period_start)` so it resets automatically with the account's
  period). Upstream cloud computers (any Linux size or Mac) draw from this
  allowance first without touching the account's regular monthly plan credits,
  and overflow seamlessly into the regular balance only once all 100 are spent.
  Shared account-wide Cloud iPhones still draw from your regular balance.
  Accounts without a free plan (`hasNoFreePlan`) receive 0. Exposed in
  `CloudAccountState.upstream.credits` and shown in the Upstream start page,
  issues header, and issue launch dock.
- **OpenCode models on DAEX Cloud.** `GET /cloud/models` (`cloud/models.ts`)
  lists OpenCode Go and paid OpenCode Zen models from the newest `models.dev`
  snapshot (its `listings`: only the models OpenCode sells now, with their own
  names and efforts) so web, desktop, and iPhone pickers can select them before
  a computer exists; on desktop, `useUpstreamLaunchSetup` also merges non-local, non-free
  OpenCode models from the local runtime catalog and buckets `providerRoute ===
  "opencode"` under `"opencode"` auth.
- **An open pull request is not work.** When the agent is done and the project
  has the next word (`upstreamTaskWaitsForMerge`), the task leaves Working now.
  It stands in the Merged card, and beside a chat on the folded shelf "Waiting
  for merge", above "Finished". It moves on by itself when GitHub says that the
  pull request is merged or closed. A draft stays with the active tasks: it
  waits for the person.
- **The contributions chart is the new-chat page's chart.** The same street,
  theme color and line of totals. A day counts the tasks started and the pull
  requests merged. Most days hold one or two, so `busyFloor` sets what a full
  block is; without it every day is a tower.
- **Upstream has its own picture.** `UPSTREAM_SCENE` (`river-valley.webp`)
  goes behind the page and the top bar through `PagePictureContext`, whatever
  background the person chose. It is dark, so the words on it are light in
  every theme. It is not in the picture library or the shuffle.

## Everything stays in the Upstream tab

The repository of a task is somebody else's. The person gets no project tab for
it, and it does not join their list of projects.

- `UpstreamChat.tsx` shows DAEX's own chat (`AgentChatPane`) with DAEX's own
  tools (`WorkToolsFrame`), as Work does, inside a store for that repository
  (`upstreamStore.ts`). The class `ade-work-surface` gives it the header line of
  Work. The list beside it draws each task as Work draws a chat: Activity's
  card lines (`WorkCardLines`), the issue and the pull request as Work's small
  badges (`PrBadge`), and the provider's logo. It shows no model id and no
  second row of buttons.
- A terminal opened in the chat belongs to that chat (`chatSessionId`). Without
  it the terminal is one more session of the lane, and it takes the task's card.
- A link in the chat opens beside the chat: a file, a commit, a branch, the pull
  request (`upstreamChatLinks.tsx`). It goes to GitHub when the chat's computer
  can't show it.
- The account state names the chats of the tasks
  (`CloudAccountState.upstream.chats`). With it, a click on one of them in
  Activity or in a notification opens it in the tab (`upstreamRoutes.ts`).
- The server keeps the repository off the account's projects when only the
  computer of a task reports it (`upstreamReposOfComputer`). A person who has
  their own project of the same repository keeps it.
- That project's tab lists no lane, chat, file tree or machine of an Upstream
  task (`state/upstreamLanes.ts`). A new list of lanes from more than one
  machine must read through one of its hooks. Only the chat page of Upstream
  lists them (`UpstreamLanesListed`).
- A cancelled start gives its message back to its issue
  (`upstreamMessages.ts`), and never to a project's composer.
- A link to a page of Upstream survives the sign-in on the web app
  (`stashPendingUpstreamPage` in `webclient/shell/pendingTarget.ts`): people
  come to an issue from GitHub before they have an account.

## The otter

`UpstreamHero.tsx` is the top of the start page. The otter says one sentence
about what is true now (`upstreamSay`), and the buttons are the answers. The
order is: a task that needs the person, one that failed or could not start, a
merge since the last visit, a task that is ready, work that goes on, a start, a
closed pull request, work in review (for two days: after that it is no news), a
draft, and then the question what to fix. It says "merged" only after GitHub says so. While GitHub has not answered,
it says that, and not that nothing is open. A merge gets its confetti once on
each computer (`ade.upstream.toldAt.v1`), and news older than seven days is not
told.

The otter is art of the bot avatars (`UPSTREAM_OTTER`), but no scout can pick
it: the iPhone app does not have it. It is drawn larger than any scout, so it is
the one face with 320 px sheets and a 384 px still. A click starts its move at
once and does not wait for the end of a loop.

## How a launch works

1. The dock under the issue collects the model, thinking, permissions and
   computer, with the same controls as a chat.
2. `launchUpstreamTask` first takes the issue (`POST /cloud/upstream/tasks`). If
   another person has it, nothing starts and the page says so.
3. It then starts the launch that every issue has in DAEX
   (`startAdeCloudLaunch`) and opens the chat in the tab. The setup card in the
   chat has its own Retry and Cancel. Cancel goes back to the issue, with the
   message as it was.
4. The task, the launch, the lane and the first chat have one id, chosen before
   the claim. The server deletes nothing for a failed launch: the task stays in
   the list as "Couldn't start" (`CloudUpstreamTask.launch`) until its person
   presses Retry or Cancel. It counts as no task and as no contribution.
5. The page can read its tasks before the server has the launch. The chat page
   reads again until its task is in the list.
6. The server finds the lane's pull request in the account's lane index, or by
   the lane's branch when it comes from the person's fork. The branch ends with
   the start of the task's id, so two people on one issue never share a name.
   The server reads the state on GitHub. A merged one counts for good, also
   after the lane is deleted.

The pull request ends with `Fixes #N` and `Made using DAEX Upstream`
(`UPSTREAM_PR_LINE`). With that line in the text, DAEX adds no "Open in" footer,
no list of linked issues and no word about a Linear or Jira issue: the project is
somebody else's.

## Who has an issue

| What happened | How long the issue is taken |
|---|---|
| A start with no launch behind it | 30 minutes (`CLOUD_UPSTREAM_CLAIM_MS`) |
| Work with no pull request | One day |
| An open or draft pull request | Until it is merged or closed. One that no list of the project has is asked about by itself |
| A merged pull request, and the issue is still open | Seven days |
| A closed pull request | Free at once, also for the same person |

An assignee on GitHub, or any open pull request that closes the issue, takes it
too.

A Retry of a failed launch takes the issue again (`refuseUpstreamRetry`), and is
refused when somebody else has it by then, when the project is at its limit, or
when it takes no part any more. Two starts of one person at the same
moment give one task.

## The rules file

A project's owner writes `.github/upstream.yml` on the default branch, by a
commit or by a pull request:

```yaml
labels:
  - good first issue
  - help wanted
open-pull-requests: 3
```

- `labels`: an issue needs one of them. No list means every open issue. A list
  in brackets ends on its own line.
- `open-pull-requests`: how many people may work at one time (1 to 50). Started
  tasks and open pull requests from Upstream count together. At the limit the
  project's other issues are taken, by `limit`. A person's own start counts for
  ten seconds until its launch is on its way, so two tabs do not take two
  places.
- A key that the parser does not know is left alone. A file with an error in it,
  or with labels that the parser can't read, offers nothing until it is right.
- When a project had the file once and it is gone, the project takes no part.
  A project that never had one (`yoink-labs/split`) offers all of its issues.

The form makes this text with `upstreamRulesText` and opens GitHub's own page
for a new file with it. It writes nothing itself.

- **It starts with every issue.** A label narrows the list only after the person
  picks it, and each label shows how many open issues have it. The arrow in the
  preview reads the issues again, and so does a return to the page.
- **"Open GitHub" is the last thing to press.** The form reads the public file
  and looks for the open pull request that adds it, when the person comes back
  and now and then while the page is in front. Once the file is on the default
  branch, the form sends the project by itself.
- **A closed page loses nothing.** The first press sends the project's name, and
  the server looks for the file for two weeks (`lookForRules`, each hour, less
  often for an older one). The owner hears of a project only when its file is
  there. The browser keeps the form for 30 days (`daex.upstream.join.v1`).
- **A project that has the file already** gets its rules in the form. GitHub's
  editor can't be filled in from a link, so for other rules the button copies
  the text and opens the file.
- GitHub gives a browser 60 reads an hour without a sign-in. When it does not
  answer, "Submit project" lets the server look.

## Connect GitHub

A pull request comes from the person's own GitHub account. The DAEX GitHub App
can't open one in a repository whose owner did not install it, so Upstream has
its own small sign-in: the OAuth app "DAEX Upstream", for public repositories
only (`UPSTREAM_GITHUB_APP`).

- **Only a person who needs it sees it.** An account that keeps a `gh` login or
  a token has all it needs (`own`). For the others, Connect GitHub stands where
  Launch is, and goes away after the sign-in. A connected person sees their
  GitHub name beside Edit message, with a menu to change or disconnect it.
- **A task that started before the sign-in** has the same button in the list
  beside the chat, until it has a pull request.
- **The server keeps the sign-in.** A computer asks for the token by project
  (`POST /cloud/upstream/github/token`), and gets it only for a project the
  account has a task in that is not over. A browser never gets it. The computer
  keeps it in memory only, and its commits name that GitHub account from then on
  (`cloudGitIdentity.ts`, source `upstream`). The first answer waits up to five
  seconds for that name.
- **Disconnect** deletes the sign-in here and at GitHub, and ends each GitHub page
  that is still open. When GitHub does not confirm it, the app says so and links
  to GitHub's page for it.
- **It is the last login a computer tries.** A login the person brought always
  wins, for `git`, `gh` and the pull request alike.
- **GitHub knows one callback address** (`UPSTREAM_GITHUB_CALLBACK_ORIGIN`), so
  a real sign-in works only against the deployed server. The preview has
  `mockGithub`.

## The public routes

| Route | Answer |
|---|---|
| `GET /public/upstream` | The approved projects and their open issues, no person in it. Kept for 30 seconds, 30 reads a minute for one address |
| `POST /public/upstream/projects` `{repo}` | `joined`, `no_rules` (with the branch it looked at; the server looks for the file from then on), `refused` (with the sentence to show) or `sent`. 6 a minute for one address, 1,000 an hour for all together |

The app sends the same form to `POST /cloud/upstream/projects`, with the same
answers, for a signed-in person: 30 an hour for one account, apart from the
website's count.

A project that asks is only written down. The owner of DAEX sees it in
`cloud-owner.mjs upstream` ("asks to join", or "no file yet") and in at most one email a day, and
approves it by hand as before.

## Limits

- GitHub's answers are kept for five minutes (a project's own facts for six
  hours). One open pull request of the person is read again after 30 seconds
  (`pullRead`), and the open page asks every 35 seconds, so a merge shows in
  less than a minute.
- The issues of a project are read in at most three pages.
- A closed pull request is watched for seven days, because its person can open
  it again. At most five pull requests are read one by one for each answer: with
  more of them, those that were read longest ago (`readsInTurn`).
- An approved project is stored with GitHub's own number, so a renamed or
  replaced repository does not take its place.
