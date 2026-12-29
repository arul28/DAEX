import { validateAvatar } from "open-bot-avatar";
import { describe, expect, it } from "vitest";
import {
  checkLeadAvatarGeometry,
  generateLeadAvatarWithHelper,
  pickLeadPresetWithJev,
} from "../main/services/chat/leadAvatarGenerator";
import type { JevService } from "../main/services/jev/jevService";
import {
  DEFAULT_LEAD_DRAFT_AVATAR,
  LEAD_AVATAR_CATALOG,
  LEAD_AVATAR_PRESETS,
  createDefaultLeadConfig,
  extractLeadAvatarSpecFromModelText,
  matchLeadPresetLocally,
  parseGenerateLeadAvatarArgs,
  parseSessionLeadConfigJson,
  parseSetSessionLeadArgs,
  serializeSessionLeadConfig,
  validateLeadAvatarSpec,
  type LeadAvatarSpec,
} from "./lead";
import { leadLineAtRest, leadRestLine } from "./leadRestLine";
import { buildWorkNesting, filedSubagentsOf, indexNestedSubagents, type SpawnNestingSession } from "./sessionSpawnNesting";

function makeSession(overrides: Partial<SpawnNestingSession> & { id: string; laneId: string }): SpawnNestingSession {
  return {
    spawnKind: undefined,
    orchestrationParentSessionId: undefined,
    chatSessionId: null,
    status: "running",
    runtimeState: "idle",
    toolType: "claude-chat",
    pendingInputItemId: null,
    attentionSource: null,
    lastOutputPreview: null,
    lastActivityAt: "2026-12-24T09:00:00.000Z",
    exitCode: null,
    settledAt: null,
    settleOverride: null,
    attentionRequestedAt: null,
    lastTurnFailedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    backgroundWork: undefined,
    activeBackgroundTaskCount: 0,
    activePrWatch: undefined,
    startedAt: "2026-12-24T09:00:00.000Z",
    usageLimitResume: null,
    chatActivityMode: null,
    nextWakeAt: null,
    archivedAt: null,
    identityKey: null,
    sideChatParentSessionId: null,
    lead: null,
    ...overrides,
  };
}

describe("validateLeadAvatarSpec & extractLeadAvatarSpecFromModelText", () => {
  it("accepts every built-in open-bot-avatar preset and rounds eye coordinates cleanly", () => {
    for (const preset of LEAD_AVATAR_PRESETS) {
      const checked = validateLeadAvatarSpec(preset);
      expect(checked.ok).toBe(true);
    }
    const custom = validateLeadAvatarSpec({
      version: 1,
      id: "  Release_Bot  ",
      name: "Release Bot",
      body: { path: "M20 20 L80 20 L80 80 L20 80 Z" },
      eyes: { x: 50.126, y: 46.554, spacing: 15.5, scale: 1.05 },
    });
    expect(custom.ok).toBe(true);
    if (custom.ok) {
      expect(custom.value.id).toBe("release-bot");
      expect(custom.value.eyes).toEqual({ x: 50.13, y: 46.55, spacing: 15.5, scale: 1.05 });
    }
  });

  it("rejects out-of-bounds eyes and unsafe SVG paths", () => {
    const outOfBounds = validateLeadAvatarSpec({
      version: 1,
      id: "bad-eyes",
      name: "Bad Eyes",
      body: { path: "M20 20 L80 20 L80 80 Z" },
      eyes: { x: 2, y: 98, spacing: 5, scale: 2.1 },
    });
    expect(outOfBounds.ok).toBe(false);
    if (!outOfBounds.ok) {
      expect(outOfBounds.errors.some((e) => e.includes("eyes.x"))).toBe(true);
      expect(outOfBounds.errors.some((e) => e.includes("eyes.y"))).toBe(true);
      expect(outOfBounds.errors.some((e) => e.includes("eyes.scale"))).toBe(true);
      expect(outOfBounds.errors.some((e) => e.includes("eyes.spacing"))).toBe(true);
    }

    const unsafeChars = validateLeadAvatarSpec({
      version: 1,
      id: "xss",
      name: "XSS",
      body: { path: 'M10 10 L90 90 Z" onclick="alert(1)' },
      eyes: { x: 50, y: 50, spacing: 16, scale: 1 },
    });
    expect(unsafeChars.ok).toBe(false);
    if (!unsafeChars.ok) {
      expect(unsafeChars.errors.some((e) => e.includes("unsupported characters"))).toBe(true);
    }

    const noMoveStart = validateLeadAvatarSpec({
      version: 1,
      id: "no-m",
      name: "No M",
      body: { path: "L20 20 L80 80 Z" },
      eyes: { x: 50, y: 50, spacing: 16, scale: 1 },
    });
    expect(noMoveStart.ok).toBe(false);
  });

  it("extracts valid open-bot-avatar JSON from fenced markdown blocks and prose", () => {
    const spec: LeadAvatarSpec = LEAD_AVATAR_PRESETS[0]!;
    const fenced = `\`\`\`json\n${JSON.stringify(spec)}\n\`\`\``;
    const fromFence = extractLeadAvatarSpecFromModelText(fenced);
    expect(fromFence.ok).toBe(true);
    if (fromFence.ok) expect(fromFence.value).toEqual(spec);

    const wrapped = `Here is your avatar:\n${JSON.stringify(spec)}\nEnjoy!`;
    const fromWrapped = extractLeadAvatarSpecFromModelText(wrapped);
    expect(fromWrapped.ok).toBe(true);
    if (fromWrapped.ok) expect(fromWrapped.value.id).toBe(spec.id);

    expect(extractLeadAvatarSpecFromModelText("not json at all").ok).toBe(false);
  });
});

