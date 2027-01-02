/**
 * Browser preview of the project flows: the account's projects, a copy to
 * another computer and Publish to GitHub in a chat. Made-up data only.
 *
 *  - `?mockProjectCopy=<case>`: no other computer has the open project, so the
 *    Run on picker offers to copy it. `<case>`:
 *    - `clone`: a new folder; the copy finishes at once.
 *    - `slow`: the copy takes a minute (the lane setup card's first step).
 *    - `found`: one folder of the project is already there.
 *    - `choose`: two folders are there, so a send asks which one.
 *  - `?mockAccountProjects=1`: projects of the account that are not on this
 *    computer, a folder kept only on another computer, and made-up folders for
 *    first-run setup to find. `=none`: the same folders, and no project in
 *    the account. `=here`: only the projects in recents that have an address
 *    (Settings › Your projects and Disk space). With `&mockOfflineMacs=1`,
 *    "icon-library" is only on two Macs that are turned off. It was named
 *    "old-icons" before.
 *  - `?mockT3Import=1`: T3 Code is on this computer, so first-run setup offers
 *    to import from it.
 *  - `?mockNoProjects=1`: no project is open, nothing is in recents (read in
 *    `browserMock.ts`), the account has none and there is no activity.
 *  - `?mockPublishCard=1`: every chat asks to publish its project.
 *  - `?mockPublishDialog=1`: Publish to GitHub opens for the open project.
 *  - `?mockPublishApproval=1`: GitHub refuses every publish until the person
 *    approves the permission there.
 *  - `?mockOpenLink=<ade:// link>`: the app opens this link a few seconds after
 *    the load, as a link in a chat does.
 *  - `?mockWeb=1`: the app as DAEX Web lays it out. With `&mockNoProjects=1`,
 *    the account's own provider list answers (Settings › Providers).
 *  - `?mockApiConnections=routing`: two OpenRouter keys with different
 *    defaults on Mac Studio and MacBook, both off for new Codex Cloud chats.
 *    Also includes a linked Pi key, a replaced key and unlinked saved keys.
 *    Add `&mockConsole=1` for a Console key with paid Zen and Go models.
 *    Add `&mockCloudCodexKey=manual` (or `rejected`) for a Cloud Chat switch.
 */
import type { AccountProjectPublishAnswer } from "../shared/accountProjectPublish";
import type { PublishProjectInput } from "../shared/types";
import {
  PROJECT_PUBLISH_METADATA_KEY,
  type PublishToGithubRequestCard,
} from "../shared/publishToGithubRequest";
import { listModelDescriptorsForProvider, type ModelProviderGroup } from "../shared/modelRegistry";
import { CLOUD_REMOTE_SIGN_IN, type CloudAccountSignIns, type CloudAccountSignInsWithCarried, type CloudModelCatalog } from "../../../account-directory/src/cloud/contract";
import type { ProviderLoginStatus } from "../shared/types/providerLogins";
import { OPEN_CODE_CONSOLE_BASE_URL, type ApiConnection, type ApiConnectionOperation } from "../shared/apiConnections";
import { isOpenRouterApi } from "../shared/connectionCompatibility";
import { nativeKeyEndpoint, sameNativeKey, type NativeKeySource } from "../shared/nativeKeyLink";
import { applyConnectionChange, emptyConnectionPreferences } from "../shared/connectionPreferences";
import { ADE_FREE_MODELS } from "../shared/adeFreeModels";
import { DAEX_CLOUD_WHERE_KEY } from "../shared/whereScope";

const SLOW_COPY_MS = 60_000;

// Read once at load: the first navigation drops the query.
const params = new URLSearchParams(typeof window === "undefined" ? "" : window.location.search);
const consoleModels = [
  { id: "opencode/opencode/claude-opus-4-6", displayName: "Claude Opus 4.6" },
  { id: "opencode/opencode-go/glm-5", displayName: "GLM-5" },
];
const copyCase = params.get("mockProjectCopy");

if (typeof window !== "undefined" && params.has("mockWeb")) window.__adeWebClient = true;

