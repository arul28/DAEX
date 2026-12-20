/**
 * The accounts list of a one-account provider (Grok, Cursor, Droid, Copilot,
 * Kimi, Devin, Qwen, Antigravity, OpenCode, Pi, Muse): each account once, with
 * the computers it is on, and in its header the page's "Add account" (which
 * asks the computer) and, on one computer, its "Sign out". A sign-in started
 * from there opens under the header (`signIn`).
 *
 * - On the page of one of several computers (`useProvidersPlace`), only the
 *   accounts that computer is signed in with.
 * - A row the DAEX account has a copy of has a menu to remove that copy, unless
 *   its list of computers has "Sign out everywhere"; on a
 *   cloud computer's page it can also be picked for DAEX Cloud (the choice is
 *   account-wide). A row with no copy (a GitHub CLI login, a saved key) has no
 *   actions here.
 * - Antigravity on a person's own computer: its OS keyring state (the
 *   Keychain, Credential Manager or the keyring), with "Allow on this
 *   computer" only on this computer's own page.
 * - Copilot signs in with the GitHub login, which Settings › Integrations
 *   manages: here it is only shown.
 *
 * Reads go to the page's machine (`useSettingsMachineScope().pin`), on open
 * and on `providerLogins.onChanged`, keyed on the pin's key. Writes are
 * account-wide and go through This computer, with the pin of the flow's start.
 * No timer and no poll.
 */
import React, { useCallback, useMemo, useRef } from "react";
import { UserCircle } from "@phosphor-icons/react";
import type { ProviderLoginProvider, ProviderLoginStatus } from "../../../../../shared/types/providerLogins";
import { COLORS, SANS_FONT, outlineButton } from "../../../lanes/laneDesignTokens";
import { useProvidersPlace, useSettingsMachineScope } from "../../SettingsMachineScope";
import { signInMachineWords } from "../signInSheetParts";
import { COPILOT_REPO_LINE, keyringAllowWords } from "./adeCloudSignInModel";
import { inUseCard, previousPick, signInCardGroups, signInCopies, type SignInCardModel } from "./adeCloudPageModel";
import { confirmRemoveSignIn, confirmUseOnCloud, useSignInWrites } from "./signInWrites";
import { useAllowAntigravityKeychain } from "./useAllowKeychain";
import { Banner } from "../../../ui/notice/Banner";
import { usePinnedProviderLoginStatus } from "./usePinnedProviderLoginStatus";
import { useHeldWrites } from "./useHeldWrites";
import { useThisComputerPin } from "./useAdeCloudSignIns";
import { useAccountMachineNames, withMachineNames } from "./useAccountMachineNames";
import { BRAND } from "../../../../../shared/brand";
import { formatPiProviderLabel } from "../../../../../shared/modelRegistry";
import { AccountPlaces, AccountRows, AskComputersButton, SAVED_ONLY, type AccountsWhere } from "../computers/AccountPlaces";
import { picksComputers } from "../computers/AccountComputersMenu";
import { accountTitle, computerRow, countedAccounts, originNames, type LiveSignIn, type SignInComputer } from "../computers/computerSignInsModel";
import { CardOverflowMenu } from "./accountCardParts";
import { NoticeBadge } from "../../../ui/notice/NoticeParts";

const noteStyle: React.CSSProperties = { fontSize: 12, fontFamily: SANS_FONT, color: COLORS.textMuted, lineHeight: 1.45 };

