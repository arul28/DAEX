# App Store Connect

One App Store Connect team API key (`.p8`) for the whole DAEX account. Agents
use it through `daex asc …` and never see it. The person connects it from the
connect card in a chat or from Settings › Integrations › App Store Connect, on
desktop, the web client or the phone.

## The vault contract

The key is one account vault item. Every reader uses these coordinates
(`shared/appStoreConnect.ts`), including the cloud release builder on the
account service, which signs builds for people with no Mac:

- scope `all`, kind `integration`, key `appstore`.
- Value: JSON `{ keyId, issuerId, privateKeyPem, keyName?, verifiedAt? }`.
  `privateKeyPem` is the whole `.p8` text, normalized (LF line endings, one
  base64 body between the PKCS#8 markers).

Change the shape only together with the cloud release builder.

Which computers get the key is the item's own computer scope (`where`). A
computer outside it receives no value ("withheld"), so `daex asc` there stops
before it downloads `asc`, and the status says "Off on this computer". A
signed-out computer keeps the key in its own encrypted credential file
(`app-store-connect`), never synced.

## Checking a key

Nothing is saved before Apple accepts the key:

1. `checkAppStoreConnectInput` refuses a bad Key ID, a non-UUID Issuer ID, an
   empty or too-large file, a certificate, a `.p12`, an encrypted key or
   another kind of key, at once and by name.
2. DAEX's own `asc` (pinned 7.17.0, `ON_DEMAND_ONLY_TOOLS`) runs
   `apps list --limit 1` with the key. `asc auth status --validate` checks only
   stored profiles, not keys given through the environment, so it cannot be
   the check. The run has a 25 s limit; a warm check takes about 1 s.
3. Apple's answer becomes a sentence (`describeAscCheckFailure`): a refused
   key (401), a refused request (403, role or team), an unreadable key, or a
   network problem (retryable).

## Running asc with the key

`ascChildEnv` (`ascProcess.ts`) gives each run the key, verified against the
real 7.17.0 binary:

- `ASC_KEY_TYPE=team`, `ASC_KEY_ID`, `ASC_ISSUER_ID`.
- `ASC_PRIVATE_KEY`: the PEM text itself. (7.17.0 has no `ASC_PRIVATE_KEY_B64`.)
- `ASC_CONFIG_PATH`: an empty folder made for the run and removed after it.
- `ASC_BYPASS_KEYCHAIN=1`, `DO_NOT_TRACK=1`, `ASC_TELEMETRY_DISABLED=1`.

Inherited `ASC_PROFILE`, `ASC_PRIVATE_KEY_PATH`, `ASC_BEARER_TOKEN*` and
`ASC_STRICT_AUTH` are removed so they cannot pick another key. No key file,
`~/.asc` config or keychain item is ever written. The key is in the run's
environment, so a command that `asc` itself starts (a workflow step) can read
it: the promise is that the key never goes into a chat, not that no process
on the computer can reach it.

## Surfaces

- **Brain domain `app_store_connect`** (`appStoreConnectService.ts`):
  `getStatus`, `connect`, `verify`, `disconnect`, `setWhere`. The status never
  carries the key. `connect`, `disconnect` and `setWhere` are the person's
  (user-only); `connect` is secret-bearing. `verify` (open to agents) writes
  the check time back only where the key already is, and only while the
  account item is still the one it read. Desktop Settings always reaches this
  computer's brain through the machine route `appStoreConnect.call`.
- **Connect card**: provider `appstore`, method `p8_key`. The `.p8` field is
  an `isSecret` answer; the card reads a picked or dropped file on the
  person's computer and fills the Key ID from `AuthKey_<KEYID>.p8`. A
  computer the key is kept off gets no card: the request ends at once with
  that sentence. A card that opens starts the `asc` download, so the
  Connect fits the answer's time limit.
- **Settings › Integrations › App Store Connect**: status, Verify now, Rotate
  key, Disconnect, and the computers picker (`WhereScopePicker`).
- **Web client and phone**: sync commands `appStoreConnect.*`, runtime-scoped
  (no project needed) and optional in `syncMobileCompatibility.ts`. The web
  client has the desktop page. The phone shows the status and computers, and
  can Verify, Rotate (a `.p8` from Files), Connect and Disconnect; choosing
  computers is on a computer.
- **CLI**: `daex asc <args…>` (`cliAsc.ts`) reads this computer's copy of the
  vault directly (no brain call), downloads `asc` on first use, and passes
  stdio and the exit code through. `daex integrations status appstore` and
  `daex integrations connect appstore` work like the other integrations.
- **Skill**: `daex-asc` (bundled): connect, `daex asc`, where to compile
  (this Mac, then an owned Mac with `--machine`, then the cloud release
  build), Expo through `npx expo prebuild`, and the steps Apple allows only on
  the web.