export function accountProject(id: string, over: Record<string, unknown>) {
  const name = String(over.name);
  const repoKey = over.storageKind === "daex"
    ? `repo:git.ade-app.dev/p/${id.padEnd(24, "0")}`
    : `repo:github.com/${String(over.owner)}/${name}`;
  return {
    id: `ap_${id.padEnd(32, "0")}`,
    stableId: null,
    host: "github.com",
    repoId: null,
    repoKey,
    defaultBranch: "main",
    addedAt: Date.now(),
    removedAt: null,
    mergedInto: null,
    aliases: [repoKey],
    copies: [],
    ...over,
  };
}

/** With `?mockOfflineMacs`, the copies of a project on two Macs that are turned off. */
function offlineCopies(id: string, name: string): unknown[] {
  if (!params.has("mockOfflineMacs")) return [];
  return ["mk_off_studio", "mk_off_mbp"].map((machineKey, index) => ({
    projectId: `ap_${id.padEnd(32, "0")}`,
    machineKey,
    checkoutId: `${machineKey}-${name}`,
    rootPath: `/Users/admin/Projects/${name}`,
    isMain: index === 0,
    lastSeenAt: Date.now() - 6 * 3_600_000,
  }));
}

/**
 * A saved chat of "icon-library", whose computer is gone (with `?mockCloud=`):
 * `mockOpenLink=ade://session/saved-icons-1?repo=octo/icon-library` opens it.
 */
function mockSavedChatWithoutCopy(ade: any): void {
  const saved = ade.cloud?.savedChats;
  if (!saved) return;
  const at = Date.now() - 24 * 3_600_000;
  const row = {
    chatId: "saved-icons-1", machineKey: "mk-gone-icons", title: "Round the arrow icons", laneId: "lane-icons", laneName: "arrow-icons",
    status: "ended", toolType: "claude-chat", provider: "claude", model: "claude-opus-5-5", projectKey: "github.com/octo/icon-library",
    projectId: "icon-library", projectRoot: "/home/ade/work/icon-library", lastActivityAt: new Date(at).toISOString(), settledAt: null,
    instanceId: "inst-icons", lastSeq: 1, updatedAt: at, computer: { state: "deleted", deletedAt: at, reason: "idle" },
  };
  const line = (minutes: number, event: Record<string, unknown>) =>
    JSON.stringify({ sessionId: row.chatId, timestamp: new Date(at + minutes * 60_000).toISOString(), event });
  const text = `${line(0, { type: "user_message", text: "Round the corners of the arrow icons." })}\n${line(2, { type: "text", text: "Done. All 12 arrow icons have 2 px corners now." })}\n`;
  ade.cloud.savedChats = {
    ...saved,
    list: async (args: { projectKey?: string | null; machineKey?: string | null }) => {
      const listed = await saved.list(args);
      const wanted = (!args.projectKey || args.projectKey === row.projectKey) && (!args.machineKey || args.machineKey === row.machineKey);
      return wanted ? { ...listed, chats: [row, ...listed.chats] } : listed;
    },
    read: async (args: { machineKey: string; chatId: string }) =>
      args.chatId === row.chatId ? { chat: row, parts: [{ seq: 1, text }], hasMore: false, nextBefore: null } : await saved.read(args),
  };
}

