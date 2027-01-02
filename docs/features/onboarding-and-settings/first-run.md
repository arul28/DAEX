# First-run setup

After sign-in, Focus Home selects the first imported project or, with an
empty project list, **New project**. Type a prompt and send it without
connecting GitHub. Leave the name blank to derive it from the prompt.
The default target is the main checkout on Small Linux in DAEX Cloud,
subject to [Free access rules](../ade-cloud/README.md#free-access-without-github).
Desktop can also start locally.

With no projects, half of accounts (`homeFirstPageGroupFor`, fixed per account)
get the new first page: the greeting, the prompt box and two cards. The first
lists GitHub repositories and, on the desktop, local folders. With neither, it
is **Free for you**, with only what this account can use. Choosing a repository
or folder opens Add project with it filled in, and Home then keeps the new
project selected. **Get started** ticks itself from real state
(`homeChecklist.ts`) and stays in the Contributions slot after the first
project, until it is done or closed.

The other half see the classic page. Under its prompt box, half of those
accounts (`samplePromptsShownFor`, fixed per account) also see three sample
prompts (`SamplePrompts.tsx`): an iPhone app, a browser game and a site built
by a crew. Choosing one fills the prompt box and sends nothing.
`home_landing_seen` carries both groups and `home_sample_prompt_used` the sample.

On DAEX Cloud, Home starts on a free model when the account has no sign-in or
key of its own there (`useCloudNothingSignedIn.ts`), for a new project and an
existing one. A model picked in the box stays when the project changes, while
the new destination can run it.

Use [Add project](./README.md#add-project) to choose storage for a new
project or open a GitHub repository or local folder. Work opens
without a setup dashboard (`/onboarding` redirects to `/work`). DAEX creates
the `.ade` layout and `ade.db` when it knows the folder. A synced starter
already has a private `origin` and can still use **Publish to GitHub**.

See [First run on a computer](./README.md#first-run-on-a-computer) for
project import, agent detection and the tour.

## Import from T3 Code

On the desktop, open **Settings → Your projects → More → Import from another app** and
choose **Review import** beside T3 Code. When DAEX detects local T3 Code
data, **Import from T3 Code** also appears in **Choose your projects** during
setup, at the end of the row with **Add a folder** and **Open from GitHub**.
The review shows what you can bring over.
Nothing changes until you choose **Import**.

- DAEX adds the local Git projects in place. Linked worktrees resolve to their
  project. A workspace covering multiple repositories offers the repositories
  individually and leaves shared history out.
- Check a project to add just its folder. **Select all projects** leaves your
  chat choices unchanged. To include conversations, choose **Copy chats**
  beside the project. The button shows how many chats are available. It
  also selects the folder if needed. You can copy chats into projects already
  in DAEX. **Copy all chats** includes all listed projects with chats.
- Open a project and choose **Work** to find its chats in the sidebar.
  DAEX copies user and assistant text into the project's primary lane,
  including older conversations beyond the ordinary recent-chat picker.
  Copies use the original timestamps, pins, settled state and future
  snoozes. The viewer reads a page at a time and renders plain text. Opening
  a copy starts no agent. Project sync can share this data with other devices.
  Chat text itself may contain sensitive information.
- On the local desktop, **Send** starts a new Work conversation in the same
  lane. The original copy stays intact. DAEX suggests an exact Codex or Claude
  model and supported effort for recognized default T3 instances. Otherwise,
  choose the model before sending. The new chat uses DAEX sign-in and default
  permissions. It sends the imported text as context with the first prompt.
  If only recent turns fit, review the count and confirm before sending.
  T3 provider sessions, tools, commands and attachments never resume.
- The reader excludes archived and deleted items, side chats, subagents,
  shared and unmapped threads. It skips unreadable or changing conversations,
  streaming messages, empty histories and oversized chats. A chat may have
  at most 10,000 text messages and 4 MiB of text, each message small enough to
  fit one transcript page. Tool events and attachments stay in T3 Code.
- Terminal font sizes from 10 through 18 and built-in search engines can be
  applied independently. **Add to account favorites** adds matching models
  without removing existing stars. Favorites can sync to your other devices.
  Custom search URLs, credentials, provider endpoints, permissions and scripts
  stay behind.
- Under **Preferences from another computer**, choose **Save file** to export
  the compatible terminal size, search engine and favorite models from local
  T3 settings. Move this JSON file to the destination computer and choose
  **Open file** in its review. Select the changes you want. The file contains
  no projects or chat text. No access to the other computer is required.
- Stop after a batch to keep completed copies. A new review can add missing
  chats. Repeating the import leaves existing copies unchanged, including
  when T3 Code has since added more messages to the original.

The desktop checks `$T3CODE_HOME/userdata` or `~/.t3/userdata`. The discovery
worker reads `client-settings.json` and `settings.json`, then opens `statev2.sqlite` read-only,
falling back to `state.sqlite` only when v2 is absent. It checks for the
required columns and never combines versions. Preview returns counts and
paths. Confirmation is bound to the reviewing window for 15 minutes. The
worker rechecks the source, the project and each thread per batch (a chat
deleted, archived or moved since the review is skipped), and sends the
selected text and safe model hints to the local project runtime. The runtime writes
complete transcript files before publishing the rows. The T3 reader is
unavailable to remote actions and agent tools.

## Source file map

- `apps/desktop/src/main/services/projects/projectScaffoldService.ts`: create
  and clone scaffold. A create takes an optional starter (`template`,
  `shared/projectStarterTemplate.ts`): absent is `blank` (what every client
  sends today); `expo` and `swiftui` are refused (`template_unavailable`)
  until their starters land, and an unknown name is `invalid_template`.
- `apps/desktop/src/shared/fsAccessRefusal.ts` (`isFsAccessRefusal`): the
  folder-refusal check shared with the project registry.
- `apps/desktop/src/main/services/onboarding/onboardingService.ts`: status
  (`getStatus`, `complete`, `setDismissed`) and `detectDefaults`.
- `onboardingSuggestedConfig.ts`: `buildSuggestedConfig`, pure.
- `apps/desktop/src/main/services/onboarding/t3Source.ts`: reads T3 Code's
  settings and database, only in the discovery worker. `t3Import.ts` holds the
  review and runs the import; `t3History.ts` writes the copies and makes the
  chat that continues one (`createT3Fork`), in the project's runtime.
- `apps/desktop/src/shared/t3Import.ts`, `t3Model.ts`: the window's requests
  and answers, and the exact model matches.
- `apps/desktop/src/renderer/components/onboarding/T3ImportEntry.tsx`,
  `T3ImportDialog.tsx`, `components/chat/T3HistoryPane.tsx`: the button, the
  review and the read-only chat.
- `apps/desktop/src/renderer/components/projects/CreateProjectForm.tsx`: name
  and location, publishing and local-only controls.
- `ProjectWelcomePage.tsx` and `useHomeComposerSend.ts` in the same folder
  select the destination and hand the opening prompt to Work.

## Create and clone

- The scaffold never makes a folder that already exists, so a Windows drive
  root (`D:\`, where recursive `mkdir` fails with `EPERM`) is accepted as is.
- A folder the account may not create or read (`EACCES`, `EPERM`, `EROFS`) is
  an expected user error that names the folder ("DAEX can't create a folder in
  <path>. Pick another location.", or the missing-drive and unreadable-folder
  variants).

## Detection and suggested config

`detectDefaults()` looks for `package.json`, `Cargo.toml`, `go.mod`,
`pyproject.toml`, `Makefile`, `docker-compose.y(a)ml` and `.github/workflows/`,
then reads single-line `run:` steps from up to 32 workflow files (multi-line
`run: |` blocks are skipped).

`buildSuggestedConfig` adds a test suite per stack (npm, pnpm or yarn by lock
file; `make test`, `cargo test`, `go test`, `pytest`), up to six CI test
commands as `ci-N` suites, a `session-end-local` automation that runs
`predict-conflicts`, and provider config. Docker is a signal only.
`applySuggestedConfig` merges this into `local.yaml` through
`projectConfigService.save` with a shallow top-level merge: a second call does
not duplicate entries but can leave stale fields.

## Gotchas

- **`freshProject`** is computed when `createOnboardingService` is built, from a
  missing `.ade/ade.db`. Create and clone warm that database so first open is
  not special. Do not reintroduce a shell redirect on the flag.
- **The account gate is not a guest mode.** A fresh launch requires sign-in; a
  device with an existing paired or local connection gets an explicit recovery
  path while signed out, not an account-less setup.
- CTO first run is only the model picker
  ([CTO > Welcome](../cto/README.md#welcome)).