describe("Lead avatar catalog", () => {
  it("every character passes the open-bot-avatar engine with room around its enlarged eyes", () => {
    expect(new Set(LEAD_AVATAR_CATALOG.map((item) => item.spec.id)).size).toBe(LEAD_AVATAR_CATALOG.length);
    const problems = LEAD_AVATAR_CATALOG.flatMap(({ spec }) => {
      // The renderer draws eyes up to 1.45x; 4.5 units each way is its face-room target.
      const scale = Math.min(1.8, spec.eyes.scale * 1.45);
      const variants = [
        spec,
        ...[[4.5, 0], [-4.5, 0], [0, 4.5], [0, -4.5]].map(([dx, dy]) => ({
          ...spec,
          eyes: { ...spec.eyes, x: spec.eyes.x + dx!, y: spec.eyes.y + dy!, scale },
        })),
      ];
      return variants.flatMap((variant) => {
        const checked = validateAvatar(variant);
        return checked.ok ? [] : [`${spec.id}: ${checked.errors.join("; ")}`];
      });
    });
    expect(problems).toEqual([]);
    expect(validateAvatar(DEFAULT_LEAD_DRAFT_AVATAR.definition!).ok).toBe(true);
  });

  it("the bundled geometry check gives the engine's verdict", () => {
    const base = LEAD_AVATAR_CATALOG.find((item) => item.spec.id === "mug")!.spec;
    const withPath = (path: string, eyes = base.eyes): LeadAvatarSpec => ({ ...base, body: { path }, eyes });
    const square = "M20 20H80V80H20Z";
    const rejected = [
      withPath("M2 20H80V80H20Z"),
      withPath("M40 40H60V60H40Z"),
      withPath("M10 48H90V52H10Z"),
      withPath("M20 20H80V80H20ZM30 35V65H70V35Z"),
      withPath(square, { ...base.eyes, x: 24 }),
      withPath(square, { ...base.eyes, spacing: 45 }),
      withPath("M20 20H80V80H20Z 5"),
      withPath("M20 20A9 9 0 2 1 80 80Z"),
    ];
    const accepted = [
      withPath(square),
      withPath("m20 20h60v60h-60z"),
      withPath("M20 50A30 30 0 1 1 80 50A30 30 0 1 1 20 50Z"),
      withPath("M20 30Q35 20 50 30T80 30V80S50 90 20 80Z"),
      ...LEAD_AVATAR_PRESETS,
    ];
    for (const spec of [...rejected, ...accepted]) {
      expect({ path: spec.body.path, ok: checkLeadAvatarGeometry(spec).length === 0 })
        .toEqual({ path: spec.body.path, ok: validateAvatar(spec).ok });
    }
    expect(rejected.every((spec) => !validateAvatar(spec).ok)).toBe(true);
    expect(accepted.every((spec) => validateAvatar(spec).ok)).toBe(true);
  });

  it("matches the subject being typed and stays quiet on generic text", () => {
    const pick = (text: string) => matchLeadPresetLocally(text)?.spec.id ?? null;
    expect({
      perf: pick("Reduce startup latency"),
      inflected: pick("debugging the crashes"),
      partial: pick("fix the notificat"),
      phrase: pick("connect to remote desktop"),
      securityReview: pick("PR2 Review Track A: Correctness & Security"),
      perfReview: pick("PR2 Review Track B: Perf & Maintainability"),
      monitoring: pick("monitoring CI"),
      carplay: pick("CarPlay polish"),
    }).toEqual({
      perf: "lightning",
      inflected: "bug",
      partial: "bug",
      phrase: "monitor",
      securityReview: "shield",
      perfReview: "lightning",
      monitoring: "radar",
      carplay: "car",
    });
    for (const generic of ["", "   ", "new lead for the project", "automobile", "help me with this", "🚀"]) {
      expect(pick(generic)).toBeNull();
    }
  });
});