function mockAccountProjects(ade: any, recents: any[]): void {
  const projects = [
    accountProject("a1", { storageKind: "daex", owner: "p", name: "recipe-box", displayName: "Recipe Box", host: "git.ade-app.dev", addedAt: Date.now() - 2 * 3_600_000 }),
    accountProject("a2", { storageKind: "github", owner: "octo", name: "icon-library", addedAt: Date.now() - 6 * 3_600_000, copies: offlineCopies("a2", "icon-library"), repoId: 4242, aliases: ["repo:github.com/octo/icon-library", "repo:github.com/octo/old-icons"] }),
  ];
  const accountEmpty = params.get("mockAccountProjects") === "none";
  ade.project.accountList = async () => ({ state: "ready", projects: accountEmpty ? [] : projects });
  const day = 24 * 3_600_000;
  const elsewhere = recents.find((entry) => entry.kind === "remote");
  if (elsewhere) {
    const { gitOriginUrl: _origin, ...remote } = elsewhere.remote;
    recents.push({
      ...elsewhere,
      rootPath: "/Users/admin/Projects/garden-planner",
      displayName: "garden-planner",
      lastOpenedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
      gitOriginUrl: undefined,
      remote: { ...remote, projectId: "garden-planner" },
    });
  }
  const found = (name: string, over: Record<string, unknown>) => ({
    rootPath: `/Users/sam/Projects/${name}`,
    name,
    repoLabel: `octo/${name}`,
    chatCount: 0,
    recentChatCount: 0,
    lastActiveAt: Date.now() - day,
    providers: [],
    laneCount: 0,
    suggested: true,
    inAde: false,
    ...over,
  });
  ade.app.discoverOnboardingProjects = async () => ({
    machineName: "Sam's MacBook Pro",
    projects: [
      found("acme-web", { chatCount: 40, recentChatCount: 12, providers: ["claude", "codex"], laneCount: 3 }),
      found("billing-api", { chatCount: 9, recentChatCount: 4, providers: ["codex"], lastActiveAt: Date.now() - 2 * day }),
      found("notes", { repoLabel: null, suggested: false, lastActiveAt: Date.now() - 30 * day }),
    ],
  });
}

/** The account knows every project in recents that has an address. */
function mockAccountProjectsHere(ade: any, recents: any[]): void {
  const byRepo = new Map<string, unknown>();
  for (const entry of recents) {
    const match = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(entry.gitOriginUrl ?? entry.remote?.gitOriginUrl ?? "");
    if (!match) continue;
    const [, owner, name] = match;
    if (byRepo.has(`${owner}/${name}`)) continue;
    byRepo.set(`${owner}/${name}`, accountProject(String(byRepo.size + 1), { storageKind: "github", owner, name, displayName: entry.displayName }));
  }
  ade.project.accountList = async () => ({ state: "ready", projects: [...byRepo.values()] });
}

function mockProjectCopy(ade: any, recents: any[], openProject: { rootPath: string; displayName: string }): void {
  for (let index = recents.length - 1; index >= 0; index -= 1) {
    if (recents[index].kind === "remote" || recents[index].rootPath === openProject.rootPath) recents.splice(index, 1);
  }
  // Another computer can only copy a project that has a GitHub or a DAEX address.
  recents.unshift({
    rootPath: openProject.rootPath,
    displayName: openProject.displayName,
    lastOpenedAt: new Date().toISOString(),
    exists: true,
    kind: "local",
    gitOriginUrl: `https://github.com/octo/${openProject.displayName}.git`,
  });
  const { planCopy, ensureCopy, copyStatus } = ade.projects;
  const name = (value: unknown) => String(value ?? "").trim() || "project";
  ade.projects.planCopy = async (request: any) => {
    const plan = await planCopy(request);
    if (request?.parentOverride) return plan;
    if (copyCase === "found") {
      const path = `/Users/sam/Code/${name(request?.projectName)}`;
      return { ...plan, placement: "found", displayPath: path, foundMatchPath: path };
    }
    if (copyCase === "choose") {
      const matches = [`/Users/sam/Code/${name(request?.projectName)}`, `/Users/sam/Work/${name(request?.projectName)}`];
      return { ...plan, placement: "choose", matches };
    }
    return plan;
  };
  if (copyCase !== "slow") return;
  const running = new Map<string, { readyAt: number; status: any }>();
  ade.projects.ensureCopy = async (request: any) => {
    const status = await ensureCopy(request);
    running.set(status.jobId, { readyAt: Date.now() + SLOW_COPY_MS, status });
    return { ...status, stage: "copying", result: undefined };
  };
  ade.projects.copyStatus = async (jobId: string) => {
    const job = running.get(jobId);
    if (!job) return copyStatus(jobId);
    return Date.now() < job.readyAt ? { ...job.status, stage: "copying", result: undefined } : job.status;
  };
}

