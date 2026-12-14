import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRemoteFolderSync, findRemoteFolderCopy, findRemoteFolderCopyForLane, openRemoteFolderCopy } from "./remoteWorkFolders";

const dirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** A `.tar.gz` of `files` (name → body) in `incoming`, as a sync's push leaves it. */
function archive(incoming: string, files: Record<string, string>): string {
  const src = tempDir("ade-folder-src-");
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, name)), { recursive: true });
    fs.writeFileSync(path.join(src, name), body);
  }
  const name = `${sha(JSON.stringify(files)).slice(0, 8)}.tar.gz`;
  execFileSync("tar", ["-czf", path.join(incoming, name), ...Object.keys(files)], { cwd: src, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return name;
}

describe.skipIf(process.platform === "win32")("a person's own folder copied from another machine", () => {
  it("writes only inside its own copy, keyed by the sending machine, and refuses names that leave it", async () => {
    const adeHome = tempDir("ade-folder-home-");
    const folderId = sha("C:\\Users\\me\\My Apps\\tiny");
    const copy = openRemoteFolderCopy({ peerDeviceId: "device-a", folderId, sourceName: "C:\\Users\\me\\My Apps\\tiny", adeHome });
    expect(copy.path.startsWith(path.join(adeHome, "remote-work", "folders"))).toBe(true);
    expect(copy.sourceName).toBe("tiny");
    // The same folder id from another machine is another copy.
    expect(openRemoteFolderCopy({ peerDeviceId: "device-b", folderId, adeHome }).path).not.toBe(copy.path);
    expect(findRemoteFolderCopy("device-c", folderId, adeHome)).toBeNull();

    const first = { "app.txt": "v1", "lib/a.txt": "a" };
    const manifest = { "app.txt": `file:${sha("v1")}`, "lib/a.txt": `file:${sha("a")}` };
    await applyRemoteFolderSync(copy, { archive: archive(copy.incoming, first), deletes: [], manifest });
    expect(fs.readFileSync(path.join(copy.path, "app.txt"), "utf8")).toBe("v1");
    expect(fs.readdirSync(copy.incoming)).toEqual([]);
    // What the Mac made itself (installed packages) stays through a sync that deletes a listed file.
    fs.mkdirSync(path.join(copy.path, "node_modules"));
    fs.writeFileSync(path.join(copy.path, "node_modules", "x.js"), "dep");
    await applyRemoteFolderSync(copy, { archive: null, deletes: ["lib/a.txt"], manifest: { "app.txt": manifest["app.txt"] } });
    expect(fs.existsSync(path.join(copy.path, "lib/a.txt"))).toBe(false);
    expect(fs.existsSync(path.join(copy.path, "node_modules", "x.js"))).toBe(true);
    expect(findRemoteFolderCopy("device-a", folderId, adeHome)?.manifest).toEqual({ "app.txt": manifest["app.txt"] });
    expect(findRemoteFolderCopyForLane(copy.laneId, adeHome)?.path).toBe(copy.path);

    // A name that leaves the copy, or one the sync did not list, changes nothing.
    const outside = path.join(adeHome, "outside.txt");
    fs.writeFileSync(outside, "keep");
    await expect(applyRemoteFolderSync(copy, { archive: null, deletes: ["../../outside.txt"], manifest: {} })).rejects.toMatchObject({ code: "invalid_path" });
    await expect(applyRemoteFolderSync(copy, { archive: null, deletes: [], manifest: { "/etc/x": `file:${sha("x")}` } })).rejects.toMatchObject({ code: "invalid_path" });
    const sneaky = archive(copy.incoming, { "app.txt": "v2", "extra.sh": "x" });
    await expect(applyRemoteFolderSync(copy, { archive: sneaky, deletes: [], manifest: { "app.txt": `file:${sha("v2")}` } }))
      .rejects.toMatchObject({ code: "invalid_archive" });
    expect(fs.readFileSync(outside, "utf8")).toBe("keep");
    expect(fs.readFileSync(path.join(copy.path, "app.txt"), "utf8")).toBe("v1");
    expect(fs.existsSync(path.join(copy.path, "extra.sh"))).toBe(false);
    await expect(applyRemoteFolderSync(copy, { archive: "../../x.tar.gz", deletes: [], manifest: {} })).rejects.toMatchObject({ code: "invalid_archive" });
  });
});
