import type { LaneDeleteProgress, LaneDeleteStepName } from "../../../../shared/types";
import type { SessionLeadConfig } from "../../../../shared/lead";
import { showToast, type ToastInput } from "./toastStore";

/**
 * What the corner's one delete card (`DeleteCard`) draws for a delete. Every
 * delete is still a toast of its own in the store, with its own timer, actions
 * and result; a toast that carries a `DeleteRow` is drawn as a row of that
 * card instead of as a card of its own.
 */

export type DeletePart = {
  key: string;
  name: string;
  kind: "chat" | "terminal" | "lane";
  /** The key of the lane whose delete takes it along. */
  within?: string;
  state: "waiting" | "running" | "done" | "stays";
  /** How far a running lane is (0..1), when its computer says so. */
  fraction?: number;
};

export type DeleteRow = {
  kind: "lead" | "lane";
  name: string;
  /** How many Leads or lanes the row stands for: the card's headline adds these up. */
  size: number;
  lead?: SessionLeadConfig | null;
  parts: readonly DeletePart[];
  /** What it does right now, in a few words. */
  step: string | null;
  /** Null while it runs. */
  ended: "done" | "stays" | null;
};

const STEP_WORDS: Record<LaneDeleteStepName, string> = {
  stop_chats: "Stopping its chats",
  stop_ptys: "Stopping its terminals",
  stop_watchers: "Stopping its chats",
  destroy_mac_desktop: "Cleaning up",
  cleanup_env: "Cleaning up",
  git_status: "Checking its work",
  git_worktree_remove: "Removing its files",
  git_branch_delete: "Deleting its branches",
  git_remote_branch_delete: "Deleting its remote branches",
  pack_dir_remove: "Cleaning up",
  database_cleanup: "Cleaning up",
};

/** 0..1 over every part; null when nothing says how far it is. */
export function deleteRowProgress(row: DeleteRow): number | null {
  if (row.parts.length < 2 && row.parts[0]?.fraction == null) return null;
  const done = row.parts.reduce((sum, part) => sum + (part.state === "done" ? 1 : part.state === "running" ? part.fraction ?? 0 : 0), 0);
  return done / row.parts.length;
}

/** "3 chats and 2 lanes": what went. */
function deletePartsSummary(parts: readonly Pick<DeletePart, "kind">[]): string | null {
  const said = (["chat", "terminal", "lane"] as const).flatMap((kind) => {
    const size = parts.filter((part) => part.kind === kind).length;
    return size ? [`${size} ${kind}${size === 1 ? "" : "s"}`] : [];
  });
  return said.length ? [said.slice(0, -1).join(", "), said.at(-1)!].filter(Boolean).join(" and ") : null;
}

/** The card's line over its rows. */
export function deleteCardTitle(rows: readonly DeleteRow[]): string {
  const say = (of: readonly DeleteRow[]) => (["lead", "lane"] as const).flatMap((kind) => {
    const size = of.reduce((sum, row) => sum + (row.kind === kind ? row.size : 0), 0);
    return size ? [`${size} ${kind === "lead" ? "Lead" : "lane"}${size === 1 ? "" : "s"}`] : [];
  }).join(" and ");
  const running = rows.filter((row) => !row.ended);
  if (running.length) return `Deleting ${say(running)}`;
  const gone = rows.filter((row) => row.ended === "done");
  return gone.length ? `Deleted ${say(gone)}` : "Couldn't delete everything";
}

export type DeleteRowHandle = {
  readonly id: string;
  /** A lane (and what it takes along) starts. */
  start: (key: string) => void;
  /** It ended: gone, or still there. `chatsLeft`: it went, but not all its chats are known to have. */
  end: (key: string, deleted: boolean, chatsLeft?: boolean) => void;
  /** "3 chats and 2 lanes": all of it but what is known to stay. */
  summary: () => string | null;
  /** Says what runs now; null says only how much is done. */
  step: (text: string | null) => void;
  /** The computer's own steps of a running lane. */
  follow: (key: string, progress: LaneDeleteProgress) => void;
  /** Marks every part `gone` names as deleted. */
  sync: (gone: (part: DeletePart) => boolean) => void;
  /** The row's last word. */
  finish: (result: Omit<ToastInput, "id" | "deletion">, ended: "done" | "stays") => void;
};

/** Puts a running delete in the corner's delete card and returns what moves it along. */
export function showDeleteRow(input: {
  id: string;
  title: string;
  row: Omit<DeleteRow, "parts" | "step" | "ended" | "size"> & { size?: number };
  parts: readonly Omit<DeletePart, "state">[];
  step?: string | null;
}): DeleteRowHandle {
  const { id, title } = input;
  let row: DeleteRow = {
    size: 1,
    ...input.row,
    parts: input.parts.map((part) => ({ ...part, state: "waiting" as const })),
    step: input.step ?? null,
    ended: null,
  };
  const draw = () => {
    showToast({ id, tone: "info", busy: true, title, durationMs: 0, dismissible: false, replayMask: { title: true }, deletion: row });
  };
  const change = (next: Partial<DeleteRow>) => {
    // A late step of a delete that already said how it went.
    if (row.ended) return;
    row = { ...row, ...next };
    draw();
  };
  const changeParts = (of: (part: DeletePart) => boolean, next: Partial<DeletePart>) => {
    if (!row.parts.some((part) => of(part) && part.state !== "done")) return;
    change({ parts: row.parts.map((part) => (of(part) && part.state !== "done" ? { ...part, ...next } : part)) });
  };
  const takes = (key: string) => (part: DeletePart) => part.key === key || part.within === key;
  draw();
  return {
    id,
    start: (key) => changeParts(takes(key), { state: "running" }),
    end: (key, deleted, chatsLeft) => {
      if (deleted && chatsLeft) changeParts((part) => part.within === key, { state: "stays" });
      changeParts(deleted && chatsLeft ? (part) => part.key === key : takes(key), { state: deleted ? "done" : "stays" });
      if (row.step) change({ step: null });
    },
    summary: () => deletePartsSummary(row.parts.filter((part) => part.state !== "stays")),
    step: (step) => { if (step !== row.step) change({ step }); },
    follow: (key, progress) => {
      if (progress.overallStatus !== "running" || !progress.steps.length) return;
      if (!row.parts.some((part) => part.key === key && part.state === "running")) return;
      const left = progress.steps.filter((step) => step.status === "pending" || step.status === "running");
      const now = progress.steps.find((step) => step.status === "running");
      // Lanes that go side by side would take turns on the one line.
      const alone = row.parts.filter((part) => part.kind === "lane" && part.state === "running").length === 1;
      change({
        step: alone ? (now && STEP_WORDS[now.name]) ?? row.step : null,
        parts: row.parts.map((part) => (part.key === key ? { ...part, fraction: 1 - left.length / progress.steps.length } : part)),
      });
    },
    sync: (gone) => changeParts(gone, { state: "done" }),
    finish: (result, ended) => {
      row = {
        ...row,
        step: null,
        ended,
        parts: row.parts.map((part) => (part.state === "done" || part.state === "stays" ? part : { ...part, state: ended })),
      };
      showToast({ ...result, id, deletion: row });
    },
  };
}
