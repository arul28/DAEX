import fs from "node:fs";
import path from "node:path";
import type { CloudBackupReport, CloudLaneBackup, CloudLaneBackupFacts } from "../../../account-directory/src/cloud/contract";
import type { CloudApiClient } from "../../../desktop/src/shared/cloudApiClient";

/** Rewrites `[remote "origin"]`'s `url` in a copied `.git/config` so each test stays isolated from the shared template. */
export function setOriginUrl(repoDir: string, originPath: string): void {
  const configPath = path.join(repoDir, ".git", "config");
  const raw = fs.readFileSync(configPath, "utf8");
  const normalized = originPath.replace(/\\/g, "/");
  let replaced = false;
  const updated = raw.replace(/(\[remote "origin"\][\s\S]*?^\s*url\s*=\s*).+$/m, (_match, prefix: string) => {
    replaced = true;
    return `${prefix}${normalized}`;
  });
  if (!replaced) throw new Error(`Could not rewrite origin url in ${configPath}`);
  fs.writeFileSync(configPath, updated, "utf8");
}

/** Every file a person sees in the lane (not .git), with its bytes or its link target. */
export function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const next = path.join(rel, entry.name);
      const full = path.join(dir, next);
      if (entry.isSymbolicLink()) out[next] = `link:${fs.readlinkSync(full)}`;
      else if (entry.isDirectory()) walk(next);
      else out[next] = fs.readFileSync(full).toString("base64");
    }
  };
  walk("");
  return out;
}

/** The account server as the computer sees it: backups in memory, one per (machine, lane). */
export function fakeServer() {
  const rows = new Map<string, CloudLaneBackup & { bundle: Buffer; patch: Buffer }>();
  const pending = new Map<string, { parts: Record<string, Buffer[]>; start: { fingerprint: string; facts: CloudLaneBackupFacts } }>();
  const reports: CloudBackupReport[] = [];
  const deleted: string[] = [];
  const key = (machineKey: string, laneId: string) => `${machineKey}/${laneId}`;
  const api = {
    laneBackups: async (laneId?: string | null, machineKey?: string | null, includeIgnored = false) =>
      [...rows.values()].filter((row) => (!laneId || row.laneId === laneId)
        && (!machineKey || row.machineKey === machineKey || row.restoredByMachineKey === machineKey)
        && (!row.laneId.startsWith("ignored:") || (includeIgnored && Boolean(laneId || machineKey)))),
    forgetLaneBackup: async (machineKey: string, laneId: string) => ({ deleted: Number(rows.delete(key(machineKey, laneId))) }),
    savedChats: async () => ({ chats: [] }),
    savedSessions: async () => ({ sessions: [] }),
    listComputers: async () => [],
    startLaneBackup: async (machineKey: string, laneId: string, start: { fingerprint: string; facts: CloudLaneBackupFacts }) => {
      const uploadId = `${machineKey}-${laneId}-${pending.size}`;
      pending.set(uploadId, { parts: { bundle: [], patch: [] }, start });
      return { uploadId, partBytes: 1024 };
    },
    putLaneBackupPart: async (_m: string, _l: string, uploadId: string, kind: string, part: number, _i: string, bytes: Buffer) => {
      pending.get(uploadId)!.parts[kind]![part - 1] = Buffer.from(bytes);
      return { ok: true, bytes: bytes.byteLength };
    },
    commitLaneBackup: async (machineKey: string, laneId: string, uploadId: string) => {
      const upload = pending.get(uploadId)!;
      const bundle = Buffer.concat(upload.parts.bundle!);
      const patch = Buffer.concat(upload.parts.patch!);
      const row = {
        ...upload.start.facts, machineKey, laneId, instanceId: "box", fingerprint: upload.start.fingerprint,
        bundleBytes: bundle.byteLength, patchBytes: patch.byteLength, bundleParts: upload.parts.bundle!.length, patchParts: upload.parts.patch!.length,
        savedAt: Date.now() + rows.size, restoredAt: null, restoredByMachineKey: null, bundle, patch,
      };
      rows.set(key(machineKey, laneId), row);
      return row;
    },
    readLaneBackupPart: async (machineKey: string, laneId: string, kind: "bundle" | "patch", part: number) => {
      const row = rows.get(key(machineKey, laneId))!;
      const bytes = kind === "bundle" ? row.bundle : row.patch;
      const slice = bytes.subarray((part - 1) * 1024, part * 1024);
      return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength);
    },
    // As the server: the computer's own backup of the lane, and every one of the lane it restored.
    deleteLaneBackup: async (machineKey: string, laneId: string) => {
      const gone = [...rows.entries()].filter(([, row]) => row.laneId === laneId && (row.machineKey === machineKey || row.restoredByMachineKey === machineKey));
      for (const [id] of gone) {
        deleted.push(id);
        rows.delete(id);
      }
      return { deleted: gone.length };
    },
    markLaneBackupRestored: async (machineKey: string, laneId: string, _instanceId: string, fingerprint: string) => {
      const row = rows.get(key(machineKey, laneId))!;
      // As the server: only the backup the computer applied.
      if (row.fingerprint !== fingerprint) throw new Error("not found");
      row.restoredAt = Date.now();
      row.restoredByMachineKey = "key-new";
      return { ok: true };
    },
    reportLaneBackups: async (report: CloudBackupReport) => {
      reports.push(report);
      return { state: report.complete && report.lanes.every((lane) => ["clean", "saved", "unchanged"].includes(lane.state)) ? "current" as const : "failed" as const };
    },
  };
  return { api: api as unknown as CloudApiClient, rows, reports, deleted };
}
