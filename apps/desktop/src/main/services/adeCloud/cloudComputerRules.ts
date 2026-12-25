/**
 * The rules that hold only on an ADE Cloud computer.
 *
 * A cloud computer knows it is one from `ADE_CLOUD_INSTANCE_ID`: the machine
 * template sets it to the computer's 10-character id before ADE starts. Every
 * check reads the variable at call time, so a normal computer (no variable)
 * never meets these rules, on macOS, Windows and Linux alike.
 *
 * - One lane per cloud computer, across every project on it: people manage
 *   lanes, not computers, so a new lane gets its own computer. An archived
 *   lane still holds its computer. The check runs where a lane row comes to
 *   exist (`laneService.ts`), with the computer-wide count in
 *   `cloudComputerLaneHold.ts`. Every sentence it can give is in this file.
 * - Codex runs with full access there: the computer itself is the sandbox
 *   (`agentChatService.ts`).
 */

import fs from "node:fs";
import os from "node:os";
import { AdeExpectedError } from "../../../shared/expectedError";
import { BRAND } from "../../../shared/brand";
import { CLOUD_MAC_SHAPE, type CloudComputerOs } from "../../../../../account-directory/src/cloud/contract";
import { isCloudMacInstanceId } from "../../../shared/cloudMac";
import { cloudMemoryKillResizeHint } from "./cloudMemoryKillNotice";

/** Whether a cloud computer's id is a DAEX Cloud Mac's. */
export function isCloudMacId(id: string): boolean {
  return isCloudMacInstanceId(id);
}

const cloudInstanceIdOf = (env: NodeJS.ProcessEnv): string => (env.DAEX_CLOUD_INSTANCE_ID || env.ADE_CLOUD_INSTANCE_ID)?.trim() ?? "";

/** Whether this ADE runs on an ADE Cloud computer (the machine template sets the variable): a Linux one or a Mac. */
export function isAdeCloudComputer(env: NodeJS.ProcessEnv = process.env): boolean {
  const id = cloudInstanceIdOf(env);
  return /^[a-z0-9]{10}$/.test(id) || isCloudMacInstanceId(id);
}

/** Whether this ADE runs on a DAEX Cloud Mac (its drive's `boot.sh` sets the id). */
export function isAdeCloudMac(env: NodeJS.ProcessEnv = process.env): boolean {
  return isCloudMacInstanceId(cloudInstanceIdOf(env));
}

/** Which OS this DAEX Cloud computer runs, or null on the person's own machine. */
export function adeCloudComputerOs(env: NodeJS.ProcessEnv = process.env): CloudComputerOs | null {
  if (!isAdeCloudComputer(env)) return null;
  return isAdeCloudMac(env) ? "mac" : "linux";
}

/**
 * Whether a chat on this computer may borrow a DAEX Cloud runner of `targetOs`.
 * On the person's own machine (`hostCloudOs === null`), both Linux and Mac are
 * allowed. On a DAEX Cloud computer, only the other OS is allowed: borrowing
 * the same OS as the computer the chat already runs on stays refused.
 */
export function canBorrowCloudRunnerOs(
  targetOs: CloudComputerOs,
  hostCloudOs: CloudComputerOs | null = adeCloudComputerOs(),
): boolean {
  return hostCloudOs === null || hostCloudOs !== targetOs;
}

/**
 * Why this computer refuses borrowing a DAEX Cloud runner of `targetOs`, or
 * null when borrowing is allowed. Single source of truth shared by `daex
 * devices use`, `--machine cloud`, and `cloud.runner_ensure`.
 */