describe("generateLeadAvatarWithHelper & pickLeadPresetWithJev", () => {
  const spec = LEAD_AVATAR_PRESETS[0]!;
  const reply = (extra: object) => async () => JSON.stringify({ ...spec, ...extra });

  it("takes the model's color only when the user locked none, and never leaks it into the spec", async () => {
    expect(await generateLeadAvatarWithHelper({ seed: "s", title: "QA", runPrompt: reply({ color: "#22D3A6" }) }))
      .toEqual({ spec, color: "#22d3a6", fromFallback: false });
    expect(await generateLeadAvatarWithHelper({ seed: "s", title: "QA", color: "#8b5cf6", runPrompt: reply({ color: "#22d3a6" }) }))
      .toEqual({ spec, color: "#8b5cf6", fromFallback: false });
    expect(await generateLeadAvatarWithHelper({ seed: "s", title: "QA", runPrompt: reply({ color: "url(x)" }) }))
      .toEqual({ spec, fromFallback: false });
  });

  it("replaces geometry the engine would reject with the character that fits the topic", async () => {
    const result = await generateLeadAvatarWithHelper({
      seed: "s",
      title: "QA and evals",
      runPrompt: reply({ body: { path: "M0 0H100V100H0Z" } }),
    });
    expect(result.fromFallback).toBe(true);
    expect(result.spec.id).toBe("flask");
  });

  it("uses a confident Jev choice and ignores an unsure, unknown or failed one", async () => {
    const decide = (choice: string, confidence: number) =>
      (async () => ({ avatar: { type: "choice", choice, confidence, probabilities: {} } })) as unknown as JevService["decide"];
    expect((await pickLeadPresetWithJev({ text: "Tokens", decide: decide("key", 0.9) }))?.spec.id).toBe("key");
    expect(await pickLeadPresetWithJev({ text: "Tokens", decide: decide("key", 0.2) })).toBeNull();
    expect(await pickLeadPresetWithJev({ text: "Tokens", decide: decide("nope", 0.9) })).toBeNull();
    expect(await pickLeadPresetWithJev({ text: "Tokens", decide: async () => null })).toBeNull();
  });
});

describe("parseSessionLeadConfigJson & serializeSessionLeadConfig", () => {
  it("round-trips a full Lead config and preserves defaults on partial payloads", () => {
    const original = createDefaultLeadConfig({
      seed: "perf-lead",
      promotedAt: "2026-12-24T09:00:00.000Z",
      color: "#38BDF8",
      material: "glass",
      prompt: "speedy lightning bolt",
      quietBackgroundWakes: false,
      childReportMode: "immediate",
    });
    const serialized = serializeSessionLeadConfig(original);
    expect(serialized).toBeTruthy();
    const parsed = parseSessionLeadConfigJson(serialized);
    expect(parsed).toEqual({
      ...original,
      avatar: {
        ...original.avatar,
        color: "#38bdf8",
      },
    });
  });

  it("handles forward-compatible optional fields and rejects invalid versions/JSON", () => {
    const partial = parseSessionLeadConfigJson(JSON.stringify({
      v: 1,
      promotedAt: "2026-12-24T09:00:00.000Z",
      avatar: { color: "not-a-hex", material: "unknown", definition: { version: 2 } },
      futureFlag: true,
    }));
    expect(partial).not.toBeNull();
    expect(partial?.avatar.definition).toBeNull();
    expect(partial?.avatar.material).toBe("fluffy");
    expect(partial?.avatar).not.toHaveProperty("manuallyCustomized");
    expect(partial?.quietBackgroundWakes).toBe(true);
    expect(partial?.childReportMode).toBe("on_milestone");

    // A finish saved before "fluffy" became the default stays as it was; upgrade markers survive.
    const saved = parseSessionLeadConfigJson(JSON.stringify({
      v: 1,
      avatar: { material: "flat", autoUpgradedAt: "2026-12-24T09:00:00.000Z", manuallyCustomized: true },
    }));
    expect(saved?.avatar).toMatchObject({ material: "flat", autoUpgradedAt: "2026-12-24T09:00:00.000Z", manuallyCustomized: true });
    expect(parseSessionLeadConfigJson(serializeSessionLeadConfig(saved))).toEqual(saved);

    expect(parseSessionLeadConfigJson(JSON.stringify({ v: 99 }))).toBeNull();
    expect(parseSessionLeadConfigJson("{bad json")).toBeNull();
    expect(serializeSessionLeadConfig(null)).toBeNull();
  });
});

