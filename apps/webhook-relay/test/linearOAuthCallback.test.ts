import { describe, expect, it } from "vitest";
import { handleRequest, type RelayEnv } from "../src/relay";

// The callback route is stateless and never touches env, so a bare cast is fine.
const env = {} as RelayEnv;

describe("GET /linear/oauth/callback", () => {
  it("302-bounces a success code/state to the app scheme", async () => {
    const response = await handleRequest(
      new Request("https://relay.example/linear/oauth/callback?code=abc123&state=xyz789"),
      env,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("ade://linear-oauth?code=abc123&state=xyz789");
  });

  it("URL-encodes code and state values", async () => {
    const response = await handleRequest(
      new Request("https://relay.example/linear/oauth/callback?code=a%2Fb%20c&state=s%2Bt"),
      env,
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("ade://linear-oauth?code=a%2Fb%20c&state=s%2Bt");
  });

  it("emits %20 (not +) for spaces so iOS URLComponents renders readable text", async () => {
    const response = await handleRequest(
      new Request(
        "https://relay.example/linear/oauth/callback?error=access_denied&error_description=User%20declined%20access&state=s1",
      ),
      env,
    );
    const location = response.headers.get("location") ?? "";
    // iOS reads this with URLComponents, which leaves "+" intact, so spaces must
    // be %20 or the connect screen would show "User+declined+access".
    expect(location).toContain("error_description=User%20declined%20access");
    expect(location).not.toContain("+");
  });

  it("bounces an error through without a code", async () => {
    const response = await handleRequest(
      new Request(
        "https://relay.example/linear/oauth/callback?error=access_denied&error_description=User%20declined&state=xyz789",
      ),
      env,
    );
    expect(response.status).toBe(302);
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith("ade://linear-oauth?")).toBe(true);
    const params = new URLSearchParams(location.slice("ade://linear-oauth?".length));
    expect(params.get("error")).toBe("access_denied");
    expect(params.get("error_description")).toBe("User declined");
    expect(params.get("state")).toBe("xyz789");
    expect(params.has("code")).toBe(false);
  });

  it("sends only a state the computer marked for DAEX Web to that page, with the code in the fragment", async () => {
    const answer = async (query: string) => (await handleRequest(
      new Request(`https://relay.example/linear/oauth/callback?${query}`),
      env,
    )).headers.get("location");

    expect(await answer("code=a%2Fb%20c&state=web-ade.s1")).toBe("https://app.ade-app.dev/linear-return#code=a%2Fb%20c&state=web-ade.s1");
    expect(await answer("error=access_denied&state=web-daex.s1")).toBe("https://app.daex.dev/linear-return#error=access_denied&state=web-daex.s1");
    // An address in the query, an unknown mark and an object's own member names all stay with the phone app.
    for (const state of ["https%3A%2F%2Fevil.example.s1", "web-evil.s1", "constructor.s1", "__proto__.s1", "web-ade", ".s1", "s1"]) {
      expect(await answer(`code=abc&redirect_uri=https%3A%2F%2Fevil.example&origin=https%3A%2F%2Fevil.example&state=${state}`))
        .toMatch(/^ade:\/\/linear-oauth\?code=abc&state=/);
    }
  });

  it("rejects non-GET methods", async () => {
    const response = await handleRequest(
      new Request("https://relay.example/linear/oauth/callback", { method: "POST" }),
      env,
    );
    expect(response.status).toBe(405);
  });
});
