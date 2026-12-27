import { connectSentry, type SentryApi } from "../../../desktop/src/shared/sentry/capture";

/** Record at the SDK boundary while a real service runs against its test fixtures. */
export async function withBrainIssueRecorder(
  run: (issues: string[][]) => Promise<void>,
  options?: { throwOnCapture?: boolean },
): Promise<void> {
  const issues: string[][] = [];
  connectSentry({
    withScope: (run) => run({
      setTag() {},
      setExtras() {},
      setFingerprint: (value) => issues.push(value),
      setLevel() {},
    }),
    captureException: () => {
      if (options?.throwOnCapture) throw new Error("Reporter unavailable");
    },
    addBreadcrumb() {},
    logger: { warn() {}, error() {} },
  });
  try {
    await run(issues);
  } finally {
    connectSentry(null as unknown as SentryApi);
  }
}
