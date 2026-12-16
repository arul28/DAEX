import { expect, it } from "vitest";
import { formatBrowserObservation, formatAppControlObservation } from "./cliObservationFormat";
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
  const rendered = formatBrowserObservation({ dom: { elements } });
  expect(rendered).toContain("app.example/docs?view=drafts&tab=2#pricing");
  expect(rendered).not.toMatch(/leak1|leak2|leak3/);
  expect(rendered).toContain("Invoice #1042");
  expect(rendered).toContain("Invoice #1043");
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
