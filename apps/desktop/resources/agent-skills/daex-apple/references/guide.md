# DAEX Apple Development — topic index

DAEX was called ADE (`ade …` still works). Always call `"$DAEX_CLI_PATH"` (PowerShell: `& "$env:DAEX_CLI_PATH"`), never a bare `daex` and never `--socket`. For macOS/Electron/web see **daex-computer-use**; for Expo Fast Refresh see **daex-expo**; for App Store Connect see **daex-asc**.

Read only the topic playbook you need (or `daex skill show daex-apple references/<file>`):

| Topic | Playbook |
|---|---|
| `apple plan` resolver, standalone app folders, physical iPhone, AppDrop `share`, TestFlight `release` | `references/planning-and-distribution.md` |
| Launch/test/lifecycle, `snapshot` & `webDiagnostics`, `scroll-to`, driving controls, handoffs & holds | `references/targeting-and-safety.md` |
| Guarded `apple batch` (steps + multi-point `drag`→`touchPath`), `snapshot --diff`, Reflex `apple do`, `--plain` | `references/batch-and-speed.md` |
| DAEX Cloud iPhone (`ios@cloud`): models, abilities, tunnels, spend discipline, saved states, cloud release | `references/cloud-iphone.md` |
| Extra devices (`--extra`, `device-promote`), iOS runtimes, idle power-off, per-device leases | `references/devices-and-runtimes.md` |
| Element query edge cases (`(inferred)`, `truncated`) & closing apps via App Switcher | `references/driving-details.md` |
| Proof ownership, scratch `--out` vs `--caption`, `apple frame`, external drives, demo videos | `references/recording-and-proof-details.md` |
| iPad window layouts (`apple window`) | `references/ipad-windows.md` |
| Rotation, iPhone Duo folding, `duo-skill`, 3D renders | `references/rotation-fold-and-render.md` |
| `apple test` output, `--only` filters, DerivedData | `references/tests.md` |
| Device settings, `log-start`, SwiftUI previews, live stream flags | `references/device-settings-and-logs.md` |
| Error codes & troubleshooting | `references/troubleshooting.md` |
