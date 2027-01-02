/**
 * Apps the server puts on a phone by their identity (`CloudPhoneArtifact`): a
 * finished simulator build of this account, or Expo's own Expo Go. A build
 * from Revyl's runner installs on a NoMac phone this way.
 *
 * The client never sends or sees a link. The link is made here, for one
 * request, and goes only to the phone's provider. No answer, log, report or
 * row has it: an error text loses every link first (`withoutLinks`).
 */

import { CLOUD_PHONE_ARTIFACT_ACTIONS, withoutPhoneProviderNames, type CloudPhoneAppInstall, type CloudPhoneArtifact, type CloudPhoneArtifactAction } from "./contract";
import { fail, json } from "./http";
import { EXPO_GO_BUNDLE_ID, expoGoFile, expoGoLink, isExpoGoVersion, isExpoSdkMajor } from "./phoneExpoGo";
import type { PhoneProviderServer, ProviderInstall } from "./phoneProvider";
import { UUID, callParts, knownWorkspace, stringArg, workspaceJson, type RevylAnswer, type WorkspaceRow } from "./phoneRevylWorkspace";
import { logCloud, type CloudEnv } from "./store";

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** What a phone's provider gets: the link for one download, and what the app is. Never kept, never logged. */
export type ResolvedArtifact = { url: string; bundleId: string | null; buildId: string | null };

/** A provider's words without any link in them. */
export const withoutLinks = (text: string): string => withoutPhoneProviderNames(text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "(link removed)")).slice(0, 1000);

/* ---- One build of the account, as Revyl answers it (`GET /apps/builds/{id}`) ---- */

const metadataOf = (body: Record<string, unknown> | null): Record<string, unknown> =>
  body?.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata as Record<string, unknown> : {};

/** The app's bundle id a build names, or null. */
export function buildBundleId(body: Record<string, unknown> | null): string | null {
  const named = metadataOf(body).bundle_id;
  return typeof named === "string" ? named : typeof body?.package_id === "string" ? body.package_id : null;
}

/** The build's signed `https` link, or null. */
export const buildDownloadLink = (body: Record<string, unknown> | null): string | null =>
  typeof body?.download_url === "string" && body.download_url.startsWith("https://") ? body.download_url : null;

/**
 * The build is a Simulator app. An install link's `.ipa` is a build of the
 * same app at Revyl, and no simulator can run one.
 */
export function isSimulatorBuild(body: Record<string, unknown> | null): boolean {
  const metadata = metadataOf(body);
  const kinds = [body?.artifact_kind, metadata.artifact_kind].filter((kind): kind is string => typeof kind === "string" && kind.length > 0);
  if (kinds.some((kind) => !/simulator/i.test(kind))) return false;
  const link = buildDownloadLink(body);
  const names = [body?.file_name, body?.filename, metadata.file_name, metadata.filename, link ? URL.parse(link)?.pathname : null];
  return !names.some((name) => typeof name === "string" && /\.ipa$/i.test(name));
}

/** The account's own simulator build at Revyl: `own`, `foreign` (another account's, gone, or no simulator app), or `unread` (Revyl can't say now). */
export async function readOwnBuild(
  env: CloudEnv,
  workspace: WorkspaceRow,
  versionId: string,
  options: { link?: boolean; timeoutMs?: number } = {},
): Promise<{ state: "own"; body: Record<string, unknown> } | { state: "foreign"; answer: RevylAnswer } | { state: "unread"; answer: RevylAnswer }> {
  if (!workspace.app_id) return { state: "foreign", answer: { status: 404, body: null } };
  let answer: RevylAnswer = { status: 504, body: null };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    answer = await workspaceJson(env, workspace, "GET", `/apps/builds/${encodeURIComponent(versionId)}`, {
      ...(options.link ? { query: { include_download_url: "true" } } : {}),
      timeoutMs: options.timeoutMs ?? 10_000,
    });
    if (answer.status < 500 && answer.status !== 429 && answer.status !== 408) break;
  }
  if (answer.status === 200 && answer.body) {
    return answer.body.app_id === workspace.app_id && isSimulatorBuild(answer.body) ? { state: "own", body: answer.body } : { state: "foreign", answer };
  }
  const gone = [400, 403, 404, 410, 422].includes(answer.status);
  return gone ? { state: "foreign", answer } : { state: "unread", answer };
}

/* ---- The identity a client sends ---- */

/** The artifact a request names, or the refusal. Only the identity's own fields may be there, so a link is never read. */
export function parseArtifact(value: unknown): CloudPhoneArtifact | Response {
  const refused = (): Response => fail("bad_request", "artifact is { kind: \"simulator\", versionId } or { kind: \"expo_go\", sdkMajor, clientVersion }, and nothing else.", 400);
  if (!value || typeof value !== "object" || Array.isArray(value)) return refused();
  const given = value as Record<string, unknown>;
  const only = (...names: string[]): boolean => Object.keys(given).every((name) => names.includes(name));
  if (given.kind === "simulator" && only("kind", "versionId") && typeof given.versionId === "string" && UUID.test(given.versionId)) {
    return { kind: "simulator", versionId: given.versionId };
  }
  if (given.kind === "expo_go" && only("kind", "sdkMajor", "clientVersion") && isExpoSdkMajor(given.sdkMajor) && isExpoGoVersion(given.clientVersion)) {
    return { kind: "expo_go", sdkMajor: given.sdkMajor, clientVersion: given.clientVersion };
  }
  return refused();
}

