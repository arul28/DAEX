/**
 * `chat-scope` — bans project-tab store reads inside chat surfaces.
 *
 * lint.config.mjs says which files this covers and why. It is a rule of our
 * own, not `no-restricted-syntax`, because oxlint (scripts/lint-ratchet.mjs)
 * has no built-in of that name, and an `eslint-disable` comment has to name the
 * same rule in both linters.
 */

const RESTRICTED = [
  {
    selector:
      "CallExpression[callee.name=/^(useAppStore|useRootAppStore)$/] MemberExpression[property.name=/^(projectBinding|lanes)$/]",
    message:
      "This is the project tab's machine, not the chat's. Use `useChatRuntimeScope()` (binding/isRemote/machineName/lane/laneWorktreePath) from components/chat/ChatRuntimeScope.",
  },
  {
    selector:
      "CallExpression[callee.name=/^(useAppStore|useRootAppStore)$/] MemberExpression[object.property.name='project'][property.name='rootPath']",
    message: "This is the project tab's root, not the chat's. Use `useChatRuntimeScope().rootPath`.",
  },
  {
    // Imperative reads escape the hook selectors above entirely, and a
    // `getState()` read of the tab's binding is the same wrong answer as
    // a subscribed one.
    selector: "MemberExpression[object.callee.property.name='getState'][property.name=/^(projectBinding|lanes)$/]",
    message:
      "This is the project tab's machine, not the chat's. Use `useChatRuntimeScope()` (or the scope's binding captured in a ref) instead of a global store read.",
  },
];

export default {
  meta: { name: "chat-scope" },
  rules: {
    "no-tab-store-read": {
      meta: {
        type: "problem",
        docs: { description: "Disallow project-tab store reads in chat surfaces; use useChatRuntimeScope()." },
        schema: [],
      },
      create: (context) =>
        Object.fromEntries(
          RESTRICTED.map(({ selector, message }) => [selector, (node) => context.report({ node, message })]),
        ),
    },
  },
};
