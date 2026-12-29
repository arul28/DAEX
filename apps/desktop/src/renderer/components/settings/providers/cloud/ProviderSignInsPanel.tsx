/**
 * The accounts list of a one-account provider (Grok, Cursor, Droid, Copilot,
 * Kimi, Devin, Qwen, Antigravity, OpenCode, Pi, Muse): each account once, with
 * the computers it is on, and in its header the page's "Add account" (which
 * asks the computer) and, on one computer, its "Sign out". A sign-in started
 * from there opens under the header (`signIn`).
 *
 * - A row the DAEX account has a copy of has a menu to remove that copy, unless
 *   its list of computers has "Sign out everywhere"; on a
 *   cloud computer's page it can also be picked for DAEX Cloud (the choice is
 *   account-wide). A row with no copy (a GitHub CLI login, a saved key) has no
 *   actions here.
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
import { COLORS, SANS_FONT } from "../../../lanes/laneDesignTokens";
import { useProvidersPlace, useSettingsMachineScope } from "../../SettingsMachineScope";
import { signInMachineWords } from "../signInSheetParts";
import { COPILOT_REPO_LINE } from "./adeCloudSignInModel";
import { inUseCard, previousPick, signInCardGroups, signInCopies, type SignInCardModel } from "./adeCloudPageModel";
import { confirmRemoveSignIn, confirmUseOnCloud, useSignInWrites } from "./signInWrites";
import { Banner } from "../../../ui/notice/Banner";
import { usePinnedProviderLoginStatus } from "./usePinnedProviderLoginStatus";
import { useHeldWrites } from "./useHeldWrites";
import { useThisComputerPin } from "./useAdeCloudSignIns";
import { useAccountMachineNames, withMachineNames } from "./useAccountMachineNames";
import { BRAND } from "../../../../../shared/brand";
import { formatPiProviderLabel } from "../../../../../shared/modelRegistry";
import { AccountPlaces, AccountRows, AskComputersButton, choosesComputers, SAVED_ONLY, type AccountsWhere } from "../computers/AccountPlaces";
import { picksComputers } from "../computers/AccountComputersMenu";
import { countedAccounts, type SignInComputer } from "../computers/computerSignInsModel";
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
}) {
  const { pin, isThisMachine, machineName } = useSettingsMachineScope();
  const place = useProvidersPlace();
  /** The computers an account can be put on, when there is more than one. */
  const choose = choosesComputers(place, where) ? { where, ...(onSignInEach ? { onSignIn: onSignInEach } : {}) } : null;
  const pageKey = pin?.key ?? null;
  const accountPin = useThisComputerPin();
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

  // Each sign-in's computer by the name the account's machine list gives it now.
  const machineNames = useAccountMachineNames();
  const account = useMemo(
    () => (status ? { state: "ok" as const, status: withMachineNames(status, machineNames) } : { state: "loading" as const }),
    [machineNames, status],
  );
  const now = Date.now();
  const groups = useMemo(
    // A cloud computer picks which copy it uses: each is its own there.
    () => signInCardGroups(provider, account, held, now, { oneUnnamed: status?.thisComputer.cloudComputer !== true }),
    // `now` changes every render; the cards only need it when a read lands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [account, held, provider, status],
  );

  const row = status?.providers.find((entry) => entry.provider === provider) ?? null;
  // A provider the account doesn't carry (Muse) has no copies to manage: only where it is signed in.
  const carried = status != null && row?.carry === "carried";
  const cards = carried ? groups.flatMap((group) => group.cards) : [];
  const cloudComputer = status?.thisComputer.cloudComputer === true;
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
  const accountCount = where ? countedAccounts(where.accounts).length : cards.length;
  if (!signIn && !actions && !where && !cards.length && !unreadableKey) return null;

  const machineWords = signInMachineWords(isThisMachine, machineName);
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
    const here = inUseHere(card) || places.some((place) => place.computer.id === where?.computerId);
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
        note={where && !places.length ? SAVED_ONLY : null}
        badge={(
          <>
            {here && !where && cards.length > 1 ? <NoticeBadge tone="accent">In use here</NoticeBadge> : null}
            {card.expiredLine ? <NoticeBadge tone="warning">Expired</NoticeBadge> : null}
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
      >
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
      </AccountPlaces>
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
        >
          {activeCards.length ? activeCards.map((card) => renderCard(card, false)) : null}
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
      </div>
    </section>
  );
}
