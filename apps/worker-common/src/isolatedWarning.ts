import * as Sentry from "@sentry/cloudflare";

let lastInput = "";

/** Call only after the Worker's own admission checks, with fixed categories and explicit safe fields. */
export function captureIsolatedWarning(
  message: string,
  tags: Record<string, string>,
  { fingerprint = [message], extra, keepTitle }: {
    fingerprint?: string[];
    extra?: Record<string, string | number | boolean>;
    keepTitle?: boolean;
  } = {},
): void {
  try {
    Sentry.withScope(scope => {
      scope.addEventProcessor(({ event_id, timestamp, platform, release, dist, environment, exception }, hint) => {
        // Attachments are separate envelope items. Leave the caller's scope intact.
        hint.attachments = [];
        // Provider and push reports already use titleMessageEvent. Retain its synthetic
        // title input without forwarding the SDK stack or the alternating message.
        const titled = keepTitle && exception?.values?.[0]?.mechanism?.synthetic;
        return {
          event_id, timestamp, platform, release, dist, environment,
          ...(titled ? { exception: { values: [{ value: message, mechanism: { type: "generic", handled: true, synthetic: true } }] } } : {}),
          message, level: "warning", fingerprint, tags, ...(extra ? { extra } : {}),
        };
      });
      // SDK Dedupe runs before scope processors and ignores elapsed time and tags.
      // Alternate its input on consecutive repeats, keeping the title above fixed.
      const input = lastInput === message ? message + ":repeat" : message;
      Sentry.captureMessage(input, "warning");
      lastInput = input;
    });
  } catch {
    // A broken SDK must not change the operation being reported.
  }
}
