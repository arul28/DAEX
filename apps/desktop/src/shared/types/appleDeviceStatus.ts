import type {
  AppleDevicePromoteResult,
  AppleRunTestsResult,
  IosSimulatorShutdownResult,
} from "./iosSimulator";

/** What can keep a lane's Apple device in use. */
export type AppleLaneBusyKind = "stream" | "recording" | "tests" | "launch" | "install" | "lease";

export type AppleLaneBusyReason = {
  kind: AppleLaneBusyKind;
  /** What goes on, to read after "it is": "running tests". */
  reason: string;
  /** The command that ends it, or what to wait for. A full instruction without its period. */
  nextAction: string;
  /**
   * Not in the way of `devicePromote`, which refuses for the others: a live
   * view or the asking chat's own automatic recording, which it ends itself,
   * or that chat's own lease, which stays with the lane's device.
   */
  passive: boolean;
};

/** `shutdown`, and what still uses the lane's device after it. */
export type AppleShutdownResult = IosSimulatorShutdownResult & {
  /** Empty when nothing does. Absent when the shutdown was not this caller's to do, and from an older brain. */
  stillBusy?: AppleLaneBusyReason[];
};

/** `devicePromote`, and the passive activity it ended on the old device first. */
export type AppleDevicePromoteOutcome = AppleDevicePromoteResult & {
  /** One phrase each: "the live view". Absent when it ended nothing, and from an older brain. */
  stopped?: string[];
};

/** `runTests`, with the tests that took their test process down. */
export type AppleTestRunOutcome = AppleRunTestsResult & {
  /**
   * How many of `testsFailed` crashed, were aborted or hit a test timeout, so
   * that xcodebuild had to start the test process again. Absent from an older brain.
   */
  testsCrashed?: number;
  /** Their names, in the form `failures` uses. */
  crashedTests?: string[];
};
