# Security policy

## Report a security problem

Do not open a public issue for a security problem.

Send the report privately through GitHub:

1. Open the [Security tab](https://github.com/arul28/DAEX/security) of this repository.
2. Select **Report a vulnerability**.
3. Write what you found, the DAEX version, the operating system, and the steps to show the problem.

Only the DAEX maintainers can read a private report. You can talk with them in the same report.

## What happens next

- We reply to a new report within 7 days.
- We tell you when we accept or decline the problem.
- We tell you when a fix is in a release.
- We credit you in the advisory, if you want credit.

Do not publish the details until a fix is released. If you need more time to publish, or less, tell us in the report.

## Versions that get fixes

We fix security problems in the latest stable release and the latest beta release of the DAEX desktop app, the iOS app, the `daex` CLI, and the DAEX web services. Older releases do not get fixes. Update to the latest release first, then check if the problem is still there.

## What is in scope

- The DAEX desktop app and its local runtime.
- The `daex` CLI and the DAEX MCP server.
- The DAEX iOS app.
- DAEX Cloud and the DAEX web services.

Problems in an agent provider (Claude, Codex, and the others) go to that provider. If DAEX makes the problem worse, report it here too.

## What agents can change

The docs page [Permissions and security](configuration/permissions.mdx) tells what agent chats can change in DAEX settings, and what DAEX asks you about first.
