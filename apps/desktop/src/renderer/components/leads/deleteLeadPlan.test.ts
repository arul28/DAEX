import { describe, expect, it, vi } from "vitest";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { buildLeadLaneRows, requireSource, resolveLeadSourcesForDelete, type LeadSource } from "./deleteLeadPlan";

function makeLocalPin(key: string): OpenProjectBinding {
  return {
    kind: "local",
    key,
    rootPath: `/projects/${key}`,
    displayName: "DAEX",
  };
}

function makeRemotePin(key: string, targetId: string): OpenProjectBinding {
  return {
    kind: "remote",
    key,
    targetId,
    runtimeName: targetId,
    projectId: `proj-${targetId}`,
    rootPath: `/cloud/${targetId}`,
    displayName: "DAEX",
  };
}

function makeSource(overrides: Partial<LeadSource> & { pin: OpenProjectBinding; name: string }): LeadSource {
  return {
    lanes: [],
    sessions: [],
    state: "live",
    cloud: null,
    savedKey: null,
    generation: 1,
    ...overrides,
  };
}

describe("resolveLeadSourcesForDelete", () => {
  it("degrades unavailable or failing non-owner Cloud sources to off without waking or blocking a live Lead", async () => {
    const macPin = makeLocalPin("local:mac-studio");
    const cloudPin = makeRemotePin("remote:cloud-1", "cloud-1");
    const flakyRemotePin = makeRemotePin("remote:cloud-2", "cloud-2");

    const mac = makeSource({ pin: macPin, name: "Mac Studio", state: "live" });
    const unavailableCloud = makeSource({
      pin: cloudPin,
      name: "DAEX Cloud",
      state: "unavailable",
      savedKey: "mk-cloud-1",
    });
    const flakyCloud = makeSource({
      pin: flakyRemotePin,
      name: "DAEX Cloud 2",
      state: "asleep",
      savedKey: "mk-cloud-2",
    });

    const read = vi.fn(async (source: LeadSource) => {
      if (source.pin.key === flakyRemotePin.key) {
        throw new Error("Can't verify DAEX Cloud 2. Check its connection and reopen Delete Lead.");
      }
      return { answer: [], source };
    });

    const resolved = await resolveLeadSourcesForDelete(macPin, () => [mac, unavailableCloud, flakyCloud], read);

    // Never attempted to read/wake the unavailable Cloud source; only read live/asleep sources.
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.map(([s]) => s.pin.key)).toEqual([macPin.key, flakyRemotePin.key]);
    expect(resolved.find((s) => s.pin.key === macPin.key)?.state).toBe("live");
    expect(resolved.find((s) => s.pin.key === cloudPin.key)?.state).toBe("off");
    expect(resolved.find((s) => s.pin.key === flakyRemotePin.key)?.state).toBe("off");
  });

  it("still blocks when the Lead's own computer is unavailable, off, or gone-with-unverified-cloud", async () => {
    const cloudOwnerPin = makeRemotePin("remote:owner-cloud", "owner-cloud");
    const unavailableOwner = makeSource({
      pin: cloudOwnerPin,
      name: "DAEX Cloud",
      state: "unavailable",
    });

    await expect(
      resolveLeadSourcesForDelete(cloudOwnerPin, () => [unavailableOwner], vi.fn()),
    ).rejects.toThrow("Can't verify DAEX Cloud.");

    // When owner is gone, deleting the Lead cascades across other gone computers, so unavailable Cloud stays strict.
    const goneOwnerPin = makeRemotePin("remote:gone-owner", "gone-owner");
    const goneOwner = makeSource({ pin: goneOwnerPin, name: "Old Cloud", state: "gone", savedKey: "mk-gone" });
    const otherUnavailable = makeSource({
      pin: makeRemotePin("remote:other-cloud", "other-cloud"),
      name: "DAEX Cloud",
      state: "unavailable",
    });
    const read = vi.fn(async (source: LeadSource) => {
      if (source.state === "unavailable") {
        throw new Error("Can't verify DAEX Cloud. Check its connection and reopen Delete Lead.");
      }
      return { answer: [], source };
    });
    await expect(
      resolveLeadSourcesForDelete(goneOwnerPin, () => [goneOwner, otherUnavailable], read),
    ).rejects.toThrow("Can't verify DAEX Cloud.");
  });

  it("omits unrelated degraded Cloud sources from Delete Lead rows and keeps cached Cloud helpers as off rows", () => {
    const macPin = makeLocalPin("local:mac-studio");
    const unrelatedCloudPin = makeRemotePin("remote:cloud-unrelated", "cloud-unrelated");
    const helperCloudPin = makeRemotePin("remote:cloud-helper", "cloud-helper");

    const lead = {
      id: "lead-1",
      laneId: "lane-main",
      laneName: "Main",
      laneType: "primary",
      toolType: "claude-chat",
      title: "Release Lead",
      status: "running",
      runtimeState: "idle",
    } as TerminalSessionSummary;

    const unrelatedSession = {
      id: "other-chat",
      laneId: "lane-other",
      laneName: "Other",
      toolType: "claude-chat",
      title: "Unrelated chat",
      status: "running",
      runtimeState: "idle",
    } as TerminalSessionSummary;

    const cloudHelper = {
      id: "helper-cloud-1",
      laneId: "lane-cloud-1",
      laneName: "Cloud lane",
      toolType: "claude-chat",
      title: "Cloud helper",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-1",
      status: "running",
      runtimeState: "idle",
    } as TerminalSessionSummary;

    const rows = buildLeadLaneRows(lead, macPin, [
      makeSource({ pin: macPin, name: "Mac Studio", state: "live", sessions: [lead] }),
      makeSource({ pin: unrelatedCloudPin, name: "DAEX Cloud", state: "off", sessions: [unrelatedSession] }),
      makeSource({ pin: helperCloudPin, name: "DAEX Cloud", state: "off", sessions: [cloudHelper] }),
    ]);

    expect(rows.map((r) => r.source.pin.key)).toEqual([macPin.key, helperCloudPin.key]);
    expect(rows[0]!.own).toBe(true);
    expect(rows[1]!.source.state).toBe("off");
    expect(rows[1]!.chats.map((c) => c.session.id)).toEqual(["helper-cloud-1"]);
  });

  it("tags a live cloud source dropping to unavailable with its own savedKey as not_connected", () => {
    const cloudPin = makeRemotePin("remote:cloud-1", "cloud-1");
    const cloud = { instanceId: "inst-1", laneId: "lane-1", machineKey: "MK-Cloud-1", state: "running" } as NonNullable<LeadSource["cloud"]>;
    const live = makeSource({ pin: cloudPin, name: "DAEX Cloud", state: "live", cloud, savedKey: null });

    const dropped = makeSource({ pin: cloudPin, name: "DAEX Cloud", state: "unavailable", cloud, savedKey: "mk-cloud-1" });
    let droppedErr: unknown;
    try { requireSource(live, [dropped]); } catch (err) { droppedErr = err; }
    expect((droppedErr as { code?: unknown })?.code).toBe("not_connected");

    const wrongKey = makeSource({ pin: cloudPin, name: "DAEX Cloud", state: "unavailable", cloud, savedKey: "mk-other" });
    let wrongKeyErr: unknown;
    try { requireSource(live, [wrongKey]); } catch (err) { wrongKeyErr = err; }
    expect((wrongKeyErr as { code?: unknown })?.code).toBeUndefined();

    const asleep = makeSource({ pin: cloudPin, name: "DAEX Cloud", state: "asleep", cloud, savedKey: "mk-cloud-1" });
    let asleepErr: unknown;
    try { requireSource(live, [asleep]); } catch (err) { asleepErr = err; }
    expect((asleepErr as { code?: unknown })?.code).toBeUndefined();
  });
});