function mockPublishCard(deps: { sessions: any[]; emitChatEvent: (sessionId: string, event: Record<string, unknown>) => void }): void {
  const card: PublishToGithubRequestCard = {
    reason: "Publish the project so your team can review the checkout changes on GitHub.",
    suggestedName: "acme-web",
    suggestedOwner: params.get("mockGithubConnect") === "connected" ? "octo" : null,
    defaultPrivate: true,
    githubConnected: params.get("mockGithubConnect") === "connected",
    currentStorageKind: "daex",
  };
  window.setTimeout(() => {
    for (const session of deps.sessions) {
      const itemId = `publish-${session.id}`;
      deps.emitChatEvent(session.id, {
        type: "approval_request",
        itemId,
        kind: "tool_call",
        description: card.reason,
        detail: {
          request: {
            requestId: itemId,
            itemId,
            source: "ade",
            kind: "structured_question",
            title: "Publish to GitHub",
            description: card.reason,
            questions: [],
            allowsFreeform: false,
            blocking: true,
            canProceedWithoutAnswer: false,
            turnId: null,
            providerMetadata: { [PROJECT_PUBLISH_METADATA_KEY]: card },
          },
        },
      });
    }
  }, 3_000);
}

/** `window.ade.cloudLaunches` for a new account: every provider, and no key saved. `?mockCloudSignIn=wait|fail|asleep` holds or fails a sign-in, or puts every computer to sleep on a size that uses credits. `?mockOpenRouter=1`: an OpenRouter key is saved. */
function mockCloudLaunches() {
  const catalog: CloudModelCatalog = {
    version: "preview",
    providers: CLOUD_REMOTE_SIGN_IN.map((row) => {
      const models = listModelDescriptorsForProvider(row.provider as ModelProviderGroup).filter((model) => !model.deprecated).map((model) => ({
        id: model.id,
        displayName: model.displayName,
        reasoningTiers: model.reasoningTiers ?? [],
        defaultReasoningEffort: model.defaultReasoningEffort ?? null,
        fast: false,
      }));
      // As the account server lists them for an account with DAEX Free Models.
      if (row.provider === "opencode" && params.get("mockFreeModels") === "on") {
        for (const model of ADE_FREE_MODELS) {
          if (!model.paidOnly && !models.some(item => item.id === model.id)) {
            models.push({ id: model.id, displayName: model.displayName, reasoningTiers: [], defaultReasoningEffort: null, fast: false });
          }
        }
      }
      if (row.provider === "opencode" && params.get("mockApiConnections") === "routing") {
        for (const model of consoleModels) {
          if (!models.some(item => item.id === model.id)) {
            models.push({ ...model, reasoningTiers: [], defaultReasoningEffort: null, fast: false });
          }
        }
      }
      return { provider: row.provider, label: row.label, remoteSignIn: row.remoteSignIn, defaultModelId: models[0]?.id ?? null, models };
    }),
  };
  const key = (id: "antigravity" | "openrouter" | "qwen", label: string, providers: string[], keyName: string, keyUrl: string | null = null): CloudAccountSignIns["signIns"][number] =>
    ({ id, label, providers, method: "key", keyName, keyUrl, saved: false, savedAt: null });
  // Claude and Codex keys are read from this list. Without the consent fields
  // the picker treats the key as unread, not as missing.
  const agentKey = (id: "claude" | "codex", label: string, keyName: string): CloudAccountSignIns["signIns"][number] => ({
    id, label, providers: [id], method: "key", keyName, keyUrl: null, saved: false, savedAt: null,
    rejectedAt: null, eligibleForExplicitUse: false, eligibleForAutomaticUse: false, useForCloudChats: false,
  });
  let signIns: CloudAccountSignInsWithCarried = {
    signIns: [
      agentKey("claude", "Claude", "Anthropic API key"),
      agentKey("codex", "Codex", "OpenAI API key"),
      key("antigravity", "Antigravity", ["antigravity"], "Gemini API key", "https://aistudio.google.com/apikey"),
      { ...key("openrouter", "OpenRouter", ["opencode", "pi"], "OpenRouter API key"), saved: params.has("mockOpenRouter") },
      key("qwen", "Qwen Code", ["qwen"], "DashScope API key"),
    ],
    unknown: false,
    // No sign-in came from a computer either, so the account's answer is known.
    carried: { antigravity: false },
  };
  // A sign-in on a cloud computer: a link after a moment, a code to paste for Claude, Devin and Antigravity, and done a few reads later.
  let reads = 0;
  const jobOf = (provider: string) => {
    const paste = provider === "claude" || provider === "devin" || provider === "antigravity";
    const jobId = provider === "antigravity" ? "a_preview-antigravity" : `preview-${provider}`;
    return { jobId, url: `https://example.com/${provider}/device`, userCode: paste ? null : "WXYZ-1234", needsPastedCode: paste };
  };
  return {
    signIns: async () => signIns,
    saveSignIn: async (id: string) => {
      signIns = {
        ...signIns,
        signIns: signIns.signIns.map((entry) => entry.id === id ? { ...entry, saved: true, savedAt: Date.now() } : entry),
      };
      return signIns;
    },
    removeSignIn: async (id: string) => {
      signIns = {
        ...signIns,
        signIns: signIns.signIns.map((entry) => entry.id === id ? { ...entry, saved: false, savedAt: null } : entry),
      };
      return signIns;
    },
    models: async () => catalog,
    startSignIn: async (_instanceId: string, provider: string) => {
      reads = 0;
      await new Promise((resolve) => window.setTimeout(resolve, 1_500));
      if (params.get("mockCloudSignIn") === "fail") throw new Error("DAEX on the computer didn't answer the sign-in. Try again in a moment.");
      return jobOf(provider);
    },
    signInStatus: async (_instanceId: string, jobId: string) => {
      reads += 1;
      const provider = jobId.replace(/^a_/, "").replace("preview-", "");
      const hold = params.get("mockCloudSignIn") === "wait";
      const state = hold ? "pending" as const
        : reads > 5 ? "done" as const
        : reads >= 4 && provider === "antigravity" ? "verifying" as const
        : "pending" as const;
      return { ...jobOf(provider), state, reason: null };
    },
  };
}

