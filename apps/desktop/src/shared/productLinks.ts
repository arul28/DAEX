// Mirrors apps/desktop/package.json `build.publish` (provider github, owner
// arul28, repo ADE) — the same repository the updater already targets. Kept
// in one place so a link cannot drift from the release repo.
export const ADE_GITHUB_URL = "https://github.com/arul28/DAEX";
export const ADE_WINDOWS_SUPPORT_DOC_URL =
  `${ADE_GITHUB_URL}/blob/main/docs/development/windows-support.md`;
// The iPhone app's page: the App Store app first, then DAEX Beta on TestFlight
// (apps/web/src/app/pages/IosPage.tsx). Link here, never to a store directly.
export const DAEX_IPHONE_APP_URL = "https://daex.dev/ios";
