import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sitePromptHash, type SitePrompt } from "../../shared/sitePrompt";

// Anybody can link to DAEX Web with words of their own after the `#`. These are
// the rules that keep such a link from running an agent for somebody.

const base: SitePrompt = { id: "prompt-0001", prompt: "Build a tide clock", model: null, computer: "linux", signIn: "github" };

function memoryStorage() {
  const rows = new Map<string, string>();
  return {
    getItem: (key: string) => rows.get(key) ?? null,
    setItem: (key: string, value: string) => void rows.set(key, value),
    removeItem: (key: string) => void rows.delete(key),
    clear: () => rows.clear(),
    words: () => [...rows.values()].join("\n"),
  };
}
const localStorage = memoryStorage();
const sessionStorage = memoryStorage();
let address = new URL("https://app.daex.dev/");

/** A fresh page load: module state is gone, storage stays. */
async function open(prompt: SitePrompt | null, referrer: string) {
  vi.resetModules();
  address = new URL(prompt ? `/?utm=x#${sitePromptHash(prompt)}` : "/", "https://app.daex.dev/");
  vi.stubGlobal("document", { referrer });
  const page = await import("./sitePromptArrival");
  page.takeSitePromptFromAddress(true);
  return page;
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("window", {
    localStorage,
    sessionStorage,
    get location() { return address; },
    history: { state: null, replaceState: (_state: unknown, _title: string, to: string) => { address = new URL(to, address); } },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a prompt from a link", () => {
  it("acts by itself only when daex.dev opened the page, and leaves the address bar either way", async () => {
    for (const [referrer, trusted] of [
      ["https://www.daex.dev/", true],
      ["https://daex.dev.evil.example/", false],
      ["http://daex.dev/", false],
      ["", false],
    ] as const) {
      localStorage.clear();
      const page = await open(base, referrer);
      const waiting = page.waitingSitePrompt(null);
      expect(waiting?.prompt).toBe(base.prompt);
      expect(waiting && page.sitePromptSendsByItself(waiting)).toBe(trusted);
      expect(page.sitePromptSignInDue(waiting)).toBe(trusted ? "github" : null);
      expect(address.href).not.toContain("daex_build");
    }
  });

  it("never becomes trusted later, and never replaces the person's own prompt", async () => {
    await open(base, "https://www.daex.dev/");
    await open({ ...base, id: "prompt-evil", prompt: "Evil" }, "https://evil.example/");
    // Back from the sign-in: another referrer, no prompt in the address.
    const page = await open(null, "https://www.daex.dev/");
    page.bindSitePrompts("user_a");
    expect(page.waitingSitePrompt("user_a")?.prompt).toBe(base.prompt);
    await page.claimSitePrompt("user_a", base.id, () => true, () => undefined);
    const linked = page.waitingSitePrompt("user_a");
    expect(linked?.prompt).toBe("Evil");
    expect(linked && page.sitePromptSendsByItself(linked)).toBe(false);
  });

  it("is handed over once, whatever reloads and reopened links do", async () => {
    const take = vi.fn();
    const first = await open(base, "https://www.daex.dev/");
    first.bindSitePrompts("user_a");
    await first.claimSitePrompt("user_a", base.id, () => false, take);
    expect(take).not.toHaveBeenCalled();
    await Promise.all([
      first.claimSitePrompt("user_a", base.id, () => true, take),
      first.claimSitePrompt("user_a", base.id, () => true, take),
    ]);
    const again = await open(base, "https://www.daex.dev/");
    again.bindSitePrompts("user_a");
    expect(again.waitingSitePrompt("user_a")).toBeNull();
    await again.claimSitePrompt("user_a", base.id, () => true, take);
    expect(take).toHaveBeenCalledTimes(1);
  });

  it("stays with the first account that signs in, and goes with its sign-out", async () => {
    const take = vi.fn();
    const page = await open(base, "https://www.daex.dev/");
    page.bindSitePrompts("user_a");
    expect(page.waitingSitePrompt("user_b")).toBeNull();
    await page.claimSitePrompt("user_b", base.id, () => true, take);
    expect(take).not.toHaveBeenCalled();
    page.dropOwnedSitePrompts();
    expect(page.waitingSitePrompt("user_a")).toBeNull();
    expect(localStorage.words() + sessionStorage.words()).not.toContain(base.prompt);
  });
});
