// The recorder is a side-effect-only script that installs rrweb on window.
// Dynamically importing it directly makes the web build export an undefined
// posthog_recorder_exports binding. Lazy-load this ESM module instead.
import "posthog-js/dist/posthog-recorder";

export { posthog } from "posthog-js/dist/module.slim.no-external";
export { SessionReplayExtensions, FeatureFlagsExtensions } from "posthog-js/dist/extension-bundles";
