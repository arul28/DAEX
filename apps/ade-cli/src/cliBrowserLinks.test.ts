import { expect, it } from "vitest";
import { formatBrowserObservation, formatAppControlObservation, renderKeyValues } from "./cliObservationFormat";
import { formatCuaChanges, formatLocalCuaText, localCuaCall } from "./lib/cliCua";

it("shows later link destinations without disclosing URL credentials, tokens or fragments", () => {
  const elements = Array.from({ length: 20 }, (_, index) => ({
    index, tagName: "a", href: "https://user:secret@news.example/item?id=" + index + "&token=secret#secret",
  }));
  for (const format of [formatBrowserObservation, formatAppControlObservation]) {
    const result = format({ dom: { elements } });
    expect(result).toContain("news.example/item?id=19");
    expect(result).not.toContain("secret");
  }
});

it("preserves non-secret query params and hashes in linkHint while redacting secret params, and shows row context for duplicate labels", () => {
  const elements = [
    {
      index: 1,
      handle: "obs-1:e:1",
      tagName: "a",
      label: "Drafts",
      href: "https://app.example/docs?view=drafts&tab=2&api_key=leak1&jwt=leak2&session=leak3#pricing",
      center: { x: 40, y: 20 },
    },
    {
      index: 2,
      handle: "obs-1:e:2",
      tagName: "button",
      label: "Delete",
      context: "Invoice #1042 $450",
      selector: "tr:nth-of-type(1) > td > button",
      center: { x: 100, y: 40 },
    },
    {
      index: 3,
      handle: "obs-1:e:3",
      tagName: "button",
      label: "Delete",
      context: "Invoice #1043 $900",
      selector: "tr:nth-of-type(2) > td > button",
      center: { x: 100, y: 80 },
    },
  ];
  const rendered = formatBrowserObservation({ dom: { elements, focusKey: "input||email|Email|#email" } });
  expect(rendered).toContain("app.example/docs?view=drafts&tab=2#pricing");
  expect(rendered).not.toMatch(/leak1|leak2|leak3/);
  expect(rendered).toContain("Invoice #1042");
  expect(rendered).toContain("Invoice #1043");
  expect(rendered).toContain("input||email|Email|#email");
});

it("formats Apple tapElement as tap (N-01), allows 64 pure drags in batch fast path (N-02), and prints escalation detail", () => {
  const plan = localCuaCall(["apple", "tap-element", "--label", "Continue", "--text"], "lane-1", "chat-1");
  expect(plan).not.toBeNull();
  const formatted = formatLocalCuaText(plan!, { ok: true, match: { ref: "e1", element: { role: "Button", label: "Continue" } } });
  expect(formatted).toMatch(/^action\s+tap$/m);
  expect(formatted).not.toMatch(/^action\s+type$/m);

  const drags64 = Array.from({ length: 64 }, () => ({ action: "drag", fromX: 1, fromY: 1, toX: 2, toY: 2 }));
  expect(localCuaCall(["browser", "batch", "--tab", "tab-1", "--steps", JSON.stringify(drags64)], "lane-1", "chat-1")).not.toBeNull();
  const mixed33 = [...drags64.slice(0, 32), { action: "click", x: 1, y: 1 }];
  expect(localCuaCall(["browser", "batch", "--tab", "tab-1", "--steps", JSON.stringify(mixed33)], "lane-1", "chat-1")).toBeNull();

  const escalated = formatCuaChanges({ status: "escalate", reason: "driver_failed", steps: 0, cause: "CDP target closed" });
  expect(escalated).toContain("escalate · driver_failed · 0 steps");
  expect(escalated).toContain("CDP target closed");
});

