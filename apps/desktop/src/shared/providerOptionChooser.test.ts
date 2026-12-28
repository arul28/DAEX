import { describe, expect, it } from "vitest";
import { normalizePermissionOption } from "../main/services/chat/acpHost/acpPermissionBridge";
import { describePendingInputForAgent, effectivePendingInputDecision, resolvePendingInputResponse } from "./pendingInputCommand";
import {
  chooseProviderOption,
  claudeProviderOptions,
  copilotProviderOptions,
  cursorProviderOptions,
  droidProviderOptions,
  fullAccessAllowOption,
  museProviderOptions,
  OPENCODE_APPROVAL_OPTIONS,
  pickedOptionCandidates,
  PI_APPROVAL_OPTIONS,
  requestProviderOptions,
  type ProviderOption,
} from "./providerOptionChooser";
import type { AgentChatApprovalDecision, PendingInputRequest } from "./types/chat";

/**
 * The one decision → option table every provider's approval answer goes
 * through. Each row is one provider's real option shape; the columns are what
 * each answer sends (null: nothing fits, so the caller cancels or denies).
 */
const acp = (options: Array<{ optionId: string; name: string; kind?: string }>): ProviderOption[] =>
  options.map((option) => normalizePermissionOption(option as never)).map((option) => ({ id: option.optionId, kind: option.kind }));

const SHAPES: Array<{
  name: string;
  options: ProviderOption[];
  accept: string | null;
  acceptForSession: string | null;
  decline: string | null;
  fullAccess: string | null;
}> = [
  {
    name: "ACP with all four kinds",
    options: acp([
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
      { optionId: "never", name: "Reject always", kind: "reject_always" },
    ]),
    accept: "allow", acceptForSession: "always", decline: "reject", fullAccess: "allow",
  },
  {
    name: "Grok's unlabelled options (kind read from the words)",
    options: acp([
      { optionId: "enable-always-approve", name: "Always approve" },
      { optionId: "approve-once", name: "Approve" },
      { optionId: "deny", name: "Deny" },
    ]),
    accept: "approve-once", acceptForSession: "enable-always-approve", decline: "deny", fullAccess: "approve-once",
  },
  {
    name: "ACP offering only refusals",
    options: acp([
      { optionId: "not-now", name: "Not now" },
      { optionId: "never", name: "Never", kind: "reject_always" },
    ]),
    accept: null, acceptForSession: null, decline: "not-now", fullAccess: null,
  },
  {
    name: "ACP offering only an allow",
    options: acp([{ optionId: "ok", name: "Allow", kind: "allow_once" }]),
    accept: "ok", acceptForSession: "ok", decline: null, fullAccess: "ok",
  },
  {
    name: "Claude",
    options: claudeProviderOptions(["allow", "allow_session", "deny"]),
    accept: "allow", acceptForSession: "allow_session", decline: "deny", fullAccess: "allow",
  },
  {
    name: "Claude with the chat-wide answer suppressed",
    options: claudeProviderOptions(["allow", "deny"]),
    accept: "allow", acceptForSession: "allow", decline: "deny", fullAccess: "allow",
  },
  {
    name: "Copilot with the whole-site allow",
    options: copilotProviderOptions(["approve-once", "approve-for-session", "approve-parent-domain", "reject"]),
    accept: "approve-once", acceptForSession: "approve-for-session", decline: "reject", fullAccess: "approve-once",
  },
  {
    name: "Copilot without a session answer (the whole-site allow is only ever picked)",
    options: copilotProviderOptions(["approve-once", "approve-parent-domain", "reject"]),
    accept: "approve-once", acceptForSession: "approve-once", decline: "reject", fullAccess: "approve-once",
  },
  {
    name: "Cursor",
    options: cursorProviderOptions(["allow_once", "allow_always", "reject_once"]),
    accept: "allow_once", acceptForSession: "allow_always", decline: "reject_once", fullAccess: "allow_once",
  },
  {
    name: "Droid",
    options: droidProviderOptions(["proceed_once", "proceed_auto_run", "proceed_always", "cancel"]),
    accept: "proceed_once", acceptForSession: "proceed_always", decline: "cancel", fullAccess: "proceed_once",
  },
  {
    name: "Droid without proceed_once",
    options: droidProviderOptions(["proceed_auto_run", "proceed_always", "cancel"]),
    accept: null, acceptForSession: "proceed_always", decline: "cancel", fullAccess: "proceed_always",
  },
  {
    name: "ACP offering only a remembered allow",
    options: acp([{ optionId: "remember", name: "Always allow", kind: "allow_always" }]),
    accept: null, acceptForSession: "remember", decline: null, fullAccess: "remember",
  },
  {
    name: "Muse offering only a project rule",
    options: museProviderOptions([{ choiceId: "rule", decision: "approvedForSession", scope: "localPersistent" }]),
    accept: null, acceptForSession: "rule", decline: null, fullAccess: "rule",
  },
  {
    name: "Droid's spec review (its choices are only ever picked)",
    options: droidProviderOptions(["proceed_edit", "proceed_new_session_high", "cancel"]),
    accept: null, acceptForSession: null, decline: "cancel", fullAccess: null,
  },
  {
    name: "Muse",
    options: museProviderOptions([
      { choiceId: "deny-once", decision: "denied", scope: "once" },
      { choiceId: "always", decision: "approvedForSession", scope: "localPersistent" },
      { choiceId: "session", decision: "approvedForSession", scope: "session" },
      { choiceId: "once", decision: "approved", scope: "once" },
      { choiceId: "abort", decision: "abort", scope: "once" },
    ]),
    accept: "once", acceptForSession: "session", decline: "deny-once", fullAccess: "once",
  },
  {
    name: "Muse without a deny choice",
    options: museProviderOptions([
      { choiceId: "once", decision: "approved", scope: "once" },
      { choiceId: "abort", decision: "abort", scope: "once" },
    ]),
    accept: "once", acceptForSession: "once", decline: null, fullAccess: "once",
  },
  {
    name: "Pi",
    options: [...PI_APPROVAL_OPTIONS],
    accept: "allow", acceptForSession: "allow_session", decline: null, fullAccess: "allow",
  },
  {
    name: "OpenCode",
    options: [...OPENCODE_APPROVAL_OPTIONS],
    accept: "once", acceptForSession: "always", decline: "reject", fullAccess: "once",
  },
];

