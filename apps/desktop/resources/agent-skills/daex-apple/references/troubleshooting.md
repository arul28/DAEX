# Troubleshooting & error codes (`daex apple`)

## Common CLI pitfalls

- **`--text` vs `--text-match`:** bare `--text` sets human-readable CLI output; `--text-match "<str>"` matches an element's visible text.
- **`--out` path rules:** `apple frame --out` must stay inside the lane/build root; `apple screenshot --out <path>` without `--caption` writes a scratch file (add `--caption "…"` to file proof).
- **`APPLE_DEVICE_NOT_LANE_OWNED`:** the simulator belongs to another lane or wasn't created/attached by this lane. Use your lane's own device (`apple start`), or attach an unused simulator with `apple device-attach`.

## Error codes

- `APPLE_NO_INSTALLED_SIMULATORS` — no installed runtime. Run `daex apple runtimes` to see what Xcode needs; tell the user before running `daex apple runtimes install` (~8 GB background download).
- `APPLE_HELPER_UNAVAILABLE` — no usable `ade-sim-helper` on that Mac (missing or mismatched DAEX version). Check `status` → `tools.helper.present`; updating ADE.app or the brain fixes it.
- `APPLE_STREAM_NOT_RUNNING` — stream-only operation requested while no live stream is active. Use `apple frame` (works without a live stream) or `apple screenshot`, or start a stream with `apple stream-start`.
- `APPLE_DEVICE_OFF` — the lane's device is powered off (viewing never boots it). Run `apple start` (or `stream-start`).
- `APPLE_ROTATE_NOT_ADOPTED` — the device turned but the foreground app kept its orientation (Home Screen/Settings are portrait-only on iPhone). Launch a landscape-capable app first; not a simulator fault.
- `APPLE_ROTATE_UNMEASURABLE` — screen could not be read; verify the device is still booted.
- `APPLE_BUTTON_UNSUPPORTED` — button has no helper/`simctl` equivalent (today: `shake` on Mac simulator).
- `APPLE_DEVICE_ATTACHED_NOT_DELETABLE` — `device-delete` without `--force` on an attached simulator (`--force` detaches; never deletes).
- `APPLE_DEVICE_EXISTS` — lane already owns a device. Use it, remove it, or add a second model with `device-create --extra`.
- `APPLE_EXTRA_DEVICE_LIMIT` — lane already has 2 extra devices. Remove one with `device-delete --device <udid>`.
- `APPLE_DEVICE_IS_EXTRA` — command requires the lane's primary device. Use `install --device <udid> --launch` or `device-promote --device <udid>`.
- `APPLE_LANE_DEVICE_BUSY` — `device-promote` found tests, a launch, an install, another chat's lease, or a recording someone wants on the lane device. The error lists every reason with the command that ends it; do them all, then retry. The live view and this chat's automatic recording are not reasons: `device-promote` ends them itself and reports them as `stopped`.
- Device still in use after `apple shutdown` — the answer's `stillBusy` lists what uses it, each with its `nextAction`.
- `APPLE_RUNTIME_NOT_INSTALLED` — requested runtime/model isn't installed; error lists installed ones (DAEX never auto-downloads).
- `APPLE_RUNTIME_ALREADY_INSTALLED` — `runtimes install --version` named an already-installed runtime; error names the version missing models actually need.
- `APPLE_BUILD_BUSY` — another launch/test/install is building in lane DerivedData. Wait and retry.
- `APPLE_WINDOWING_UNAVAILABLE` — no resizable window in front; see `references/ipad-windows.md`.
- `APPLE_TEST_RUN_BUSY` — another `apple test` is running on this Mac. Wait and retry.
- `IOS_SIMULATOR_TARGET_ROOT_MISMATCH` — re-run `"$DAEX_CLI_PATH" apple apps --text`.
- `IOS_SIMULATOR_NO_BUILDABLE_TARGET` — pass `--target-id` or `--bundle-id` only when intentionally targeting an installed app.