export function cloudRunnerSameOsRefusal(input: {
  targetOs: CloudComputerOs;
  hostCloudOs?: CloudComputerOs | null;
  surface: "devices_use" | "machine_cloud" | "runner_ensure";
  deviceKind?: "ios" | "android" | "screen" | "app" | null;
  /** Whether passing `--os <other>` would work for this command/device. */
  canUseOtherOs?: boolean;
}): string | null {
  const hostCloudOs = input.hostCloudOs !== undefined ? input.hostCloudOs : adeCloudComputerOs();
  if (canBorrowCloudRunnerOs(input.targetOs, hostCloudOs) || hostCloudOs === null) return null;
  const hostLabel = hostCloudOs === "mac" ? "Mac" : "Linux";
  const otherOs: CloudComputerOs = hostCloudOs === "mac" ? "linux" : "mac";
  const otherLabel = otherOs === "mac" ? `a ${BRAND.CLOUD_NAME} Mac` : `a ${BRAND.CLOUD_NAME} Linux computer`;
  if (input.surface === "devices_use") {
    const kind = input.deviceKind ?? "app";
    const canOther = input.canUseOtherOs ?? (kind === "app" || kind === "screen");
    return `This chat already runs on ${BRAND.CLOUD_NAME} (${hostLabel}). Use ${BRAND.CLI} devices use ${kind}@here for this computer${canOther ? `, or pass --os ${otherOs} to borrow ${otherLabel}` : ""}.`;
  }
  if (input.surface === "machine_cloud") {
    const canOther = input.canUseOtherOs === true;
    return `This chat already runs on ${BRAND.CLOUD_NAME} (${hostLabel}). Run the command directly here (leave out --machine cloud)${canOther ? `, or add --os ${otherOs} to borrow ${otherLabel}` : ""}.`;
  }
  const toolsLabel = hostCloudOs === "mac" ? "macOS" : "Linux";
  return `This chat already runs on ${BRAND.CLOUD_NAME} (${hostLabel}). Run ${toolsLabel} tools directly here instead of starting a second ${hostLabel} runner (or pass --os ${otherOs} to borrow ${otherLabel}).`;
}

/**
 * The agent prompt's one line, only on an ADE Cloud computer. Without it an
 * agent there did not know it ran on its lane's own cloud computer, read ADE's
 * memory guard stopping a build as a bare "Killed", and never thought to ask
 * for a bigger size, which an agent may do only by asking the person on a card.
 *
 * The one copy: the runtime block of `buildCodingAgentSystemPrompt`
 * (`ai/tools/systemPrompt.ts`) carries it for Claude, Codex, Copilot, Droid,
 * OpenCode and Pi, and `buildAdeGuidanceForLane` (`agentChatService.ts`) for
 * Cursor, Muse and the ACP agents. On a Mac, CLI sessions get it too
 * (`cloudMacCliGuidance`). It lives here, not in `systemPrompt.ts`, because
 * the chat tests replace that module whole.
 *
 * A Mac's drive has one size and fills with the repository, its dependencies
 * and build caches, so the line says how to read it and what is safe to clean
 * before DAEX's storage guard pauses agent work. Stable words, no live number:
 * it sits in every session's prompt.
 */
export function describeAdeCloudComputer(): string | null {
  if (!isAdeCloudComputer()) return null;
  const memoryGb = Math.round(os.totalmem() / 2 ** 30);
  if (isAdeCloudMac()) {
    // A Mac has one size, its own simulator and its own screen: no resize, and `daex apple` and `daex screen` run here.
    return `**DAEX Cloud:** you run on this lane's own DAEX Cloud Mac (macOS, Apple silicon, ${memoryGb} GB memory, Xcode). A stop keeps only \`~/drive\`, a fixed ${CLOUD_MAC_SHAPE.driveGb} GB that can't grow: the repository, its dependencies, build output, caches and DAEX's data all share it; \`/\` (\`$TMPDIR\`, \`/tmp\`) has ~60 GB of ephemeral scratch space erased at stop (use it for large temporary downloads or throwaway builds), and Simulator devices live on \`/\` so they do not survive a stop. Check \`~/drive\` with \`df -h ~/drive\`, keep build output and caches small, and clean up before it fills (new agent work pauses when it is nearly full): package download caches, Xcode's DerivedData and build output that git ignores are safe to delete; never delete \`.git\`, \`~/drive/.ade\` or \`~/drive/.daex\`. When only 15% is free, DAEX removes package download caches and old Xcode/iOS Simulator build data by itself, skipping a tool that is running when it checks; at 10% it also removes active Xcode/iOS Simulator build data when no Xcode tool runs (the next build is a full one), and a chat in use hears when it does. You get a note before your next turn as the drive passes 20%, 12% and 7% free. It stops after a few idle minutes; a running build or test counts as work. \`daex apple\` uses this Mac's own simulator, and \`daex screen\` drives this Mac's own screen (including \`--real\` and \`daex screen hover\` with no user approval card); it is the Mac's primary display, the same screen the person watches in the live viewer. Before you launch an app you built here that needs camera, microphone or other macOS privacy access, run \`nomac-permit <bundleId> camera microphone\` (or \`nomac-permit <bundleId> all\`) so macOS grants it without a prompt nobody can answer. Device signing and notarization need the person's own Apple account and aren't set up here. A Mac has one fixed size: if a command runs out of memory, use less memory and tell the person. Details: **daex-cloud**.`;
  }
  // A full computer (Large, X-Large) has KVM: say what it can do, so an agent offers it, and that the person decides.
  const fullComputer = fs.existsSync("/dev/kvm")
    ? ` This is a full computer (KVM and Docker): it can run a Windows VM (free 90-day trial) to test a Windows build (**daex-cloud**, \`references/windows-vm.md\`). Offer it when Windows testing would help and no Windows machine is online, and start one only after the person says yes: it takes about 25 minutes the first time, 13–21 GB of disk, and credits while it runs.`
    : "";
  return `**DAEX Cloud:** you run on this lane's own DAEX Cloud computer (Linux, ${memoryGb} GB memory). When memory runs out, DAEX's memory guard stops the biggest process and a DAEX note says so; "Killed" or exit 137 alone can also be a timeout. After that note: ${cloudMemoryKillResizeHint(memoryGb)} For more disk, \`daex cloud resize --free <GB> --reason "…"\` grows it with no card, up to its size's maximum (the computer restarts).${fullComputer} Details: **daex-cloud**.`;
}

