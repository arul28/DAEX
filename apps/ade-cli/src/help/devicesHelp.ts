import { ADE_BANNER } from "./banner";
import { BRAND } from "../../../desktop/src/shared/brand";

/** `ade devices --help`. See docs/features/sync-and-multi-device/devices-and-machines.md. */
export const DEVICES_HELP = `${ADE_BANNER}
  ${BRAND.NAME} devices

  A device is something an agent drives and watches: an iPhone simulator, an
  Android emulator, a screen (Mac, Windows or Linux Desktop), an app under App
  Control. Its source is where it runs: here (this machine) or another machine
  on your ${BRAND.NAME} account. A device id is <kind>@<source>: ios@here,
  "ios@MacBook Pro", "android@Windows PC", screen@build-box. Kinds: ios,
  android, screen, app.

    $ daex devices --text                       Every device this chat can use, on every machine
    $ daex devices --kind screen --text         Desktop screens and read-only per-machine capabilities
    $ daex devices --kind ios --text            Only iPhones
    $ daex devices use "ios@MacBook Pro"        This chat's iPhone is on the MacBook from now on
    $ daex devices use <kind>@cloud [--os linux|mac] [--size <size>]
                                                Borrow a ${BRAND.CLOUD_NAME} runner (or ios@cloud for the Cloud iPhone); a cloud chat may borrow the other OS only, at full price
    $ daex devices use ios@here                 Back to this machine
    $ daex devices current --text               This chat's choices
    $ daex devices use "ios@MacBook Pro" --retry
                                                Only after the person asks to retry following No. Recheck the same approved personal computer for ios or android. Never switches computers or approves spending.

  The list reads only: it starts, prompts, grants and copies nothing, and
  exposes no personal screen contents. Each row says what the device is, its
  state (off, on, in use by a chat) and what it needs first (such as a missing
  Android SDK or repository).
  For a missing GitHub or DAEX private repo, add --clone to the build command.
  Use --clone-dir <path> to pick a parent on that computer instead of its default Projects folder.
  When screens are included (default or --kind screen), it also prints a
  per-machine capability summary (and \`machines\` array in --json) for screen
  viewing, input/control and desktop streaming, distinguishing agent lane
  screens from personal screens and reporting \`unknown\` when status is missing
  or local-only.
  A machine that did not answer is a row saying so. A machine that cannot run
  a kind is not listed for it (iPhone simulators run on a Mac).

  After use, the plain commands go there with no other flag: daex apple
  launch, daex apple screenshot, daex android tap, daex screen open, ade
  app-control launch all act on that machine's device, and a build sends your
  code there first. --machine <name> on one command, or --lane, still wins.
  The choice is kept by this chat (it survives a restart of ${BRAND.NAME}). daex shell
  does not follow it: a command on another machine always names --machine.
  use needs a chat; a terminal with no chat names --machine on each command.
`;
