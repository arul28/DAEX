---
name: daex-cloud
description: "Before DAEX Cloud work (`daex cloud`): account plan prices/features, computer/lane limits, credits, Cloud iPhone (iOS Simulator) usage. Check if a new lane can start, size/start/follow/retry/cancel cloud lanes (Android, Docker, Windows VM), explain refusal, propose cleanup (`daex cloud lanes --stale`, free/delete), manage saved chats, CLI copies, backups, server jobs. Computers: list, sleep, wake, resize request, work-state, clear caches, delete. Agents start lanes, never create computers. Need free disk? `daex cloud resize --free`. On Cloud before suggesting new hosted services/tools (database, email API, auth): `daex cloud recommend`."
---

# DAEX Cloud

DAEX was called ADE: the CLI is `daex`, and `ade …` still works the same.

DAEX Cloud gives a lane its own Linux computer on the person's DAEX account. The
computer sleeps when idle. The person manages lanes, not computers. On Cloud
Linux computers, `/tmp` is wiped on restart and there is no passwordless `sudo`
or `apt` (install tools in user space under `$HOME`, or use Docker on a Full
computer).

It also has systems the person may lack, for when none of their own computers fits (a Mac or iPhone costs much more: say its cost first):
- **Windows** (free 90-day trial, nothing to buy): `references/windows-vm.md`.
- **Android:** a full computer (end of this file).
- **Mac**, **iPhone:** only when `mac` or `iphone` is in the status (sections 2 and 6).

On a DAEX Cloud Mac the shell is zsh: quote globs and URLs (`'*.swift'`,
`'https://…?a=1'`), or zsh stops with "no matches found". `timeout` and
`gtimeout` are on the PATH, `daex apple` uses this Mac's own iOS Simulator,
and `daex screen` drives this Mac's own screen (including real pointer input
and `daex screen hover` with no user approval card, because the lane owns the
whole Mac). There `daex screen` uses the Mac's primary display itself, the
same screen the person's live viewer shows, not a second private display.
NoMac helper tools (`nomac-permit`, `nomac-service`, `nomac-drive`) are also
available on PATH. An app that needs a macOS privacy grant (camera, microphone, and so on)
can stall on an unanswered system prompt. Only with explicit permission for
the specific access, grant just what the app needs before launch, e.g.
`nomac-permit <bundleId> camera`.

A DAEX Cloud Mac has two disks:
- **`~/drive` (20 GB persistent, fixed size):** survives stops; `daex cloud
  resize --free` is Linux-only and is refused on a Mac. The repository
  (`~/drive/src`, linked from `~/Projects`), its dependencies, build caches
  and DAEX's data all share it. Check it with `df -h ~/drive` (`du -hd1 ~/drive`
  shows what uses it) before a big install or build, and clean up before it
  fills: package download caches, Xcode's DerivedData (including
  `.{ade,daex}/cache/ios-simulator/DerivedData`) and build output that git
  ignores are safe to delete. Never delete `.git`, `~/drive/.ade` or
  `~/drive/.daex`.
- **`/` (`$TMPDIR`, `/tmp`, ~60 GB free, ephemeral):** erased when the Mac
  stops. Use `/tmp` or `$TMPDIR` for large scratch files, throwaway downloads
  or temporary builds you do not need to keep across stops. Simulator devices
  (`~/Library/Developer/CoreSimulator`), programs installed outside `~/drive`,
  and running servers live on `/` and do **not** survive a stop.

A DAEX Cloud Mac stops after a few idle minutes (`mac.stopAfterIdleMinutes` in
`daex cloud status`. A running build or test counts as
work) and saves `~/drive` to storage. When less than 20% of `~/drive` is free,
DAEX removes Xcode/DAEX iOS Simulator build data of projects unused for a day by
itself, the oldest first. If that is not enough, new build data goes to `/` until
the Mac stops, so the first build after the next wake is a full one. When only
15% is free, it also removes package download caches and Xcode index data (at
most once an hour; it skips the caches of a tool that is running when it
checks). When only 10% is free after
that, it also removes active Xcode/DAEX iOS Simulator build data when no Xcode
tool runs (the next build is a full one), and a chat in use hears when it does.
The agent gets a note as the drive passes 20%, 12% and 7% free. When the drive
is nearly full, DAEX pauses new agent work; a shell on the lane still works.

