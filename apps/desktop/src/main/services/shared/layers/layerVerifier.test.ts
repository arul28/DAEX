import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  LAYER_BAKED_FLOOR,
  LAYER_SIGNING_KEYS,
  resolveLayerSigningConfig,
} from "./layerSigningKeys";
import { resolveLayerRuntime } from "./layerRuntimeConfig";
import {
  openVerifiedReader,
  parseAndVerifyLayerManifest,
  resolveConfiguredPublicKeys,
  verifyLayerDirectory,
} from "./layerVerifier";
import {
  LAYER_MANIFEST_FILENAME,
  LAYER_SIGNATURE_FILENAME,
  type LayerManifest,
  type LayerPublicKeySet,
  type LayerRuntimeEnv,
} from "./types";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const publicDerBase64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return { publicKey, privateKey, publicPem, publicDerBase64 };
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function buildSignedManifest(
  overrides: Partial<LayerManifest>,
  privateKey: crypto.KeyObject,
  rawTransform?: (json: string) => string,
): { manifest: LayerManifest; manifestBytes: Buffer; signatureBytes: Buffer } {
  const defaultBody = Buffer.from("module.exports = { ok: true };\n", "utf8");
  const manifest: LayerManifest = {
    schema: 1,
    component: "desktop",
    id: "10-abcdef123456",
    version: "1.3.0",
    seq: 10,
    keyId: "active",
    entry: "main.cjs",
    shellCompat: {
      minShellVersion: "1.2.0",
      shellNativeHash: "native-hash-v1",
      abiHash: "abi-hash-v1",
    },
    files: [
      { path: "main.cjs", sha256: sha256Hex(defaultBody), size: defaultBody.length },
    ],
    ...overrides,
  };
  const jsonText = rawTransform ? rawTransform(JSON.stringify(manifest)) : JSON.stringify(manifest, null, 2);
  const manifestBytes = Buffer.from(jsonText, "utf8");
  const signatureBytes = crypto.sign(null, manifestBytes, privateKey);
  return { manifest, manifestBytes, signatureBytes };
}