it("broadens localCuaCall across surfaces with flexible --text/--json placement while preserving safety fallbacks", () => {
  // Flexible --text placement & newly covered browser verbs
  expect(localCuaCall(["--text", "browser", "observe", "--tab", "t1", "--diff"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "built_in_browser", action: "observe", args: { tabId: "t1", diff: true, includeScreenshot: false } },
  });
  expect(localCuaCall(["browser", "observe", "--text", "--tab", "t1", "--map"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "built_in_browser", action: "observe", args: { tabId: "t1", includeScreenshot: true, includeElementMap: true } },
  });
  expect(localCuaCall(["browser", "observe", "--tab", "t1", "--full"], "lane-1", "chat-1")).toMatchObject({
    text: false, call: { domain: "built_in_browser", action: "observe", args: { tabId: "t1", diff: false } },
  });
  expect(localCuaCall(["browser", "click", "--tab", "t1", "--selector", "#go", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "built_in_browser", action: "click", args: { tabId: "t1", selector: "#go" } },
  });
  expect(localCuaCall(["browser", "fill", "--selector", "#q", "--value", "hello", "--tab", "t1"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "built_in_browser", action: "fill", args: { tabId: "t1", selector: "#q", value: "hello" } },
  });
  expect(localCuaCall(["browser", "drag", "--tab", "t1", "--path", "10,20;40,50;80,90"], "lane-1", "chat-1")).toMatchObject({
    call: {
      domain: "built_in_browser", action: "drag",
      args: { tabId: "t1", x: 10, y: 20, toX: 80, toY: 90, dragPath: [{ x: 10, y: 20 }, { x: 40, y: 50 }, { x: 80, y: 90 }] },
    },
  });
  expect(localCuaCall(["browser", "text", "--tab", "t1", "--max-chars", "500", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "built_in_browser", action: "readText", args: { tabId: "t1", maxChars: 500 } },
  });
  expect(localCuaCall(["browser", "tabs", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "built_in_browser", action: "getStatus", args: { allMachines: true } },
  });
  expect(localCuaCall(["browser", "close", "--tab", "t1"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "built_in_browser", action: "closeTab", args: { tabId: "t1" } },
  });
  expect(localCuaCall(["browser", "open", "https://example.test", "--background", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "built_in_browser", action: "navigate", args: { url: "https://example.test", background: true, openPanel: false } },
  });

  // Screen: negative x,y, --text value vs output --text, drag --path, watch, settle, and bare numeric safety
  expect(localCuaCall(["screen", "click", "-120,400", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "mac_desktop", action: "click", args: { x: -120, y: 400 } },
  });
  expect(localCuaCall(["screen", "click", "--text", "3", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "mac_desktop", action: "click", args: { text: "3" } },
  });
  expect(localCuaCall(["screen", "click", "3"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["screen", "click", "3", "--text"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["screen", "click", "--handle", "obs-1:e:0", "--right", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "mac_desktop", action: "click", args: { handle: "obs-1:e:0", button: "right" } },
  });
  expect(localCuaCall(["screen", "drag", "--path", "10,20;50,60;90,20", "--duration-ms", "400"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "mac_desktop", action: "drag", args: { path: [{ x: 10, y: 20 }, { x: 50, y: 60 }, { x: 90, y: 20 }], durationMs: 400 } },
  });
  expect(localCuaCall(["screen", "watch", "--pattern", "Done", "--quiet-ms", "200"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "mac_desktop", action: "watch", args: { textRegex: "Done", requireSettledMs: 200 } },
  });
  expect(localCuaCall(["screen", "settle", "--quiet-ms", "300", "--timeout-ms", "2000"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "mac_desktop", action: "settle", args: { quietMs: 300, timeoutMs: 2000 } },
  });

  // Apple / Android / App-control / Screen-control
  expect(localCuaCall(["apple", "snapshot", "--diff", "--no-screenshot", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "ios_simulator", action: "getScreenSnapshot", args: { diff: true, includeScreenshot: false } },
  });
  expect(localCuaCall(["android", "fill-element", "--text", "Email", "--value", "a@b.co", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "android_emulator", action: "fillElement", args: { query: { text: "Email" }, text: "a@b.co" } },
  });
  expect(localCuaCall(["apple", "scroll-to", "--label", "Settings", "--max-scrolls", "5"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "ios_simulator", action: "scrollToElement", args: { query: { label: "Settings" }, maxSteps: 5 } },
  });
  expect(localCuaCall(["app-control", "drag", "--path", "10,10;100,100"], "lane-1", "chat-1")).toMatchObject({
    call: { domain: "app_control", action: "agentClick", args: { x: 10, y: 10, toX: 100, toY: 100, dragPath: [{ x: 10, y: 10 }, { x: 100, y: 100 }] } },
  });
  expect(localCuaCall(["screen-control", "click", "--on", "Save", "--text"], "lane-1", "chat-1")).toMatchObject({
    text: true, call: { domain: "copilot", action: "input", args: { op: "click", onText: "Save" } },
  });

  // Safety fallbacks: conflicting flags, unknown flags, --local, --device
  expect(localCuaCall(["browser", "observe", "--diff", "--full"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["browser", "open", "https://example.test", "--new-tab", "--active-tab"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["browser", "observe", "--text", "--json"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["browser", "observe", "--unknown-flag"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["screen", "click", "--x", "10", "--y", "20", "--local"], "lane-1", "chat-1")).toBeNull();
  expect(localCuaCall(["screen", "batch", "--local", "--steps", '[{"action":"click","x":1,"y":2}]'], "lane-1", "chat-1")).toBeNull();

  // screen-control look --text preserves elements, texts, and textsRead failure warnings
  const lookPlan = localCuaCall(["screen-control", "look", "--text"], "lane-1", "chat-1");
  expect(lookPlan).not.toBeNull();
  const lookText = formatLocalCuaText(lookPlan!, {
    displayId: 1, width: 1440, height: 900, screenshotPath: "/tmp/look.png", textsRead: false,
    elements: [{ role: "button", label: "Export", x: 100, y: 200, enabled: true }],
    texts: [{ text: "Export", x: 100, y: 200 }],
  });
  expect(lookText).toContain("textsRead");
  expect(lookText).toContain("local text reader failed");
  expect(lookText).toContain('"Export" @100,200');

  // Compact --diff summary shows unchangedCount cleanly
  const compactUnchanged = formatCuaChanges({ generation: 4, frameHash: "abc123", unchanged: true, unchangedCount: 42, added: [], changed: [], removed: [] });
  expect(compactUnchanged).toContain("gen 4 · unchanged (42 elements)");
  const compactDelta = formatCuaChanges({
    generation: 5, frameHash: "def456", unchanged: false, unchangedCount: 40,
    added: [{ handle: "cua-1", role: "button", label: "Submit", context: "Order #7" }],
    changed: [],
    removed: ["obs-1:e:9"],
  });
  expect(compactDelta).toContain("gen 5 · +1 ~0 -1 · 40 unchanged");
  expect(compactDelta).toContain('[Order #7]');
  expect(compactDelta).toContain("- obs-1:e:9");
});

it("never truncates proof cite/cites lines in renderKeyValues --text output", () => {
  const longCite = "![Lead activity and bare-icon filled-shape avatar morph across dark and light themes](ade-proof://f2a8e072-8b65-4359-adda-346a1105cb87)";
  const secondCite = "![Recovered sidebar parity check with zero red badge](ade-proof://49245d07-c552-434f-97d7-79f739584168)";
  const rendered = renderKeyValues("DAEX result", [
    ["ok", true],
    ["cite", longCite],
    ["cites", [longCite, secondCite]],
    ["summary", "x".repeat(140)],
  ]);
  expect(rendered).toContain(longCite);
  expect(rendered).toContain(secondCite);
  // Ordinary long values still truncate cleanly at 96 columns.
  expect(rendered).toContain("...");
  expect(rendered).not.toContain("x".repeat(120));
});