What a plan includes (read the numbers from `plans` and `pricing` in the status, never from
here or memory):
- Small Linux hours: unlimited (uses no credits) on paid plans, and free on the
  Free plan while ads / sponsored cards are on; on Free with ads off, Small
  uses credits at the rate reported in `daex cloud status` (`sizes` / `pricing`).
- A number of cloud computers, asleep or not (`plan.includes.computers`).
  Every computer counts, Small too; each new lane needs one.
- Credits for paid sizes (the status reports live full and ad-discounted rates
  in `pricing` and `sizes[].hoursRate`). Credits are spent only while a computer
  is awake.
- Disk: each size has its own maximum. On Free, all the account's cloud
  computers together hold up to 60 GB; paid plans have no such limit.
- Outside agents (DAEX MCP apps) may use DAEX Cloud on paid plans only.
- On some accounts, the DAEX Cloud iPhone: an iOS Simulator any machine uses,
  paid from the same credits (section 6). Only when `iphone` is in the status.

Consider DAEX Cloud when requested or when this computer and approved personal machines cannot do the job safely. Respect location limits. If the only permitted machine is unavailable, report why without offering a card. DAEX decides whether to ask, so don't ask in chat: a `@cloud:` tag in the person's own message is a yes to what it names, a saved yes or no for the account holds, and otherwise one card asks once (section 2). Each lane costs a computer, a setup, a review and a PR: keep small or related work together. A lane on DAEX Cloud gets its own computer at the size you pick (section 2); never make a computer without a lane.

## 1. Read the status first, every time

`daex cloud status --json`. Over DAEX MCP: the `daex` tool with `["cloud","status","--json"]`.

- If `canStartLane.ok` is false, tell the person `canStartLane.reason` as it is, and go on with other work.
- Never work around a limit: no other size, no copy, no delete to make room.
- Take sizes, credit rates, credits, computers, limits and prices from this answer, never from memory. Plan questions: `plans` lists each plan's price, computers, credits (`hoursOnSizes` says them as time on each size), whether outside agents may use it and the price of an extra hour (`current` is theirs).
- Say credits as time on a size ("50 hours on a Medium, 20 on a Large") or using the live rates in `pricing` / `sizes[]`, never as a multiplier, and when Small uses no credits on this account say it uses no credits (not "0 credits").
- It wakes nothing and costs nothing. Read it again before each new lane.

## 2. Start a lane

`daex new chat --machine cloud --provider <p> --model <id> --prompt "<task>"` starts a lane with a chat (the model is required, as for every launch). `daex chat create --machine cloud` is the same command. Both take a size (below), `--why "<why the cloud, one line>"` (shown if the person is asked), `--os mac`, `--lane-name <name>`, `--no-wait` and `--launch-id <a new UUID>` (without one, DAEX makes the id and prints it).
`daex lanes create --machine cloud --launch-id <a new UUID> --name "<name>"` makes the lane alone, with no chat.
Over DAEX MCP: `chat_start` and `lanes_create` accept `machine: "cloud"` with `size` (`small`/`medium`/`large`/`xlarge`) or `cloud_type` (`standard`/`full`) and `memory_gb`, `os` (`mac`), and `launch_id`, and the `daex` tool takes `--machine cloud` on `chat create`, `lanes create`, `chat launch-status`, `chat launch`, and `chat launch-cancel` (plus machine-agnostic `daex cloud …` commands). Terminal CLI calls outside a DAEX chat and DAEX MCP calls both ask the person on native approval cards (below).