export function ProviderSignInsPanel({
  provider,
  providerLabel,
  signIn = null,
  actions = null,
  onSignInEach = null,
  where = null,
  live,
}: {
  provider: ProviderLoginProvider;
  providerLabel: string;
  /** A sign-in the page started (on any computer). Stays mounted: it can hold an open sheet. */
  signIn?: React.ReactNode;
  /** The header's buttons: "Add account", and "Sign out" on one computer. */
  actions?: React.ReactNode;
  /** Signs in on computers the login can't be copied to (a checked computer in an account's list). */
  onSignInEach?: ((computers: readonly SignInComputer[]) => void) | null;
  /** The computers each account is on. */
  where?: AccountsWhere | null;
  /** The provider's own answer on the page's computer. */
  live: LiveSignIn | null;
}) {
  const { machineId, pin, isThisMachine, machineName } = useSettingsMachineScope();
  const place = useProvidersPlace();
  const oneComputer = place === "computer";
  /** The computers an account can be put on, when there is more than one. */
  const choose = place === "everywhere" && where && where.computers.length > 1 ? { where, ...(onSignInEach ? { onSignIn: onSignInEach } : {}) } : null;
  const pageKey = pin?.key ?? null;
  const { accountPin, keyringIsThisComputer } = useThisComputerPin();
  const { held, hold } = useHeldWrites();

  // ── The page machine's read ──
  const { status, apply: applyPageStatus, refresh } = usePinnedProviderLoginStatus({
    provider,
    pin,
    warning: "[providers] reading the account's sign-ins for this page failed",
  });

  // ── Writes: through This computer; its status is this page's only when the page is This computer ──
  const pageKeyRef = useRef(pageKey);
  pageKeyRef.current = pageKey;
  const { busy, runWrite } = useSignInWrites({
    keyRef: pageKeyRef,
    onStatus: useCallback((next: ProviderLoginStatus | undefined, keyAtStart: string | null) => {
      // The write answered from This computer: that status is this page's only on This computer's page.
      if (next && isThisMachine) applyPageStatus(keyAtStart, next);
      else refresh();
    }, [applyPageStatus, isThisMachine, refresh]),
    warning: "[providers] changing a sign-in from a computer's page failed",
  });
  const { allowing, allow } = useAllowAntigravityKeychain(runWrite, accountPin);

  // Each sign-in's computer by the name the account's machine list gives it now.
  const machineNames = useAccountMachineNames();
  const account = useMemo(
    () => (status ? { state: "ok" as const, status: withMachineNames(status, machineNames) } : { state: "loading" as const }),
    [machineNames, status],
  );
  const now = Date.now();
  const groups = useMemo(
    // One computer's own page has that computer's copy, and a cloud one picks which it uses: each is its own there.
    () => signInCardGroups(provider, account, held, now, { oneUnnamed: !oneComputer && status?.thisComputer.cloudComputer !== true }),
    // `now` changes every render; the cards only need it when a read lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [account, held, oneComputer, provider, status],
  );

  const row = status?.providers.find((entry) => entry.provider === provider) ?? null;
  // A provider the account doesn't carry (Muse) has no copies to manage: only where it is signed in.
  const carried = status != null && row?.carry === "carried";
  // One computer's own page: what that computer itself is signed in with, from its own read.
  const computer: SignInComputer = { id: machineId, name: machineName, kind: isThisMachine ? "this" : "own", online: true, lastSeenAt: null, machineKey: null, platform: "unknown" };
  const hereNow = oneComputer && status
    ? computerRow(provider, computer, { state: "ok", status, instances: null }, status, originNames(machineNames), now, live).held
    : [];
  const heldAs = (card: SignInCardModel) => hereNow.find((entry) => entry.keys.some((key) => card.keys.includes(key)));
  const cards = (carried ? groups.flatMap((group) => group.cards) : [])
    .filter((card) => !oneComputer || heldAs(card) != null);
  // A sign-in the account has no copy of.
  const uncopied = hereNow.filter((entry) => !cards.some((card) => heldAs(card) === entry));
  const cloudComputer = status?.thisComputer.cloudComputer === true;
  // Show the Keychain footer when Antigravity holds an uncopied OS-keyring
  // login (`os_store`) OR was previously copied from the keyring (`allowedAt`
  // set, keeping "Copy again" available to resync a newer keyring-only login).
  // Hide it for file-store / synced logins that never used the OS keyring.
  const keychain = carried && provider === "antigravity"
    && (row?.local.state === "os_store" || row?.keychain?.allowedAt != null)
    ? row.keychain ?? null
    : null;
  // This computer's copy in the account can't be read here (another key wrote it, or a newer DAEX):
  // capture keeps it, so the person removes it, and this computer saves its own sign-in again.
  const unreadableKey = carried && row.local.state === "account_unreadable" ? row.local.key : null;
  /** The computers a card's account is on. */
  const accountOf = (card: SignInCardModel) => where?.accounts.find((entry) => entry.keys.some((key) => card.keys.includes(key)));
  const matched = new Set(cards.map(accountOf));
  const elsewhere = where?.accounts.filter((account) => !matched.has(account)) ?? [];
  // Keep active accounts (on at least one computer) above saved-only unused copies.
  const activeCards = where ? cards.filter((card) => (accountOf(card)?.places.length ?? 0) > 0) : cards;
  const unusedCards = where ? cards.filter((card) => (accountOf(card)?.places.length ?? 0) === 0) : [];
  const accountCount = where ? countedAccounts(where.accounts).length : cards.length + uncopied.length;
  // Nothing to show: no sign-in to offer, no account anywhere, no keyring to allow.
  if (!signIn && !actions && !where && !cards.length && !uncopied.length && !keychain && !unreadableKey) return null;

  const machineWords = signInMachineWords(isThisMachine, machineName);
  const keyringWords = keyringAllowWords(keychain?.store);
  // A login only this computer's OS store has, with no copy in the account. Its
  // row carries the one click that reads it and saves it to the account:
  // "Show account" while DAEX can't name it, "Use on other computers" once agy
  // has named it. The button is only ever on This computer's row, so a macOS
  // prompt it starts is on the screen in front of the person, and the row says so.
  const canCopyKeychain = keychain != null && !keychain.allowedAt && isThisMachine && keyringIsThisComputer && keychain.canAllow;
  const keychainHere = (entry: { kind: string; keys: readonly string[] }) => entry.kind === "account" && entry.keys.length === 0;
  const keychainRow = canCopyKeychain && where
    ? where.accounts.find((entry) => keychainHere(entry) && entry.places.some((place) => place.own && place.computer.kind === "this")) ?? null
    : null;
  // One computer's own list: its login has no account row, so the button goes on the sign-in's own row.
  const keychainUncopied = canCopyKeychain && !where ? uncopied.find(keychainHere) ?? null : null;
  const keychainNamed = keychainRow ? keychainRow.named : keychainUncopied?.name != null;
  const promptWords = keychain?.store === "keychain" ? " macOS asks you to allow it first."
    : keychain?.store === "keyring" ? " Your keyring may ask you to unlock it."
      : "";
  const keychainWords = keychainNamed
    ? `Kept in ${keyringWords.where}. To use it on your other computers too, ${BRAND.NAME} saves a copy to your ${BRAND.NAME} account.${promptWords}`
    : `Kept in ${keyringWords.where}, which ${BRAND.NAME} opens only when you ask. Show account saves it to your ${BRAND.NAME} account, so you see the email and your other computers can use it.${promptWords}`;
  const keychainLabel = keychainNamed ? "Use on other computers" : "Show account";
  const keychainButton = canCopyKeychain ? (
    <button
      type="button"
      className="kit-btn"
      data-size="sm"
      disabled={allowing}
      aria-busy={allowing || undefined}
      aria-label={keyringWords.aria}
      onClick={() => allow(keychain?.store)}
    >
      {allowing ? keyringWords.waiting : keychainLabel}
    </button>
  ) : null;
  // The box under the list: a copy is in the account ("Copy again"), or one computer's list with no row for the button.
  const keychainBox = keychain != null && (keychain.allowedAt != null || (canCopyKeychain && !where && !keychainUncopied));
  const inUseHere = (card: SignInCardModel): boolean => {
    if (!cloudComputer) return row?.local.key != null && card.keys.includes(row.local.key);
    const applied = (status?.applied ?? []).find((entry) => entry.place === card.place);
    return applied?.state === "applied" && applied.key != null && card.keys.includes(applied.key);
  };

  const pickOnCloud = (card: SignInCardModel) => {
    const current = inUseCard(groups, card.place);
    void confirmUseOnCloud({
      provider,
      key: card.key,
      slot: card.slot,
      name: card.name,
      current: current ? { key: current.key, name: current.name } : null,
      previous: previousPick(account, card.place),
      place: card.place,
      busyId: `use:${card.key}`,
      pin: accountPin,
      runWrite,
    });
  };

  /**
   * What each Remove takes: the copy this one computer has, one copy of several
   * that name nobody (they can be different accounts), or the whole account the
   * card names.
   */
  const removable = (card: SignInCardModel): SignInCardModel[] => {
    if (oneComputer) return signInCopies(card, account, now).filter((copy) => heldAs(card)?.keys.includes(copy.key));
    return card.named || card.keys.length === 1 ? [card] : signInCopies(card, account, now);
  };
  /** "This computer" is the one in front of the person; the read is of the page's. */
  const fromThis = (card: SignInCardModel) => isThisMachine && card.originIsThisComputer;

  const renderCard = (card: SignInCardModel, unused = false) => {
    const accountHere = accountOf(card);
    const places = accountHere?.places ?? [];
    const copies = removable(card);
    const group = provider === "pi" ? formatPiProviderLabel(card.slot) : null;
    const title = card.named ? [card.title, group].filter(Boolean).join(" · ") : group ?? (card.expiredLine ? "Sign-in" : card.title);
    // Pi holds one sign-in per model provider, and its local state names only one of them.
    const here = oneComputer || inUseHere(card) || places.some((place) => place.computer.id === where?.computerId);
    const pick = choose && accountHere && picksComputers(provider, accountHere) ? { ...choose, account: accountHere } : null;
    // Its list of computers has "Sign out everywhere", which takes the saved copy too.
    const endsInList = pick != null && provider !== "copilot" && status != null && status.thisComputer.capture !== "off";
    const removeCopy = (copy: SignInCardModel) => {
      void confirmRemoveSignIn({
        keys: copy.keys,
        name: copy.named ? copy.name : null,
        providerLabel,
        origin: copy.origin,
        originIsThisComputer: fromThis(copy),
        savedAt: copy.savedAt,
        inUse: copy.inUse,
        pin: accountPin,
        hold,
        runWrite,
      });
    };
    return (
      <AccountPlaces
        key={card.key}
        provider={provider}
        account={title}
        title={title}
        unused={unused}
        places={places}
        choose={pick}
        note={heldAs(card)?.how ?? (where && !places.length ? SAVED_ONLY : null)}
        badge={(
          <>
            {here && !where && !oneComputer && cards.length > 1 ? <NoticeBadge tone="accent">In use here</NoticeBadge> : null}
            {card.expiredLine ? <NoticeBadge tone="warning">Expired</NoticeBadge> : null}
          </>
        )}
        actions={(
          <>
            {cloudComputer && !here && !card.inUse && card.on ? (
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                disabled={busy.has(`use:${card.key}`)}
                aria-busy={busy.has(`use:${card.key}`) || undefined}
                aria-label={`Use ${card.title} on ${BRAND.CLOUD_NAME}`}
                onClick={() => pickOnCloud(card)}
              >
                Use on {BRAND.CLOUD_NAME}
              </button>
            ) : null}
            {unused && copies.length === 1 ? (
              <button
                type="button"
                className="ade-onpc-remove"
                disabled={card.keys.some((key) => busy.has(`remove:${key}`))}
                aria-label={`Remove ${title} from ${BRAND.NAME} account`}
                onClick={() => removeCopy(copies[0]!)}
              >
                Remove
              </button>
            ) : endsInList ? null : (
              <CardOverflowMenu
                title={title}
                busy={busy.has(`use:${card.key}`) || card.keys.some((key) => busy.has(`remove:${key}`))}
                items={copies.map((copy) => ({
                  id: copy.key,
                  label: copies.length > 1
                    ? `Remove the copy from ${fromThis(copy) ? "this computer" : copy.origin}${copy.savedAt ? ` (${copy.savedAt})` : ""}`
                    : `Remove from ${BRAND.NAME} account`,
                  danger: true,
                  onSelect: () => removeCopy(copy),
                }))}
              />
            )}
          </>
        )}
        // Its list of computers says the rest.
        lines={pick && !card.expiredLine ? null : (
          <>
            {/* The computers above say it. */}
            {places.length ? null : <span>{card.sourceLine}</span>}
            {card.renewedLine ? <span>{card.renewedLine}</span> : null}
            {card.renewsNowLine ? <span>{card.renewsNowLine}</span> : null}
            {card.expiredLine ? <span style={{ color: COLORS.warning }}>{card.expiredLine}.</span> : null}
            {cloudComputer || here || pick ? null : <span>To use it here, sign in on {machineWords}.</span>}
          </>
        )}
      />
    );
  };

  return (
    <section className="kit-card" data-testid="provider-sign-ins-panel" data-provider={provider}>
      <header className="kit-card-head">
        <UserCircle size={14} />
        Accounts
        {accountCount ? <span className="kit-card-head-count">{accountCount}</span> : null}
        {where || actions ? (
          <span className="ade-pv-accounts-actions">
            {where ? <AskComputersButton where={where} /> : null}
            {actions}
          </span>
        ) : null}
      </header>
      {signIn}
      <div className="kit-card-body ade-accounts-body">
        {unreadableKey ? (
          <Banner
            layout="inline"
            model={{
              id: `sign-in-unreadable-${unreadableKey}`,
              tone: "warning",
              title: `${BRAND.NAME} can't read this computer's ${providerLabel} sign-in in your account.`,
              detail: `Remove it, and ${BRAND.NAME} saves this computer's sign-in again.`,
              actions: [{
                label: "Remove from account",
                busy: busy.has(`remove:${unreadableKey}`),
                onClick: () => {
                  void confirmRemoveSignIn({
                    keys: [unreadableKey],
                    providerLabel,
                    origin: "this computer",
                    originIsThisComputer: true,
                    name: null,
                    savedAt: null,
                    inUse: false,
                    pin: accountPin,
                    hold,
                    runWrite,
                  });
                },
              }],
            }}
          />
        ) : null}
        <AccountRows
          provider={provider}
          accounts={elsewhere}
          where={where}
          choose={choose}
          extra={keychainRow ? (entry) => (entry === keychainRow ? { actions: keychainButton, subtitle: keychainWords } : null) : null}
        >
          {activeCards.length || uncopied.length ? [...uncopied.map((entry) => (
            <AccountPlaces
              key={entry.id}
              provider={provider}
              account={accountTitle(entry)}
              title={accountTitle(entry)}
              subtitle={entry === keychainUncopied ? keychainWords : entry.note}
              places={[]}
              note={entry.how}
              actions={entry === keychainUncopied ? keychainButton : null}
            />
          )), ...activeCards.map((card) => renderCard(card, false))] : null}
        </AccountRows>
        {unusedCards.length ? (
          <div className="ade-onpc-saved-group">
            <span className="ade-onpc-group-label">Saved in your account, not in use</span>
            <div className="ade-onpc-rest">
              {unusedCards.map((card) => renderCard(card, true))}
            </div>
          </div>
        ) : null}
        {provider === "copilot" && cards.length > 0 ? <span style={noteStyle}>{COPILOT_REPO_LINE}</span> : null}
        {provider === "pi" ? <span style={noteStyle}>Pi's Claude sign-in stays on each computer.</span> : null}
        {keychain && keychainBox ? (
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", borderTop: `1px solid ${COLORS.borderMuted}`, paddingTop: 12 }}>
            <span style={{ ...noteStyle, flex: "1 1 240px" }}>
              {/* Only this computer's ADE can ask its OS keyring; another computer's page says where to do it. */}
              {isThisMachine ? (keychain.allowedAt ? keychain.message : keychainWords) : `Allow it on ${machineName}. ${BRAND.NAME} reads a computer's OS keyring only on that computer.`}
            </span>
            {isThisMachine && keyringIsThisComputer && keychain.canAllow ? (
              <button
                type="button"
                disabled={allowing}
                aria-busy={allowing || undefined}
                aria-label={keyringWords.aria}
                onClick={() => allow(keychain?.store)}
                style={outlineButton({ height: 28, padding: "0 11px", fontSize: 12 })}
              >
                {/* A copy is in the account: copying again is only for a newer sign-in here. */}
                {allowing ? keyringWords.waiting : keychain.allowedAt ? "Copy again" : keychainLabel}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
