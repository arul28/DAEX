import { describe, expect, it } from "vitest";
import type { CloudLaunchRecord } from "../../../account-directory/src/cloud/contract";
import { cloudLaunchComputerWords, setupSizePastCard, takeCloudLaunchSize, type CloudChatLaunchSnapshot } from "./cloudLaunchCard";
import type { ChatLaunchStage } from "./types/chatLaunch";

/** A launch card at a size, as much of it as its size needs. */
const card = (cloud: { sizeId: string; shapeId?: string }): CloudChatLaunchSnapshot => ({ cloud: { ...cloud } }) as CloudChatLaunchSnapshot;
const environment = (stage: Partial<ChatLaunchStage>) => ({ stages: [{ id: "environment", status: "running", ...stage } as ChatLaunchStage] });
/** The one sentence a brain from before the second step says it moved up with: released apps match it word for word. */
const MOVED_TO_MEDIUM = "Setup needed more than 4 GB, so DAEX moved this computer to Medium, which uses credits.";

// A launch's setup moved its computer up: when the card reads the new size from
// the server (never on every snapshot), and what it says once it has it.
describe("a cloud launch whose setup moved its computer up", () => {
  it.each<[string, { sizeId: string; shapeId?: string }, Partial<ChatLaunchStage>, boolean]>([
    ["a new brain at Medium, a Small card", { sizeId: "small" }, { autoSize: { why: "setup_memory", to: "medium" }, detail: MOVED_TO_MEDIUM }, true],
    ["an older brain's words alone, a Small card", { sizeId: "small" }, { detail: MOVED_TO_MEDIUM }, true],
    ["a Medium card that already says so", { sizeId: "medium" }, { detail: MOVED_TO_MEDIUM }, false],
    ["the 16 GB step, a Medium card", { sizeId: "medium" }, { autoSize: { why: "setup_memory", to: "c-4x16" }, detail: "Setup needed more than 8 GB…" }, true],
    ["the 16 GB step, a card that has it", { sizeId: "medium", shapeId: "c-4x16" }, { autoSize: { why: "setup_memory", to: "c-4x16" } }, false],
    ["setup running as asked", { sizeId: "small" }, { detail: "npm packages" }, false],
  ])("%s: reads the size from the server: %s", (_label, cloud, stage, reads) => {
    expect(setupSizePastCard(card(cloud).cloud, environment(stage)) != null).toBe(reads);
  });

  const at = (record: Partial<CloudLaunchRecord>) => record as CloudLaunchRecord;
  const sixteen = { sizeId: null, shapeId: "c-4x16", autoSize: null, autoSizeShape: { shapeId: "c-4x16", sizeId: "medium" as const, why: "setup_memory" as const, note: "Setup needed more than 8 GB." } };

  it("takes the 16 GB size, which has no tier, and says its own CPU and memory, never the nearest tier's", () => {
    const held = card({ sizeId: "small" });
    expect(takeCloudLaunchSize(held, at(sixteen))).toBe(true);
    // A Retry is checked as the size first asked for.
    expect(held.cloud).toMatchObject({ sizeId: "medium", shapeId: "c-4x16", askedSize: { sizeId: "small" } });
    const medium = { id: "medium", label: "Medium", type: "default", cpu: 4, memoryGb: 8, multiplierMilli: 1000, adMultiplierMilli: null, diskMaxGb: 20, shapeId: "c-4x8", offered: true } as const;
    expect(cloudLaunchComputerWords(held.cloud, medium)).toBe("Standard · 4 CPU, 16 GB. Setup needed more than 8 GB.");
    expect(takeCloudLaunchSize(held, at(sixteen))).toBe(false);
  });

  it("a Retry that starts at Medium again drops the 16 GB size", () => {
    const held = card({ sizeId: "medium", shapeId: "c-4x16" });
    expect(takeCloudLaunchSize(held, at({ sizeId: "medium", autoSize: { from: "small", to: "medium", why: "remembered" } }))).toBe(true);
    expect(held.cloud.shapeId).toBeUndefined();
    expect(held.cloud.sizeNote).toBe("Medium: this repo's setup needed more than 4 GB before.");
  });
});
