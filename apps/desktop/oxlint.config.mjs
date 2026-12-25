// `npm run lint:ci`, first pass: every rule except the ratcheted `ade-ui/*`.
// Edit the rules in lint.config.mjs.
import lintConfig from "./lint.config.mjs";
import { toOxlintConfig } from "./eslint-rules/to-oxlint.mjs";

export default toOxlintConfig(lintConfig, { ratchet: false });
