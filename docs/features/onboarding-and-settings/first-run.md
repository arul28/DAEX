# First-run setup

After sign-in, Focus Home selects the first imported project or, with an
empty project list, **New project**. Type a prompt and send it without
connecting GitHub. Leave the name blank to derive it from the prompt.
The default target is the main checkout on Small Linux in DAEX Cloud,
subject to [Free access rules](../ade-cloud/README.md#free-access-without-github).
Desktop can also start locally.

Use [Add project](./README.md#add-project) to choose storage for a new
project or open a GitHub repository or local folder. Work opens
without a setup dashboard (`/onboarding` redirects to `/work`). DAEX creates
the `.ade` layout and `ade.db` when it knows the folder. A synced starter
already has a private `origin` and can still use **Publish to GitHub**.

See [First run on a computer](./README.md#first-run-on-a-computer) for
project import, agent detection and the tour.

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
`applySuggestedConfig` merges this into `.ade/local.yaml` through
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