export function applyBrowserMockProjectFlows(
  ade: any,
  deps: {
    recents: any[];
    openProject: { rootPath: string; displayName: string };
    sessions: any[];
    emitChatEvent: (sessionId: string, event: Record<string, unknown>) => void;
  },
): void {
  // Exercise the same account-only setup as the iPhone preview. Only
  // redacted summaries live in this tab, never key or header values.
  if (params.has("mockApiConnections")) {
    const previous = ade.adeCloud?.accountCall;
    let preferences = emptyConnectionPreferences();
    let preferencesRevision = "absent";
    const nativeKeys: NativeKeySource[] = [];
    const codex = ["openai/gpt-5.2", "openai/gpt-5.2-codex"];
    const claude = ["anthropic/claude-sonnet-4.5"];
    let updatedAt = Date.now();
    const revision = () => new Date(++updatedAt).toISOString();
    let connections: ApiConnection[] = params.get("mockApiConnections") === "sample" ? [{
      id: "b937acd7-824e-4ace-9594-699ffd36e529", name: "Local Ollama", format: "ollama",
      baseUrl: "http://localhost:11434/v1", where: { mode: "only", machines: ["mk_macbook"] },
      models: ["llama3.2"], headerNames: [], revision: new Date().toISOString(),
    }] : [];
    if (params.get("mockApiConnections") === "routing") {
      const work: ApiConnection = {
        id: "690da158-a1ce-4388-bb94-e14fb48d7354", name: "Work", format: "chat",
        baseUrl: "https://openrouter.ai/api/v1", where: { mode: "everywhere", machines: [] },
        harnesses: ["claude", "codex", "opencode", "copilot"], models: [...codex, ...claude],
        modelsByHarness: { codex, claude }, headerNames: [], revision: revision(), keyTail: "4816",
      };
      const personal: ApiConnection = {
        ...work, id: "ebff4161-675b-48b6-8431-1831c50873cf", name: "Personal", revision: revision(),
        harnesses: ["codex"], models: codex, modelsByHarness: { codex }, keyTail: "2754",
      };
      const pi: NativeKeySource = {
        nativeKeyRef: { provider: "openrouter", credentialId: "studio", revision: "a".repeat(64) },
        where: { mode: "only", machines: ["mk_studio"] },
      };
      nativeKeys.push(pi,
        { nativeKeyRef: { provider: "openrouter", credentialId: "default", revision: "b".repeat(64) }, where: work.where },
        { nativeKeyRef: { provider: "openrouter", credentialId: "team", revision: "c".repeat(64) }, where: work.where },
        { nativeKeyRef: { provider: "openai", credentialId: "default", revision: "d".repeat(64) }, where: work.where },
      );
      const linked: ApiConnection = {
        id: "845dc6b4-1931-42c0-bea4-2ddf293b11df", name: "Pi Studio", ...nativeKeyEndpoint("openrouter"),
        ...pi, harnesses: ["opencode"], models: [...codex, ...claude], headerNames: [], keyTail: "••••", revision: revision(),
      };
      const stale: ApiConnection = {
        id: "9bab7ae3-625a-4c73-b853-9fb4f3973fb9", name: "Previous Claude key", ...nativeKeyEndpoint("anthropic"),
        nativeKeyRef: { provider: "anthropic", credentialId: "default", revision: "e".repeat(64) },
        where: { mode: "only", machines: [] }, harnesses: ["copilot"], models: ["claude-sonnet-4-5"],
        headerNames: [], keyTail: "••••", revision: revision(),
      };
      connections = [work, personal, linked, stale];
      // Providers and the key editor share a single Cloud bridge. The
      // Providers overview also needs its sign-in and account methods.
      const cloud = mockCloudLaunches();
      ade.cloudLaunches = { ...cloud, ...ade.cloudLaunches, models: cloud.models };
      const codexKey = params.get("mockCloudCodexKey");
      if (codexKey === "manual" || codexKey === "rejected") {
        const rejected = codexKey === "rejected";
        const row: CloudAccountSignIns["signIns"][number] = {
          id: "codex", label: "Codex", providers: ["codex"], method: "key",
          keyName: "OpenAI API key", keyUrl: null, saved: true, savedAt: Date.now(),
          keyVersion: "b".repeat(32), rejectedAt: rejected ? new Date().toISOString() : null,
          eligibleForExplicitUse: !rejected, eligibleForAutomaticUse: false, useForCloudChats: false,
        };
        const signIns = async () => {
          const snapshot = await cloud.signIns();
          return { ...snapshot, signIns: [...snapshot.signIns.filter(item => item.id !== row.id), row] };
        };
        ade.cloudLaunches.signIns = signIns;
        ade.cloud.providerKeys = async () => (await signIns()).signIns;
      }
      if (params.has("mockManyKeys")) {
        connections.unshift({ ...work, id: "9b68e8c4-c4ef-4ab6-a2e0-411302073c18",
          name: "Product engineering · production inference · North America", revision: revision() });
        for (let i = 1; i <= 12; i++) {
          connections.push({ ...personal, id: `66066add-f2b0-4c6a-a37b-${String(i).padStart(12, "0")}`,
            name: `Research team ${i}`, revision: revision() });
        }
      }
      if (params.get("mockConsole") === "1") {
        connections.push({
          id: "9e643f62-2f98-4b04-ab5e-2351afdba268", name: "Console", format: "chat",
          baseUrl: OPEN_CODE_CONSOLE_BASE_URL, where: work.where, harnesses: ["opencode"],
          openCodeConsole: true, models: consoleModels.map(model => model.id),
          headerNames: [], revision: revision(), keyTail: "7261",
        });
      }
      for (const [machineKey, row] of [["mk_studio", work], ["mk_macbook", personal]] as const) {
        preferences = applyConnectionChange(preferences, {
          machineKey, harness: "codex", kind: "default", forNewChats: true,
          selection: { source: "openrouter", id: `api:${row.id}`, keyVersion: row.revision },
        });
        preferences = applyConnectionChange(preferences, {
          machineKey: DAEX_CLOUD_WHERE_KEY, harness: "codex", kind: "enabled", id: `api:${row.id}`, enabled: false,
        });
      }
      preferencesRevision = revision();
    }
    ade.adeCloud = { ...ade.adeCloud, accountCall: async (call: { call: string; operation: ApiConnectionOperation }) => {
      if (call.call !== "apiConnections") return previous?.(call);
      if (params.get("mockApiConnections") === "offline") return { ok: false, message: "Couldn’t reach your account vault." };
      const op = call.operation;
      if (op.action === "preferences" || op.action === "changePreference") {
        if (op.action === "changePreference") {
          if (op.revision !== preferencesRevision) return { ok: false, message: "Settings changed. Refresh and try again." };
          preferences = applyConnectionChange(preferences, op.change);
          preferencesRevision = revision();
        }
        return { ok: true, result: { preferences, preferencesRevision } };
      }
      if (op.action === "list") return { ok: true, result: { connections, nativeKeys } };
      if ((op.action === "models" || op.action === "test") && op.draft.nativeKeyRef) {
        return { ok: false, message: "Check this saved key on its provider page." };
      }
      if (op.action === "models") {
        if (!isOpenRouterApi(op.draft.baseUrl, op.draft.format)) {
          return { ok: true, result: { models: ["example-chat", "example-reasoning"] } };
        }
        const agents = op.draft.harnesses ?? ["opencode"];
        if (!agents.length) return { ok: false, message: "Choose an agent before listing models." };
        const modelsByHarness = {
          ...(agents.includes("claude") ? { claude } : {}),
          ...(agents.includes("codex") ? { codex } : {}),
        };
        const models = agents.includes("opencode") || agents.includes("copilot")
          ? [...codex, ...claude] : Object.values(modelsByHarness).flat();
        return { ok: true, result: { models, modelsByHarness } };
      }
      if (op.action === "save") {
        const { id = crypto.randomUUID(), name, baseUrl, format, where, headers, harnesses, nativeKeyRef } = op.draft;
        const existing = connections.find(row => row.id === id);
        if ((existing && (existing.revision !== op.revision || !sameNativeKey(existing.nativeKeyRef, nativeKeyRef)))
          || (nativeKeyRef && !nativeKeys.some(source => sameNativeKey(source.nativeKeyRef, nativeKeyRef)))) {
          return { ok: false, message: "This key changed. Refresh and try again." };
        }
        const connection: ApiConnection = {
          id, name, baseUrl, format, where, models: op.models, modelNicknames: op.modelNicknames, testedModel: op.testedModel,
          harnesses: harnesses ?? existing?.harnesses, nativeKeyRef, modelsByHarness: op.modelsByHarness,
          ...(op.draft.openCodeConsole ? { openCodeConsole: true } : {}),
          keyTail: op.draft.key || nativeKeyRef ? "••••" : existing?.keyTail,
          headerNames: headers.map(h => h.name), revision: revision(),
        };
        connections = [connection, ...connections.filter(item => item.id !== id)];
        return { ok: true, result: { connection } };
      }
      if (op.action === "remove") connections = connections.filter(item => item.id !== op.id);
      return { ok: true, result: { ok: true } };
    } };
  }
  if (params.has("mockWeb") && params.has("mockNoProjects")) {
    ade.cloudLaunches = mockCloudLaunches();
    if (ade.cloud && !ade.cloud.sendLaunchSignInCode) {
      ade.cloud.sendLaunchSignInCode = async ({ jobId }: { instanceId: string; jobId: string; code: string }) => {
        const provider = jobId.replace("preview-", "");
        return { jobId, url: `https://example.com/${provider}/device`, userCode: null, needsPastedCode: true, state: "pending" as const, reason: null, verdict: "accepted" as const };
      };
    }
  }
  if (params.get("mockCloudSignIn") === "asleep" && ade.cloud?.listMachines) {
    const list = ade.cloud.listMachines;
    ade.cloud.listMachines = async () => {
      const result = await list();
      return { ...result, machines: result.machines.map((machine: object) => ({ ...machine, state: "asleep", status: "sleeping", hoursRate: 1 })) };
    };
  }
  if (params.has("mockNoProjects")) {
    // A new account: no key of its own, and no sign-in that reaches DAEX Cloud.
    const accountCall = ade.adeCloud?.accountCall;
    if (!params.has("mockApiConnections")) {
      ade.adeCloud = { ...ade.adeCloud, accountCall: async (call: { call: string }) => call.call === "apiConnections"
        ? { ok: true, result: { connections: [], nativeKeys: [], preferences: { version: 1, targets: [] }, preferencesRevision: "preview" } }
        : accountCall?.(call) };
    }
    if (!params.has("mockSignIns")) {
      ade.providerLogins = {
        ...ade.providerLogins,
        status: async (): Promise<ProviderLoginStatus> => ({
          thisComputer: { capture: "on", reason: null, message: null, label: "This Mac", cloudComputer: false, lastPassAt: null },
          cloud: { enabled: true, inUse: {} },
          signIns: [],
          providers: [],
          applied: null,
        }),
      };
      ade.cloud = { ...ade.cloud, cloudSignInStatus: async () => ({ saved: [], unknown: false }) };
    }
    const added: ReturnType<typeof accountProject>[] = [];
    ade.project.accountList = async () => ({ state: "ready", projects: [...added] });
    // A repository added from the first page joins the account, with no copy on a computer.
    ade.project.accountAdd = async (repoUrl: string) => {
      const [owner = "octo", name = "project"] = new URL(repoUrl).pathname.slice(1).replace(/\.git$/, "").split("/");
      const project = accountProject(`n${added.length + 1}`, { storageKind: "github", owner, name });
      added.push(project);
      return { ok: true as const, project };
    };
    // The first prompt creates a project, and Work opens on that one.
    ade.project.switchToPath = async (rootPath: string) => ({
      ...deps.openProject,
      rootPath,
      displayName: rootPath.split("/").pop() ?? rootPath,
    });
    const readStats = ade.usage.getAdeStats;
    ade.usage.getAdeStats = async (args: any) => {
      const stats = await readStats(args);
      return { ...stats, daily: [], summary: { ...stats.summary, chatSessions: 0, totalTokens: 0 } };
    };
  }
  if (params.get("mockAccountProjects") === "here") mockAccountProjectsHere(ade, deps.recents);
  else if (params.has("mockAccountProjects")) {
    mockAccountProjects(ade, deps.recents);
    mockSavedChatWithoutCopy(ade);
  }
  if (params.has("mockT3Import")) {
    ade.app.t3Import = async (request: { action: string }) => {
      if (request.action === "detect") return { kind: "detected", found: true };
      throw new Error("The preview has no T3 Code data to import.");
    };
  }
  if (copyCase) mockProjectCopy(ade, deps.recents, deps.openProject);
  if (params.has("mockPublishCard")) mockPublishCard(deps);
  // A project on DAEX Cloud: the account publishes it (`project.accountPublish`).
  ade.project.accountPublish = async (projectId: string, input: PublishProjectInput): Promise<AccountProjectPublishAnswer> => {
    const list = await ade.project.accountList();
    const project = list.projects.find((entry: { id: string }) => entry.id === projectId);
    const owner = input.owner ?? "octo";
    const fullName = `${owner}/${input.name}`;
    return {
      ok: true,
      result: { state: "pushed", owner, name: input.name, fullName, htmlUrl: `https://github.com/${fullName}`, isPrivate: input.isPrivate },
      project: { ...project, storageKind: "github", host: "github.com", owner, name: input.name, repoKey: `repo:github.com/${fullName}` },
    };
  };
  if (params.has("mockPublishApproval")) {
    const refusal = {
      code: "github_app_repo_create_needs_approval",
      manageUrl: "https://github.com/settings/installations/1234",
      githubNewUrl: "https://github.com/new?name=acme-web",
    };
    const message = "DAEX for GitHub needs repository creation permission on your account.";
    ade.github.publishCurrentProject = async () => {
      throw Object.assign(new Error(message), refusal);
    };
    ade.project.accountPublish = async (): Promise<AccountProjectPublishAnswer> => ({ ok: false, message, project: null, ...refusal });
  }
  const openLink = params.get("mockOpenLink");
  if (openLink) {
    window.setTimeout(() => {
      void import("./lib/openExternal").then(({ openAdeDeeplink }) => openAdeDeeplink(openLink));
    }, 3_000);
  }
  if (params.has("mockPublishDialog")) {
    window.setTimeout(() => {
      void import("./components/projects/accountProjectCopies").then(({ askToPublishToGitHub }) => askToPublishToGitHub());
    }, 3_000);
  }
}
