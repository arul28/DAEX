import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyRemoteFolderSync, findRemoteFolderCopy, findRemoteFolderCopyForLane, markRemoteFolderInstalled, openRemoteFolderCopy } from "./remoteWorkFolders";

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

    // A sync planned before another one landed changes nothing: the caller plans it again.
    const revision = findRemoteFolderCopy("device-a", folderId, adeHome)!.revision;
    const late = archive(copy.incoming, { "app.txt": "late" });
    await expect(applyRemoteFolderSync(copy, { archive: late, deletes: [], manifest: { "app.txt": `file:${sha("late")}` }, base: revision - 1 }))
      .resolves.toMatchObject({ stale: true });
    expect(fs.readFileSync(path.join(copy.path, "app.txt"), "utf8")).toBe("v1");
    expect(fs.existsSync(path.join(copy.incoming, late))).toBe(false);

    // A rename that changes only case keeps the file on a disk that ignores case.
    const renamed = archive(copy.incoming, { "App.txt": "v1" });
    await applyRemoteFolderSync(copy, { archive: renamed, deletes: ["app.txt"], manifest: { "App.txt": `file:${sha("v1")}` }, base: revision });
    expect(fs.readdirSync(copy.path).filter((name) => name.toLowerCase() === "app.txt")).toEqual(["App.txt"]);

    // A folder replaced by a file of its name: the folder its last file left empty goes first.
    const kept = { "App.txt": `file:${sha("v1")}` };
    await applyRemoteFolderSync(copy, { archive: archive(copy.incoming, { "src/x.txt": "x" }), deletes: [], manifest: { ...kept, "src/x.txt": `file:${sha("x")}` } });
    const srcFile = { ...kept, src: `file:${sha("now a file")}` };
    await applyRemoteFolderSync(copy, { archive: archive(copy.incoming, { src: "now a file" }), deletes: ["src/x.txt"], manifest: srcFile });
    expect(fs.readFileSync(path.join(copy.path, "src"), "utf8")).toBe("now a file");

    // An apply that fails partway (a folder holding a file made on this Mac blocks the file taking its
    // name) keeps no saved hash for what it deleted or wrote, so the next sync sends those again.
    await applyRemoteFolderSync(copy, { archive: archive(copy.incoming, { "lib/b.txt": "b" }), deletes: [], manifest: { ...srcFile, "lib/b.txt": `file:${sha("b")}` } });
    fs.writeFileSync(path.join(copy.path, "lib", "built.bin"), "made here");
    await expect(applyRemoteFolderSync(copy, { archive: archive(copy.incoming, { lib: "file" }), deletes: ["lib/b.txt"], manifest: { ...srcFile, lib: `file:${sha("file")}` } }))
      .rejects.toMatchObject({ code: "unpack_failed" });
    const saved = findRemoteFolderCopy("device-a", folderId, adeHome)!.manifest;
    expect(saved).not.toHaveProperty("lib/b.txt");
    expect(saved).not.toHaveProperty("lib");
    expect(saved).toEqual(srcFile);

    // Two installs at once: the first one's success never records its packages after a later one
    // started (that one may fail partway over them); the later one's success does.
    const earlier = await markRemoteFolderInstalled(copy, null);
    const second = await markRemoteFolderInstalled(copy, null);
    expect(second.epoch).toBeGreaterThan(earlier.epoch);
    await expect(markRemoteFolderInstalled(copy, sha("deps-a"), earlier.epoch)).resolves.toMatchObject({ recorded: false });
    expect(findRemoteFolderCopy("device-a", folderId, adeHome)?.installedDeps).toBeNull();
    await expect(markRemoteFolderInstalled(copy, sha("deps-b"), second.epoch)).resolves.toMatchObject({ recorded: true });
    expect(findRemoteFolderCopy("device-a", folderId, adeHome)?.installedDeps).toBe(sha("deps-b"));
  });
});
