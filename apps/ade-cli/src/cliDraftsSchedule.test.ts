import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AdeDb } from "../../desktop/src/main/services/state/kvDb";
import { openFreshKvDb } from "../../desktop/src/test/freshKvDb";
import {
  claimDraftForManualSend,
  claimScheduledDraft,
  createDraft,
  getDraft,
  listDrafts,
  setDraftStatusIfClaimed,
  setDraftStatusIfSending,
  updateDraft,
} from "../../desktop/src/main/services/chat/draftService";
import { buildCliPlan, parseCliArgs } from "./cli";
import { commandStartsComputer, extractMachineTargeting } from "./cliMachineTargeting";

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

function executePlan(
  argv: string[],
  handlers: {
    listDrafts: () => unknown;
    updateDraft?: (args: Record<string, unknown>) => unknown;
    sendDraftNow?: (args: Record<string, unknown>) => unknown;
  },
  betweenSteps?: () => void,
) {
  const plan = buildCliPlan(argv, parseCliArgs(argv).options);
  expect(plan.kind).toBe("execute");
  if (plan.kind !== "execute") throw new Error("Expected execute plan");
  const values: Record<string, unknown> = {};
  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index]!;
    if (index === 1) betweenSteps?.();
    const params = typeof step.params === "function" ? step.params(values) : step.params;
    const argsRecord = (params as { arguments?: { action?: string; args?: Record<string, unknown> } }).arguments;
    const action = argsRecord?.action;
    if (action === "listDrafts") {
      values[step.key] = { domain: "chat", action, result: handlers.listDrafts() };
    } else if (action === "updateDraft" && handlers.updateDraft) {
      values[step.key] = { domain: "chat", action, result: handlers.updateDraft(argsRecord?.args ?? {}) };
    } else if (action === "sendDraftNow" && handlers.sendDraftNow) {
      values[step.key] = { domain: "chat", action, result: handlers.sendDraftNow(argsRecord?.args ?? {}) };
    } else {
      throw new Error(`Unexpected action ${String(action)}`);
    }
  }
  return plan.shapeResult ? plan.shapeResult(values) : values;
}