describe("parseSetSessionLeadArgs & parseGenerateLeadAvatarArgs", () => {
  it("demotes only when asked to, and refuses a malformed lead instead of reading it as null", () => {
    const lead = createDefaultLeadConfig({ seed: "s", promotedAt: "2026-12-24T09:00:00.000Z" });
    expect(parseSetSessionLeadArgs({ sessionId: " a ", lead })).toEqual({ sessionId: "a", lead });
    expect(parseSetSessionLeadArgs({ sessionId: "a", lead: null })).toEqual({ sessionId: "a", lead: null });
    expect(parseSetSessionLeadArgs({ sessionId: "a", clearLead: true })).toEqual({ sessionId: "a", lead: null });
    for (const bad of [undefined, false, "lead", [], { v: 99 }]) {
      expect(() => parseSetSessionLeadArgs({ sessionId: "a", lead: bad })).toThrow(/lead must be/);
    }
  });

  it("keeps a left-out avatar field apart from a null one, and refuses unknown looks", () => {
    expect(parseGenerateLeadAvatarArgs({ sessionId: "a" })).toEqual({ sessionId: "a" });
    expect(parseGenerateLeadAvatarArgs({ sessionId: "a", prompt: null, color: "#ABC", material: "glass" }))
      .toEqual({ sessionId: "a", prompt: null, color: "#abc", material: "glass" });
    expect(() => parseGenerateLeadAvatarArgs({ sessionId: "a", color: "url(x)" })).toThrow(/color/);
    expect(() => parseGenerateLeadAvatarArgs({ sessionId: "a", material: "chrome" })).toThrow(/material/);
  });
});

