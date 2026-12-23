import { codedError, encodeCodedErrorMessage } from "../../../../desktop/src/shared/codedError";
import { carryExpected, markExpected, type ExpectedErrorKind } from "../../../../desktop/src/shared/expectedError";
import {
  SURFACE_STREAM_NOT_RUNNING_CODE,
  SURFACE_STREAM_UNAVAILABLE_CODE,
} from "../../../../desktop/src/shared/types/surfaceStream";

/** The live views' refusals: every one carries a code the viewers act on, and none is a bug. */

export function surfaceError(code: string, message: string, kind: ExpectedErrorKind = "user"): Error & { code: string } {
  return markExpected(codedError(message, code), kind);
}

export function surfaceNotRunning(message: string): Error & { code: string } {
  return surfaceError(SURFACE_STREAM_NOT_RUNNING_CODE, message);
}

export function surfaceUnavailable(): Error & { code: string } {
  return surfaceError(SURFACE_STREAM_UNAVAILABLE_CODE, "Live video is not available here.", "environment");
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" ? code : null;
}

/** A desktop hears an action's failure as its message alone, so the code goes in it. */
export async function withSurfaceCodeInMessage<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const code = codeOf(error);
    if (!code?.startsWith("SURFACE_")) throw error;
    throw carryExpected(error, codedError(encodeCodedErrorMessage(code, messageOf(error)), code));
  }
}
