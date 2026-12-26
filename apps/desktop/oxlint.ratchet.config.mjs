// `npm run lint:ci`, second pass: the `ade-ui/*` rules that
// lint-baseline.json counts, with `eslint-disable` comments ignored.
// Edit the rules in lint.config.mjs.
import lintConfig from "./lint.config.mjs";
import { toOxlintConfig } from "./eslint-rules/to-oxlint.mjs";

export default toOxlintConfig(lintConfig, { ratchet: true });
