import crypto from "node:crypto";

import type { LayerFetch, LayerUpdateKind } from "./layerApplier";
import type { BuiltinShellCompat } from "./shellCompatFile";
import type { LayerComponent, LayerManifest, LayerPublicKeySet, LayerRuntimeEnv } from "./types";
import { buildUstarArchive, sha256Hex, zstdCompress } from "./zstdPatch";

/**
 * Builds a real signed fast-layer release (Ed25519 `layer-release.json`, signed
 * per-component `layer.json`, `.tar.zst` archives, dictionary delta patches and
 * a media archive) served by an in-memory fetch, for applier contract tests.
 */

export const FIXTURE_SHELL_VERSION = "1.2.144";
export const FIXTURE_CDN = "https://cdn.daex.test";

export type LayerSigner = {
  keyId: string;
  keySet: LayerPublicKeySet;
  sign: (bytes: Buffer) => Buffer;
};

export function createLayerSigner(keyId = "active-test"): LayerSigner {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    keyId,
    keySet: { active: publicKey.export({ type: "spki", format: "pem" }).toString(), activeKeyId: keyId },
    sign: (bytes) => crypto.sign(null, bytes, privateKey),
  };
}

export function fixtureBuiltinCompat(overrides: Partial<BuiltinShellCompat> = {}): BuiltinShellCompat {
  return {
    schema: 1,
    shellVersion: FIXTURE_SHELL_VERSION,
    shellNativeHash: "native-sha256-aaaaaaaaaaaaaaaa",
    abiHash: "abi-sha256-bbbbbbbbbbbbbbbb",
    schemaFingerprint: "schema-sha256-cccccccccccccccc",
    dbCompat: 1,
    syncProtocol: { version: 3, minSupported: 2 },
    electronVersion: "44.0.0",
    modulesAbi: "140",
    ...overrides,
  };
}

export function fixtureRuntimeEnv(builtin: BuiltinShellCompat): LayerRuntimeEnv {
  return {
    shellVersion: builtin.shellVersion,
    bakedFloor: 0,
    shellNativeHash: builtin.shellNativeHash,
    abiHash: builtin.abiHash,
    requireShellCompatHashes: true,
  };
}

/** Deterministic ~512 KB "bundle" shared by releases, so patches stay tiny. */
const SHARED_BUNDLE = crypto.createHash("sha512").update("daex-fixture").digest().toString("hex").repeat(4096);

type ComponentBuild = { layerId: string; tar: Buffer; manifest: LayerManifest };

function buildComponent(args: {
  signer: LayerSigner;
  component: LayerComponent;
  version: string;
  seq: number;
  builtin: BuiltinShellCompat;
  mediaFiles: Array<{ path: string; data: Buffer }>;
}): ComponentBuild {
  const entry = args.component === "desktop" ? "main.cjs" : "cli.cjs";
  const code = Buffer.from(`${SHARED_BUNDLE}\nmodule.exports = { component: "${args.component}", version: "${args.version}" };\n`, "utf8");
  const codeFiles = [{ path: entry, data: code }];
  if (args.component === "desktop") codeFiles.push({ path: "index.html", data: Buffer.from(`<html>${args.version}</html>`) });
  const layerId = `${args.seq}-${args.component}-${args.version.replace(/[^A-Za-z0-9]/g, "")}`;
  const manifest: LayerManifest = {
    schema: 1,
    component: args.component,
    id: layerId,
    version: args.version,
    seq: args.seq,
    keyId: args.signer.keyId,
    entry,
    shellCompat: {
      minShellVersion: args.builtin.shellVersion,
      shellNativeHash: args.builtin.shellNativeHash,
      abiHash: args.builtin.abiHash,
    },
    files: [...codeFiles, ...args.mediaFiles].map((file) => ({ path: file.path, sha256: sha256Hex(file.data), size: file.data.length })),
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), "utf8");
  const tar = buildUstarArchive([
    { path: "layer.json", data: manifestBytes },
    { path: "layer.json.sig", data: Buffer.from(args.signer.sign(manifestBytes).toString("base64")) },
    ...codeFiles,
  ]);
  return { layerId, tar, manifest };
}

export type LayerReleaseFixture = {
  offer: Record<string, unknown>;
  releaseBytes: Buffer;
  tars: Partial<Record<LayerComponent, Buffer>>;
  layerIds: Partial<Record<LayerComponent, string>>;
  /** URL → bytes served by `fetchImpl`. Mutate to corrupt or remove artifacts. */
  served: Map<string, Buffer>;
};

