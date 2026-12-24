import { afterEach, describe, expect, it } from "vitest";
import { BRAND } from "../../../shared/brand";
import { isExpectedOutcomeText } from "../../../shared/sentry/expectedFailure";
import {
  assertStorageAnswering,
  isStorageNotAnsweringFailure,
  setUnansweringRoots,
  StorageNotAnsweringError,
  unansweringCause,
} from "./unansweringRoots";

const ROOT = process.platform === "win32" ? "D:\\Projects\\App" : "/Volumes/Dev/Projects/App";
const TARGET = process.platform === "win32" ? "D:\\Projects\\App\\.ade\\ade.db" : "/Volumes/Dev/Projects/App/.ade/ade.db";

afterEach(() => {
  setUnansweringRoots([], "drive");
});

describe("StorageNotAnsweringError and unansweringRoots", () => {
  it("reports computer overload instead of blaming drive permissions when cause is computer", () => {
    setUnansweringRoots([ROOT], "computer");
    const error = new StorageNotAnsweringError(TARGET, ROOT);

    expect(error.code).toBe("storage_read_failed");
    expect(error.message).toContain(`${BRAND.NAME} can't read ${ROOT} on this computer right now: it is not answering.`);
    expect(error.message).toContain("heavy load");
    expect(error.message).not.toContain("reconnect it");
    expect(error.message).not.toContain("may use this drive or folder");
    expect(isStorageNotAnsweringFailure(error)).toBe(true);
    expect(isStorageNotAnsweringFailure(error.message)).toBe(true);
    expect(isExpectedOutcomeText(error.message)).toBe(true);
  });

  it("keeps the platform drive hint when cause is drive", () => {
    setUnansweringRoots([ROOT], "drive");
    const error = new StorageNotAnsweringError(TARGET, ROOT);

    expect(error.message).toContain(`${BRAND.NAME} can't read ${ROOT} on this computer right now: it is not answering.`);
    expect(error.message).toContain("reconnect it");
    if (process.platform === "darwin") {
      expect(error.message).toContain("may use this drive or folder");
    }
    expect(isStorageNotAnsweringFailure(error.message)).toBe(true);
  });

  it("fails fast under marked roots and preserves the last cause after clearing", () => {
    setUnansweringRoots([ROOT], "computer");
    expect(() => assertStorageAnswering(TARGET)).toThrowError(StorageNotAnsweringError);
    setUnansweringRoots([]);
    expect(() => assertStorageAnswering(TARGET)).not.toThrow();
    expect(unansweringCause()).toBe("computer");
  });
});