const pick = (options: ProviderOption[], decision: AgentChatApprovalDecision, picked?: string[]): string | null =>
  chooseProviderOption(options, decision, picked)?.id ?? null;

describe("chat respond --option on provider approvals", () => {
  it.each<[PendingInputRequest["source"], PendingInputRequest["kind"], boolean, string, string]>([
    ["droid", "permissions", false, "proceed_always_project", "cancel"],
    ["cursor", "permissions", false, "allow_always", "reject_once"],
    ["acp", "approval", true, "remember", "never"],
    ["muse", "permissions", false, "project-rule", "abort"],
    ["acp", "permissions", true, "remember", "never"],
    ["muse", "approval", false, "project-rule", "abort"],
  ])(
    "%s %s sends the listed pick by id, including a refusal", (source, kind, nested, remember, refuse) => {
      const options = [
        { value: "switch_bypass", label: "Switch to bypass mode" },
        { value: refuse, label: "Refuse" },
        { value: remember, label: "Remember rule" },
      ];
      const request: PendingInputRequest = {
        source, kind, requestId: "rpc", itemId: "call", allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false,
        questions: nested ? [{ id: "decision", question: "Run?", options }] : [],
        options: nested ? undefined : options,
        providerMetadata: { optionKinds: [
          { optionId: remember, kind: "allow_always" },
          { optionId: refuse, kind: "reject_always", explicitOnly: source === "muse" },
        ] },
      };
      const sessionId = "chat-1";
      const listing = describePendingInputForAgent(sessionId, request);
      expect(listing).not.toMatch(/--approve|bypass/);
      const provider = requestProviderOptions(request).options;
      const respond = (card: PendingInputRequest, ...picks: string[]) =>
        resolvePendingInputResponse([card], true, { sessionId, options: picks });
      for (const { value, label } of options.slice(1)) {
        const number = listing.split("\n").find((line) => line.endsWith(") " + label))?.trim().split(")")[0];
        for (const option of [number ?? "", label, value]) {
          const reply = respond(request, option);
          expect(reply).toMatchObject({ itemId: "call", decision: "accept", answers: { [nested ? "decision" : "selection"]: value } });
          expect(pick(provider, reply.decision, pickedOptionCandidates(reply, provider))).toBe(value);
          expect(effectivePendingInputDecision(request, reply)).toBe(value === refuse ? "decline" : "accept_for_session");
        }
      }
      const both = respond(request, refuse, remember);
      expect(pick(provider, both.decision, pickedOptionCandidates(both, provider))).toBe(refuse);
      expect(effectivePendingInputDecision(request, both)).toBe("decline");
      expect(() => resolvePendingInputResponse([request], true, {
        sessionId, options: [refuse], answersJson: { [nested ? "decision" : "selection"]: remember },
      })).toThrow();
      expect(() => respond(request, "switch_bypass")).toThrow();
      expect(() => respond({ ...request, kind: "plan_approval" }, "1")).toThrow();
      expect(() => respond({ ...request, providerMetadata: { windowsDesktopSharedConsent: true } }, "1")).toThrow();
      if (!nested || kind === "permissions") {
        expect(() => resolvePendingInputResponse([request], true, { sessionId, answersJson: {} })).toThrow();
      }
    },
  );

  it("distinguishes an ACP session grant from picking the same tool once or refusing it", () => {
    const request: PendingInputRequest = {
      source: "acp", kind: "permissions", requestId: "call", questions: [],
      allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false,
      options: ["run", "stop"].map((value) => ({ value, label: value })),
      providerMetadata: { sessionGrant: { kind: "command" }, optionKinds: [
        { optionId: "run", kind: "allow_once" }, { optionId: "stop", kind: "reject_once" },
      ] },
    };
    const decision = "accept_for_session";
    expect(effectivePendingInputDecision(request, { decision })).toBe("accept_for_session");
    expect(effectivePendingInputDecision(request, { decision, answers: { selection: "run" } })).toBe("accept");
    expect(effectivePendingInputDecision(request, { decision, responseText: "stop" })).toBe("decline");
  });

  it("keeps a one-use Cursor pick narrow beside a note and preserves explicit decisions", () => {
    const request: PendingInputRequest = {
      source: "cursor", kind: "permissions", requestId: "call", questions: [],
      allowsFreeform: false, blocking: true, canProceedWithoutAnswer: false,
      options: ["allow_once", "allow_always", "reject_once"].map((value) => ({ value, label: value })),
    };
    const sessionId = "chat-1";
    const provider = requestProviderOptions(request).options;
    const once = resolvePendingInputResponse([request], true, { sessionId, options: ["1"], text: "allow_always" });
    expect(pick(provider, once.decision, pickedOptionCandidates(once, provider))).toBe("allow_once");
    expect(effectivePendingInputDecision(request, once)).toBe("accept");
    expect(effectivePendingInputDecision(request, { decision: "cancel" })).toBe("cancel");
    for (const decision of ["accept", "accept_for_session", "decline", "cancel"] as const) {
      expect(resolvePendingInputResponse([request], true, { sessionId, decision })).toEqual({
        itemId: "call", kind: "permissions", decision,
      });
    }
  });
});