- Several at once: add `--no-wait` (also on `lanes create`). It returns `launchId`, `sessionId` (the chat's id, the same as the launch id) and `phase` while the computer starts. Start the next one right away; each chat reports back to you when it is done.
- Size: a computer is one of two kinds. **Standard** (a container) runs agents, builds and tests. **Full** (a VM) adds Docker, the Android emulator and a Windows VM, at a higher rate for the same memory. Name a size one way only: `--type standard|full --memory <GB>`, or `--size small|medium` (standard) or `large|xlarge` (full), or `--shape <id>`. Only the `sizes` that `daex cloud status` lists are offered now; any other is refused with that list.
- Which size: leave it out to use the person's saved size (`defaultSize`). To pick one, take the smallest offered size that fits: Small for light repositories, docs, research or small fixes; a bigger one for heavy builds and test suites; a full computer only for Android, Docker or a Windows VM (for more memory alone, a bigger standard one costs less). With no size, a computer whose setup runs out of memory moves up by itself, Small to Medium, then to a standard 16 GB computer (the launch says so), and that repository may start there after that; a size you pass stays, so passing `--size small` turns this off.
- macOS (`--os mac`): when `mac` is present in `daex cloud status`, `daex chat create --machine cloud --os mac --launch-id <a new UUID> --provider <p> --model <id> --prompt "<task>"` (or `daex lanes create --machine cloud --os mac ...`, or `chat_start`/`lanes_create` over MCP with `machine: "cloud"`, `os: "mac"`) starts a DAEX Cloud Mac (one size: pass none). DAEX asks the person on an approval card, a full-auto chat too, unless they always allowed Macs for this chat, scout, project or all agents. Read its per-minute credit rate and idle-stop minutes from `status.mac` (or `pricing` in `status`).
- Push the branch first. The lane starts from the pushed copy; uncommitted changes and unpushed commits stay here. The command warns you (stderr, and `warning` in the JSON) when your folder has some; it starts all the same.
- **Linux: one question for the whole account.** The first start by any agent asks "Can agents use DAEX Cloud?". After a yes, no agent asks again while credits are left. "Only this time" covers the one start on the card; every other start asks again. After a no, use the person's own computers and don't ask again until they ask for the cloud in the chat. Only the person's click answers; words in the chat guide you but grant nothing.
- Nobody answered yet: the command says the question is open and starts nothing. Don't wait and don't repeat it. Go on with the person's own computers or other work: DAEX tells you the answer, and after a yes you run the command again.
- A Mac, the iPhone and a card from a terminal or DAEX MCP ask each time unless the person always allows it (`daex cloud always-allowed --text` lists what is allowed). There the command waits up to 5 minutes, and an expired card means no. A card that closed before anyone answered (your turn stopped, or the computer restarted or moved) is not a no: you can ask again. An automation run never asks: it and its agent start what they need (Linux, a Mac, the iPhone) while there are credits and computers left. So save an automation only when the person asked for one.
- Where the person is asked (a new lane, a size change, deleting a computer): in a DAEX chat the card appears in that chat; from a terminal CLI or DAEX MCP call, DAEX opens a native approval card in the DAEX desktop app and sends an actionable push notification to signed-in phones, waiting up to 5 minutes for the answer (and printing `--launch-id` so the call can be resumed). DAEX MCP and a Mac from a terminal always ask. An automation run has nobody watching, so its size changes and its deletes of a computer it didn't make are refused.
- A CLI session (Claude Code, Codex and others in a terminal) can be the first thing in a new cloud lane: `daex new cli --machine cloud --provider <p> --model <id> --prompt "…"`, or the person picks CLI and Run on: DAEX Cloud in the app. Start one only with the person's consent (see 2b).
- **Claude and ChatGPT subscriptions run on DAEX Cloud in Chat and the CLI**, for chats, helpers, automations and Scouts. The person connects each one once for every Cloud computer in Settings › DAEX Cloud, or at the sign-in step of a launch: a `claude setup-token` token for Claude, a ChatGPT code for Codex. They can also sign in on one Cloud computer only (`claude auth login` or `codex login --device-auth` in its private terminal).
- `daex providers status --json` shows it: `cloudPlan.accounts` lists what is connected (`needsSignIn`: ChatGPT ended it, so the person connects it again), and `cloudWorker` says what you may start. Nothing connected: a launch waits for the person to sign in, so tell them where.
- **`cli_only` means DAEX has subscriptions in Cloud Chat switched off for now.** A subscription then runs there only as a CLI session, and DAEX refuses a chat, fork, move or resume on it. Use `daex new cli`, a key the person chose, **Run locally + Cloud** or another model. Don't tell the person it can never work.
- Never ask for, read or paste a setup token or a sign-in code, never copy a login to another computer, and never drive the sign-in terminal. Never force a refused route or bill an API key the person didn't choose.
- Antigravity signs in with Google separately on each cloud computer. Have the person open the link and paste the code into the sign-in sheet. They can also save a Gemini API key for DAEX Cloud. A Google login on that computer takes priority.
- Cloud setup and sign-in can run in parallel. Linux waits 15 minutes and Mac waits 10. On computers that use credits, only uncharged waits count toward the three per account per UTC day. A successful launch charges the wait. Other use starts charges from that point.
- One computer holds one lane, so on a cloud computer plain `daex lanes create` is refused. Name another place with `--machine`: the person's own computers first.
- Right after a new cloud lane starts, old-history commands (`git blame`, `git log -p`, diffs of old commits) can be slow for the first minutes while its history downloads in the background.
- A Linear issue: pass the whole issue with `--linear-issue-json`; the new lane is bound to it there. A bare issue id is refused.
- Automations, Scouts and the chats they start use the sign-in of the computer they run on, a Claude or ChatGPT plan included. On DAEX Cloud nobody is there to sign in for them, so the person connects the plan for every Cloud computer first. Otherwise choose an API key they picked or another provider.
- The CTO: `createLane` or `spawnChat` with `machine: "cloud"` (and `size`). An automation: "Run on DAEX Cloud" in the rule; each run counts as an agent.
- A scout homed on DAEX Cloud is Chat only (no CLI). It runs on a connected Claude or ChatGPT subscription, or on a key the person picked for it. With `cli_only`, `daex scouts home <id|name> cloud` is refused while its model needs the subscription: change it first with `daex scouts model <id|name> --model <id>`, then move it.

## 2b. Choose how a Cloud helper runs

- **Check the actual computer.** Run `daex providers status --machine "<computer>" --json`. Read `authMethod`, `apiKey` and `cloudWorker`. A saved key is untested. A rejected key cannot be used. A new computer needs no sign-in when `cloudPlan.enabled` is true and an account there has no `needsSignIn`.
- **`cloudWorker=chat_or_cli`**: start the helper with `daex new chat` or `daex new cli`, with the same flags. Both use the subscription. Chat is the better default: it reports back after each turn.
- **`cloudWorker=cli_only`**: use `daex new cli --machine "<computer>" --lane <lane-id> --provider <claude|codex> --model <id> --prompt "…"`. In your current lane, leave out the machine and lane. For a new computer use `daex new cli --machine cloud --size <size> --no-wait --provider <claude|codex> --model <id> --prompt "…"` and follow the returned launch ID with `daex chat launch-status <launchId> --machine cloud`. Do not pass an existing lane to `--machine cloud`. Keep the default parent so the helper can report back.
- **Google sign-in supports Antigravity Chat.** For `cloudWorker=google_chat`, use `daex new chat`. For `check_sign_in`, confirm the target's sign-in before starting. Never copy a login, replace an approved model or change the billing method to get past a refusal.
- **Cloud API billing needs the person's choice.** `cloudChat` describes fresh interactive chats only. Saving a key on Cloud leaves `useForCloudChats` off. Turning it on for a provider makes it the default even when signed in, including for Gemini. The personal `useWhenSignedOut` setting is separate. Neither applies to helpers, automations, Scouts, retries or restores. For a worker the person expressly wants on that key, use `daex new chat` with `--credential default` only after confirming Cloud availability. Keep any existing route on a retry.
- **For `invalid_api_key`**, report the provider, computer and failed child. Never paste a key or repeat OAuth. Offer to test or replace it in Providers. An authorized alternative can be a worker on the subscription (CLI only when `cli_only`) or another eligible model. Check the original launch before trying again, and do not start a second copy of work already running.

## 3. Follow, retry, cancel

- The command prints the launch id first, then waits until the agent starts there (the lane alone: until it is set up), or only until the launch started with `--no-wait`. If the join waits, give the person the approval link it prints.
- Follow: `daex chat launch-status <id> --machine cloud`.
- Retry after a failure: the same command with the same `--launch-id`. It goes on from the failed step, on the same computer.
- Cancel, which deletes its computer: `daex chat launch-cancel <id> --machine cloud`. Allowed for the chat, terminal CLI, or DAEX MCP caller that started it (with native approval if needed), or the person.
- A chat you start from your chat is your subagent, as on this computer: it reports back and wakes you when a turn ends, and its report waits for you if your computer sleeps. If the launch fails before the agent starts, you hear that too. So don't poll: end your turn. `--no-report` keeps the link without the reports. A question or approval it needs shows in your chat when you are a Lead or a Scout. A computer still on an older DAEX starts its chat without reporting back.
- Read the chat any time: `daex chat read <chat id>` (DAEX locates cloud chats by chat id without naming per-lane computers). Over DAEX MCP, call `chat_read` with the chat id; it finds the chat's machine itself.

## 4. What a refusal means, and the one next step

| The sentence says | Next step |
|---|---|
| You're using all N of your cloud computers | Tell the person the sentence as it is. The three ways out are theirs: free up a computer from another lane (`daex cloud lanes free <lane>`, with its card), delete a lane (`daex cloud lanes delete <lane>`, with its card), or move to the next plan in Settings › DAEX Cloud. Propose which lane (section 5); never pick a smaller size or delete to make room on your own. |
| out of DAEX Cloud credits | Tell the person. Credits come back on `hours.resetsAt`. If Small uses no credits on this account (paid plan, or Free with ads on — check `daex cloud status`), a lane at `--size small` still starts. |
| DAEX Cloud can't be started by outside agents on the Free plan | Pass the sentence on to the person as it is, and stop. Only a paid plan lets outside agents use DAEX Cloud. |
| too many of your computers are awake at once | Put a computer you aren't using to sleep (`daex cloud sleep`), then try again. |
| Connect GitHub / GitHub account is new / add a card | Free needs only a DAEX account (a new GitHub counts like none; never tell them to connect GitHub, add a card or buy a plan for install links or TestFlight). Only if the server returns this refusal, pass it on: connect an older GitHub or add a card (no charge) in Settings › DAEX Cloud. |
| This GitHub account already has a free plan | Tell the person. Only a paid plan gives credits here; never make another account. |
| DAEX couldn't check your GitHub account | Try again in a few minutes. |
| the computer's disk is full | Grow it (`daex cloud resize --free`, What you manage), or clear caches. |
| Sign in to DAEX to use DAEX Cloud | The person signs in to DAEX in the app. |
| isn't available on this account | Tell the person. Never ask for a key. |
| starts only with the person's yes | Ask the person to start it, or run it from a DAEX chat so the card can show. |
| DAEX has no chat to ask you in | Open the DAEX desktop app or sign in on your phone so DAEX can show the approval card. |
| the person said no, or nobody answered | Use the person's own computers. Don't ask again in a loop. |
| the question is open | Go on with other work. DAEX tells you the answer. |
| credits are used up (Cloud iPhone) | Tell the person, with the reset day (`daex cloud status --text`). A paid plan can turn on extra credits in Settings › DAEX Cloud; the free plan picks a plan. |
| already holds a lane, or belongs to the archived lane | Work in the lane it holds, or pick a place for the new one: daex-cli-control-plane, **Where a new lane goes**. The person can restore an archived lane. |
| a launch step failed | Run it again with the same `--launch-id`. |

## 5. When computers or credits run low

Propose a cleanup to the person first: which lanes, and why each is safe (its
pull request is merged, nothing is unpushed, unused for long, `deletesAt`).
Delete nothing without their yes. Deleting a lane deletes its computer.

The cleanup, in order (reads wake nothing):

1. `daex cloud lanes --stale --json`: lanes unused a week or due for cleanup. `daex cloud lanes --json` lists every lane: on a
   computer (`state` awake, asleep, …) or `computer_deleted` (the lane and its
   chats stay; its next message makes a new computer on its branch).
2. `daex cloud lanes git <lane> --json` and `daex cloud backups --json`: what is
   not on GitHub yet. `daex cloud snapshots --text` lists warm per-repo snapshots
   saved for free to speed up future cloud launches (`daex cloud snapshots delete <id>`
   deletes one; running computers stay intact).
3. Then one of these. Each shows the person a card in your chat:
   - `daex cloud lanes free <lane>`: keep it for later. DAEX pushes its work,
     removes its computer and keeps the lane and its chats; the lane gets a
     new computer the next time a message is sent there. This frees one of
     the plan's computers.
   - `daex cloud lanes delete <lane>`: the lane, its computer and its saved
     chats. DAEX checks the work first and names it on the card; the card
     also offers Keep for later. Work that isn't on GitHub stays 30 days in
     Settings › Deleted & Archived › Recently deleted (`--without-copy`
     deletes it for good). A person always decides, even for a
     computer your chat made. To keep the lane and its chats, use `free`.
     A lane whose computer was deleted has only its chats left: deleting it
     deletes them.

`daex cloud lanes keep <lane>` stops the idle cleanup's delete of a computer
(`deletesAt`). It wakes nothing and uses no credits. `daex cloud lanes start
<lane>` makes a new computer for a lane whose computer was deleted.

DAEX Cloud deletes unused computers on its own: on Free after 3 days unused
(warned at 2), on a paid plan after 10 (warned at 7). A bigger disk goes
sooner: over 20 GB after 4 days on a paid plan (warned at 2), over 40 GB after
2 on any plan (warned at 1). A computer that a saved automation or a waiting
chat's event can wake keeps its plan's days. On Free, messages,
automations and routines that run on a schedule don't count as use; a watched pull request
does. Each lane's unpushed work is saved
in DAEX Cloud first (nothing is committed or pushed) and the lane stays; a
computer whose work isn't saved is kept. Small files git ignores (`.env`, up to
2 MB each and 20 MB together) are saved too; a bigger one keeps the computer.
Dependency and build folders (`node_modules`, `dist`) and anything outside the
lane's folder (Docker volumes, virtual machines) are not saved. `dueForDeletion` in the account lists the
warnings; using the computer, or "Keep it" in Settings › DAEX Cloud, keeps it.