describe("CLI drafts schedule two-step guarded plan", () => {
  let root: string;
  let db: AdeDb;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cli-drafts-schedule-"));
    fs.mkdirSync(path.join(root, ".ade", "artifacts"), { recursive: true });
    db = await openFreshKvDb(path.join(root, ".ade", "ade.db"), quietLogger as never);
  });

  beforeEach(() => {
    db.run("delete from prompt_stashes");
  });

  afterAll(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const dbHandlers = () => ({
    listDrafts: () => listDrafts(db),
    updateDraft: (args: Record<string, unknown>) => updateDraft(db, args),
  });

  it("validates explicit schedule targets and fire time up front before issuing any host call", async () => {
    expect(() => buildCliPlan(
      ["drafts", "schedule", "draft-1", "--in", "30m"],
      parseCliArgs(["drafts", "schedule", "draft-1", "--in", "30m"]).options,
    )).toThrow(/--target|--new-chat/i);
    expect(() => buildCliPlan(
      ["drafts", "schedule", "draft-1", "--target", "chat-1"],
      parseCliArgs(["drafts", "schedule", "draft-1", "--target", "chat-1"]).options,
    )).toThrow(/--at|--in/i);

    const plan = buildCliPlan(
      ["drafts", "schedule", "draft-1", "--in", "30m", "--target", "chat-1"],
      parseCliArgs(["drafts", "schedule", "draft-1", "--in", "30m", "--target", "chat-1"]).options,
    );
    expect(plan.kind).toBe("execute");
    expect(await commandStartsComputer(plan.kind === "execute" ? plan.steps : [])).toBe(true);
  });

  it("reads local draft images as bytes without forwarding private paths or uploading to another machine", async () => {
    const source = path.join(root, "outside-project.png");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=", "base64");
    fs.writeFileSync(source, png);
    const argv = ["drafts", "create", "--prompt", "look", "--image", source];
    const { command, options } = extractMachineTargeting(parseCliArgs([
      "--project-root", path.join(root, "project", "subfolder"), ...argv,
    ]));
    const plan = buildCliPlan(command, options);
    expect(plan.kind).toBe("execute");
    if (plan.kind !== "execute") return;
    expect(plan.steps).toHaveLength(1);
    await plan.steps[0]!.prepare?.({});
    const params = plan.steps[0]!.params;
    const request = typeof params === "function" ? params({}) : params;
    const call = (request as { arguments: { action: string; args: { images: Array<{ data: string; filename: string }> } } }).arguments;
    expect(call.action).toBe("createDraftWithImages");
    expect(call.args.images).toEqual([{ data: png.toString("base64"), filename: "draft.png" }]);
    expect(JSON.stringify(call.args)).not.toContain(source);
    expect(() => extractMachineTargeting(parseCliArgs([...argv, "--machine", "Box"]))).toThrow();

    const tooMany = ["drafts", "create", "--prompt", "look", ...Array.from({ length: 11 }, () => ["--image", source]).flat()];
    expect(() => buildCliPlan(tooMany, options)).toThrow(/at most 10 images/);
  });

  it("schedules plain, already-scheduled, and already-sent drafts with explicit targets using observed guards", () => {
    const plain = createDraft(db, { text: "plain draft" });
    const armed = executePlan(
      ["drafts", "schedule", plain.id, "--in", "45m", "--target", "chat-1"],
      dbHandlers(),
    ) as { status: string; targetKind: string; targetSessionId: string };
    expect(armed).toMatchObject({ status: "scheduled", targetKind: "existing", targetSessionId: "chat-1" });

    // Rescheduling an already-scheduled row to an explicit new-chat target succeeds.
    const retargeted = executePlan(
      ["drafts", "schedule", plain.id, "--in", "2h", "--new-chat", "--lane", "lane-1", "--provider", "codex", "--model", "openai/gpt-5.4"],
      dbHandlers(),
    ) as { status: string; targetKind: string; targetLaneId: string; model: string };
    expect(retargeted).toMatchObject({
      status: "scheduled",
      targetKind: "new",
      targetLaneId: "lane-1",
      model: "openai/gpt-5.4",
    });

    // Deliver the row, then explicitly re-schedule the sent ID with an explicit target.
    const claim = claimScheduledDraft(db, plain.id)!;
    expect(setDraftStatusIfSending(db, plain.id, { status: "sent", firedAt: new Date().toISOString() }, claim)).toBe(true);
    const seenArgs: Record<string, unknown>[] = [];
    const resent = executePlan(
      ["drafts", "schedule", plain.id, "--in", "90m", "--target", "chat-2"],
      {
        listDrafts: () => listDrafts(db),
        updateDraft: (args) => {
          seenArgs.push(args);
          return updateDraft(db, args);
        },
      },
    ) as { status: string; targetSessionId: string };
    expect(seenArgs[0]).toMatchObject({ expectedStatus: "sent" });
    expect(resent).toMatchObject({ status: "scheduled", targetSessionId: "chat-2" });
  });

  it("rejects when a draft changes version or finishes sending between the read and update steps", () => {
    const draft = createDraft(db, {
      text: "scheduled",
      schedule: {
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
        targetKind: "existing",
        targetSessionId: "chat-1",
      },
    });

    // Case 1: another editor changes the row between step 1 and step 2.
    expect(() => executePlan(
      ["drafts", "schedule", draft.id, "--in", "2h", "--target", "chat-2"],
      dbHandlers(),
      () => {
        updateDraft(db, { id: draft.id, text: "edited between steps" });
      },
    )).toThrow(/updated elsewhere/i);
    expect(getDraft(db, draft.id)).toMatchObject({ text: "edited between steps", targetSessionId: "chat-1" });

    // Case 2: the scheduler delivers the row between step 1 and step 2.
    expect(() => executePlan(
      ["drafts", "schedule", draft.id, "--in", "2h", "--target", "chat-2"],
      dbHandlers(),
      () => {
        const claim = claimScheduledDraft(db, draft.id)!;
        setDraftStatusIfSending(db, draft.id, { status: "sent", firedAt: new Date().toISOString() }, claim);
      },
    )).toThrow(/already sent/i);
    expect(getDraft(db, draft.id)?.status).toBe("sent");
  });

  it("rejects scheduling a currently sending row without touching its claim token", () => {
    const draft = createDraft(db, {
      text: "in flight",
      schedule: {
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
        targetKind: "existing",
        targetSessionId: "chat-1",
      },
    });
    const claimToken = claimScheduledDraft(db, draft.id)!;

    expect(() => executePlan(
      ["drafts", "schedule", draft.id, "--in", "2h", "--target", "chat-2"],
      dbHandlers(),
    )).toThrow(/currently being sent/i);

    expect(setDraftStatusIfSending(db, draft.id, {
      status: "sent",
      firedAt: new Date().toISOString(),
    }, claimToken)).toBe(true);
    expect(getDraft(db, draft.id)?.status).toBe("sent");
  });

  it("handles legacy DB rows with null updated_at/status and pre-guard legacy hosts", () => {
    const createdAt = "2026-01-10T10:00:00.000Z";
    db.run(
      `insert into prompt_stashes(id, text, attachments_json, attachment_origin_site_id, provider, model_id, created_at)
       values (?, ?, '[]', null, null, null, ?)`,
      ["legacy-cli-row", "old row", createdAt],
    );

    const scheduledLegacy = executePlan(
      ["drafts", "schedule", "legacy-cli-row", "--in", "30m", "--target", "chat-1"],
      dbHandlers(),
    ) as { status: string; targetSessionId: string; updatedAt: string };
    expect(scheduledLegacy).toMatchObject({ status: "scheduled", targetSessionId: "chat-1" });
    expect(scheduledLegacy.updatedAt).not.toBe(createdAt);

    // Pre-scheduling legacy host: listDrafts omits updatedAt/status and updateDraft ignores extra guard keys.
    let received: Record<string, unknown> | null = null;
    const legacyHostResult = executePlan(
      ["drafts", "schedule", "old-host-row", "--in", "30m", "--target", "chat-1"],
      {
        listDrafts: () => [{ id: "old-host-row", text: "from old host", createdAt }],
        updateDraft: (args) => {
          received = args;
          return { id: args.id, text: "from old host", createdAt, kind: "scheduled", status: "scheduled" };
        },
      },
    ) as { status: string };
    expect(legacyHostResult.status).toBe("scheduled");
    expect(received).toMatchObject({
      id: "old-host-row",
      expectedUpdatedAt: createdAt,
      expectedStatus: "draft",
    });
  });

  it("guards CLI drafts now <id> with observed version, preserves intentional sent resend, and rejects mid-flight races", async () => {
    const plan = buildCliPlan(["drafts", "now", "draft-1"], parseCliArgs(["drafts", "now", "draft-1"]).options);
    expect(plan.kind).toBe("execute");
    expect(await commandStartsComputer(plan.kind === "execute" ? plan.steps : [])).toBe(true);

    const draft = createDraft(db, {
      text: "Send now via CLI",
      schedule: {
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
        targetKind: "existing",
        targetSessionId: "chat-1",
      },
    });
    const fakeSendNow = (args: Record<string, unknown>) => {
      const claimed = claimDraftForManualSend(db, args);
      if (!claimed.ok) return { ok: false, error: claimed.error };
      try {
        setDraftStatusIfClaimed(
          db,
          claimed.entry.id,
          { status: "sent", firedAt: new Date().toISOString() },
          claimed.claimToken,
          claimed.claimedStatus,
        );
        return { ok: true };
      } finally {
        claimed.release();
      }
    };

    // Scheduler delivers between step 1 (listDrafts) and step 2 (sendDraftNow) -> rejected!
    const raced = executePlan(
      ["drafts", "now", draft.id],
      { listDrafts: () => listDrafts(db), sendDraftNow: fakeSendNow },
      () => {
        const claim = claimScheduledDraft(db, draft.id)!;
        setDraftStatusIfSending(db, draft.id, { status: "sent", firedAt: new Date().toISOString() }, claim);
      },
    ) as { ok: boolean; error?: string };
    expect(raced).toMatchObject({ ok: false, error: expect.stringMatching(/already sent/i) });

    // Explicit intentional CLI `drafts now <sent-id>` observes current `sent` state and succeeds.
    const seenArgs: Record<string, unknown>[] = [];
    const resent = executePlan(
      ["drafts", "now", draft.id],
      {
        listDrafts: () => listDrafts(db),
        sendDraftNow: (args) => {
          seenArgs.push(args);
          return fakeSendNow(args);
        },
      },
    ) as { ok: boolean };
    expect(seenArgs[0]).toMatchObject({ id: draft.id, expectedStatus: "sent" });
    expect(resent.ok).toBe(true);
  });
});
