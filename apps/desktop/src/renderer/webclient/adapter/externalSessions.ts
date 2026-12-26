import type { ExternalSessionDetail } from "../../../shared/types/externalSessionDetail";
import type { ExternalSessionImportResult, ExternalSessionSummary } from "../../../shared/types/externalSessions";
import type { AdapterInfra, AdeNamespace } from "./types";
import { guardPinnedMembers } from "./runtimePinGuard";

/**
 * Import session on the web: the computer that a call is pinned to reads its
 * own CLI sessions and runs the import, over the commands the iPhone uses.
 *
 * Every read is authoritative. The dialog tries a failed scan again and names
 * the agents it could not read, so a failure must never arrive as "no
 * sessions". `watchDetail` stays absent, as for any computer other than the
 * desktop app's own: a preview is read once.
 */
export function createExternalSessionsNamespace(infra: AdapterInfra): AdeNamespace<"externalSessions"> {
  const { commands } = infra;
  const read = <T>(action: string, args: object): Promise<T> =>
    commands.call<T>(action, args as Record<string, unknown>, {
      authoritative: true,
      retainLastRead: false,
      // Never resolved: an authoritative read rejects instead.
      fallback: () => Promise.reject(new Error(`${action} did not answer.`)),
    });
  return guardPinnedMembers<AdeNamespace<"externalSessions">>({
    list: (args) => read<ExternalSessionSummary[]>("work.listExternalSessions", args ?? {}),
    getDetail: (args) => read<ExternalSessionDetail>("work.getExternalSessionDetail", args),
    import: (args) => commands.call<ExternalSessionImportResult>(
      "work.importExternalSession",
      args as unknown as Record<string, unknown>,
      { idempotent: false },
    ),
  }, "externalSessions", { list: 1, getDetail: 1, import: 1 }, infra);
}