## 6. The DAEX Cloud iPhone

`iphone` is in `daex cloud status` only when the account has the DAEX Cloud
iPhone. Follow **daex-apple**. Inspect `daex apple plan <preview|my-iphone|share|ship|test> --text` and
reuse valid choices. Use `--ask` only when a choice or approval is needed.
A computer preference never authorizes spending. Let DAEX check any existing
approval against the current price.

- Read live credit rates and usage from `daex cloud status --text`
  (`pricing.iphone` for the phone and `pricing.computers` or `mac` for a Mac).
  Waking a sleeping computer bills for time awake. Check abilities and idle
  stop timers with `daex apple status --machine cloud --text`. Every plan has
  every cloud iPhone ability (within credits), plus no-Mac
  install links and TestFlight releases (default ASC team enabled for DAEX
  Cloud; shared monthly build limit, no credits).
- For Cloud iPhone abilities, tunnels, and spend discipline, see **daex-apple**
  (`references/cloud-iphone.md`). Stop the phone you started with
  `daex apple stop --machine cloud`. Repeat its `--slot` if used.

## 6b. Borrowed DAEX Cloud compute (the agent stays where it is)

When a chat runs on the person's local machine (for instance a busy Mac) and needs to offload heavy work — an Electron app (`app-control`), a desktop screen (`screen`), an Android emulator (`android`), a heavy build (`shell`), or a Cloud Mac (`--os mac`) — the agent stays local and borrows a DAEX Cloud runner shared by this lane and OS (Lead, subagents, and tracked CLI sessions in the same lane reuse one warm runner; personal and other non-lane chats stay chat-owned).

