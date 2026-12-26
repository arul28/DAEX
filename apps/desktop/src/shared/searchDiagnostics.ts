import { captureProblem } from "./sentry/capture";

type SearchFailure = "list_windows" | "list_pins" | "query" | "activate_tab" | "navigate" | "receive" | "send";
const reported = new Set<SearchFailure>();

/** Search runs per keystroke. Never report queries, paths or remote error text. */
export function reportSearchFailure(operation: SearchFailure): void {
  if (reported.has(operation)) return;
  reported.add(operation);
  captureProblem("Project search operation failed", {
    fingerprint: ["project-search", operation], tags: { action: operation }, level: "warning",
  });
}