describe("indexNestedSubagents — DAEX Lead nesting rules", () => {
  const nowMs = Date.parse("2026-12-24T10:00:00.000Z");

  it("tells a sleeping Lead's own note as the past, after who or what it waits for", () => {
    const rest = (statusNote: string | null, extra: Partial<Parameters<typeof leadRestLine>[0]> = {}) => leadLineAtRest({
      statusNote,
      restLine: leadRestLine({ hasNote: Boolean(statusNote), needsPerson: false, crewAtWork: 0, waitsFor: null, stopped: false, ...extra }),
    }, true);
    // The question at the end of a note as long as one can be is still there.
    const note = "All staging deployment and integration checks passed. Ship to prod?";
    expect(rest(note)).toBe(`Asleep. Last note: ${note}`);
    expect(rest(note, { stopped: true })).toBe(`Asleep. Last note: ${note}`);
    expect(rest("Login fix merged", { waitsFor: "Waiting for PR #12" })).toBe("Waiting for PR #12");
    expect(rest("Login fix merged", { crewAtWork: 2 })).toBe("Waiting for 2 chats");
    expect([rest(null), rest(null, { stopped: true })]).toEqual(["Done", null]);
    expect(leadLineAtRest({ statusNote: "Running tests" })).toBe("Last note: Running tests");
  });

  it("nests cross-lane subagents under a Lead parent, but not under a regular chat", () => {
    const leadConfig = createDefaultLeadConfig({ seed: "lead-1", promotedAt: "2026-12-24T09:00:00.000Z" });
    const leadParent = makeSession({ id: "lead-1", laneId: "lane-main", lead: leadConfig });
    const regularParent = makeSession({ id: "reg-1", laneId: "lane-main", lead: null });
    const crossLaneLeadChild = makeSession({
      id: "child-lead",
      laneId: "lane-feature-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-1",
      runtimeState: "running",
    });
    const remoteParentLeadChild = makeSession({
      id: "child-remote",
      laneId: "lane-feature-b",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:dev-mac:lead-1",
      runtimeState: "idle",
    });
    const crossLaneRegularChild = makeSession({
      id: "child-reg",
      laneId: "lane-feature-c",
      spawnKind: "subagent",
      orchestrationParentSessionId: "reg-1",
      runtimeState: "running",
    });

    const index = indexNestedSubagents(
      [leadParent, regularParent, crossLaneLeadChild, remoteParentLeadChild, crossLaneRegularChild],
      { nowMs },
    );

    expect(index.nestedChildToRootParentId.get("child-lead")).toBe("lead-1");
    expect(index.nestedChildToRootParentId.get("child-remote")).toBe("lead-1");
    expect(index.nestedChildIds.has("child-reg")).toBe(false);
    expect(index.childrenByRootParentId.get("lead-1")?.map((s) => s.id)).toEqual(["child-lead", "child-remote"]);
  });

  it("flattens grandchildren to the root Lead and keeps peers top-level", () => {
    const leadConfig = createDefaultLeadConfig({ seed: "lead-root", promotedAt: "2026-12-24T09:00:00.000Z" });
    const lead = makeSession({ id: "lead-root", laneId: "lane-main", lead: leadConfig });
    const child = makeSession({
      id: "child-a",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-root",
      startedAt: "2026-12-24T09:01:00.000Z",
    });
    const grandchild = makeSession({
      id: "grandchild-a",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "child-a",
      startedAt: "2026-12-24T09:02:00.000Z",
    });
    const peer = makeSession({
      id: "peer-a",
      laneId: "lane-b",
      spawnKind: "peer",
      orchestrationParentSessionId: "lead-root",
      startedAt: "2026-12-24T09:03:00.000Z",
    });

    const index = indexNestedSubagents([lead, child, grandchild, peer], { nowMs });

    expect(index.nestedChildToRootParentId.get("child-a")).toBe("lead-root");
    expect(index.nestedChildToRootParentId.get("grandchild-a")).toBe("lead-root");
    expect(index.nestedChildIds.has("peer-a")).toBe(false);

    expect(filedSubagentsOf([lead, child, grandchild, peer], child.id, nowMs).map(row => row.id))
      .toEqual([grandchild.id]);

    // Lane and status filters can hide either link in the same chain.
    const parentSessions = new Map([lead, child, grandchild].map((row) => [row.id, row]));
    for (const parent of [child, lead]) {
      const filtered = buildWorkNesting([parent, grandchild], {
        parentSessions, visibleParentIds: new Set([parent.id, grandchild.id]), nowMs,
      });
      expect([...filtered.nestedChildToRootParentId]).toEqual([[grandchild.id, parent.id]]);
    }
  });

  it("keeps everything a Lead's crew starts under the Lead, except what a person took out", () => {
    const lead = makeSession({ id: "lead", laneId: "main", lead: createDefaultLeadConfig({ seed: "lead" }) });
    const plain = makeSession({ id: "plain", laneId: "main" });
    const started = (id: string, parent: string, over: Partial<SpawnNestingSession> = {}) => makeSession({
      id, laneId: `lane-${id}`, spawnKind: "peer", reportingTakenOver: false, orchestrationParentSessionId: parent, ...over,
    });
    const sessions = [
      lead,
      plain,
      started("member", "lead", { spawnKind: "subagent" }),
      started("peer", "remote:device:member"),
      started("deep", "peer", { runtimeState: "waiting-input" }),
      started("taken", "member", { reportingTakenOver: true }),
      started("under-taken", "taken"),
      started("older-host", "member", { reportingTakenOver: undefined }),
      started("plain-peer", "plain", { laneId: "main" }),
      started("lost-parent", "gone"),
    ];
    const filed = (list: SpawnNestingSession[]) => Object.fromEntries(indexNestedSubagents(list, { nowMs }).nestedChildToRootParentId);

    expect(filed(sessions)).toEqual({ member: "lead", peer: "lead", deep: "lead" });
    // Never hidden: with the Lead away, each stands on its own.
    expect(filed(sessions.filter((session) => session !== lead))).toEqual({});
    expect(filed(sessions.map((session) => (session === lead ? { ...lead, archivedAt: "2026-12-24T09:30:00.000Z" } : session)))).toEqual({});
  });

  it("keeps every child under a Lead that an older computer still marks settled", () => {
    const leadConfig = createDefaultLeadConfig({ seed: "lead-quiet", promotedAt: "2026-12-24T09:00:00.000Z" });
    const settledLead = makeSession({
      id: "lead-quiet",
      laneId: "lane-main",
      lead: leadConfig,
      settledAt: "2026-12-24T09:30:00.000Z",
    });
    const runningChild = makeSession({
      id: "child-running",
      laneId: "lane-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-quiet",
      status: "running",
      runtimeState: "running",
    });
    const needsYouChild = makeSession({
      id: "child-needs-you",
      laneId: "lane-b",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-quiet",
      status: "running",
      runtimeState: "idle",
      attentionRequestedAt: "2026-12-24T09:45:00.000Z",
    });
    const doneChild = makeSession({
      id: "child-done",
      laneId: "lane-c",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-quiet",
      status: "running",
      runtimeState: "idle",
      settledAt: "2026-12-24T09:20:00.000Z",
    });

    const index = indexNestedSubagents([settledLead, runningChild, needsYouChild, doneChild], { nowMs });

    for (const id of ["child-running", "child-needs-you", "child-done"]) {
      expect(index.nestedChildToRootParentId.get(id), id).toBe("lead-quiet");
    }
  });

  it("tucks cross-machine and foreign cross-lane subagents under a Lead via parentSessions without tucking non-Lead cross-machine peers, or colliding lane ids", () => {
    const leadConfig = createDefaultLeadConfig({ seed: "lead-mac", promotedAt: "2026-12-24T09:00:00.000Z" });
    const cloudLeadConfig = createDefaultLeadConfig({ seed: "lead-cloud", promotedAt: "2026-12-24T09:05:00.000Z" });
    const macLead = makeSession({ id: "lead-mac", laneId: "lane-main", lead: leadConfig });
    const settledMacLead = makeSession({
      id: "lead-settled-mac",
      laneId: "lane-main",
      lead: leadConfig,
      settledAt: "2026-12-24T09:30:00.000Z",
    });
    const cloudLead = makeSession({ id: "lead-cloud", laneId: "lane-cloud-a", lead: cloudLeadConfig });
    const macRegular = makeSession({ id: "reg-mac", laneId: "lane-main", lead: null });

    const cloudChildOfMacLead = makeSession({
      id: "child-cloud-1",
      laneId: "lane-cloud-fanout",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:dev-mac:lead-mac",
      runtimeState: "running",
    });
    const cloudGrandchild = makeSession({
      id: "grandchild-cloud-1",
      laneId: "lane-cloud-fanout",
      spawnKind: "subagent",
      orchestrationParentSessionId: "child-cloud-1",
      runtimeState: "running",
      startedAt: "2026-12-24T09:01:00.000Z",
    });
    const cloudAttachedShell = makeSession({
      id: "shell-cloud-1",
      laneId: "lane-cloud-fanout",
      toolType: "shell",
      chatSessionId: "child-cloud-1",
      startedAt: "2026-12-24T09:02:00.000Z",
    });
    const cloudPeerOfMacLead = makeSession({
      id: "peer-cloud-1",
      laneId: "lane-cloud-fanout",
      spawnKind: "peer",
      orchestrationParentSessionId: "remote:dev-mac:lead-mac",
    });
    const cloudCrossLaneChildOfCloudLead = makeSession({
      id: "child-cloud-b",
      laneId: "lane-cloud-b",
      spawnKind: "subagent",
      orchestrationParentSessionId: "lead-cloud",
      runtimeState: "running",
    });
    const localChildOfCloudLead = makeSession({
      id: "child-local-of-cloud",
      laneId: "lane-local-a",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:cloud-1:lead-cloud",
      runtimeState: "running",
    });
    // Same string `laneId` ("lane-main") on another machine, non-Lead parent: must NEVER tuck!
    const cloudChildSameLaneIdRemoteRef = makeSession({
      id: "child-reg-remote",
      laneId: "lane-main",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:dev-mac:reg-mac",
    });
    const cloudChildSameLaneIdBareRef = makeSession({
      id: "child-reg-bare",
      laneId: "lane-main",
      spawnKind: "subagent",
      orchestrationParentSessionId: "reg-mac",
    });
    const runningCloudChildOfSettledLead = makeSession({
      id: "child-cloud-running",
      laneId: "lane-cloud-1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:dev-mac:lead-settled-mac",
      status: "running",
      runtimeState: "running",
    });
    const doneCloudChildOfSettledLead = makeSession({
      id: "child-cloud-done",
      laneId: "lane-cloud-1",
      spawnKind: "subagent",
      orchestrationParentSessionId: "remote:dev-mac:lead-settled-mac",
      status: "running",
      runtimeState: "idle",
      settledAt: "2026-12-24T09:20:00.000Z",
    });

    const combinedRosterById = new Map(
      [
        macLead,
        settledMacLead,
        cloudLead,
        macRegular,
        cloudChildOfMacLead,
        cloudGrandchild,
        cloudAttachedShell,
        cloudPeerOfMacLead,
        cloudCrossLaneChildOfCloudLead,
        localChildOfCloudLead,
        cloudChildSameLaneIdRemoteRef,
        cloudChildSameLaneIdBareRef,
        runningCloudChildOfSettledLead,
        doneCloudChildOfSettledLead,
      ].map((session) => [session.id, session] as const),
    );

    // A full foreign page can list the shells before their settled owner arrives in history.
    const firstPage: SpawnNestingSession[] = [
      cloudAttachedShell,
      { ...cloudAttachedShell, id: "stopped", status: "disposed", runtimeState: "killed" },
      { ...cloudAttachedShell, id: "running", runtimeState: "running" },
      { ...cloudAttachedShell, id: "asking", pendingInputItemId: "ask" },
      { ...cloudAttachedShell, id: "standalone", chatSessionId: null },
      { ...cloudAttachedShell, id: "cli", toolType: "claude" },
    ];
    const partial = buildWorkNesting(firstPage, { parentSessions: new Map([[macLead.id, macLead]]), nowMs });
    expect(partial.excludedTopLevelIds).toEqual(new Set([cloudAttachedShell.id, "stopped"]));
    expect(buildWorkNesting(firstPage, { nestSubagents: false, nowMs }).excludedTopLevelIds.size).toBe(0);
    expect(buildWorkNesting(firstPage, {
      parentSessions: combinedRosterById, visibleParentIds: new Set(firstPage.map((row) => row.id)), nowMs,
    }).excludedTopLevelIds.size).toBe(0);
    // A quiet shell whose owner is locally present but hidden by a filter still
    // stays at the top level, even when the caller supplies no parent map.
    const localFiltered = buildWorkNesting([cloudChildOfMacLead, cloudAttachedShell], {
      visibleParentIds: new Set([cloudAttachedShell.id]), nowMs,
    });
    expect(localFiltered.excludedTopLevelIds.has(cloudAttachedShell.id)).toBe(false);

    // 1. Foreign fan-out lane (only contains children of Mac Lead + a peer)
    const cloudFanoutSlice = [cloudChildOfMacLead, cloudGrandchild, cloudAttachedShell, cloudPeerOfMacLead];
    const fanoutNesting = buildWorkNesting(cloudFanoutSlice, {
      parentSessions: combinedRosterById,
      nowMs,
    });
    expect(fanoutNesting.nestedChildToRootParentId.get("child-cloud-1")).toBe("lead-mac");
    expect(fanoutNesting.nestedChildToRootParentId.get("grandchild-cloud-1")).toBe("lead-mac");
    expect(fanoutNesting.excludedTopLevelIds.has("child-cloud-1")).toBe(true);
    expect(fanoutNesting.excludedTopLevelIds.has("grandchild-cloud-1")).toBe(true);
    expect(fanoutNesting.excludedTopLevelIds.has("shell-cloud-1")).toBe(true);
    expect(fanoutNesting.excludedTopLevelIds.has("peer-cloud-1")).toBe(false);

    // 2. Foreign cross-lane child of a Cloud Lead (different lane on same foreign machine)
    const foreignCrossLaneNesting = buildWorkNesting([cloudCrossLaneChildOfCloudLead], {
      parentSessions: combinedRosterById,
      nowMs,
    });
    expect(foreignCrossLaneNesting.nestedChildToRootParentId.get("child-cloud-b")).toBe("lead-cloud");
    expect(foreignCrossLaneNesting.excludedTopLevelIds.has("child-cloud-b")).toBe(true);

    // 3. Local child of a foreign Cloud Lead
    const localNesting = buildWorkNesting([macLead, macRegular, localChildOfCloudLead], {
      parentSessions: combinedRosterById,
      nowMs,
    });
    expect(localNesting.nestedChildToRootParentId.get("child-local-of-cloud")).toBe("lead-cloud");
    expect(localNesting.excludedTopLevelIds.has("child-local-of-cloud")).toBe(true);

    // 4. Non-Lead parent in parentSessions never tucks across machines even if laneId collides
    const collidingLaneNesting = buildWorkNesting([cloudChildSameLaneIdRemoteRef, cloudChildSameLaneIdBareRef], {
      parentSessions: combinedRosterById,
      nowMs,
    });
    expect(collidingLaneNesting.nestedChildIds.size).toBe(0);
    expect(collidingLaneNesting.excludedTopLevelIds.size).toBe(0);

    // 5. Machine filter hiding Mac Lead keeps its Cloud child visible (and shell attached to child)
    const cloudOnlyVisibleIds = new Set(cloudFanoutSlice.map((s) => s.id));
    const filteredFanoutNesting = buildWorkNesting(cloudFanoutSlice, {
      parentSessions: combinedRosterById,
      visibleParentIds: cloudOnlyVisibleIds,
      nowMs,
    });
    expect(filteredFanoutNesting.excludedTopLevelIds.has("child-cloud-1")).toBe(false);
    expect(filteredFanoutNesting.excludedTopLevelIds.has("shell-cloud-1")).toBe(true);
    expect(filteredFanoutNesting.attachedShellsByParentId.get("child-cloud-1")?.map((s) => s.id)).toEqual(["shell-cloud-1"]);

    // 6. A cross-machine Lead that its older computer marks settled keeps its Cloud children
    const settledLeadNesting = buildWorkNesting([runningCloudChildOfSettledLead, doneCloudChildOfSettledLead], {
      parentSessions: combinedRosterById,
      nowMs,
    });
    expect(settledLeadNesting.nestedChildToRootParentId.get("child-cloud-running")).toBe("lead-settled-mac");
    expect(settledLeadNesting.excludedTopLevelIds.has("child-cloud-done")).toBe(true);
    expect(settledLeadNesting.nestedChildToRootParentId.get("child-cloud-done")).toBe("lead-settled-mac");
  });

  it("keeps an active promoted subagent Lead top-level and stops flattening subagents and attached shells at any effective Lead ancestor", () => {
    const leadConfig = createDefaultLeadConfig({ seed: "nested-lead", promotedAt: "2026-12-24T09:00:00.000Z" });
    const outer = makeSession({ id: "outer", laneId: "lane-main", runtimeState: "idle" });
    const activeNestedLead = makeSession({
      id: "nested-lead-active",
      laneId: "lane-main",
      spawnKind: "subagent",
      orchestrationParentSessionId: "outer",
      runtimeState: "idle",
      lead: leadConfig,
    });
    const subOfActiveLead = makeSession({
      id: "sub-of-active-lead",
      laneId: "lane-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "nested-lead-active",
      runtimeState: "running",
    });
    const cliOfActiveLead = makeSession({
      id: "cli-of-active-lead",
      laneId: "lane-main",
      toolType: "claude",
      chatSessionId: "nested-lead-active",
      runtimeState: "running",
    });

    const activeNesting = buildWorkNesting([outer, activeNestedLead, subOfActiveLead, cliOfActiveLead], { nowMs });
    expect(activeNesting.nestedChildIds.has("nested-lead-active")).toBe(false);
    expect(activeNesting.nestedChildToRootParentId.get("sub-of-active-lead")).toBe("nested-lead-active");
    expect(activeNesting.subagentsByParentId.get("nested-lead-active")?.map((s) => s.id)).toEqual(["sub-of-active-lead"]);
    expect(activeNesting.subagentsByParentId.has("outer")).toBe(false);
    expect(activeNesting.attachedShellsByParentId.get("nested-lead-active")?.map((s) => s.id)).toEqual(["cli-of-active-lead"]);

    // A Lead marked settled by an older computer is a Lead like any other: top-level,
    // with its crew and attached shells under it.
    const settledNestedLead = makeSession({
      ...activeNestedLead,
      id: "nested-lead-settled",
      settledAt: "2026-12-24T09:30:00.000Z",
    });
    const doneSubOfSettledLead = makeSession({
      id: "sub-done-of-settled-lead",
      laneId: "lane-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "nested-lead-settled",
      runtimeState: "idle",
      settledAt: "2026-12-24T09:20:00.000Z",
    });
    const runningGrandchild = makeSession({
      id: "grandchild-running",
      laneId: "lane-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "sub-done-of-settled-lead",
      runtimeState: "running",
    });
    const askingCliOfSettledLead = makeSession({
      id: "cli-asking-settled-lead",
      laneId: "lane-main",
      toolType: "claude",
      chatSessionId: "nested-lead-settled",
      runtimeState: "running",
      pendingInputItemId: "ask-1",
      attentionRequestedAt: "2026-12-24T09:45:00.000Z",
    });
    const runningCliOfSettledLead = makeSession({
      id: "cli-running-settled-lead",
      laneId: "lane-main",
      toolType: "claude",
      chatSessionId: "nested-lead-settled",
      runtimeState: "running",
    });

    const settledNesting = buildWorkNesting(
      [outer, settledNestedLead, doneSubOfSettledLead, runningGrandchild, askingCliOfSettledLead, runningCliOfSettledLead],
      { nowMs },
    );
    expect(settledNesting.nestedChildIds.has("nested-lead-settled")).toBe(false);
    expect(settledNesting.nestedChildToRootParentId.get("sub-done-of-settled-lead")).toBe("nested-lead-settled");
    expect(settledNesting.nestedChildToRootParentId.get("grandchild-running")).toBe("nested-lead-settled");
    expect(settledNesting.excludedTopLevelIds.has("cli-asking-settled-lead")).toBe(true);
    expect(settledNesting.attachedShellsByParentId.get("nested-lead-settled")?.map((s) => s.id)).toEqual(["cli-asking-settled-lead", "cli-running-settled-lead"]);

    // Optimistic demotion (`isLead: () => false`) forwards to `groupAttachedShellsByParentId` too.
    const demotedNesting = buildWorkNesting([outer, settledNestedLead, runningCliOfSettledLead], { nowMs, isLead: () => false });
    expect(demotedNesting.attachedShellsByParentId.get("outer")?.map((s) => s.id)).toEqual(["cli-running-settled-lead"]);
    expect(demotedNesting.attachedShellsByParentId.has("nested-lead-settled")).toBe(false);

    // The same for a snooze.
    const snoozedLead = makeSession({ ...settledNestedLead, id: "nested-lead-snoozed", settledAt: null, snoozedUntil: "2026-12-24T12:00:00.000Z" });
    const runningChildOfSnoozedLead = makeSession({
      id: "sub-running-of-snoozed-lead",
      laneId: "lane-other",
      spawnKind: "subagent",
      orchestrationParentSessionId: "nested-lead-snoozed",
      runtimeState: "running",
    });
    const snoozedNesting = buildWorkNesting([outer, snoozedLead, runningChildOfSnoozedLead], { nowMs });
    expect(snoozedNesting.nestedChildIds.has("nested-lead-snoozed")).toBe(false);
    expect(snoozedNesting.nestedChildToRootParentId.get("sub-running-of-snoozed-lead")).toBe("nested-lead-snoozed");

    // A corrupted parent cycle through a Lead never hides the Lead.
    const cycLead = makeSession({ ...settledNestedLead, id: "cyc-lead", orchestrationParentSessionId: "cyc-other" });
    const cycOther = makeSession({
      id: "cyc-other", laneId: "lane-main", spawnKind: "subagent",
      orchestrationParentSessionId: "cyc-lead", settledAt: "2026-12-24T09:20:00.000Z",
    });
    expect(indexNestedSubagents([cycLead, cycOther], { nowMs }).nestedChildIds.has("cyc-lead")).toBe(false);
  });
});