describe("chooseProviderOption", () => {
  it.each(SHAPES)("$name: each button sends its own option, never an allow for a decline", (shape) => {
    expect(pick(shape.options, "accept")).toBe(shape.accept);
    expect(pick(shape.options, "accept_for_session")).toBe(shape.acceptForSession);
    expect(pick(shape.options, "decline")).toBe(shape.decline);
    expect(pick(shape.options, "cancel")).toBeNull();
    const declined = chooseProviderOption(shape.options, "decline");
    if (declined) expect(declined.kind.startsWith("reject")).toBe(true);
  });

  it.each(SHAPES)("$name: the full-access gate picks an allow or shows the card", (shape) => {
    const chosen = fullAccessAllowOption(shape.options);
    expect(chosen?.id ?? null).toBe(shape.fullAccess);
    if (chosen) expect(chosen.kind.startsWith("allow")).toBe(true);
  });

  it.each(SHAPES)("$name: a decline ignores every allow picked beside it", (shape) => {
    const allows = shape.options.filter((option) => option.kind.startsWith("allow")).map((option) => option.id);
    const chosen = chooseProviderOption(shape.options, "decline", allows);
    expect(chosen?.kind.startsWith("allow") ?? false).toBe(false);
  });

  it.each(SHAPES)("$name: a note cannot choose a broader allow or override a button", ({ options, accept, acceptForSession }) => {
    for (const { id } of options.filter((option) => option.kind === "allow_always")) {
      const note = pickedOptionCandidates({ responseText: id }, options);
      expect(pick(options, "accept", note)).toBe(accept);
      expect(pick(options, "accept_for_session", note)).toBe(acceptForSession);
      const explicit = pickedOptionCandidates({ answers: { decision: [id] }, responseText: accept }, options);
      expect(pick(options, "accept", explicit)).toBe(id);
      expect(pick(options, "cancel", explicit)).toBeNull();
      if (!accept) continue;
      const once = pickedOptionCandidates({ answers: { decision: accept }, responseText: id }, options);
      expect(pick(options, "accept", once)).toBe(accept);
      expect(pick(options, "accept", [id, accept])).toBe(accept);
      expect(pick(options, "accept_for_session", [accept, id])).toBe(accept);
    }
  });

  it.each(SHAPES)("$name: an accept carrying a reject pick refuses", (shape) => {
    for (const reject of shape.options.filter((option) => option.kind.startsWith("reject"))) {
      expect(pick(shape.options, "accept", [reject.id])).toBe(reject.id);
      expect(pick(shape.options, "accept_for_session", ["typed note", reject.id])).toBe(reject.id);
    }
  });

  it("sends a picked option the generic buttons never fall back to", () => {
    const copilot = copilotProviderOptions(["approve-once", "approve-for-session", "approve-parent-domain", "reject"]);
    expect(pick(copilot, "accept_for_session", ["approve-parent-domain"])).toBe("approve-parent-domain");
    expect(pick(copilot, "accept", ["approve-parent-domain", "approve-for-session"])).toBeNull();
    const acpOptions = SHAPES[0]!.options;
    expect(pick(acpOptions, "decline", ["never"])).toBe("never");
    const droid = droidProviderOptions(["proceed_edit", "proceed_new_session_high", "cancel"]);
    expect(pick(droid, "accept", ["proceed_edit"])).toBe("proceed_edit");
    // The narrower allow the person named stands: "once" sent with the
    // chat-wide button allows once (and so grants nothing).
    expect(pick(acpOptions, "accept_for_session", ["allow"])).toBe("allow");
    // A value no option has is not a pick: a typed note beside Allow.
    expect(pick(acpOptions, "accept", ["looks fine"])).toBe("allow");
  });
});