/** The artifact's link and bundle id, found by the server, or the refusal. A build of another account reads as no build. */
export async function resolveArtifact(env: CloudEnv, userId: string, artifact: CloudPhoneArtifact, origin: string, now: number): Promise<ResolvedArtifact | Response> {
  if (artifact.kind === "expo_go") {
    const file = await expoGoFile(env, artifact.sdkMajor, artifact.clientVersion);
    const url = file ? await expoGoLink(env, file, origin, now) : null;
    return url ? { url, bundleId: EXPO_GO_BUNDLE_ID, buildId: null } : fail("artifact_not_found", "DAEX Cloud has no Expo Go for that SDK.", 404);
  }
  const workspace = await knownWorkspace(env, userId);
  const build = workspace ? await readOwnBuild(env, workspace, artifact.versionId, { link: true }) : null;
  if (build?.state === "unread") {
    return fail("phone_unavailable", "The cloud iPhone couldn't read the build right now. Try again in a moment.", build.answer.status === 429 ? 429 : 502);
  }
  if (build?.state !== "own") return fail("build_not_found", "That build isn't one of this account's simulator builds.", 404);
  const url = buildDownloadLink(build.body);
  if (!url) return fail("phone_unavailable", "The build has no app to install.", 502);
  const bundleId = buildBundleId(build.body);
  return { url, bundleId: bundleId && BUNDLE_ID.test(bundleId) ? bundleId : null, buildId: artifact.versionId };
}

/* ---- Installs on a live phone ---- */

/** The phone an install goes to (`phones.ts` read its row live just now). */
export type ArtifactPhone = { id: string; ref: string | null; workspace: WorkspaceRow | null };

/** An install's id carries which try it is: a link that ran out is made again once, and never twice. */
const INSTALL_ID = /^([12])\.([A-Za-z0-9_-]{1,128})$/;

export function installAnswer(install: ProviderInstall, attempt: 1 | 2, artifact: ResolvedArtifact | { bundleId: string | null }): CloudPhoneAppInstall {
  return {
    status: install.status,
    install_id: `${attempt}.${install.id}`,
    bundle_id: install.bundleId ?? artifact.bundleId,
    ...(install.status === "failed" ? { error: withoutLinks(install.error ?? "") || "The app could not be installed." } : {}),
    ...(install.status === "failed" && install.linkFailed && attempt === 1 ? { needs_new_link: true as const } : {}),
  };
}

/** One install, with a new link and a second try when the provider could not download from the first one. */
async function installWithRetry(
  env: CloudEnv,
  provider: PhoneProviderServer,
  input: { userId: string; phone: ArtifactPhone; artifact: CloudPhoneArtifact; origin: string; now: number; attempt: 1 | 2 },
): Promise<CloudPhoneAppInstall | Response> {
  for (let attempt = input.attempt; ; attempt = 2) {
    const app = await resolveArtifact(env, input.userId, input.artifact, input.origin, input.now);
    if (app instanceof Response) return app;
    const install = await provider.installApp(env, { userId: input.userId, phone: input.phone, app });
    if (install instanceof Response) return install;
    logCloud("cloud.phone_artifact_install", { userId: input.userId, phoneId: input.phone.id, kind: input.artifact.kind, attempt, status: install.status, linkFailed: install.linkFailed === true });
    if (install.status === "failed" && install.linkFailed && attempt === 1) continue;
    return installAnswer(install, attempt, app);
  }
}

export const isArtifactAction = (action: unknown): action is CloudPhoneArtifactAction => (CLOUD_PHONE_ARTIFACT_ACTIONS as readonly unknown[]).includes(action);

/** `app.install_artifact` and `app.install_status` for the account's live phone, whoever runs it. */
export async function routeArtifactInstall(
  env: CloudEnv,
  userId: string,
  provider: PhoneProviderServer,
  phone: ArtifactPhone,
  body: Record<string, unknown>,
  origin: string,
  now: number,
): Promise<Response> {
  const { action, args } = callParts(body);
  const artifact = parseArtifact(args.artifact);
  if (artifact instanceof Response) return artifact;
  if (Object.keys(args).some((name) => name !== "artifact" && name !== "install_id")) return fail("bad_request", "An install takes only artifact and install_id.", 400);
  const starts = action === "app.install_artifact";
  const named = INSTALL_ID.exec(stringArg(args.install_id) ?? "");
  if (!named && !(starts && args.install_id === undefined)) return fail("bad_request", "install_id is the id app.install_artifact answered.", 400);
  if (starts) {
    // With an id, the link of that install ran out: this is its second try, and there is no third.
    if (named?.[1] === "2") return fail("bad_request", "This install had its second try already.", 400);
    const install = await installWithRetry(env, provider, { userId, phone, artifact, origin, now, attempt: named ? 2 : 1 });
    return install instanceof Response ? install : json(install);
  }
  // Only a read: a client whose answer was lost asks again.
  const status = await provider.installStatus(env, { userId, phone, installId: named![2]! });
  if (status instanceof Response) return status;
  return json(installAnswer(status, named![1] === "2" ? 2 : 1, { bundleId: artifact.kind === "expo_go" ? EXPO_GO_BUNDLE_ID : null }));
}
