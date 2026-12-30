/**
 * Captures the kit test scene: the real checkout chat, and the sign-in card cut out.
 *   node capture/promo/kit-test.mjs
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startSession, wait } from "../lib.mjs";
import { PROMO_HIDE } from "./hide.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "../../public/promo/kit-test");

const app = await startSession({ width: 1600, height: 1000, scale: 2 });
try {
  await fs.mkdir(out, { recursive: true });
  await app.open({
    route: "/work",
    params: { laneId: "lane-checkout", sessionId: "demo-chat-checkout", mockCard: "signin", mockCardChat: "demo-chat-checkout" },
    hide: PROMO_HIDE,
    film: false,
    settleMs: 1500,
  });
  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    ready = await app.evaluate(`document.body.innerText.includes("Let me sign in to vercel.com") && document.body.innerText.includes("Fix checkout")`);
    if (ready) break;
    await wait(250);
  }
  if (!ready) throw new Error("kit-test: chat or sign-in card did not appear");
  await wait(400);
  await app.screenshot(path.join(out, "window.png"));
  const card = await app.isoStill(
    `() => {
      const hits = [...document.querySelectorAll("*")].filter((el) => {
        const t = el.textContent || "";
        const r = el.getBoundingClientRect();
        return t.includes("Let me sign in to vercel.com") && t.includes("Save") && r.width > 280 && r.width < 980 && r.height > 90 && r.height < 520;
      });
      hits.sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      return hits[0] || null;
    }`,
    path.join(out, "card.png"),
    8,
  );
  await fs.writeFile(
    path.join(out, "parts.json"),
    JSON.stringify({ window: { w: 1600, h: 1000, file: "window.png" }, card: { x: card[0], y: card[1], w: card[2], h: card[3], file: "card.png" } }, null, 2),
  );
  console.log("kit-test capture", card);
} finally {
  await app.close();
}
