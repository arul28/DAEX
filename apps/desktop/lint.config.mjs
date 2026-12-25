import adeUi, {
  adeUiBrandRules,
  adeUiMainWindowsRules,
  adeUiRecommendedRules,
  adeUiRendererInvariantRules,
  adeUiSharedPerfRules,
} from "./eslint-rules/ade-ui.mjs";
import chatScope from "./eslint-rules/chat-scope.mjs";

// The one list of desktop lint rules, in ESLint flat-config shape. Two linters
// read it:
// - oxlint, for `npm run lint:ci`: oxlint.config.mjs and
//   oxlint.ratchet.config.mjs translate it with eslint-rules/to-oxlint.mjs,
//   which throws on a rule it has no mapping for;
// - ESLint, for `npm run lint` and editors: eslint.config.mjs adds the parser
//   and the third-party plugins.
// Import no npm package here: `lint:ci` would load it in every run.
export default [
  {
    ignores: [
      "dist/**",
      "release/**",
      "coverage/**",
      "node_modules/**",
      "src/renderer/.vite/**",
      "src/renderer/generated/**",
    ],
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/consistent-type-imports": "warn",
    },
  },
  {
    // The composer keeps its draft-free controls in memos with long, hand-kept
    // dependency lists so a keystroke skips them. A missed dependency there
    // leaves a control showing stale state with CI green, so it fails lint here.
    files: ["src/renderer/components/chat/AgentChatComposer.tsx"],
    rules: {
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    // A chat is bound to the machine its lane lives on, which is frequently NOT
    // the machine the project tab is bound to. Global store reads answer the
    // tab's question, so inside chat-scoped surfaces they are the wrong answer
    // by construction. `AgentChatPane` is exempt because it OWNS the tab-vs-chat
    // distinction (the machine router, draft launch targets, the scope it
    // provides); `ChatRuntimeScope` is exempt because it is the derivation.
    //
    // KNOWN UNGUARDED SURFACES: pin-taking components outside components/chat
    // carry the same invariant but are not covered here yet, because each still
    // makes deliberate tab-scoped reads that the rule below would flag —
    // `lanes/LaneGitActionsPane.tsx` (reads `s.lanes` and `s.projectBinding`
    // directly alongside its pinned reads), `lanes/LaneDiffPane.tsx`,
    // `lanes/CommitTimeline.tsx` and `terminals/WorkSidebar.tsx`. Extending
    // `files` to them means auditing each read and marking the intentional ones;
    // until then, treat their pin handling as unenforced by lint.
    files: ["src/renderer/components/chat/**/*.{ts,tsx}"],
    ignores: [
      "src/renderer/components/chat/AgentChatPane.tsx",
      "src/renderer/components/chat/ChatRuntimeScope.tsx",
      "src/renderer/components/chat/**/*.test.{ts,tsx}",
    ],
    plugins: {
      "chat-scope": chatScope,
    },
    rules: {
      "chat-scope/no-tab-store-read": "error",
      "no-restricted-imports": [
        "error",
        {
          // A pattern, not a literal path: files in `chat/codex`, `chat/hooks`
          // and `chat/usage` reach the same module as `../../../state/appStore`
          // and slipped straight past a single-depth path entry.
          patterns: [
            {
              group: ["**/state/appStore"],
              importNames: ["selectActiveProjectRoot"],
              message:
                "`selectActiveProjectRoot` is the project tab's root. Use `useChatRuntimeScope().rootPath`.",
            },
          ],
        },
      ],
    },
  },
  {
    // ADE Cloud's provider sits behind one seam: everything else takes a
    // `CloudProvider` from `getCloudProvider`.
    files: ["src/main/**/*.ts"],
    ignores: [
      "src/main/services/adeCloud/cloudAccess.ts",
      "src/main/**/*.test.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/adeCloud/cloudServerProvider", "**/cloudServerProvider"],
              message: "Use `getCloudProvider` from adeCloud/cloudAccess.ts; only it may import a cloud provider.",
            },
          ],
        },
      ],
    },
  },
  {
    // UI primitives: banners, toasts, confirm/prompt, modals and top-bar sheets
    // each have one shared primitive, and overlays stack on one Z_LAYERS scale.
    // Warnings only; `npm run lint:ci` (scripts/lint-ratchet.mjs) fails CI when
    // a file's count for an `ade-ui/*` rule grows past lint-baseline.json.
    // Guide: docs/design/notices.md. The primitives themselves are exempt.
    files: ["src/renderer/**/*.{ts,tsx}"],
    ignores: [
      "src/renderer/**/*.test.{ts,tsx}",
      "src/renderer/components/ui/notice/**",
      "src/renderer/components/ui/dialog/**",
      "src/renderer/components/ui/zLayers.ts",
      "src/renderer/components/ui/ViewportOverlayHost.tsx",
      "src/renderer/components/ui/ContextMenu.tsx",
      "src/renderer/components/app/toast/ToastStack.tsx",
      "src/renderer/components/app/toast/ToastViewport.tsx",
      "src/renderer/components/app/HeaderSheet.tsx",
    ],
    plugins: {
      "ade-ui": adeUi,
    },
    rules: adeUiRecommendedRules,
  },
  {
    // The product is DAEX; "ADE" is the former name. User-facing copy reads
    // the name from shared/brand.ts (`BRAND.NAME`, `BRAND.CLOUD_NAME`). Warning
    // only, ratcheted by lint-baseline.json like the rules above. Guide:
    // docs/brand/README.md.
    files: ["src/renderer/**/*.tsx"],
    ignores: ["src/renderer/**/*.test.tsx"],
    plugins: {
      "ade-ui": adeUi,
    },
    rules: adeUiBrandRules,
  },
  {
    // Renderer invariants converted from agent prose: main-checkout naming
    // (`laneDisplayName`) and keying hook deps on `pin?.key`. Ratcheted by
    // lint-baseline.json.
    files: ["src/renderer/**/*.{ts,tsx}"],
    ignores: ["src/renderer/**/*.test.{ts,tsx}"],
    plugins: {
      "ade-ui": adeUi,
    },
    rules: adeUiRendererInvariantRules,
  },
  {
    // Main-process Windows parity invariants converted from windows-quirks.md:
    // no direct `env.PATH` access and `windowsHide: true` on child_process spawns.
    // Ratcheted by lint-baseline.json.
    files: ["src/main/**/*.ts"],
    ignores: [
      "src/main/**/*.test.ts",
      "src/main/services/ai/cliExecutableResolver.ts",
    ],
    plugins: {
      "ade-ui": adeUi,
    },
    rules: adeUiMainWindowsRules,
  },
  {
    // Perf invariant converted from windows-quirks.md #12: avoid localeCompare
    // with an options object (rebuilds Intl.Collator per call). Ratcheted.
    files: ["src/**/*.{ts,tsx}"],
    ignores: [
      "src/**/*.test.{ts,tsx}",
      "src/shared/formatting.ts",
    ],
    plugins: {
      "ade-ui": adeUi,
    },
    rules: adeUiSharedPerfRules,
  },
];
