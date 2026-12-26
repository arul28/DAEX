import { BRAND } from "../../desktop/src/shared/brand";

/** `daex help asc`. Kept apart from `cliAsc.ts` so help loads no account store. */
export const ASC_HELP = `  ${BRAND.NAME} App Store Connect (asc)

  Runs ${BRAND.NAME}'s own copy of asc (App Store Connect CLI) with your
  account's App Store Connect key. Everything after "asc" goes to asc as is;
  its output and exit code are asc's own. The key is never printed.

    $ daex asc apps list --output table
    $ daex asc --team "Acme Studio" apps list --output table
    $ daex asc builds list --app <APP_ID> --limit 5
    $ daex asc testflight --help
    $ daex asc --version

  Not connected yet? From a ${BRAND.NAME} chat, ask the person with a card (never
  ask for the .p8 file or its IDs in chat):

    $ daex integrations connect appstore --reason "To upload this build to TestFlight"
    $ daex integrations status appstore --text

  Notes:
    Runs on this computer only. The key reaches only the computers chosen in
    Settings › Integrations › App Store Connect; on any other, this command
    says so and does not download asc.
    The first run downloads asc (about 50 MB). If an update fails, the
    previous copy stays available. Check the version with daex asc --version.
    asc's own help: daex asc --help, daex asc <command> --help.
`;
