import { Clipboard } from "@phosphor-icons/react";
import type { PrFile } from "../../../../shared/types";
import { BRAND } from "../../../../shared/brand";
import { githubDirectStateCopy } from "../../../../shared/github/githubDirectStateCopy";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { base64ToBytes } from "../../../lib/base64";
import { useGithubAccountApp } from "../../../lib/useGithubAccountApp";
import { basenameOfPath, canCopyFile, runFileCopy, type CopyFileSource } from "../../files/v2/fileTransfer";
import { COLORS, MONO_FONT, SANS_FONT } from "../../lanes/laneDesignTokens";

export type PrHeadCommit = { owner: string; name: string; sha: string };

const LFS_POINTER_START = "version https://git-lfs.github.com/spec/v1";
const LFS_POINTER_MAX_BYTES = 1024;

/** One file's committed bytes at the pull request's head commit, from GitHub. */
export async function readPrHeadFile(head: PrHeadCommit, path: string): Promise<CopyFileSource> {
  const direct = window.ade.githubDirect;
  if (!isAdeAvailable(direct)) throw new Error(`${BRAND.NAME} can't read files from GitHub here.`);
  const result = await direct.request<"getFileContent">({
    op: "getFileContent",
    params: { owner: head.owner, name: head.name, path, ref: head.sha },
  });
  if (!result.ok) {
    throw new Error(githubDirectStateCopy(result.error, { owner: head.owner, name: head.name })?.body
      ?? `GitHub has no file to copy at ${path} in commit ${head.sha.slice(0, 7)}.`);
  }
  if (result.data.tooLarge) throw new Error("GitHub only sends files up to 1 MB here. Open the pull request on GitHub to download this one.");
  const bytes = base64ToBytes(result.data.content);
  // Git holds a pointer here, not the file the person sees in their folder.
  if (bytes.byteLength <= LFS_POINTER_MAX_BYTES && new TextDecoder().decode(bytes).startsWith(LFS_POINTER_START)) {
    throw new Error("This file is stored with Git LFS, so its commit holds only a pointer. Download it from GitHub.");
  }
  return { bytes, fileName: basenameOfPath(path) };
}

/**
 * Copy file for one changed file, named with the commit it comes from. Shown
 * only where the head commit's own bytes can be read: never the patch, and
 * never the lane's working copy, which can hold other changes.
 */
export function PrHeadFileCopy({ file, head }: { file: PrFile; head: PrHeadCommit | null }) {
  if (!head || file.status === "removed" || !canCopyFile() || !isAdeAvailable(window.ade.githubDirect)) return null;
  return <PrHeadFileCopyBar path={file.filename} head={head} />;
}

function PrHeadFileCopyBar({ path, head }: { path: string; head: PrHeadCommit }) {
  const { connected } = useGithubAccountApp();
  if (!connected) return null;
  return (
    <div
      style={{
        display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8,
        padding: "6px 14px", borderBottom: `1px solid ${COLORS.border}`, background: COLORS.recessedBg,
      }}
    >
      <span style={{ fontFamily: MONO_FONT, fontSize: 11, color: COLORS.textMuted }}>At {head.sha.slice(0, 7)}</span>
      <button
        type="button"
        title={`Copy this file as it is in commit ${head.sha.slice(0, 7)}`}
        onClick={() => void runFileCopy(() => readPrHeadFile(head, path))}
        style={{
          display: "inline-flex", alignItems: "center", gap: 5, height: 24, padding: "0 8px", borderRadius: 6,
          border: `1px solid ${COLORS.border}`, background: "transparent", color: COLORS.textSecondary,
          fontFamily: SANS_FONT, fontSize: 11, fontWeight: 600, cursor: "pointer",
        }}
      >
        <Clipboard size={12} weight="bold" aria-hidden />
        Copy file
      </button>
    </div>
  );
}
