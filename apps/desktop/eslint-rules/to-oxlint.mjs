/**
 * Translates lint.config.mjs into the two oxlint configs that
 * scripts/lint-ratchet.mjs runs, so the rules, their options and their file
 * lists are written once.
 *
 * Oxlint's Rust rules replace the third-party ones. The local plugins
 * (`ade-ui`, `chat-scope`) run unchanged as oxlint JS plugins.
 */

export const RATCHET_RULE_PREFIX = "ade-ui/";

/** Oxlint's name for each third-party rule lint.config.mjs may use. */
const NATIVE_RULES = {
  "react-hooks/rules-of-hooks": "react/rules-of-hooks",
  "react-hooks/exhaustive-deps": "react/exhaustive-deps",
  "@typescript-eslint/no-unused-vars": "eslint/no-unused-vars",
  "@typescript-eslint/consistent-type-imports": "typescript/consistent-type-imports",
  "no-restricted-imports": "eslint/no-restricted-imports",
};

const LOCAL_PLUGINS = {
  "ade-ui": "./eslint-rules/ade-ui.mjs",
  "chat-scope": "./eslint-rules/chat-scope.mjs",
};

/** Options whose default differs between typescript-eslint 6 and oxlint. */
const OPTION_DEFAULTS = {
  "@typescript-eslint/no-unused-vars": { caughtErrors: "none" },
};

/** Oxlint lints these by default; lint.config.mjs covers only .ts and .tsx. */
const OTHER_EXTENSIONS = "**/*.{js,jsx,mjs,cjs,mts,cts,vue,svelte,astro}";

const pluginOf = (rule) => (rule.includes("/") ? rule.slice(0, rule.lastIndexOf("/")) : null);

function translateRule(rule, entry) {
  if (pluginOf(rule) in LOCAL_PLUGINS) return [rule, entry];
  const native = NATIVE_RULES[rule];
  if (!native) {
    throw new Error(
      `lint.config.mjs uses \`${rule}\`, which eslint-rules/to-oxlint.mjs does not map to oxlint. Add it to NATIVE_RULES, and a case to PROBES in scripts/lint-ratchet.test.mjs.`,
    );
  }
  const defaults = OPTION_DEFAULTS[rule];
  if (!defaults) return [native, entry];
  const [severity, options] = [entry].flat();
  return [native, [severity, { ...defaults, ...options }]];
}

/**
 * `ratchet: true` keeps only the ratcheted `ade-ui/*` rules and turns
 * `eslint-disable` comments off, so a comment cannot shrink a count.
 * `ratchet: false` keeps every other rule and honors the comments.
 */
export function toOxlintConfig(lintConfig, { ratchet }) {
  const ignorePatterns = [OTHER_EXTENSIONS];
  const overrides = [];
  const usedPlugins = new Set();
  for (const block of lintConfig) {
    if (!block.files) {
      if (block.rules) throw new Error("lint.config.mjs: a block with rules must list its files.");
      ignorePatterns.push(...(block.ignores ?? []));
      continue;
    }
    const rules = Object.entries(block.rules ?? {}).filter(([rule]) => rule.startsWith(RATCHET_RULE_PREFIX) === ratchet);
    if (rules.length === 0) continue;
    for (const [rule] of rules) if (pluginOf(rule) in LOCAL_PLUGINS) usedPlugins.add(pluginOf(rule));
    overrides.push({
      files: block.files,
      ...(block.ignores ? { excludeFiles: block.ignores } : {}),
      rules: Object.fromEntries(rules.map(([rule, entry]) => translateRule(rule, entry))),
    });
  }
  return {
    plugins: ["react", "typescript"],
    jsPlugins: [...usedPlugins].map((name) => ({ name, specifier: LOCAL_PLUGINS[name] })),
    categories: { correctness: "off" },
    options: { respectEslintDisableDirectives: !ratchet },
    ignorePatterns,
    overrides,
  };
}

const ESLINT_NAMES = Object.fromEntries(Object.keys(NATIVE_RULES).map((rule) => [rule.split("/").pop(), rule]));

/** The lint.config.mjs name of an oxlint diagnostic code: `eslint(no-unused-vars)`. */
export function eslintRuleName(code) {
  const match = /^(.+)\((.+)\)$/.exec(code ?? "");
  if (!match) return null;
  return match[1] in LOCAL_PLUGINS ? `${match[1]}/${match[2]}` : (ESLINT_NAMES[match[2]] ?? `${match[1]}/${match[2]}`);
}
