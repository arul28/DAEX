import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE,
  validateAttachmentSourcePath,
} from "./attachmentSourcePathGuard";

describe("validateAttachmentSourcePath", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows normal user files on Desktop, Downloads, project, and temp directories", () => {
    const home = makeTempDir("ade-att-home-");
    const projectRoot = path.join(home, "repo");
    const desktopFile = path.join(home, "Desktop", "screenshot.png");
    const projectFile = path.join(projectRoot, "README.md");
    fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.writeFileSync(desktopFile, "png-bytes");
    fs.writeFileSync(projectFile, "# hi");

    expect(validateAttachmentSourcePath(desktopFile, { homeDir: home, projectRoot })).toBe(
      fs.realpathSync.native(desktopFile),
    );
    expect(validateAttachmentSourcePath(projectFile, { homeDir: home, projectRoot })).toBe(
      fs.realpathSync.native(projectFile),
    );
  });

  it("blocks sensitive credential stores, DAEX/ADE secrets, symlinks into secrets, and UNC paths", () => {
    const home = makeTempDir("ade-att-home-");
    const projectRoot = path.join(home, "repo");
    const sshKey = path.join(home, ".ssh", "id_ed25519");
    const awsCreds = path.join(home, ".aws", "credentials");
    const daexSecret = path.join(home, ".daex", "secrets", "token.json");
    const projectSecret = path.join(projectRoot, ".daex", "secrets", "secret.json");
    for (const file of [sshKey, awsCreds, daexSecret, projectSecret]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "secret");
    }
    const symlinkToSecret = path.join(home, "Desktop", "harmless.txt");
    fs.mkdirSync(path.dirname(symlinkToSecret), { recursive: true });
    fs.symlinkSync(sshKey, symlinkToSecret);

    for (const blocked of [
      sshKey,
      awsCreds,
      daexSecret,
      projectSecret,
      symlinkToSecret,
      "\\\\attacker\\share\\file.txt",
      "//attacker/share/file.txt",
      "relative/file.txt",
      `${sshKey}\0.png`,
    ]) {
      expect(() => validateAttachmentSourcePath(blocked, { homeDir: home, projectRoot }))
        .toThrow(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE);
    }
    // Even without a locally bound projectRoot (e.g. remote-bound window), any
    // local repo's `.daex/secrets` or `.ade/secrets` directory is blocked.
    expect(() => validateAttachmentSourcePath(projectSecret, { homeDir: home, projectRoot: null }))
      .toThrow(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE);

    // Alpha home (`.daex-alpha`) and custom `ADE_HOME` secret stores are also blocked.
    const alphaSecret = path.join(home, ".daex-alpha", "secrets", "token.json");
    const customHome = path.join(home, "custom-ade-home");
    const customSecret = path.join(customHome, "secrets", "vault.key");
    for (const file of [alphaSecret, customSecret]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "secret");
    }
    expect(() => validateAttachmentSourcePath(alphaSecret, { homeDir: home }))
      .toThrow(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE);
    expect(() => validateAttachmentSourcePath(customSecret, { homeDir: home, env: { ADE_HOME: customHome } }))
      .toThrow(ATTACHMENT_SOURCE_PATH_DENIED_MESSAGE);
  });
});
