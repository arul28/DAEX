# Settings map

Where each setting goes, and how a settings page is built. Read this before
you add, move or rename a setting. `node scripts/check-repo-invariants.mjs`
fails when an entry in `apps/desktop/src/shared/settingsManifest.ts` does not
fit the table below.

## Find the page

Ask "what THING does this setting change?". Do not ask "where is the value
stored?".

1. One computer (its shell, its sleep, its restart): **Your computers**, on the
   page of that computer. Never on a page about something else.
2. How DAEX looks or reaches the person: **You**.
3. How agents talk, what runs them, or what they may use: **Agents**.
4. A project, its lanes or its disk space: **Projects**.
5. Repair, reset, or rarely opened: **More**.

Each page and each card has a link: `daex://settings/<page id>` (`appearance`)
and `daex://settings/<card id>` (`appearance.theme`). A card id has a dot and a
page id has none. A right click on a page in the sidebar copies its link; on the
iPhone, a long press on its row. `docs/features/deeplinks/README.md` has the
rules.

One setting has one home. Another page may link to it with
`settingsRouteFor("<entry id>")`, but it does not draw a second control.

## Pages

`Scopes` are the values of `scope` that an entry on the page may have.

| Page id | Name | What goes here | Scopes |
| --- | --- | --- | --- |
| `general` | Account & updates | The account, what needs the person, and updates for every computer. | `account`, `machine` |
| `machines` | Your computers | The one list of computers, and every setting that belongs to one computer. | `account`, `machine` |
| `ade-cloud` | DAEX Cloud | The plan, cloud computers and lanes, and the sign-ins they use. | `account` |
| `appearance` | Appearance | Theme, fonts, zoom and terminal text. Not how a chat looks. | `machine` |
| `notifications` | Notifications | What DAEX tells the person, where, and when it stays quiet. | `account`, `machine` |
| `keyboard` | Keyboard | Shortcuts, Quick slots, the quick prompt and screen capture. | `machine` |
| `stats` | Usage | What the person uses and spends, and the most that agents may spend. | `account`, `account-repo` |
| `chat` | Chat | How chats look, and what helps while the person types. | `account`, `machine`, `account-repo`, `machine-repo` |
| `voice` | Voice | Voice calls and dictation. | `account` |
| `agents` | Providers | Each AI provider: its sign-in, keys, models and permissions. | `account`, `machine` |
| `integrations` | Integrations | Apps and services that agents use: GitHub, Linear, Jira, connected apps, MCP servers. | `account`, `machine`, `account-repo`, `machine-repo` |
| `ade-mcp` | DAEX MCP | AI apps outside DAEX that use DAEX. | `account`, `machine` |
| `passwords` | Passwords & Secrets | Logins, codes, passkeys and secrets. | `account` |
| `browser` | Browser | Where links open, and what agents may do in the DAEX browser. | `machine`, `machine-repo` |
| `projects` | Your projects | Every project on the account, its MCP access and account selections, copies, and import from another app. | `account`, `machine` |
| `location` | This project | The open project: its name, its place, its files and its checks. | `account-repo`, `machine-repo`, `machine` |
| `lanes-git` | Lanes & pull requests | How a lane starts, what goes on a pull request, and what happens when it merges. | `account`, `machine`, `account-repo`, `machine-repo` |
| `sharing` | Sharing | Who can open the person's lanes, and lanes shared with the person. | `account` |
| `deleted` | Deleted & Archived | Lanes and chats to bring back. | `machine-repo` |
| `storage` | Disk space | What takes room, and how to clear it: this project, all projects, the whole computer. | `machine-repo` |
| `simulators` | Simulators | What recordings and the phone panes show, for iPhone and Android together. | `machine` |
| `apple` | iPhone simulators | Xcode, simulators and runtimes on one Mac. | `machine`, `account-repo` |
| `android` | Android emulators | The Android SDK and emulators on one computer. | `machine` |
| `advanced` | Repair & reset | The background service, the command line, reports, database copies and reset. | `machine` |

**Claude Code** (`agents.provider.claude`), **Codex** (`agents.provider.codex`),
**Antigravity** (`agents.provider.antigravity`) and **GitHub Copilot**
(`agents.provider.copilot`) use the per-computer Settings shell.
Desktop and web select one computer above Accounts
(`?on=<machineId>`). Its accounts, chat routing and settings stay together.
AI sign-ins links here with the computer selected. For remote, Cloud and web
sign-ins, Claude and Codex open a private terminal on the target. Antigravity
uses a Google link and pasted code there and on iOS. GitHub Copilot uses
multi-account GitHub OAuth (`DAEX for Copilot` and 1-click reuse of connected
`DAEX for GitHub`). Each account has one switch for new chats on the computer
shown, or on all of DAEX Cloud, and each place has its own default. Chats that
run keep their account. The switch edits the account's `WhereScope`. One **Add
account** button has every way in: GitHub, a fine-grained `Copilot token`, and
on desktop and web a device-code sign-in for one computer.
On local Desktop, Codex and Antigravity use a browser callback. Older DAEX Cloud
Claude or Codex links select `?on=cloud`. Only awake cloud computers load
account controls. Sleeping computers stay asleep. iOS also lets the person
choose the target computer.

