#!/usr/bin/env node
/**
 * Screenshots one state of the real DAEX renderer (demo build or dev preview).
 *   node capture/probe.mjs --url "<app url>" --out shot.png [--w 1600 --h 1000 --scale 1] [--wait 2500] [--eval "<js run before the shot>"]
 */
import fs from "node:fs/promises";
import { launchChrome, pageTools, wait } from "../../../apps/desktop/scripts/demo/cdp.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
};
const url = arg("url");
const out = arg("out", "probe.png");
const W = Number(arg("w", 1600));
const H = Number(arg("h", 1000));
const scale = Number(arg("scale", 1));
const chrome = await launchChrome({ width: W, height: H });
try {
  const { client } = chrome;
  const tools = pageTools(client);
  await client.send("Page.enable");
  await client.send("Runtime.enable");
  await client.send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: scale, mobile: false });
  await client.send("Page.navigate", { url });
  await wait(Number(arg("wait", 3500)));
  const ev = arg("eval");
  if (ev) {
    console.log(JSON.stringify(await tools.evaluate(ev)).slice(0, 4000));
    await wait(Number(arg("after", 1200)));
  }
  const { data } = await client.send("Page.captureScreenshot", { format: "png" });
  await fs.writeFile(out, Buffer.from(data, "base64"));
  console.log("wrote", out);
} finally {
  await chrome.close();
}