/** The cloud Mac line for a tracked CLI session's guidance (`buildTrackedCliLaunchCommand`'s `machineGuidance`); null anywhere else. */
export function cloudMacCliGuidance(): string | null {
  return isAdeCloudMac() ? describeAdeCloudComputer() : null;
}

/**
 * Where an agent may change things, for every agent prompt that names its
 * lane's worktree (`buildCodingAgentSystemPrompt`, and the lane directive and
 * Claude background prompt in `agentChatService.ts`). `elsewhere` is the
 * caller's own sentence for a normal computer, kept as it was.
 *
 * A Linux cloud computer exists for its one lane, so the rest of it is the
 * lane's too: a tool the work needs (a Windows VM, an emulator, a cache) lives
 * under the home folder and runs in Docker, and the worktree-only rule had
 * agents refuse that, or put a VM's disk inside the repository, where the lane
 * backup and the idle cleanup carry it. A cloud Mac keeps only `~/drive`, so it
 * keeps the normal rule.
 */
export function laneWriteScopeSentence(elsewhere: string): string {
  if (!isAdeCloudComputer() || isAdeCloudMac()) return elsewhere;
  return "Keep repository changes inside this worktree. This DAEX Cloud computer is this lane's own, so you may also make your own folders under your home folder and run Docker when the task needs it (a VM, an emulator, a cache); never change another checkout of the repository or DAEX's own folders (`~/.ade`, `~/.daex`), and ask the person first before anything that takes a lot of disk, time or credits. Reading anywhere is fine. Save captures for daex proof attach in this lane workspace or an authorized OS temporary directory. A separate home folder is outside the proof roots.";
}

/** What a person or an agent reads when a cloud computer refuses a second lane. Stable: the UI and the CLI show it as is. */
const CLOUD_COMPUTER_ONE_LANE_MESSAGE =
  `This ${BRAND.CLOUD_NAME} computer already holds a lane, and each cloud computer holds one. Start a new lane on ${BRAND.CLOUD_NAME} instead: it gets its own computer.`;

/** What a person or an agent reads when two processes make a lane on one cloud computer and the check waited too long. */
export const CLOUD_COMPUTER_LANE_CHECK_BUSY_MESSAGE =
  `${BRAND.NAME} couldn't check the lanes on this ${BRAND.CLOUD_NAME} computer, because another lane is being made here now. Try again in a moment.`;

/**
 * What a person or an agent reads when the lane a cloud computer holds is
 * archived. An archived lane keeps its computer (one-click restore), so the
 * computer is still taken.
 */
function cloudComputerArchivedLaneMessage(laneName: string): string {
  const name = laneName.trim() || "that lane";
  return `This ${BRAND.CLOUD_NAME} computer belongs to the archived lane "${name}". `
    + `Restore that lane to use this computer again, or start a new lane on ${BRAND.CLOUD_NAME}: it gets its own computer.`;
}

