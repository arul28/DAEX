export type ExpoGoRelease = { sdkMajor: number; clientVersion: string; url: string };
export type ExpoGoManifest = { sdkMajor: number; latest: string; versions: Record<string, { sha256: string; size: number; publishedAt: string }> };
export function releaseOf(body: unknown, sdkMajor: number): ExpoGoRelease;
export function latestSdkMajors(body: unknown, count?: number): number[];
export function isAlreadyPublished(manifest: ExpoGoManifest | null, release: { sdkMajor: number; clientVersion: string }): boolean;
export function normalizeExpoGoArchive(input: { archive: string; workDir: string }): Promise<{ file: string; sha256: string; size: number; app: string }>;
export function objectKey(sdkMajor: number, clientVersion: string, sha256: string): string;
export function withVersion(manifest: ExpoGoManifest | null, release: { sdkMajor: number; clientVersion: string }, file: { sha256: string; size: number }, publishedAt: string): ExpoGoManifest;
