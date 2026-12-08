import { describe, expect, it } from "vitest";
import { buildMcpElicitationCard } from "../main/services/chat/mcpElicitation";
import { agentCardForRequest, readAgentCard } from "./agentCard";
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
});
