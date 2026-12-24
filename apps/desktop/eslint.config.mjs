import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import reactHooks from "eslint-plugin-react-hooks";
import lintConfig from "./lint.config.mjs";

// `npm run lint` and editors. The rules are in lint.config.mjs; this file adds
// what only ESLint needs. `npm run lint:ci` runs the same rules on oxlint.
export default [
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsParser,
      // No `project`: no rule here reads type information, and building the
      // TypeScript program for it took 7 GB and two thirds of the lint time
      // with the same results. `tsc` (npm run typecheck) checks types.
      parserOptions: {
        ecmaVersion: "latest",
        sourceType: "module",
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    plugins: {
      "@typescript-eslint": tsPlugin,
      "react-hooks": reactHooks,
    },
  },
  ...lintConfig,
];
