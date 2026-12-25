import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CLOUD_MEMORY_HEADROOM_SH } from "./cloudMemoryHeadroom";

const GB = 1024 * 1024;
const STORED = 3 * 1024 ** 3;

// Both memory guards kill below a floor of this number, so a wrong one either
// kills a build that had room or lets the computer run out.
describe.skipIf(process.platform === "win32")("what a cloud computer's memory guards read as memory left", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-headroom-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  /** The real script, as both guards run it, over a computer's `/proc/meminfo` and zram's `mm_stat`. */
  function headroom(meminfo: string, mmStat: string | null): string {
    const files = [path.join(dir, "meminfo"), path.join(dir, "mm_stat")];
    fs.writeFileSync(files[0]!, meminfo);
    if (mmStat != null) fs.writeFileSync(files[1]!, mmStat);
    const run = spawnSync("sh", ["-c", `${CLOUD_MEMORY_HEADROOM_SH}\nheadroom "$1" "$2"`, "headroom", ...files], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    return run.stdout.trim();
  }
  const meminfo = (availableKb: number, swapTotalKb: number, swapFreeKb: number) =>
    `MemTotal:        8388608 kB\nMemFree:          100000 kB\nMemAvailable:   ${availableKb} kB\nSwapCached:            0 kB\nSwapTotal:      ${swapTotalKb} kB\nSwapFree:       ${swapFreeKb} kB\n`;

  it.each<[string, string, string | null, number]>([
    ["a standard computer (no swap) has its free memory, nothing more", meminfo(300_000, 0, 0), null, 300_000],
    ["a standard computer beside zram files it doesn't use", meminfo(300_000, 0, 0), `${STORED} 1 1`, 300_000],
    ["zram not used yet counts half of itself", meminfo(300_000, 4 * GB, 4 * GB), "4096 60 12288 0 12288 0 0 0 0", 300_000 + 2 * GB],
    ["zram whose stats can't be read counts half of itself", meminfo(300_000, 4 * GB, 4 * GB), null, 300_000 + 2 * GB],
    ["zram that halved what it holds gives back half of what is free", meminfo(0, 4 * GB, 1 * GB), `${STORED} 1 ${STORED / 2} 0 0 0 0 0 0`, GB / 2],
    ["zram that compressed very well still counts two thirds at most", meminfo(0, 4 * GB, 3 * GB), `${STORED} 1 ${STORED / 100} 0 0 0 0 0 0`, 2 * GB],
    ["zram holding pages that don't compress gives nothing back", meminfo(120_000, 4 * GB, 2 * GB), `${STORED} 1 ${STORED + 4096} 0 0 0 0 0 0`, 120_000],
    ["full zram leaves the free memory alone", meminfo(120_000, 4 * GB, 0), `${STORED} 1 ${STORED / 3} 0 0 0 0 0 0`, 120_000],
  ])("%s", (_label, mem, mmStat, leftKb) => {
    expect(Number(headroom(mem, mmStat))).toBe(leftKb);
  });

  it("says nothing when the computer doesn't say how much is free, so no guard acts on it", () => {
    expect(headroom("MemTotal:        8388608 kB\nSwapFree:       100000 kB\n", null)).toBe("");
  });
});