const DEFAULT_RUNTIME: LayerRuntimeEnv = {
  shellVersion: "1.2.144",
  shellNativeHash: "native-hash-v1",
  abiHash: "abi-hash-v1",
  bakedFloor: 5,
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("layerVerifier", () => {
  it("verifies a valid Ed25519 signature over raw manifest bytes (preserving non-canonical whitespace)", () => {
    const kp = generateKeyPair();
    const { manifestBytes, signatureBytes } = buildSignedManifest(
      {},
      kp.privateKey,
      (json) => `  ${json}\n\n`,
    );
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    const result = parseAndVerifyLayerManifest({
      manifestBytes,
      signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.id).toBe("10-abcdef123456");
      expect(result.keyId).toBe("active");
      expect(result.effectiveFloor).toBe(5);
    }
  });

  it("rejects even a single tampered whitespace byte in raw manifestBytes", () => {
    const kp = generateKeyPair();
    const { manifestBytes, signatureBytes } = buildSignedManifest({}, kp.privateKey);
    // Append a trailing space — semantically identical JSON, different raw bytes!
    const tamperedBytes = Buffer.concat([manifestBytes, Buffer.from(" ", "utf8")]);

    const result = parseAndVerifyLayerManifest({
      manifestBytes: tamperedBytes,
      signatureBytes,
      keySet: { active: kp.publicPem },
      runtimeEnv: DEFAULT_RUNTIME,
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid_signature" });
  });

  it("supports dual-key rotation (active + next) and rejects unknown keyIds", () => {
    const activeKp = generateKeyPair();
    const nextKp = generateKeyPair();
    const keySet: LayerPublicKeySet = {
      active: activeKp.publicPem,
      activeKeyId: "k2026a",
      next: nextKp.publicDerBase64,
      nextKeyId: "k2026b",
    };

    const signedWithNext = buildSignedManifest({ keyId: "k2026b" }, nextKp.privateKey);
    expect(parseAndVerifyLayerManifest({
      manifestBytes: signedWithNext.manifestBytes,
      signatureBytes: signedWithNext.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
    }).ok).toBe(true);

    const signedWithUnknown = buildSignedManifest({ keyId: "k-unknown" }, nextKp.privateKey);
    expect(parseAndVerifyLayerManifest({
      manifestBytes: signedWithUnknown.manifestBytes,
      signatureBytes: signedWithUnknown.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
    })).toMatchObject({ ok: false, reason: "unknown_key_id" });
  });

  it("resolves both baked production Ed25519 SPKI public keys and ignores test env overrides when packaged", () => {
    const keys = resolveConfiguredPublicKeys(LAYER_SIGNING_KEYS);
    expect(keys.size).toBe(2);

    const activeKey = keys.get("active-2026-12");
    const nextKey = keys.get("next-2026-12");
    expect(activeKey).toBeInstanceOf(crypto.KeyObject);
    expect(nextKey).toBeInstanceOf(crypto.KeyObject);
    expect(activeKey?.type).toBe("public");
    expect(activeKey?.asymmetricKeyType).toBe("ed25519");
    expect(nextKey?.type).toBe("public");
    expect(nextKey?.asymmetricKeyType).toBe("ed25519");
    expect(activeKey?.export({ type: "spki", format: "der" }).equals(
      nextKey!.export({ type: "spki", format: "der" }),
    )).toBe(false);

    const testKp = generateKeyPair();
    for (const bakedKeyId of ["active-2026-12", "next-2026-12"] as const) {
      const forged = buildSignedManifest({ keyId: bakedKeyId }, testKp.privateKey);
      expect(parseAndVerifyLayerManifest({
        manifestBytes: forged.manifestBytes,
        signatureBytes: forged.signatureBytes,
        keySet: LAYER_SIGNING_KEYS,
        runtimeEnv: DEFAULT_RUNTIME,
      })).toMatchObject({ ok: false, reason: "invalid_signature" });
    }

    const packagedConfig = resolveLayerSigningConfig({
      isPackaged: true,
      env: {
        ADE_LAYER_TEST_PUBLIC_KEY: testKp.publicPem,
        ADE_LAYER_TEST_KEY_ID: "rogue-test-key",
        ADE_LAYER_TEST_FLOOR: "99",
      },
    });
    expect(packagedConfig.keySet).toBe(LAYER_SIGNING_KEYS);
    expect(packagedConfig.bakedFloor).toBe(LAYER_BAKED_FLOOR);
    expect(LAYER_BAKED_FLOOR).toBe(0);
  });

  it("fails closed whenever no valid public keys are configured", () => {
    const kp = generateKeyPair();
    const { manifestBytes, signatureBytes } = buildSignedManifest({}, kp.privateKey);

    for (const emptyKeySet of [
      null,
      undefined,
      {},
      { active: null, next: null },
      { active: "not-a-valid-key", next: "" },
    ] as Array<LayerPublicKeySet | null | undefined>) {
      const result = parseAndVerifyLayerManifest({
        manifestBytes,
        signatureBytes,
        keySet: emptyKeySet,
        runtimeEnv: DEFAULT_RUNTIME,
      });
      expect(result).toMatchObject({ ok: false, reason: "no_keys_configured" });
    }
  });

  it("refuses every layer unless a valid built-in shell-compat.json for this shell exists, then requires pinned hashes", () => {
    const kp = generateKeyPair();
    const dir = makeTempDir("daex-shell-compat-");
    const compatPath = path.join(dir, "shell-compat.json");
    const env = { ADE_LAYER_TEST_PUBLIC_KEY: kp.publicPem } as NodeJS.ProcessEnv;
    const resolve = () => resolveLayerRuntime({ isPackaged: false, env, shellVersion: "1.2.100", resourcesDir: null, candidatePaths: [compatPath] });
    const compat = {
      schema: 1,
      shellVersion: "1.2.100",
      shellNativeHash: "native-hash-v1",
      abiHash: "abi-hash-v1",
      schemaFingerprint: "schema-fingerprint-v1",
      dbCompat: 1,
      syncProtocol: { version: 3, minSupported: 2 },
    };
    const pinned = buildSignedManifest({}, kp.privateKey);

    // Missing, stale (another shell's stamp) and malformed files all fail closed.
    const refusals: Array<[string, string | null]> = [
      ["missing", null],
      ["stale", JSON.stringify({ ...compat, shellVersion: "1.2.99" })],
      ["malformed", JSON.stringify({ ...compat, abiHash: undefined })],
    ];
    for (const [label, contents] of refusals) {
      fs.rmSync(compatPath, { force: true });
      if (contents) fs.writeFileSync(compatPath, contents);
      const runtime = resolveLayerRuntime({ isPackaged: false, env, shellVersion: "1.2.100", resourcesDir: null, candidatePaths: [compatPath, path.join(dir, label)] });
      expect(runtime.keySet, label).toBeNull();
      expect(parseAndVerifyLayerManifest({ ...pinned, keySet: runtime.keySet, runtimeEnv: runtime.runtimeEnv }), label)
        .toMatchObject({ ok: false, reason: "no_keys_configured" });
    }

    fs.writeFileSync(compatPath, JSON.stringify(compat));
    const runtime = resolve();
    expect(runtime.keySet).not.toBeNull();
    expect(runtime.runtimeEnv).toMatchObject({ shellNativeHash: "native-hash-v1", abiHash: "abi-hash-v1", requireShellCompatHashes: true });
    expect(parseAndVerifyLayerManifest({ ...pinned, keySet: runtime.keySet, runtimeEnv: runtime.runtimeEnv }).ok).toBe(true);
    // A layer that does not pin the shell's native/ABI hashes is refused.
    const unpinned = buildSignedManifest({ shellCompat: { minShellVersion: "1.2.0" } }, kp.privateKey);
    expect(parseAndVerifyLayerManifest({ ...unpinned, keySet: runtime.keySet, runtimeEnv: runtime.runtimeEnv }))
      .toMatchObject({ ok: false, reason: "shell_native_hash_mismatch" });
  });

  it("enforces monotonic anti-downgrade floor = max(bakedFloor, storedFloor, newestAcceptedMinSeq)", () => {
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    const seq8 = buildSignedManifest({ seq: 8 }, kp.privateKey);
    // bakedFloor=10 blocks seq=8
    expect(parseAndVerifyLayerManifest({
      manifestBytes: seq8.manifestBytes,
      signatureBytes: seq8.signatureBytes,
      keySet,
      runtimeEnv: { ...DEFAULT_RUNTIME, bakedFloor: 10 },
    })).toMatchObject({ ok: false, reason: "seq_below_floor" });

    // storedFloor=9 blocks seq=8
    expect(parseAndVerifyLayerManifest({
      manifestBytes: seq8.manifestBytes,
      signatureBytes: seq8.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
      storedFloor: 9,
    })).toMatchObject({ ok: false, reason: "seq_below_floor" });

    // newestAcceptedMinSeq=9 blocks seq=8
    expect(parseAndVerifyLayerManifest({
      manifestBytes: seq8.manifestBytes,
      signatureBytes: seq8.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
      newestAcceptedMinSeq: 9,
    })).toMatchObject({ ok: false, reason: "seq_below_floor" });

    // seq=8 passes when effectiveFloor=8
    expect(parseAndVerifyLayerManifest({
      manifestBytes: seq8.manifestBytes,
      signatureBytes: seq8.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
      storedFloor: 8,
    }).ok).toBe(true);
  });

  it("enforces shellCompat (minShellVersion, layer.version > shellVersion, shellNativeHash, abiHash)", () => {
    const kp = generateKeyPair();
    const keySet: LayerPublicKeySet = { active: kp.publicPem };

    // Shell too old
    const needsNewerShell = buildSignedManifest({
      shellCompat: { minShellVersion: "2.0.0" },
      version: "2.0.1",
    }, kp.privateKey);
    expect(parseAndVerifyLayerManifest({
      manifestBytes: needsNewerShell.manifestBytes,
      signatureBytes: needsNewerShell.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
    })).toMatchObject({ ok: false, reason: "shell_too_old" });

    // Layer version equal to or older than built-in shell
    for (const badVersion of ["1.2.144", "1.2.100"]) {
      const olderOrEqual = buildSignedManifest({ version: badVersion }, kp.privateKey);
      expect(parseAndVerifyLayerManifest({
        manifestBytes: olderOrEqual.manifestBytes,
        signatureBytes: olderOrEqual.signatureBytes,
        keySet,
        runtimeEnv: DEFAULT_RUNTIME,
      })).toMatchObject({ ok: false, reason: "layer_not_newer_than_shell" });
    }

    // shellNativeHash mismatch
    const wrongNative = buildSignedManifest({
      shellCompat: { minShellVersion: "1.2.0", shellNativeHash: "different-native" },
    }, kp.privateKey);
    expect(parseAndVerifyLayerManifest({
      manifestBytes: wrongNative.manifestBytes,
      signatureBytes: wrongNative.signatureBytes,
      keySet,
      runtimeEnv: DEFAULT_RUNTIME,
    })).toMatchObject({ ok: false, reason: "shell_native_hash_mismatch" });

    // abiHash mismatch (and fail-closed when runtimeEnv omits abiHash)
    const wrongAbi = buildSignedManifest({
      shellCompat: { minShellVersion: "1.2.0", abiHash: "expected-abi" },
    }, kp.privateKey);
    expect(parseAndVerifyLayerManifest({
      manifestBytes: wrongAbi.manifestBytes,
      signatureBytes: wrongAbi.signatureBytes,
      keySet,
      runtimeEnv: { ...DEFAULT_RUNTIME, abiHash: null },
    })).toMatchObject({ ok: false, reason: "abi_hash_mismatch" });
  });

  it("detects per-file tamper, refuses undeclared files, path traversal, and symlinks", () => {
    const kp = generateKeyPair();
    const layerDir = makeTempDir("ade-layer-reader-");
    const mainBuf = Buffer.from("module.exports = 42;\n", "utf8");
    const helperBuf = Buffer.from("module.exports = 'helper';\n", "utf8");
    fs.mkdirSync(path.join(layerDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(layerDir, "main.cjs"), mainBuf);
    fs.writeFileSync(path.join(layerDir, "sub", "helper.cjs"), helperBuf);
    fs.writeFileSync(path.join(layerDir, "undeclared.cjs"), "evil");

    const { manifest, manifestBytes, signatureBytes } = buildSignedManifest({
      files: [
        { path: "main.cjs", sha256: sha256Hex(mainBuf), size: mainBuf.length },
        { path: "sub/helper.cjs", sha256: sha256Hex(helperBuf), size: helperBuf.length },
      ],
    }, kp.privateKey);
    fs.writeFileSync(path.join(layerDir, LAYER_MANIFEST_FILENAME), manifestBytes);
    fs.writeFileSync(path.join(layerDir, LAYER_SIGNATURE_FILENAME), signatureBytes);

    const rejectedExtra = verifyLayerDirectory({
      dir: layerDir,
      keySet: { active: kp.publicPem },
      runtimeEnv: DEFAULT_RUNTIME,
      verifyAllFiles: true,
      rejectUndeclaredFiles: true,
    });
    expect(rejectedExtra).toMatchObject({ ok: false, reason: "undeclared_file_present" });

    const verified = verifyLayerDirectory({
      dir: layerDir,
      keySet: { active: kp.publicPem },
      runtimeEnv: DEFAULT_RUNTIME,
      verifyAllFiles: true,
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;

    // Exact verified Buffer returned
    expect(verified.reader.readFile("main.cjs").equals(mainBuf)).toBe(true);
    expect(verified.reader.readFile("sub/helper.cjs").equals(helperBuf)).toBe(true);

    // Path traversal and undeclared files refused
    expect(() => verified.reader.readFile("../outside.cjs")).toThrow(/unsafe relative path/i);
    expect(() => verified.reader.readFile("/etc/passwd")).toThrow(/unsafe relative path/i);
    expect(() => verified.reader.readFile("sub\\helper.cjs")).toThrow(/unsafe relative path/i);
    expect(() => verified.reader.readFile("undeclared.cjs")).toThrow(/not declared/i);

    // Post-verification file tamper on disk immediately fails SHA-256 check on read
    fs.writeFileSync(path.join(layerDir, "main.cjs"), Buffer.from("module.exports = 99;\n", "utf8"));
    expect(() => verified.reader.readFile("main.cjs")).toThrow(/SHA-256/i);

    // Symlink inside layer directory is refused
    const outsideSecret = path.join(makeTempDir("ade-outside-"), "secret.cjs");
    fs.writeFileSync(outsideSecret, helperBuf);
    const reader = openVerifiedReader(layerDir, manifest);
    fs.unlinkSync(path.join(layerDir, "sub", "helper.cjs"));
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideSecret, path.join(layerDir, "sub", "helper.cjs"));
      symlinkCreated = true;
    } catch {
      // Windows without developer mode / symlink privileges
    }
    if (symlinkCreated) {
      expect(() => reader.readFile("sub/helper.cjs")).toThrow(/symlink/i);
    }
  });
});
