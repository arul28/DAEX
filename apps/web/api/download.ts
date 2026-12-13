/**
 * Worker handler behind /download/*.
 *
 *   /download/mac-arm64      → latest DAEX-<version>-arm64.dmg
 *   /download/mac-x64        → latest DAEX-<version>-x64.dmg
 *   /download/windows        → latest DAEX-<version>-win-x64.exe
 *   /download/brain/<target> → latest daex-<target> standalone brain binary
 *
 * The desktop installers carry the version in their filename, so there is no
 * stable GitHub URL for them and the latest release has to be resolved through
 * the API. The brain binary is read from the API too, preferring its DAEX name
 * (`daex-<target>`) over the old one (`ade-<target>`).
 *
 * Everything degrades to the releases page rather than to an error: someone
 * hitting this route is trying to download DAEX, and a page full of assets is a
 * far better answer than a 500.
 */

import {
  fallbackRedirect,
  fetchLatestRelease,
  parseDownloadRequest,
  resolveBrainRedirect,
  resolveVersionedRedirect,
  sendRedirect,
} from "./releaseAssets.ts";

export default async function download(params: { kind: string; slug?: string; target?: string }): Promise<Response> {
  const request = parseDownloadRequest(params);
  let redirect = fallbackRedirect();
  if (request?.kind === "brain") {
    redirect = await resolveBrainRedirect(request, fetchLatestRelease);
  } else if (request?.kind === "app") {
    redirect = await resolveVersionedRedirect(request.target, fetchLatestRelease);
  }
  return sendRedirect(redirect.location, redirect.cacheControl);
}
