import { describe, expect, it } from "vitest";
import { buildMcpElicitationCard } from "../main/services/chat/mcpElicitation";
import { agentCardForRequest, approvalKeyboardStart, readAgentCard } from "./agentCard";
import { readPendingInputRequest } from "./pendingInputRequest";

/**
 * The descriptor rides `providerMetadata.agentCard` on the unchanged wire
 * envelope. Every client rebuilds a card through `readPendingInputRequest`,
 * which drops unknown top-level fields, so a new host's card must survive that
 * reader, and an old host's card (no descriptor) must read as "fall back".
 */
const overTheWire = (value: unknown) => readPendingInputRequest(JSON.parse(JSON.stringify(value)));

describe("agentCard wire compatibility", () => {
  it("survives the envelope reader from a new host, and reads as absent from an old one", () => {
    const { request } = buildMcpElicitationCard({
      source: "claude",
      itemId: "mcp-elicitation:linktest:1",
      serverName: "linktest",
      mode: "url",
      message: "Sign in to linktest",
      url: "https://auth.example.com/authorize?state=abc",
      turnId: "turn-1",
    });
    const card = readAgentCard(overTheWire(request));
    expect(card).toMatchObject({
      v: 1,
      asker: { serverName: "linktest" },
      body: { kind: "link", host: "auth.example.com", openable: true, url: "https://auth.example.com/authorize?state=abc" },
    });
    expect(card?.headline).not.toContain("https://");

    const { agentCard: _dropped, ...oldMetadata } = request.providerMetadata ?? {};
    const fromOldHost = overTheWire({ ...request, providerMetadata: oldMetadata });
    expect(readAgentCard(fromOldHost)).toBeNull();
    // The client derives the same card for an old host, so its sign-in link
    // keeps an Open button now that the generic block is gone.
    expect(agentCardForRequest(fromOldHost)).toMatchObject({
      body: { kind: "link", host: "auth.example.com", openable: true },
      asker: { serverName: "linktest" },
    });
  });

  it("refuses a descriptor it cannot trust: a newer version, or a non-http link a peer marked openable", () => {
    const base = { requestId: "r1", source: "codex", kind: "approval", questions: [] };
    expect(readAgentCard(overTheWire({
      ...base,
      providerMetadata: { agentCard: { v: 2, headline: "x", body: { kind: "answer" } } },
    }))).toBeNull();
    const link = readAgentCard(overTheWire({
      ...base,
      providerMetadata: { agentCard: { v: 1, headline: "Sign in", body: { kind: "link", url: "javascript:alert(1)", host: "x", openable: true, retriesOnAccept: false } } },
    }));
    expect(link?.body).toMatchObject({ kind: "link", openable: false });
  });

  // An Allow that fits none of the provider's options would go out as a
  // cancel (Droid's spec review); the card offers only the provider's choices.
  it("draws no Allow when no option the provider offers fits one", () => {
    const card = agentCardForRequest(overTheWire({
      requestId: "droid-spec",
      itemId: "droid-spec",
      source: "droid",
      kind: "permissions",
      title: "Droid permission required",
      description: "Approve the spec",
      questions: [],
      allowsFreeform: false,
      blocking: true,
      canProceedWithoutAnswer: false,
      options: [
        { label: "Proceed, edit", value: "proceed_edit" },
        { label: "New session (high)", value: "proceed_new_session_high" },
        { label: "Cancel", value: "cancel" },
      ],
      providerMetadata: { droidSdk: true, toolName: "ExitSpecMode" },
    }));
    expect(card?.body).toMatchObject({
      kind: "approve",
      allow: false,
      allowForChat: null,
      choices: [
        { value: "proceed_edit", decision: "accept" },
        { value: "proceed_new_session_high", decision: "accept" },
      ],
    });
    // Over the wire too, so every client hides it.
    expect(readAgentCard(overTheWire({ ...{ requestId: "x", source: "droid", kind: "permissions", questions: [], providerMetadata: { agentCard: card } } }))?.body)
      .toMatchObject({ kind: "approve", allow: false });
  });

  it.each([
    ["droid", ["proceed_once", "cancel"], false],
    ["droid", ["proceed_once", "proceed_always_project", "cancel"], false],
    ["droid", ["proceed_once", "proceed_always", "cancel"], true],
    ["cursor", ["allow_once", "reject_once"], false],
    ["cursor", ["allow_once", "allow_always", "reject_once"], true],
  ] as const)("offers a chat grant only when %s can remember it for %j", (source, values, canRemember) => {
    const request = {
      requestId: "permission", source, kind: "permissions", questions: [],
      options: values.map((value) => ({ label: value, value })),
    };
    const agentCard = agentCardForRequest(overTheWire(request));
    const body = readAgentCard(overTheWire({ ...request, providerMetadata: { agentCard } }))?.body;
    if (body?.kind !== "approve") throw new Error("Expected a tool approval");
    expect(body.allow).not.toBe(false);
    expect(Boolean(body.allowForChat)).toBe(canRemember);
    expect(body.choices).toEqual(values.filter((value) => value === "proceed_always_project")
      .map((value) => ({ label: value, value, decision: "accept_for_session" })));
  });

  it.each(["acp", "muse", "droid"])("keeps %s remembered-only choices explicit across the wire", (source) => {
    const value = source === "droid" ? "proceed_always" : "remember";
    const options = [{ label: "Always allow this tool", value }];
    const request = {
      requestId: "permission", source, kind: source === "acp" ? "approval" : "permissions",
      questions: source === "acp" ? [{ id: "decision", question: "Read?", options }] : [],
      options: source === "acp" ? undefined : options,
      providerMetadata: { optionKinds: [{ optionId: value, kind: "allow_always" }] },
    };
    const agentCard = agentCardForRequest(overTheWire(request));
    const received = readAgentCard(overTheWire({ ...request, providerMetadata: { ...request.providerMetadata, agentCard } }));
    expect(received?.body).toMatchObject({
      kind: "approve", allow: false, allowForChat: null, choiceQuestionId: "decision",
      choices: [{ label: "Always allow this tool", value, decision: "accept_for_session" }],
    });
  });

  // A stray Enter must never delete, whichever provider asks and also from a
  // host too old to say what the ask is about.
  it("starts the keyboard on Allow for a command, and never for one that deletes", () => {
    const start = (source: string, command: string, recommended = true, toolKind?: string) => {
      const request = overTheWire({
        requestId: "r1", source, kind: "approval", description: command,
        questions: [{ id: "decision", question: command, options: [{ label: "Allow", value: "allow", recommended }] }],
        providerMetadata: { ...(toolKind ? { toolKind } : { tool: "Bash" }), input: { command } },
      })!;
      return approvalKeyboardStart(request, agentCardForRequest(request)!);
    };
    for (const source of ["claude", "codex", "cursor", "acp"]) {
      expect(start(source, "npm test")).toBe("allow");
      expect(start(source, "rm -rf build")).toBe("card");
    }
    expect(start("claude", "npm test", false)).toBeNull();
    expect(start("claude", "rm -rf build", false)).toBe("card");
    // The agent says it deletes, although the words do not.
    expect(start("acp", "python3 cleanup.py", true, "delete")).toBe("card");
  });
});
