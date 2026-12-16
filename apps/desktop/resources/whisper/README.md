# Speech-to-text resources

This directory holds the on-device speech-to-text engine used by ADE's desktop
voice dictation feature. **Its contents are NOT committed** — they are binaries
materialized at build/release time. The directory keeps its historical
`whisper` name so packaging paths and existing installs stay stable.

## What lives here (after materialize)

- `transcribe-cli` — the per-platform [transcribe.cpp](https://github.com/handy-computer/transcribe.cpp)
  CLI binary (`transcribe-cli.exe` on Windows), statically linked. On Apple
  Silicon it is built with Metal and an embedded shader library; macOS
  builds are always universal: two per-arch builds merged with `lipo`.

- The same `transcribe-cli` also has a DAEX **worker mode**
  (`transcribe-cli --ade-server ...`), compiled in from
  `native/ADETranscribeServer/ade_server.cpp`. The materialize step copies that
  file into the throwaway transcribe.cpp clone and renames upstream's `main`,
  so without `--ade-server` the binary is upstream transcribe-cli unchanged.
  There is no second binary: packaging, signing, `x64ArchFiles` and the release
  caches stay as they were.

The speech model is **not** bundled. The app downloads
`parakeet-ultra-Q4_K_M.gguf` (~464 MB, CC-BY-4.0) on demand into
`<userData>/whisper/` from a commit-pinned Hugging Face URL and verifies its
SHA-256 (see `src/main/services/transcription/speechModelStore.ts`).

## How they get here

Run, from `apps/desktop/`:

```sh
npm run materialize:whisper-resources   # builds transcribe-cli from a pinned commit
npm run validate:whisper-resources      # asserts presence + executability
```

The build needs `git` and `cmake` on PATH (plus a C++ toolchain: Xcode on
macOS, Visual Studio Build Tools on Windows). Overrides:

- `ADE_TRANSCRIBE_SRC_REPO` / `ADE_TRANSCRIBE_SRC_REF` — source repo and commit.
- `ADE_TRANSCRIBE_CLI_URL` (or `ADE_TRANSCRIBE_CLI_URL_<TARGET>`) plus the
  matching `ADE_TRANSCRIBE_CLI_SHA256` — use a prebuilt binary instead.
- `ADE_SPEECH_BUNDLE_MODEL=1` — also download the model here for local dev
  runs (with `ADE_SPEECH_MODEL_URL` / `ADE_SPEECH_MODEL_SHA256` for a mirror).
  Packaging excludes `*.gguf`, so it never ships in the app.

`materialize` probes an existing binary with `--ade-server --probe` and
rebuilds it when the worker mode is missing or was built from older worker
source (only when it builds from source; a configured prebuilt URL is kept).
`validate` warns when the worker mode is missing; set
`ADE_SPEECH_WORKER_REQUIRED=1` to make that an error. The release cache key covers
both the materialize script and `ade_server.cpp`.

Builds never use `-march=native`: x86-64 targets AVX2 (x86-64-v3), and arm64
uses ggml's portable defaults, so a binary built on CI runs on users' CPUs.

Both steps are wired into every `dist:*` packaging script in `package.json`,
right after the runtime-resource materialize/validate.

## Packaging + auto-update delivery

These files are shipped via electron-builder `extraResources` (`from: resources/whisper`
→ `to: whisper`), landing at `<app>/Contents/Resources/whisper/` (macOS) /
`resources/whisper/` (Windows). At runtime `transcriptionService` resolves them
from `process.resourcesPath/whisper` (packaged) or `apps/desktop/resources/whisper`
(dev).

**Updater note:** because the full application bundle is delivered on every
auto-update, the binary reaches EXISTING installs automatically. On the first
launch after updating, ADE deletes the old `ggml-base.en.bin` (and any partial
download), so dictation shows the speech model as not installed until the user
downloads the new one once.

## Warm worker

`transcriptionService` keeps one worker running (`persistentTranscriber.ts`)
so the model loads once for multiple recordings.

- Protocol: 16-byte request header (`ADS1`, id, sample count, flags) plus
  float32 16 kHz mono PCM on stdin; one JSON line per reply on stdout. stdin
  EOF shuts it down, so it also exits when the app dies.
- Every request has a deadline; a timeout or crash kills the worker and that
  recording falls back to the one-shot CLI. Three failures in a row, or any
  failure before the model loads, turn the worker off for a cool-down; an
  illegal-instruction exit turns it off until restart.
- It unloads after 5 idle minutes. Overrides: `ADE_SPEECH_WORKER=0` (off),
  `ADE_SPEECH_WORKER_IDLE_MS`, `ADE_SPEECH_WORKER_LOAD_TIMEOUT_MS`,
  `ADE_SPEECH_WORKER_COOLDOWN_MS`, `ADE_SPEECH_PREVIEW_TIMEOUT_MS`.