**Providers → API keys** owns the [key list and editor](README.md#account-api-connections).
A model picker **Add API key** opens this page with the matching sheet:
`?connect=anthropic|openai|antigravity-gemini|opencode`, and `&for=cloud` when
the chat is on DAEX Cloud. For a chat on another computer, the picker opens
that computer's provider page instead. The new key goes to every computer and DAEX Cloud,
except a computer kept separate. The Cloud chats switch stays off until the
person turns it on.
On desktop and web, **Manage** edits the key and **Access** changes which
agents can use it for new chats on one computer. On iPhone, tap the key to
edit it and use the provider page for the per-computer switch. The saved
scope controls delivery of the key. All Cloud computers share one access
setting per agent.

Provider pages show **On for new chats** and the default for the selected
computer. Switching an account or key off keeps existing chats running.
A missing, disabled or changed default needs a new choice. When the computer
and account name different defaults, the person picks one. Smart balance
clears the account default. Making a key the Cloud default requires billing
confirmation. `accounts/ConnectionRows.tsx` opens the same editor from an
agent page.

**OpenCode** (`agents.provider.opencode`) uses the same computer choice
(`?on=<machineId>`, `?on=cloud`) for the model provider accounts it keeps on
each computer. Zen and Go have no sign-in: they use one Console API key, which
the person adds on the API keys page (`agents.api-connections`).
The page has no banner: the computers come first, then **Plans** (Zen Free, Zen,
Go), then **Other providers**. The one button in Plans is "Connect OpenCode",
which explains the key and opens the API keys page. It is "Manage" when the
account has a Console key (`useConsoleKey`): an API connection with
`openCodeConsole: true`, for OpenCode only. A key that is not allowed on the
computer, is off for new chats, or has no model of a plan shows one short line.
The state never comes from a key or login on the computer, and it does not say
that the account has a Go plan. On DAEX Cloud, **Other providers** opens the API
keys page. It lists the older OpenRouter key, which Pi shares, only when one is
saved; Pi's page can add one.

## Shape of a page

`settings/primitives/SettingsLead.tsx` has the parts.

1. **Top** (`SettingsLead`): one fact and one main button. Add a picture only
   when it does a job: the person clicks it, drags it, or sees a choice in it.
   A picture never moves by itself. For a page about one thing with a state
   (a computer, the vault, where links open), pass `window` with a `SkyWindow`
   (`settings/art/`): the drawn thing shows the state. No state, no picture.
2. **Middle** (`ModernRows`): the few settings that people come for.
3. **More** (`SettingsMore`, `SettingsMoreRow`): all other settings, closed.
   Each line shows its value. Give the line the `entryIds` of the settings
   inside it. A search result or a link then opens the line and scrolls to the
   exact row, and marks it for a moment (`.ade-settings-flash`).

`SettingsSky` puts the person's background, or the colors of the theme, behind
the top of every page. A page does not add its own background.

Buttons and menus of the rows in one list make straight columns. A row without
a button keeps the space empty.

A choice that is not possible here stays visible, dimmed, with the reason.
Never hide it without a word.

## Add a setting

1. Add the entry to `settingsManifest.ts`: an `id` with a dot, `tab` from the
   table, the `label` exactly as the row says it, and a new `anchor`.
2. Put that anchor on the row (`<ModernRow anchor="…">`).
3. Add to `keywords` the words that people say ("too loud", "disk full"), not
   only our own words. Cmd-K, the sidebar and `daex settings find` use one
   search (`shared/settingsSearch.ts`). A page has `keywords` too.
4. When an agent may change it, add it to `shared/settingValues.ts`. Give it an
   `ask` reason when it spends money, publishes, deletes work, changes the
   computer or widens what agents may do: the person then gets a card first.
5. Run `node apps/desktop/scripts/generate-ios-settings-catalog.mjs`. The iPhone
   reads its labels from the result.

Do not add a setting before its card shows: a link to it would open nothing.

When you move or rename a setting, keep its `id`. If a setting goes away, point
its `id` at what replaced it in `LEGACY_ENTRY_ALIASES`. An old anchor goes in
`LEGACY_HASH_ALIASES`, and an old page id in `LEGACY_TAB_ALIASES`, so old links
still open.