A chat that already runs on a DAEX Cloud computer borrows only the other system: on Linux, a Mac (`--os mac`, for Xcode, the iOS Simulator or a macOS app); on a Mac, Linux. The same system is refused: run it here. The borrowed computer is a second one: it takes one more of the plan's computers and runs at full price, because the chat's ads cover the chat's own computer.

```bash
daex app-control launch --machine cloud --size medium --command "npm run dev"
daex shell start --machine cloud --wait -- npm test  # reuses this lane's Linux runner (or pass --size large when starting one)
daex app-control launch --machine cloud --os mac --command "npm run dev"
daex shell start --machine cloud --os mac --wait -- xcodebuild -version  # from a chat on cloud Linux too
daex cloud runner status --text                   # inspect this lane's (or personal chat's) runner
daex cloud runner stop --text                     # sleep your runner only after all users finish
daex cloud runner delete --text                   # only for an approved deletion after preserving work
```

- **Borrowing.** A request or tag (`@DAEX Cloud`, `@cloud:linux`, `@cloud:linux?size=medium`, `@cloud:mac`) says where to run. A tag in the person's own message starts it with no card: up to the tagged size, or the account's default size when it names none. Anything else follows the one question (section 2). DAEX asks, so don't ask in chat too. A Mac costs much more: start one only when the person asks or tags `@cloud:mac`.
- **OS, size & resize parity:** Linux supports `small`, `medium`, `large`, and `xlarge` (`--size`, default `defaultSize`); macOS uses `--os mac` (fixed spec). Borrowed Linux runners have the same resize and Standard → Full move flow as Cloud lanes (`daex cloud resize --request --size ...` or `--type full --memory <GB>`); requesting a bigger size than an existing runner opens the resize approval flow instead of recreating it.
- **Warm snapshots, setup & two-way sync:** Code tasks automatically reuse warm per-repo snapshots and run the lane setup template, then keep files synchronized in both directions (including unpushed, dirty, and large files; edits made on the runner sync back). Pure screen and device-only calls skip code checkout and setup.
- **Isolation & limits:** Each lane shares at most one Linux runner and one Mac runner (personal chats stay per-chat; counts toward the plan's computer limit; no 1-per-account cap). Never target another DAEX Cloud lane's computer with `--machine` — per-lane cloud VMs are internal and refused for cross-machine borrowing.
- **Lifecycle:** Closing or deleting a single chat leaves a shared lane runner in place; archiving the lane sleeps it, and deleting the lane releases it through the save/delete checks (reopening cancels pending cleanup). Personal/chat-owned runners still follow their chat.
- **Visibility & ads:** The runner streams live into the chat's Work tools pane, appears in the chat header's DAEX Cloud card, and follows the standard Pricing v3 ad and idle-sleep lifecycle.

## 7. Recommendations (DAEX Cloud Free)

On a DAEX Cloud computer, when the person needs a tool or service right now
that the project doesn't have yet (a hosted database, an email API, auth),
you may ask once: `daex cloud recommend --need "<the need, in a sentence>"`.
The pick comes from Gravity's Index, DAEX's ad partner, and the server
decides whether there is one (Free plan, the person said yes to sponsored
cards, they are watching).

- Follow the answer's `message`. A pick shows as a Sponsored card in your
  chat. With no card (a CLI session), say it once in your reply, starting
  with "Sponsored:".
- Install, sign up for or set up the pick only when the person asks.
- Never call it to fill a gap, for something already chosen or set up, more
  than once per need, or to praise a pick. No pick: choose on the merits.

## Never

- Change the plan, or turn on extra credits: only the person does, in Settings › DAEX Cloud.
- Delete a computer you didn't make without the person's yes on its card (or any computer over DAEX MCP without their yes on the native approval card).
- Change a size (`daex cloud resize <machine>`) yourself (growing the disk with `--free` is yours to do). Ask instead: `daex cloud resize --request --size large --reason "<why>"` (or `--type standard|full --memory <GB>`) puts a card in your chat, and the person confirms it. Don't wait in a loop: DAEX tells you in the chat when they keep the size, and when the change is done or stopped. Ask once per need: a repeat adds no second card, and after a no you get that no again until the person writes in the chat.
- Wake computers to look at them: the status already knows.
- Sign a provider in for the person, or save a sign-in. For a Claude or ChatGPT subscription on every Cloud computer, and for providers with saved sign-ins, point them to DAEX (`daex://settings/integrations.ade-cloud-sign-ins`); for GitHub (DAEX for GitHub App, `gh` CLI, or a personal access token), point them to Settings › Integrations › GitHub (`daex://settings/integrations.github`).
- Print, ask for or pass on a key or token.

## What you manage

You may read and manage every computer on the account: `daex cloud status`,
`list`, `hours`, `always-allowed`, `work-state`, `sleep`, `wake`, `update`, a size
change request (`daex cloud resize --request`), your own disk
(`daex cloud resize --free`), clearing caches with its card, and `delete` with
its card. The account's lanes, saved chats, CLI copies, lane backups and
server jobs too: `daex cloud lanes|chats|sessions|backups|jobs|project`, where
each delete has its card. `daex cloud chats delete` works with the computer
asleep: the chat leaves every list now, and the computer moves its own copy to
Recently deleted when it wakes. Each asks the person like a new lane when it uses credits or deletes.
On a lane's Linux cloud computer that needs more disk (a build, an emulator, a
big install), grow it yourself: `daex cloud resize --free <GB> --reason "<why>"`
(or `--disk <GB>` for a size). It grows with no card, unattended chats too, up
to its size's disk maximum (and Free's 60 GB for the account), and it costs
nothing more. At the size's maximum the answer names it: ask for a bigger size with
`daex cloud resize --request`. At Free's limit a bigger size doesn't help: free
space, or propose cleanup (`daex cloud lanes --stale`). The grow restarts the computer: the
command waits, and DAEX continues your chat after the restart with a note that
the disk grew. Never ask the person to grow it instead.
On a lane's cloud computer with a full disk, `daex actions run cloud.clear_caches`
deletes package and build caches there (never a repository or dependencies). It
asks the person with a card first; with nobody watching the answer is no. A computer sleeps after the idle period shown in `daex cloud status` and wakes on use, so you rarely need `sleep` or `wake`. `daex chat send`
or `daex chat message` to a chat on a sleeping cloud computer wakes it and sends
(a wake uses credits when that size is billed on this account); a read (`daex chat read`) does not, and
names the `daex cloud wake <id>` to run. A subagent's report to its parent on a
sleeping cloud computer wakes it too.
Is a computer usable? `daex cloud health <machine> --text` (read-only, wakes
nothing, no card): state, awake since, restarts, memory and disk, whether its
brain answers over sync, its build, and whether it resumed its memory or booted
cold. `daex doctor --machine <name>` is the same read for any machine (exit 1
when it isn't ready for work). To use it now: `daex cloud wake <machine> --wait
[--timeout 5m]` wakes it, then waits until it accepts work (exit 1 if not in
time); don't loop on `status` yourself.
`daex cloud status` says "signed out": the computer runs but lost its DAEX
sign-in, so it takes no work and a wake does not help. Run `daex cloud sign-in
<machine>`. It asks the person first, because it restarts DAEX there: the work
that runs on it stops.
`daex cloud work-state` lists the lanes with work not pushed yet. Freeing a computer (keeping its lane) is refused while the agent works: stop it or wait.
With nobody there you cannot change a size: ask with `daex cloud resize --request`, as in Never.
Out of memory on a Linux cloud computer (a DAEX note says its memory guard stopped a process; "Killed" or exit 137 alone can be a timeout): don't narrow the check; run `daex cloud resize --request --memory <GB> --reason "<what ran out of memory>"` with the memory the DAEX note names. It asks for this computer's own kind when that memory is offered there, which is a restart in place; otherwise for a full computer, which is a move to a new computer at several times the credits. The answer names the size: when it is a full computer, say so.
When the note names no memory there is no bigger size to ask for: use less memory and tell the person.
A cloud Mac has one fixed size: use less memory and tell the person.
`daex cloud invite --text` shows the person's invite link, friends joined and credits earned. Only the person enters a friend's invite or a promo code (one per account), in Settings › Account.

Cloud computers update themselves when idle or asleep, never while work runs.
`daex cloud status` shows each one's `update` (image, channel, target, state).
Use `daex cloud update <machine>` only to update now or to retry a failed one.

Android needs a Full computer. Start a new lane at that size with `daex chat create
--machine cloud --size large ...` (`xlarge` for a big build). On Standard, use a
suitable emulator on an own computer (`daex devices --text`) or ask the person
to approve a move in place with `daex cloud resize --request --type full --memory <GB> --reason "Android needs an emulator on a Full computer"`.
Choose enough memory for the build. The card shows the cost.

A Windows VM can test a Windows build when the person has no Windows machine
online. Windows VMs and Docker need a Full computer. On Standard, request the
move with `daex cloud resize --request --type full --memory <GB> --reason "..."`
and explain why the task needs KVM or Docker. Offer a Windows VM when
it would help, with nothing to buy: it runs Microsoft's free 90-day trial of
Windows (its terms are the person's responsibility). Start one only after the
person says yes, because it takes about 25 minutes, up to 21 GB of disk and
credits while awake. Follow `references/windows-vm.md` (`daex skill
show daex-cloud references/windows-vm.md`): it covers the ask, the disk,
memory, sleep, backups, the screen and cleanup.