export function buildLayerReleaseFixture(args: {
  signer: LayerSigner;
  version: string;
  seq: number;
  kind?: LayerUpdateKind;
  builtin?: BuiltinShellCompat;
  /** Previous release tars: each gets a dictionary delta patch. */
  baseTars?: Partial<Record<LayerComponent, Buffer>>;
  /** Edits the release object before it is signed. */
  editRelease?: (release: Record<string, unknown>) => void;
}): LayerReleaseFixture {
  const kind = args.kind ?? "desktop_and_brain";
  const builtin = args.builtin ?? fixtureBuiltinCompat();
  const base = `${FIXTURE_CDN}/${args.version}`;
  const served = new Map<string, Buffer>();
  const mediaFiles = [{ path: "media/logo.bin", data: crypto.createHash("sha256").update("logo").digest() }];
  const components: Record<string, unknown> = {};
  const tars: Partial<Record<LayerComponent, Buffer>> = {};
  const layerIds: Partial<Record<LayerComponent, string>> = {};
  const wanted: LayerComponent[] = kind === "renderer_only" ? ["desktop"] : kind === "brain_only" ? ["brain"] : ["desktop", "brain"];
  for (const component of wanted) {
    const built = buildComponent({
      signer: args.signer,
      component,
      version: args.version,
      seq: args.seq,
      builtin,
      mediaFiles: component === "desktop" ? mediaFiles : [],
    });
    tars[component] = built.tar;
    layerIds[component] = built.layerId;
    const full = zstdCompress(built.tar, { level: 3 });
    served.set(`${base}/${component}.tar.zst`, full);
    const patches: Array<Record<string, unknown>> = [];
    const baseTar = args.baseTars?.[component];
    if (baseTar) {
      const patch = zstdCompress(built.tar, { dictionary: baseTar, level: 9 });
      served.set(`${base}/${component}.patch.zst`, patch);
      patches.push({ fromTarSha256: sha256Hex(baseTar), url: `${component}.patch.zst`, sha256: sha256Hex(patch), size: patch.length });
    }
    components[component] = {
      layerId: built.layerId,
      tarSha256: sha256Hex(built.tar),
      tarSize: built.tar.length,
      full: { url: `${component}.tar.zst`, sha256: sha256Hex(full), size: full.length },
      patches,
    };
  }
  let media: Record<string, unknown> | null = null;
  if (wanted.includes("desktop")) {
    const mediaTar = buildUstarArchive(mediaFiles);
    const mediaZst = zstdCompress(mediaTar, { level: 3 });
    const mediaUrl = `${FIXTURE_CDN}/media/layer-media-${sha256Hex(mediaTar).slice(0, 12)}.tar.zst`;
    served.set(mediaUrl, mediaZst);
    media = { url: mediaUrl, sha256: sha256Hex(mediaZst), size: mediaZst.length, tarSha256: sha256Hex(mediaTar), tarSize: mediaTar.length };
  }
  const release: Record<string, unknown> = {
    schema: 1,
    appId: "daex",
    platform: "darwin",
    platforms: ["darwin", "win32"],
    kind,
    version: args.version,
    seq: args.seq,
    keyId: args.signer.keyId,
    createdAt: "2026-12-10T00:00:00.000Z",
    shellCompat: {
      shellNativeHash: builtin.shellNativeHash,
      abiHash: builtin.abiHash,
      schemaFingerprint: builtin.schemaFingerprint,
      dbCompat: builtin.dbCompat,
      syncProtocol: builtin.syncProtocol,
    },
    components,
    media,
  };
  args.editRelease?.(release);
  const releaseBytes = Buffer.from(JSON.stringify(release), "utf8");
  served.set(`${base}/layer-release.json`, releaseBytes);
  served.set(`${base}/layer-release.json.sig`, Buffer.from(args.signer.sign(releaseBytes).toString("base64")));
  return {
    offer: {
      schema: 1,
      kind,
      version: args.version,
      seq: args.seq,
      releaseUrl: `${base}/layer-release.json`,
      signatureUrl: `${base}/layer-release.json.sig`,
      layerId: layerIds.desktop ?? layerIds.brain ?? null,
      downloadBytes: 2_800_000,
    },
    releaseBytes,
    tars,
    layerIds,
    served,
  };
}

/** In-memory artifact server: records every URL fetched, 404s the rest. */
export function createFixtureFetch(...fixtures: LayerReleaseFixture[]): { fetchImpl: LayerFetch; fetched: string[] } {
  const fetched: string[] = [];
  const fetchImpl: LayerFetch = async (url) => {
    fetched.push(url);
    for (const fixture of fixtures) {
      const bytes = fixture.served.get(url);
      if (bytes) return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-length": String(bytes.length) } });
    }
    return new Response("missing", { status: 404 });
  };
  return { fetchImpl, fetched };
}
