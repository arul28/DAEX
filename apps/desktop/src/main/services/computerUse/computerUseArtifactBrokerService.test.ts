import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AdeDb } from "../state/kvDb";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { symlinksSupported } from "../../../test/symlinks";
import type * as ChildProcess from "node:child_process";
import { createComputerUseArtifactBrokerService } from "./computerUseArtifactBrokerService";

// The agent-browser probe runs through child_process. Calls pass through to the
// real module unless a test answers them.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return { ...actual, execFile: vi.fn(actual.execFile), spawnSync: vi.fn(actual.spawnSync) };
});

function createLogger() {
  return {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
  } as any;
}

describe("computerUseArtifactBrokerService", () => {
  let projectRoot: string;
  let db: AdeDb;

  beforeEach(async () => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-computer-use-broker-"));
    db = await openFreshKvDb(path.join(projectRoot, ".ade.db"), createLogger());
    db.run(
      `
        insert into projects(
          id, root_path, display_name, default_base_ref, created_at, last_opened_at
        ) values (?, ?, ?, ?, ?, ?)
      `,
      [
        "project-1",
        projectRoot,
        "ADE",
        "main",
        "2026-03-12T14:00:00.000Z",
        "2026-03-12T14:00:00.000Z",
      ],
    );
  });

  afterEach(() => {
    db.close();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it("scopes listings to their owner, also when one id is asked for, including legacy lane-only rows", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    db.run(
      `insert into computer_use_artifacts(
         id, project_id, artifact_kind, backend_style, backend_name, source_tool_name,
         original_type, title, description, uri, storage_kind, mime_type, metadata_json,
         lane_id, created_at
       ) values ('lane-only', 'project-1', 'screenshot', 'manual', 'ade-cli', null, null,
         'Lane only', null, '.daex/artifacts/computer-use/lane-only.png', 'file', 'image/png',
         '{}', 'lane-1', '2026-03-12T14:00:00.000Z')`,
    );

    expect(broker.listArtifacts({ ownerKind: "lane", ownerId: "lane-1" }))
      .toEqual([expect.objectContaining({ id: "lane-only", laneId: "lane-1" })]);
    expect(broker.listArtifacts({ ownerKind: "lane", ownerId: "lane-2" })).toEqual([]);

    // A cited id from another chat or lane comes back as nothing: this is
    // what keeps `ade proof publish` and the PR text repair from uploading
    // proof the caller does not own.
    const linked = await broker.ingestAsync({
      backend: { name: "agent-browser" },
      owners: [{ kind: "chat_session", id: "chat-a" }],
      inputs: [{ kind: "browser_verification", title: "Chat A's check", text: "{}", mimeType: "application/json" }],
    });
    const chatOnly = linked.artifacts[0]!.id;
    expect(broker.listArtifacts({ ownerKind: "lane", ownerId: "lane-2", artifactId: "lane-only" })).toEqual([]);
    expect(broker.listArtifacts({ ownerKind: "lane", ownerId: "lane-1", artifactId: "lane-only" }).map((a) => a.id)).toEqual(["lane-only"]);
    expect(broker.listArtifacts({ ownerKind: "chat_session", ownerId: "chat-b", artifactId: chatOnly })).toEqual([]);
    expect(broker.listArtifacts({ ownerKind: "chat_session", ownerId: "chat-a", artifactId: chatOnly }).map((a) => a.id)).toEqual([chatOnly]);
    expect(broker.findProofForOwners({
      ids: ["lane-only", chatOnly],
      owners: [{ kind: "chat_session", id: "chat-b" }, { kind: "lane", id: "lane-2" }],
    })).toEqual([]);
    expect(broker.findProofForOwners({
      ids: ["lane-only", chatOnly, "missing"],
      owners: [{ kind: "chat_session", id: "chat-a" }, { kind: "lane", id: "lane-1" }],
    }).map((a) => a.id).sort()).toEqual([chatOnly, "lane-only"].sort());
  });

  it("reads image previews only from the project artifact directory", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const artifactDir = path.join(projectRoot, ".daex", "artifacts", "computer-use");
    fs.mkdirSync(artifactDir, { recursive: true });
    const artifactPath = path.join(artifactDir, "preview.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    fs.writeFileSync(artifactPath, bytes);

    await expect(broker.readArtifactPreview({
      uri: "ade-artifact://project/.daex/artifacts/computer-use/preview.png",
    })).resolves.toBe(`data:image/png;base64,${bytes.toString("base64")}`);

    const videoPath = path.join(artifactDir, "preview.mp4");
    const videoBytes = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    fs.writeFileSync(videoPath, videoBytes);
    await expect(broker.readArtifactPreview({
      uri: "ade-artifact://project/.daex/artifacts/computer-use/preview.mp4",
    })).resolves.toBe(`data:video/mp4;base64,${videoBytes.toString("base64")}`);

    const outsidePath = path.join(projectRoot, "outside.png");
    fs.writeFileSync(outsidePath, bytes);
    await expect(broker.readArtifactPreview({ uri: outsidePath })).resolves.toBeNull();
  });

  it("streams a large recording in bounded slices and only from its own artifact store", async () => {
    // The owner's 2026-09-23 report: a 41 MB recording on another machine had
    // no preview, because the only read was a data URL capped at 10 MB.
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const recordingDir = path.join(projectRoot, ".daex", "artifacts", "apple-recordings", "lane-1");
    fs.mkdirSync(recordingDir, { recursive: true });
    const bytes = Buffer.alloc(11 * 1024 * 1024 + 7);
    for (let index = 0; index < bytes.length; index += 4096) bytes[index] = index % 251;
    fs.writeFileSync(path.join(recordingDir, "rec.mov"), bytes);
    const uri = ".daex/artifacts/apple-recordings/lane-1/rec.mov";

    const first = await broker.readArtifactRange({ uri, offset: 0, length: 64 * 1024 * 1024 });
    expect(first.totalSize).toBe(bytes.length);
    // A caller cannot ask past the 2 MiB slice cap.
    expect(Buffer.from(first.data, "base64")).toEqual(bytes.subarray(0, 2 * 1024 * 1024));

    const tail = await broker.readArtifactRange({ uri: `ade-artifact://project/${uri}`, offset: bytes.length - 5, length: 100 });
    expect(Buffer.from(tail.data, "base64")).toEqual(bytes.subarray(bytes.length - 5));
    const past = await broker.readArtifactRange({ uri, offset: bytes.length + 10 });
    expect(past).toMatchObject({ totalSize: bytes.length, data: "" });

    const outside = path.join(projectRoot, "outside.mp4");
    fs.writeFileSync(outside, bytes.subarray(0, 16));
    await expect(broker.readArtifactRange({ uri: outside })).rejects.toThrow(/within \.daex\/artifacts/);
    await expect(broker.readArtifactRange({ uri: ".daex/artifacts/../outside.mp4" }))
      .rejects.toThrow(/within \.daex\/artifacts/);
    // Only preview media types stream, not anything else kept in the store.
    fs.writeFileSync(path.join(recordingDir, "notes.json"), "{}");
    await expect(broker.readArtifactRange({ uri: ".daex/artifacts/apple-recordings/lane-1/notes.json" }))
      .rejects.toThrow(/cannot be streamed/);
    await expect(broker.readArtifactRange({ uri: ".daex/artifacts/apple-recordings/lane-1/gone.mp4" }))
      .rejects.toThrow(/not found/);
  });

  // The streaming case above needs no link; this one does.
  it.skipIf(!symlinksSupported)("refuses a link in the artifact store that points out of it", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const recordingDir = path.join(projectRoot, ".daex", "artifacts", "apple-recordings", "lane-1");
    fs.mkdirSync(recordingDir, { recursive: true });
    const outside = path.join(projectRoot, "outside.mp4");
    fs.writeFileSync(outside, "outside");
    // The name sits inside the store; the file it opens does not.
    fs.symlinkSync(outside, path.join(recordingDir, "escape.mp4"));

    await expect(broker.readArtifactRange({ uri: ".daex/artifacts/apple-recordings/lane-1/escape.mp4" }))
      .rejects.toThrow(/within \.daex\/artifacts/);
  });

  it("rejects local file imports outside allowed artifact roots", () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });

    const blockedPath = path.join(process.cwd(), `.ade-broker-blocked-${Date.now()}.txt`);
    fs.writeFileSync(blockedPath, "secret", "utf8");
    const attempt = () =>
      broker.ingest({
        backend: {
          name: "agent-browser",
        },
        callerRoot: path.dirname(blockedPath),
        inputs: [
          {
            kind: "console_logs",
            title: "Blocked import",
            path: blockedPath,
          },
        ],
      });
    try {
      expect(attempt).toThrow(/outside allowed import roots/);
      // A caller that converts the file first (showMedia's MP4 copy) checks
      // the source the same way, and the secrets folder stays refused even
      // though it sits inside an allowed root.
      expect(() => broker.assertImportableSource(blockedPath)).toThrow(/outside allowed import roots/);
      const secretsDir = path.join(projectRoot, ".daex", "secrets");
      fs.mkdirSync(secretsDir, { recursive: true });
      const secretMovie = path.join(secretsDir, "key.mov");
      fs.writeFileSync(secretMovie, "secret");
      expect(() => broker.assertImportableSource(secretMovie)).toThrow(/not allowed as a proof source/);
      const projectMovie = path.join(projectRoot, "demo.mov");
      fs.writeFileSync(projectMovie, "movie");
      expect(() => broker.assertImportableSource(projectMovie)).not.toThrow();

      // The message has to name the legal roots: an agent that hands us
      // `/tmp/proof.png` on macOS cannot otherwise tell that the OS temp dir
      // is `$TMPDIR` under /var/folders and that /tmp is not a root.
      let message = "";
      try {
        attempt();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain("Allowed roots:");
      expect(message).toContain(projectRoot);
      expect(message).toContain(os.tmpdir());
      expect(message).toContain(path.join(os.homedir(), ".agent-browser"));
      // …and it has to name the roots THIS platform actually has. `/tmp` is a
      // root only off Windows and `$TMPDIR` is not the Windows spelling, so a
      // Windows agent told to copy its file there retries and fails again.
      if (process.platform === "win32") {
        expect(message).toContain("%TEMP%");
        expect(message).not.toContain("$TMPDIR");
        expect(message).not.toContain("/tmp");
      } else {
        expect(message).toContain("$TMPDIR");
        expect(message).toContain("/tmp");
        expect(message).not.toContain("%TEMP%");
      }
    } finally {
      fs.rmSync(blockedPath, { force: true });
    }
  });

  it("allows only the configured machine-local personal browser scratch root to be promoted", async () => {
    const personalObservationRoot = fs.mkdtempSync(path.join(process.cwd(), ".browser-personal-proof-"));
    try {
      const broker = createComputerUseArtifactBrokerService({
        db,
        projectId: "project-1",
        projectRoot,
        additionalAllowedImportRoots: [personalObservationRoot],
        logger: createLogger(),
      });
      const observationPath = path.join(personalObservationRoot, "personal", "tab-1", "obs.png");
      fs.mkdirSync(path.dirname(observationPath), { recursive: true });
      fs.writeFileSync(observationPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const ingested = await broker.ingestAsync({
        backend: { name: "ade-browser", style: "manual" },
        inputs: [{ kind: "screenshot", title: "Personal browser proof", path: observationPath }],
      });

      expect(ingested.artifacts[0]).toMatchObject({
        backendName: "ade-browser",
        kind: "screenshot",
        title: "Personal browser proof",
      });
    } finally {
      fs.rmSync(personalObservationRoot, { recursive: true, force: true });
    }
  });

  it("imports proof from a server-authorized attached lane root", async () => {
    const attachedLaneRoot = fs.mkdtempSync(path.join(process.cwd(), ".attached-lane-proof-"));
    try {
      const proofBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
      const broker = createComputerUseArtifactBrokerService({
        db,
        projectId: "project-1",
        projectRoot,
        logger: createLogger(),
      });
      fs.mkdirSync(path.join(attachedLaneRoot, "shots"), { recursive: true });
      fs.writeFileSync(
        path.join(attachedLaneRoot, "shots", "proof.png"),
        proofBytes,
      );
      db.run(
        `
          insert into lanes(
            id, project_id, name, base_ref, branch_ref, worktree_path, attached_root_path, status, created_at
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          "attached-lane",
          "project-1",
          "Attached lane",
          "main",
          "feature/attached",
          attachedLaneRoot,
          attachedLaneRoot,
          "active",
          "2026-03-12T14:00:00.000Z",
        ],
      );

      const ingested = await broker.ingestAsync({
        backend: { name: "ade-cli", style: "manual" },
        callerRoot: attachedLaneRoot,
        owners: [{ kind: "lane", id: "attached-lane" }],
        inputs: [{ kind: "screenshot", title: "Attached proof", path: "shots/proof.png" }],
      });

      expect(broker.listArtifacts({ artifactId: ingested.artifacts[0]!.id })[0]?.availability)
        .toBe("available");
      expect(fs.readFileSync(path.join(projectRoot, ingested.artifacts[0]!.uri))).toEqual(proofBytes);
    } finally {
      fs.rmSync(attachedLaneRoot, { recursive: true, force: true });
    }
  });

  it("removes every staged file when a later batch input fails validation", () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const firstCapture = path.join(projectRoot, "first.png");
    const secondCapture = path.join(projectRoot, "second.png");
    const rejectedCapture = path.join(projectRoot, "rejected.bin");
    fs.writeFileSync(firstCapture, "first", "utf8");
    fs.writeFileSync(secondCapture, "second", "utf8");
    fs.writeFileSync(rejectedCapture, "rejected", "utf8");

    expect(() =>
      broker.ingest({
        backend: { name: "ade-cli", style: "manual" },
        inputs: [
          { kind: "screenshot", title: "First proof", path: firstCapture },
          { kind: "screenshot", title: "Second proof", path: secondCapture },
          { kind: "screenshot", title: "Rejected proof", path: rejectedCapture },
        ],
      }),
    ).toThrow(/not importable as proof/);

    const stagedDir = path.join(projectRoot, ".daex", "artifacts", "computer-use");
    expect(fs.existsSync(stagedDir) ? fs.readdirSync(stagedDir) : []).toEqual([]);
    expect(broker.listArtifacts({ limit: 50 })).toHaveLength(0);
  });

  it("a batch whose second row fails to insert files nothing", () => {
    const events: string[] = [];
    let artifactInserts = 0;
    const failingDb: AdeDb = {
      ...db,
      run: (sql, params) => {
        if (/insert into computer_use_artifacts\(/.test(sql) && ++artifactInserts === 2) {
          throw new Error("disk full");
        }
        db.run(sql, params);
      },
    };
    const broker = createComputerUseArtifactBrokerService({
      db: failingDb,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
      onEvent: (payload) => events.push(payload.type),
    });
    const firstCapture = path.join(projectRoot, "first.png");
    const secondCapture = path.join(projectRoot, "second.png");
    fs.writeFileSync(firstCapture, "first", "utf8");
    fs.writeFileSync(secondCapture, "second", "utf8");

    expect(() =>
      broker.ingest({
        backend: { name: "ade-cli", style: "manual" },
        owners: [{ kind: "lane", id: "lane-1" }],
        inputs: [
          { kind: "screenshot", title: "First proof", path: firstCapture },
          { kind: "screenshot", title: "Second proof", path: secondCapture },
        ],
      }),
    ).toThrow(/disk full/);

    // Row 1 was rolled back with row 2, so a retry files each once.
    expect(broker.listArtifacts({ limit: 50 })).toHaveLength(0);
    expect(db.all("select id from computer_use_artifact_links")).toHaveLength(0);
    expect(events).toEqual([]);
    const stagedDir = path.join(projectRoot, ".daex", "artifacts", "computer-use");
    expect(fs.existsSync(stagedDir) ? fs.readdirSync(stagedDir) : []).toEqual([]);

    // The same connection still takes writes afterwards.
    artifactInserts = 10;
    const retried = broker.ingest({
      backend: { name: "ade-cli", style: "manual" },
      owners: [{ kind: "lane", id: "lane-1" }],
      inputs: [
        { kind: "screenshot", title: "First proof", path: firstCapture },
        { kind: "screenshot", title: "Second proof", path: secondCapture },
      ],
    });
    expect(retried.artifacts).toHaveLength(2);
    expect(broker.listArtifacts({ limit: 50 })).toHaveLength(2);
  });

  it("deletes an artifact's rows and its stored file, and stays idempotent", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });

    const ingested = await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      owners: [{ kind: "chat_session", id: "chat-1" }],
      inputs: [{ kind: "console_logs", title: "Notes", text: "hello" }],
    });
    const artifactId = ingested.artifacts[0]!.id;
    const filePath = path.join(projectRoot, ingested.artifacts[0]!.uri);
    expect(fs.existsSync(filePath)).toBe(true);

    const result = broker.deleteArtifacts({ artifactId });
    expect(result.deleted[0]).toMatchObject({ artifactId, fileRemoved: true });
    expect(fs.existsSync(filePath)).toBe(false);
    expect(broker.listArtifacts({ artifactId })).toHaveLength(0);
    expect(
      db.all(`select id from computer_use_artifact_links where artifact_id = ?`, [artifactId]),
    ).toHaveLength(0);

    // Deleting again is not an error — the file may already be gone.
    const repeat = broker.deleteArtifacts({ artifactId });
    expect(repeat.missing).toEqual([artifactId]);
    expect(repeat.failed).toEqual([]);
  });

  it("refuses to remove a broken artifact whose file is back", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const { artifacts } = await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      owners: [{ kind: "chat_session", id: "chat-1" }],
      inputs: [{ kind: "console_logs", title: "Notes", text: "hello" }],
    });
    const artifactId = artifacts[0]!.id;
    const filePath = path.join(projectRoot, artifacts[0]!.uri);

    const refused = broker.deleteArtifacts({ artifactId, onlyIfBroken: true });
    expect(refused).toMatchObject({ deleted: [], failed: [{ artifactId }] });
    expect(fs.existsSync(filePath)).toBe(true);
    expect(broker.listArtifacts({ artifactId })).toHaveLength(1);

    fs.rmSync(filePath);
    expect(broker.deleteArtifacts({ artifactId, onlyIfBroken: true }).deleted).toMatchObject([{ artifactId }]);
  });

  it("keeps a recovered file when the delete names its old address", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const { artifacts } = await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      owners: [{ kind: "chat_session", id: "chat-1" }],
      inputs: [{ kind: "console_logs", title: "Notes", text: "hello" }],
    });
    const { id: artifactId, uri: seenUri } = artifacts[0]!;
    // What a recovery leaves: the same id, and the file at another address.
    const newUri = `${path.posix.dirname(seenUri)}/recovered.txt`;
    fs.renameSync(path.join(projectRoot, seenUri), path.join(projectRoot, newUri));
    db.run("update computer_use_artifacts set uri = ? where id = ?", [newUri, artifactId]);

    const refused = broker.deleteArtifacts({ artifactId, expectedUris: { [artifactId]: seenUri } });
    expect(refused).toMatchObject({ deleted: [], failed: [{ artifactId }] });
    expect(fs.existsSync(path.join(projectRoot, newUri))).toBe(true);
    expect(broker.listArtifacts({ artifactId })).toHaveLength(1);

    expect(broker.deleteArtifacts({ artifactId, expectedUris: { [artifactId]: newUri } }).deleted).toMatchObject([{ artifactId }]);
  });

  it("keeps shared stored bytes until the final artifact record is deleted", async () => {
    const canonicalProjectRoot = fs.realpathSync(projectRoot);
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot: canonicalProjectRoot,
      logger: createLogger(),
    });
    const first = (await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      inputs: [{ kind: "console_logs", title: "Shared notes", text: "hello" }],
    })).artifacts[0]!;
    const filePath = path.join(canonicalProjectRoot, first.uri);
    // An ADE capture, so the duplicate refusal for attaches does not apply.
    const second = (await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      provenance: { source: "ade-capture" },
      inputs: [{ kind: "console_logs", title: "Shared notes again", path: filePath }],
    })).artifacts[0]!;

    expect(second.uri).toBe(first.uri);
    expect(broker.deleteArtifacts({ artifactId: first.id }).deleted[0]).toMatchObject({
      artifactId: first.id,
      fileRemoved: false,
      freedBytes: 0,
    });
    expect(fs.existsSync(filePath)).toBe(true);
    expect(broker.listArtifacts({ artifactId: second.id })[0]?.availability).toBe("available");

    expect(broker.deleteArtifacts({ artifactId: second.id }).deleted[0]).toMatchObject({
      artifactId: second.id,
      fileRemoved: true,
    });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  /**
   * The reference set is read ONCE per call now, not re-scanned per id, so the
   * one thing that has to keep holding is that a batch which removes the last
   * reference still unlinks the bytes — the earlier deletes in the same call
   * have to be struck off the set as they happen.
   */

  it("keeps shared stored bytes when surviving records use an equivalent URI spelling", async () => {
    const canonicalProjectRoot = fs.realpathSync(projectRoot);
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot: canonicalProjectRoot,
      logger: createLogger(),
    });
    const first = (await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      inputs: [{ kind: "console_logs", title: "Shared aliases", text: "hello" }],
    })).artifacts[0]!;
    const filePath = path.join(canonicalProjectRoot, first.uri);
    // An ADE capture, so the duplicate refusal for attaches does not apply.
    const second = (await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      provenance: { source: "ade-capture" },
      inputs: [{ kind: "console_logs", title: "Shared aliases again", path: filePath }],
    })).artifacts[0]!;
    db.run(
      "update computer_use_artifacts set uri = ? where id = ?",
      [`ade-artifact://project/${first.uri}`, second.id],
    );

    expect(broker.deleteArtifacts({ artifactId: first.id }).deleted[0]).toMatchObject({
      artifactId: first.id,
      fileRemoved: false,
    });
    expect(fs.existsSync(filePath)).toBe(true);
    expect(broker.listArtifacts({ artifactId: second.id })[0]?.availability).toBe("available");
  });

  it("retains the file and database rows when stored-byte deletion fails", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const ingested = await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      owners: [{ kind: "chat_session", id: "chat-1" }],
      inputs: [{ kind: "console_logs", title: "Retryable notes", text: "hello" }],
    });
    const artifactId = ingested.artifacts[0]!.id;
    const filePath = path.join(projectRoot, ingested.artifacts[0]!.uri);
    const canonicalFilePath = fs.realpathSync(filePath);
    const originalRmSync = fs.rmSync;
    const rmSpy = vi.spyOn(fs, "rmSync").mockImplementation(((candidate, options) => {
      if (fs.realpathSync(String(candidate)) === canonicalFilePath) {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      }
      return originalRmSync(candidate, options);
    }) as typeof fs.rmSync);

    try {
      const result = broker.deleteArtifacts({ artifactId });
      expect(result.deleted).toEqual([]);
      expect(result.failed).toEqual([
        { artifactId, reason: "permission denied" },
      ]);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(broker.listArtifacts({ artifactId })).toHaveLength(1);
      expect(
        db.all(`select id from computer_use_artifact_links where artifact_id = ?`, [artifactId]),
      ).toHaveLength(1);
    } finally {
      rmSpy.mockRestore();
    }
  });

  it("prunes broken records and reports where a recoverable one still lives", () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    // A record shaped like the ones the old silent fallback wrote: a raw
    // relative path that never made it into `.daex/artifacts`.
    const laneRoot = path.join(projectRoot, ".daex", "worktrees", "lane-a");
    fs.mkdirSync(laneRoot, { recursive: true });
    fs.writeFileSync(path.join(laneRoot, "survivor.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    db.run(
      `insert into computer_use_artifacts(
         id, project_id, artifact_kind, backend_style, backend_name, source_tool_name,
         original_type, title, description, uri, storage_kind, mime_type, metadata_json,
         lane_id, created_at
       ) values (?, ?, 'screenshot', 'manual', 'ade-cli', null, null, ?, null, ?, 'file', null, ?, null, ?)`,
      [
        "dead-1",
        "project-1",
        "Orphan",
        "survivor.png",
        JSON.stringify({ sourcePath: "survivor.png" }),
        "2026-03-12T14:00:00.000Z",
      ],
    );

    const broken = broker.listBrokenArtifacts();
    expect(broken).toHaveLength(1);
    expect(broken[0]).toMatchObject({ artifactId: "dead-1", reason: "outside_artifact_store" });
    // Compared by suffix: the resolver realpaths, and on macOS the temp dir
    // resolves through the /private symlink.
    expect(broken[0]?.recoverablePath?.endsWith(path.normalize("/.daex/worktrees/lane-a/survivor.png"))).toBe(true);

    // Recovery re-imports the surviving bytes rather than dropping the record.
    const recovered = broker.recoverArtifact({ artifactId: "dead-1" });
    expect(recovered.availability).toBe("available");
    expect(broker.listBrokenArtifacts()).toHaveLength(0);
  });

  it("rejects ambiguous legacy recovery when multiple lanes contain the same relative path", () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const firstLaneRoot = path.join(projectRoot, ".daex", "worktrees", "lane-a");
    const secondLaneRoot = path.join(projectRoot, ".daex", "worktrees", "lane-b");
    for (const [root, contents] of [[firstLaneRoot, "first"], [secondLaneRoot, "second"]] as const) {
      fs.mkdirSync(path.join(root, "screenshots"), { recursive: true });
      fs.writeFileSync(path.join(root, "screenshots", "result.png"), contents, "utf8");
    }
    db.run(
      `insert into computer_use_artifacts(
         id, project_id, artifact_kind, backend_style, backend_name, source_tool_name,
         original_type, title, description, uri, storage_kind, mime_type, metadata_json,
         lane_id, created_at
       ) values (?, ?, 'screenshot', 'manual', 'ade-cli', null, null, ?, null, ?, 'file', null, ?, null, ?)`,
      [
        "ambiguous-legacy",
        "project-1",
        "Ambiguous legacy proof",
        "screenshots/result.png",
        JSON.stringify({ sourcePath: "screenshots/result.png" }),
        "2026-03-12T14:00:00.000Z",
      ],
    );

    expect(broker.listBrokenArtifacts()[0]).toMatchObject({
      artifactId: "ambiguous-legacy",
      recoverablePath: null,
    });
    expect(() => broker.recoverArtifact({ artifactId: "ambiguous-legacy" }))
      .toThrow(/matches multiple surviving roots and cannot be recovered safely/);
    expect(broker.listArtifacts({ artifactId: "ambiguous-legacy" })[0]?.uri)
      .toBe("screenshots/result.png");
  });

  it("does not recover from a caller-supplied absolutePath in another lane", async () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const owningLaneRoot = path.join(projectRoot, ".daex", "worktrees", "lane-a");
    const otherLaneRoot = path.join(projectRoot, ".daex", "worktrees", "lane-b");
    const originalPath = path.join(owningLaneRoot, "shots", "proof.png");
    const substitutePath = path.join(otherLaneRoot, "shots", "substitute.png");
    fs.mkdirSync(path.dirname(originalPath), { recursive: true });
    fs.mkdirSync(path.dirname(substitutePath), { recursive: true });
    fs.writeFileSync(originalPath, "original", "utf8");
    fs.writeFileSync(substitutePath, "substitute", "utf8");
    db.run(
      `
        insert into lanes(
          id, project_id, name, base_ref, branch_ref, worktree_path, status, created_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        "lane-a",
        "project-1",
        "Lane A",
        "main",
        "feature/lane-a",
        owningLaneRoot,
        "active",
        "2026-03-12T14:00:00.000Z",
      ],
    );

    const ingested = (await broker.ingestAsync({
      backend: { name: "ade-cli", style: "manual" },
      callerRoot: owningLaneRoot,
      owners: [{ kind: "lane", id: "lane-a" }],
      inputs: [{
        kind: "screenshot",
        title: "Lane-scoped proof",
        path: "shots/proof.png",
        metadata: { absolutePath: substitutePath },
      }],
    })).artifacts[0]!;
    fs.rmSync(path.join(projectRoot, ingested.uri), { force: true });
    fs.rmSync(originalPath, { force: true });

    expect(broker.listBrokenArtifacts()[0]).toMatchObject({
      artifactId: ingested.id,
      recoverablePath: null,
    });
    expect(() => broker.recoverArtifact({ artifactId: ingested.id }))
      .toThrow(/original file.*no longer exists/i);
  });

  it("refuses to promote files from the project secrets directory", () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const secretsDir = path.join(projectRoot, ".daex", "secrets");
    fs.mkdirSync(secretsDir, { recursive: true });
    const secretPath = path.join(secretsDir, "api-keys.v1.bin");
    fs.writeFileSync(secretPath, "token", "utf8");

    expect(() =>
      broker.ingest({
        backend: { name: "ade-cli", style: "manual" },
        inputs: [{ kind: "console_logs", title: "Keys", path: secretPath }],
      }),
    ).toThrow(/not allowed as a proof source/);
  });

  // The import roots include the project root and every lane worktree, because
  // agents capture next to the code they are changing. That puts credential
  // files in the same directories as legitimate screenshots, and the artifact
  // store syncs to paired phones — so the file-type gate, not the root list, is
  // what keeps them out.
  it.each([
    [".env.local", "GEMINI_API_KEY=live-key"],
    ["ade.db", "sqlite"],
    ["ade.db-wal", "wal"],
    ["id_rsa", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["server.pem", "-----BEGIN CERTIFICATE-----"],
  ])("refuses to import %s from an allowed root", (name, contents) => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });
    const sensitivePath = path.join(projectRoot, name);
    fs.writeFileSync(sensitivePath, contents, "utf8");

    expect(() =>
      broker.ingest({
        backend: { name: "ade-cli", style: "manual" },
        inputs: [{ kind: "screenshot", title: "Proof", path: sensitivePath }],
      }),
    ).toThrow(/not importable as proof/);
    expect(broker.listArtifacts({ limit: 50 })).toHaveLength(0);
  });

  it.skipIf(!symlinksSupported)("rejects symlinked artifact paths that escape the project artifact directory", () => {
    const broker = createComputerUseArtifactBrokerService({
      db,
      projectId: "project-1",
      projectRoot,
      logger: createLogger(),
    });

    const outsideDir = fs.mkdtempSync(path.join(process.cwd(), ".ade-computer-use-broker-outside-"));
    const outsideFile = path.join(outsideDir, "secret.txt");
    const artifactDir = path.join(projectRoot, ".daex", "artifacts");
    const symlinkPath = path.join(artifactDir, "linked-secret.txt");

    try {
      fs.mkdirSync(artifactDir, { recursive: true });
      fs.writeFileSync(outsideFile, "secret", "utf8");
      fs.symlinkSync(outsideFile, symlinkPath);

      expect(() =>
        broker.ingest({
          backend: {
            name: "agent-browser",
          },
          inputs: [
            {
              kind: "console_logs",
              title: "Linked artifact",
              path: symlinkPath,
            },
          ],
        }),
      ).toThrow(/outside allowed import roots/);
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

});