/**
 * A new lane refused on a cloud computer that already holds one (active, or
 * archived when `archivedLaneName` is set). An answer, not a bug (`user`), so
 * no Sentry issue. No `name` or `code` of its own: the message crosses IPC
 * and JSON-RPC unchanged.
 */
export class CloudComputerLaneLimitError extends AdeExpectedError {
  readonly cloudComputerLaneLimit = true;
  constructor(archivedLaneName?: string | null) {
    super(archivedLaneName != null ? cloudComputerArchivedLaneMessage(archivedLaneName) : CLOUD_COMPUTER_ONE_LANE_MESSAGE, "user");
  }
}

/**
 * A chat or an agent CLI refused in the main checkout of a cloud computer. It
 * holds one lane, the one people see and delete, and its main checkout is only
 * the copy that lane was made from. Names the lane, so an agent can go again.
 */
export class CloudComputerMainCheckoutError extends AdeExpectedError {
  constructor(lane: { id: string; name: string }) {
    super(
      `Work on this ${BRAND.CLOUD_NAME} computer goes in its lane "${lane.name}", not in the main checkout. Use that lane (${lane.id}), or name no lane.`,
      "user",
    );
  }
}

type CloudComputerLane = { id: string; name: string; color: string | null };
export type CloudComputerLaneReader = {
  getCloudComputerLane?: () => CloudComputerLane | null;
  getArchivedCloudComputerLane?: () => { name: string } | null;
  getPrimaryLane?: () => { laneId: string } | null;
};

/**
 * The lane a session in a cloud computer's main checkout is filed under in its
 * saved copy: the lane the computer holds, the only one people see. Null for
 * every other session.
 */
export function cloudLaneOfMainCheckout(laneService: CloudComputerLaneReader, laneId: string | null | undefined): CloudComputerLane | null {
  const cloudLane = laneId ? laneService.getCloudComputerLane?.() ?? null : null;
  return cloudLane && laneService.getPrimaryLane?.()?.laneId === laneId ? cloudLane : null;
}

/**
 * Session rows as every list on every device gets them: one in the main
 * checkout reads as the lane the computer holds, so it shows there and can be
 * deleted. The row in the database keeps its own lane, where it runs.
 */
export function filedInCloudLane<T extends { laneId: string; laneName: string }>(
  laneService: CloudComputerLaneReader | null | undefined,
  rows: T[],
): T[] {
  const cloudLane = laneService?.getCloudComputerLane?.() ?? null;
  const mainCheckoutId = cloudLane ? laneService?.getPrimaryLane?.()?.laneId : null;
  if (!cloudLane || !mainCheckoutId) return rows;
  return rows.map((row) => (row.laneId === mainCheckoutId ? { ...row, laneId: cloudLane.id, laneName: cloudLane.name } : row));
}

/** The lanes a list of one lane reads: the cloud lane's list has the main checkout's rows too. */
export function laneIdsListedAs(laneService: CloudComputerLaneReader | null | undefined, laneId: string): string[] {
  const mainCheckoutId = laneService?.getCloudComputerLane?.()?.id === laneId ? laneService.getPrimaryLane?.()?.laneId : null;
  return mainCheckoutId ? [laneId, mainCheckoutId] : [laneId];
}

/**
 * The lane a new chat or agent CLI starts in. On a cloud computer that holds a
 * lane, none named means that lane, and its main checkout is refused. With that
 * lane archived, both are refused until it is restored. Anywhere else the
 * caller's own choice stands.
 */
export function laneForNewWork(
  laneService: CloudComputerLaneReader,
  requested: string | null | undefined,
): string {
  const laneId = requested?.trim() ?? "";
  const cloudLane = laneService.getCloudComputerLane?.() ?? null;
  if (!cloudLane && (!laneId || laneService.getPrimaryLane?.()?.laneId === laneId)) {
    const archived = laneService.getArchivedCloudComputerLane?.() ?? null;
    if (archived) throw new CloudComputerLaneLimitError(archived.name);
  }
  if (!cloudLane || laneId === cloudLane.id) return laneId;
  if (!laneId) return cloudLane.id;
  if (cloudLaneOfMainCheckout(laneService, laneId)) throw new CloudComputerMainCheckoutError(cloudLane);
  return laneId;
}
