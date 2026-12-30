#!/usr/bin/env node
/** Renders the demo-app screens shown inside DAEX's iPhone and Mac panes to public/screens/*.png. */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchChrome, wait } from "../../../apps/desktop/scripts/demo/cdp.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, "../public/screens");
await fs.mkdir(out, { recursive: true });
const jobs = [
  ...["1", "2", "3"].map((p) => ({ file: "ios.html", q: `?p=${p}`, w: 390, h: 867, scale: 2, name: `ios-${p}.png` })),
  { file: "mac.html", q: "", w: 1440, h: 900, scale: 1, name: "mac.png" },
];
const chrome = await launchChrome({ width: 1440, height: 900 });
try {
  const { client } = chrome;
  await client.send("Page.enable");
  for (const j of jobs) {
    await client.send("Emulation.setDeviceMetricsOverride", { width: j.w, height: j.h, deviceScaleFactor: j.scale, mobile: false });
    await client.send("Page.navigate", { url: pathToFileURL(path.join(here, j.file)).href + j.q });
    await wait(700);
    const { data } = await client.send("Page.captureScreenshot", { format: "png" });
    await fs.writeFile(path.join(out, j.name), Buffer.from(data, "base64"));
    console.log("wrote", j.name);
  }
} finally { await chrome.close(); }
