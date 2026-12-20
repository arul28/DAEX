/**
 * One account's computers, and the way to change them: what each checkmark
 * shows, and what a click does on that computer (`provider_logins.setOnComputer`
 * through its own pin; a computer that is off gets it through the account).
 *
 * A checkmark moves at once and goes back when the change could not be made;
 * the row says why. Nothing here runs a provider's logout, except for Claude,
 * whose login is only ever on the one computer. A Claude account with a
 * verified Claude pass goes to a computer as that pass (no sign-in there), and
 * unchecking it stops the pass there; the pass itself stays in the account.
 */
import { useEffect, useRef, useState } from "react";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { isClaudePassAccountId, isClaudePassKey, type ProviderLoginChange, type ProviderLoginKeyringStore, type ProviderLoginProvider, type ProviderLoginSignIn } from "../../../../../shared/types/providerLogins";
import { DAEX_CLOUD_WHERE_KEY } from "../../../../../shared/whereScope";
import { isUnsupportedAdeActionError } from "../../../../../shared/codedError";
import { isProviderInstanceProvider, type ProviderInstance } from "../../../../../shared/types/providerInstances";
import { BRAND } from "../../../../../shared/brand";
import { ipcErrorMessage } from "../../../../lib/format";
import { accountReadStamp, isAccountReadCurrent, onAccountScopeChange } from "../../../../state/accountScopedStorage";
import { catalogRefreshProviderOf, refreshRuntimeCatalogsForMachine } from "../../../shared/ModelPicker/sharedCatalogFetch";
import { showToast } from "../../../app/toast/toastStore";
import { checkboxConfirmDialog, confirmDialog } from "../../../ui/dialog";
import { pinnedProviderInstances } from "../accounts/useProviderInstances";
import { keyringWords } from "../cloud/adeCloudSignInModel";
import { confirmKeyringPrompt, keyringAskLine, keyringAsks } from "../cloud/keychainPrompt";
import type { AccountsWhere } from "./AccountPlaces";
import { accountOfInstance, chosenFor, computerLabel, computerWords, isLocalOnlyAccount, signInsOf, UNKNOWN_ACCOUNT, signsInOnEach, type ProviderAccount, type SignInComputer } from "./computerSignInsModel";

/** A switched login file follows within a pass or two. */
const FINISHING_MS = 6_000;

/** A switch can finish after the menu's follow-up read. Listen on the
 * destination until that account arrives or leaves, even if Settings closes.
 * Stop listening if we lose the account or the computer never answers. */
function followLoginSwitch(
  pin: OpenProjectBinding | null,
  provider: ProviderLoginProvider,
  keys: readonly string[],
  on: boolean,
  completed: () => void,
): void {
  const bridge = window.ade?.providerLogins;
  if (!bridge?.onChanged || !bridge.status || !keys.length) return;
  let stopped = false;
  const stop = () => {
    stopped = true;
    unsubscribe();
    offAccount();
    window.clearTimeout(deadline);
  };
  const check = () => {
    void bridge.status({ provider }, pin).then((status) => {
      if (stopped) return;
      const local = status.providers.find((row) => row.provider === provider)?.local;
      if (!local) return;
      // Saved Codex accounts also appear on computers that have no copy.
      const extra = provider === "codex" && status.codexAccounts?.some((entry) =>
        entry.instanceId != null && keys.includes(entry.key));
      if (!extra && (local.state === "settling" || local.state === "not_checked")) return;
      const present = Boolean(extra || (local.key && keys.includes(local.key)));
      if (present !== on) return;
      stop();
      completed();
    }).catch(() => undefined);
  };
  const unsubscribe = bridge.onChanged(check, pin);
  const deadline = window.setTimeout(stop, 60_000);
  const offAccount = onAccountScopeChange(stop);
  check();
}

export type AccountComputerRow = {
  computer: SignInComputer;
  on: boolean;
  status: string;
  /** It can't be changed from here; `status` says why. */
  fixed: boolean;
  busy: boolean;
  problem: boolean;
};

type Moving = { on: boolean } | { problem: string };

const chatsWords = (count: number) => (count === 1 ? "1 chat or terminal is" : `${count} chats and terminals are`);

/** The brain's words are about the computer it runs on. */
const onComputer = (message: string, computer: SignInComputer) =>
  (computer.kind === "this" ? message : message.replace(/\bthis computer\b/gi, computerLabel(computer)));

function rivalStatus(rival: ProviderAccount | undefined): string | null {
  if (!rival) return null;
  if (rival.named) return `Signed in as ${rival.title}`;
  if (rival.kind === "key") return "Using saved API key";
  return isLocalOnlyAccount(rival) ? UNKNOWN_ACCOUNT : "Signed in with another account";
}

/** Asks the person what the change needs, and makes it. Null: the person said no. */
export async function answerChange(
  {
    title,
    providerLabel,
    where,
    Who,
    inUseConfirmLabel = "Sign out anyway",
  }: { title: string; providerLabel: string; where: string; Who: string; inUseConfirmLabel?: string },
  send: (more: { replace?: boolean; evenIfInUse?: boolean }) => Promise<{ change?: ProviderLoginChange }>,
): Promise<ProviderLoginChange | null> {
  const more: { replace?: boolean; evenIfInUse?: boolean } = {};
  const targetAccount = Who === "This account" ? "this account" : Who;
  for (;;) {
    const answer = (await send(more)).change;
    if (!answer) throw new Error(`Update ${BRAND.NAME} on ${where} to change this.`);
    if (answer.result === "in_use" && !more.evenIfInUse) {
      const switching = more.replace === true;
      const ok = await confirmDialog(
        switching
          ? {
              title: `Switch ${providerLabel} on ${where}?`,
              message: `${chatsWords(answer.chats ?? 1)} using ${providerLabel} there now. Running turns finish on the current account, then continue with ${targetAccount}.`,
              confirmLabel: "Switch anyway",
              destructive: false,
            }
          : {
              title,
              message: `${chatsWords(answer.chats ?? 1)} using ${providerLabel} there now. They stop working until it is signed in again.`,
              confirmLabel: inUseConfirmLabel,
              destructive: true,
            },
      );
      if (!ok) return null;
      more.evenIfInUse = true;
    } else if (answer.result === "other_account" && !more.replace) {
      const hasNamed = Boolean(answer.otherAccount?.trim());
      const untrackedLocal = answer.otherAccountUntracked ?? (!hasNamed && /isn't in your account/i.test(answer.message));
      const current = hasNamed ? answer.otherAccount : "another account";
      const message = untrackedLocal
        ? `It has a local login that isn't synced to your account, and ${providerLabel} holds one account at a time. ${Who} replaces it.`
        : `It uses ${current} now, and ${providerLabel} holds one account at a time. ${Who} takes its place.`;
      const ok = await confirmDialog({
        title: `Switch ${providerLabel} on ${where}?`,
        message,
        confirmLabel: untrackedLocal ? "Replace login" : "Switch account",
      });
      if (!ok) return null;
      more.replace = true;
    } else {
      return answer;
    }
  }
}

/** The copy to send: the newest. */
function bestKey(signIns: readonly ProviderLoginSignIn[], account: ProviderAccount): { key: string; slot: string | null } | null {
  const newest = signIns.slice().sort((a, b) => (b.renewedAt ?? b.capturedAt ?? "").localeCompare(a.renewedAt ?? a.capturedAt ?? ""))[0];
  return newest ? { key: newest.key, slot: newest.slot } : account.keys[0] ? { key: account.keys[0], slot: null } : null;
}

export const STOP_CLAUDE_PASS_IN_USE_LABEL = "Stop using anyway";

/** Confirmation dialog before removing an opted-in Claude pass from one computer. */
export function confirmStopClaudePass({
  who,
  where,
  isThisComputer,
}: {
  who: string;
  where: string;
  isThisComputer: boolean;
}): Promise<boolean> {
  return confirmDialog({
    title: `Stop using Claude pass on ${where}?`,
    message: `${who} will no longer use your Claude pass ${isThisComputer ? "here" : "there"}. Your pass stays in your account and on ${BRAND.CLOUD_NAME}.`,
    confirmLabel: "Stop using",
  });
}

export function useAccountComputers({ where, account, providerLabel, shown, onSignIn }: {
  where: AccountsWhere;
  account: ProviderAccount;
  providerLabel: string;
  /** The list is open, so its row says what went wrong. */
  shown: boolean;
  /** Start a sign-in to this account on each of these, one after another. */
  onSignIn: (computers: readonly SignInComputer[]) => void;
}): {
  rows: AccountComputerRow[];
  toggle: (row: AccountComputerRow) => void;
  /** Checked, and waiting for a sign-in of their own. */
  picked: readonly SignInComputer[];
  /** Null: this account has no copies to end. */
  signOutEverywhere: (() => void) | null;
  /** Claude: the verified pass a check puts on a computer, in place of a sign-in there. */
  claudePassKey: string | null;
} {
  const { provider, computers, signIns } = where;
  const [moving, setMoving] = useState<ReadonlyMap<string, Moving>>(new Map());
  const [picks, setPicks] = useState<ReadonlySet<string>>(new Set());
  const shownRef = useRef(shown);
  shownRef.current = shown;
  // A list closed without signing in forgets what was checked.
  useEffect(() => {
    if (!shown) setPicks(new Set());
  }, [shown]);

  const here = computers.find((computer) => computer.kind === "this") ?? null;
  /** The account in a sentence, and at its start. Some sign-ins name nobody. */
  const named = account.named || account.kind === "github";
  const [who, Who] = named ? [account.title, account.title] : ["this account", "This account"];
  const copies = signInsOf(signIns.account, provider).filter((signIn) => account.keys.includes(signIn.key));
  const placeOf = new Map(account.places.map((place) => [place.computer.id, place]));
  const copied = !signsInOnEach(provider);
  /** Why nothing can be copied now (signed out, no DAEX Cloud, sign-ins off). */
  const copyOff = copied && signIns.account?.thisComputer.capture === "off" ? signIns.account.thisComputer.message : null;
  const extraOnly = copies.length > 0 && copies.every((copy) => copy.slot === "extra" && provider === "codex");
  /** A Claude account's verified pass: a check carries it there at once (`computerSignInsModel`). */
  const claudePassKey = provider === "claude" ? account.keys.find(isClaudePassKey) ?? null : null;
  const usesPass = (computerId: string) => Boolean(claudePassKey && !placeOf.get(computerId)?.own);
  const movingStatus = (computerId: string, on: boolean) => {
    if (usesPass(computerId)) return on ? "Adding Claude pass…" : "Stopping Claude pass…";
    return on ? "Signing in…" : "Signing out…";
  };
  const passEntry = claudePassKey ? signIns.account?.claudePasses?.find((pass) => pass.key === claudePassKey) : undefined;
  /** The computers chosen for the pass, as the account last said; undefined when it doesn't say. */
  const passMachines = passEntry && !passEntry.unreadable ? passEntry.onMachines : undefined;
  /** Another account in the one place that a tool (or DAEX Cloud) has for it. */
  const rivalOn = (computer: SignInComputer) => (computer.kind !== "cloud" && isProviderInstanceProvider(provider) ? undefined : where.accounts.find((other) =>
    other !== account && (other.group === account.group || other.kind === "key") && other.places.some((place) => place.computer.id === computer.id)));

  const rowOf = (computer: SignInComputer): AccountComputerRow => {
    const place = placeOf.get(computer.id);
    const row = (on: boolean, status: string, fixed = false): AccountComputerRow => ({ computer, on, status, fixed, busy: false, problem: false });
    const held = place != null;
    if (copyOff) return row(held, place?.how ?? "Not signed in", true);
    if (computer.kind === "cloud") {
      if (provider === "copilot") return row(held, place?.how ?? "Uses your GitHub login", true);
      return extraOnly ? row(false, "Uses your main Codex account", true) : row(held, place?.how ?? "Not used there");
    }
    const read = signIns.reads.get(computer.id) ?? { state: "loading" as const };
    if (read.state === "loading") return row(held, "Checking…", true);
    if (read.state === "ok") {
      if (provider !== "claude" && !read.status.offHere) return row(held, `Update ${BRAND.NAME} there to change this`, true);
      const off = read.status.offHere?.find((entry) => (provider === "copilot" ? entry.provider === provider : account.keys.includes(entry.key) && !entry.removed));
      if (off) return row(false, provider === "copilot" ? `${BRAND.NAME} doesn't use it there` : "Signing out…");
      const brokenHere = !held && read.instances?.some((entry) =>
        entry.provider === provider
        && entry.loginBroken === true
        && accountOfInstance([account], entry, computer.id) === account);
      const rival = !held ? rivalOn(computer) : undefined;
      const otherStatus = rivalStatus(rival);
      return row(held, place?.how ?? (brokenHere ? "Needs a new sign-in" : otherStatus ?? "Not signed in"));
    }
    const away = computer.online ? "Can't be reached now" : "Offline";
    // A pass is chosen in the account, so a computer that is off picks it up when it's back.
    if (usesPass(computer.id) && computer.machineKey) {
      const chosenPass = passMachines?.includes(computer.machineKey);
      if (held) return passMachines && !chosenPass ? row(false, "Stops using Claude pass when it's back online") : row(true, place.how);
      return chosenPass ? row(true, "Uses Claude pass when it's back online") : row(false, away);
    }
    if (!copied || !computer.machineKey) return row(held, `${away}. Change it when it's back`, true);
    const chosen = chosenFor(copies, computer.machineKey);
    if (held) return chosen === false ? row(false, "Signs out when it's back online") : row(true, place.how);
    // It keeps the account it has, so this one would not go there.
    if (rivalOn(computer)) return row(false, `${away}, with another account`, true);
    return chosen ? row(true, "Signs in when it's back online") : row(false, away);
  };

  const rows = computers
    // Claude on DAEX Cloud is a Claude pass, which has its own row; Muse signs in on the cloud computer itself.
    .filter((computer) => computer.kind !== "cloud" || (provider !== "claude" && provider !== "muse"))
    .map((computer) => {
      const row = rowOf(computer);
      const move = moving.get(computer.id);
      if (!move) return !row.on && !row.fixed && picks.has(computer.id) ? { ...row, on: true, status: "Sign in below" } : row;
      return "problem" in move
        ? { ...row, status: move.problem, problem: true }
        : { ...row, on: move.on, status: movingStatus(computer.id, move.on), busy: true };
    });

  const settle = (id: string, move: Moving | null) => setMoving((current) => {
    const next = new Map(current);
    if (move) next.set(id, move);
    else next.delete(id);
    return next;
  });

  const change = (computer: SignInComputer, title: string, send: Parameters<typeof answerChange>[1], inUseConfirmLabel?: string) =>
    answerChange({ title, providerLabel, where: computerWords(computer), Who, ...(inUseConfirmLabel ? { inUseConfirmLabel } : {}) }, send);

  /**
   * Antigravity signed in on that computer with a login of its own the account
   * has no copy of (an OS-store login agy named, so it shares this account's
   * row): removing a copy doesn't touch it, only signing out there ends it.
   */
  const ownUncopied = (computer: SignInComputer): boolean => {
    if (provider !== "antigravity" || !placeOf.get(computer.id)?.own) return false;
    const read = signIns.reads.get(computer.id);
    const local = read?.state === "ok" ? read.status.providers.find((entry) => entry.provider === provider)?.local : undefined;
    return local != null && (local.key == null || !account.keys.includes(local.key));
  };

  /** `pass`: the Claude pass to start or stop there, in place of a copy of the account. */
  const write = async (computer: SignInComputer, on: boolean, pass: string | null = null): Promise<ProviderLoginChange | null> => {
    const bridge = window.ade?.providerLogins;
    // No key: the computer signs its own login out (`setOnComputer` with no copy named).
    const best = pass ? { key: pass, slot: null } : !on && ownUncopied(computer) ? null : bestKey(copies, account);
    // A computer that answers changes itself; any other is told through the account, from one that answers.
    const direct = computer.kind !== "cloud" && signIns.reads.get(computer.id)?.state === "ok" ? signIns.reach(computer.id) : null;
    const via = direct ?? (here ? signIns.reach(here.id) : null) ?? computers.map((other) => signIns.reach(other.id)).find(Boolean);
    if (!via || !bridge?.setOnComputer) throw new Error(`${BRAND.NAME} couldn't reach a computer to make this change. Try again.`);
    // Only the computer itself can sign out a login the account has no copy of: never relayed (another
    // computer would fill in a key of its own and change that account instead).
    if (!best && !direct) throw new Error(`${computerLabel(computer)} can't be reached now. Try again when it's online.`);
    const machineKey = computer.kind === "cloud" ? DAEX_CLOUD_WHERE_KEY : direct ? null : computer.machineKey;
    const rival = on && computer.kind === "cloud" ? rivalOn(computer) : undefined;
    if (rival) {
      const ok = await confirmDialog({
        title: `Use ${who} on ${BRAND.CLOUD_NAME}?`,
        message: `${BRAND.CLOUD_NAME} uses ${rival.kind === "key" ? "your saved key" : rival.named ? rival.title : "another account"} for ${providerLabel} now. The next message in each cloud chat uses ${who}.`,
        confirmLabel: "Use it",
      });
      if (!ok) return null;
    }
    const done = await change(computer, pass ? `Stop using Claude pass on ${computerWords(computer)}?` : `Sign out of ${providerLabel} on ${computerWords(computer)}?`, (more) =>
      bridge.setOnComputer({ provider, key: best?.key ?? null, on, machineKey, ...more }, via.pin), pass ? STOP_CLAUDE_PASS_IN_USE_LABEL : undefined);
    if (rival && best && done?.result === "done") await bridge.use({ provider, ...best }, via.pin);
    return done;
  };

  /** Claude's login is only on that computer, so signing out there is its own sign-out. */
  const signOutClaude = async (computer: SignInComputer): Promise<boolean> => {
    const read = signIns.reads.get(computer.id);
    const reach = signIns.reach(computer.id);
    const instance: ProviderInstance | undefined = read?.state === "ok"
      ? read.instances?.find((entry) =>
          entry.provider === provider
          && !isClaudePassAccountId(entry.id)
          && accountOfInstance(where.accounts, entry, computer.id) === account)
      : undefined;
    const api = reach ? pinnedProviderInstances(reach.pin) : null;
    if (!instance || !api) throw new Error(`Open ${computerLabel(computer)} to sign out there.`);
    const ok = await confirmDialog({
      title: `Sign out of ${providerLabel} on ${computerWords(computer)}?`,
      message: `To use ${who} there again, you sign in again. Chats that use it there stop working until then.`,
      confirmLabel: "Sign out",
      destructive: true,
    });
    if (ok) {
      await api.signOut({ id: instance.id });
      // If this computer also had a saved Claude pass opt-in for the same
      // account (stepped aside while the native login existed), clear it so
      // the next reconcile does not re-enable the computer behind the user.
      const passOptedIn = claudePassKey && (!computer.machineKey || !passMachines || passMachines.includes(computer.machineKey));
      const bridge = window.ade?.providerLogins;
      if (passOptedIn && bridge?.setOnComputer) {
        let optOutError: string | null = null;
        try {
          const optOut = (await bridge.setOnComputer(
            { provider: "claude", key: claudePassKey, on: false, machineKey: null, evenIfInUse: true },
            reach?.pin ?? null,
          )).change;
          if (!optOut) {
            optOutError = `Update ${BRAND.NAME} on ${computerLabel(computer)} to change this.`;
          } else if (optOut.result === "failed" || optOut.result === "in_use" || optOut.result === "other_account") {
            optOutError = onComputer(optOut.message, computer);
          }
        } catch (error) {
          optOutError = isUnsupportedAdeActionError(error)
            ? `Update ${BRAND.NAME} on ${computerLabel(computer)} to change this.`
            : ipcErrorMessage(error) || "Try again.";
        }
        if (optOutError) {
          await signIns.askAgain([computer.id, ...(here ? [here.id] : [])]).catch(() => undefined);
          throw new Error(`Signed out on ${computerLabel(computer)}, but couldn't turn off your Claude pass there: ${optOutError}`);
        }
      }
    }
    return ok;
  };

  const run = async (computer: SignInComputer, on: boolean, work: () => Promise<ProviderLoginChange | null>) => {
    settle(computer.id, { on });
    const stamp = accountReadStamp();
    const target = signIns.reach(computer.id);
    const asked = [computer.id, ...(here ? [here.id] : [])];
    try {
      const done = await work();
      if (!isAccountReadCurrent(stamp)) return settle(computer.id, null);
      if (done?.result === "sign_in_there") {
        settle(computer.id, null);
        onSignIn([computer]);
        return;
      }
      if (done?.result === "failed" || done?.result === "in_use" || done?.result === "other_account") throw new Error(onComputer(done.message, computer));
      const refreshModels = () => target && refreshRuntimeCatalogsForMachine(target.pin, {
        refreshProvider: catalogRefreshProviderOf(provider),
        revalidateStatus: true,
      });
      let refreshed: Promise<void> | null = null;
      if (done?.result === "finishing") {
        if (target) followLoginSwitch(target.pin, provider, account.keys, on, () => {
          if (!isAccountReadCurrent(stamp)) return;
          refreshed = refreshModels();
          void refreshed?.then(() => {
            if (isAccountReadCurrent(stamp)) return signIns.askAgain(asked);
          });
        });
        await signIns.askAgain(asked);
        await new Promise((resolve) => window.setTimeout(resolve, FINISHING_MS));
        if (!isAccountReadCurrent(stamp)) return settle(computer.id, null);
      }
      if (target && (done?.result === "done" || done?.result === "finishing")) {
        refreshed ??= refreshModels();
        // A Codex probe can clear an earlier refusal. Read the account row
        // after that verdict when recovering an already broken sign-in.
        const read = signIns.reads.get(computer.id);
        if (on && provider === "codex" && read?.state === "ok" && read.instances?.some((entry) =>
          entry.provider === provider && entry.loginBroken && accountOfInstance(where.accounts, entry, computer.id) === account)) {
          await refreshed;
          if (!isAccountReadCurrent(stamp)) return settle(computer.id, null);
        }
      }
      if (done) await signIns.askAgain(asked);
      settle(computer.id, null);
    } catch (error) {
      const problem = isUnsupportedAdeActionError(error)
        ? `Update ${BRAND.NAME} on ${computerLabel(computer)} to change this.`
        : ipcErrorMessage(error) || "That didn't work. Try again.";
      settle(computer.id, { problem });
      if (!shownRef.current) showToast({ id: `account-computer-${computer.id}`, tone: "error", title: `${providerLabel} on ${computerLabel(computer)} didn't change`, message: problem });
    }
  };

  /**
   * Antigravity: the person's computers that are off now. One may hold a
   * sign-in of its own (in its Keychain, Credential Manager or keyring), which
   * this page can't see while it is off and only that computer can end.
   */
  const offOwnLine = (): string | null => {
    if (provider !== "antigravity") return null;
    const off = computers.filter((computer) => computer.kind === "own" && !computer.online).map((computer) => computerLabel(computer));
    if (!off.length) return null;
    return off.length === 1
      ? `${off[0]} is off now. A sign-in made on it stays until you sign out there.`
      : `${off.join(", ")} are off now. A sign-in made on one of them stays until you sign out there.`;
  };

  const endEverywhere = async () => {
    const bridge = window.ade?.providerLogins;
    const best = bestKey(copies, account);
    const via = (here ? signIns.reach(here.id) : null) ?? computers.map((other) => signIns.reach(other.id)).find(Boolean);
    // Read before the copies go: a computer with a login of its own ends it there, after them.
    // One that is off keeps it, and the result says so.
    const ownOnly = computers.filter(ownUncopied);
    try {
      if (!via || !best || !here || !bridge?.signOutEverywhere) throw new Error(`${BRAND.NAME} couldn't reach a computer to make this change. Try again.`);
      const done = await change(here, "Sign out everywhere?", ({ evenIfInUse }) =>
        bridge.signOutEverywhere({ provider, key: best.key, evenIfInUse }, via.pin));
      if (!done) return;
      if (done.result !== "done" && done.result !== "finishing") throw new Error(done.message);
      const ended = new Set<string>();
      for (const computer of ownOnly) {
        if (!signIns.reach(computer.id)) continue;
        await run(computer, false, async () => {
          const own = await write(computer, false);
          if (own?.result === "done" || own?.result === "finishing") ended.add(computer.id);
          return own;
        });
      }
      const kept = ownOnly.filter((computer) => !ended.has(computer.id));
      const offLine = offOwnLine();
      showToast(kept.length
        ? { tone: "warning", title: `${Who} is still signed in on ${kept.map((computer) => computerLabel(computer)).join(", ")}`, message: `${done.message} Sign out there to end it.` }
        : { tone: "success", title: `Signed out of ${who}`, message: offLine ? `${done.message} ${offLine}` : done.message });
      signIns.refresh();
    } catch (error) {
      showToast({
        tone: "error",
        title: `${Who} is still signed in`,
        message: isUnsupportedAdeActionError(error) ? `Update ${BRAND.NAME} on this computer to change this.` : ipcErrorMessage(error) || "Try again.",
      });
    }
  };

  /**
   * This Mac's store, when signing this account out here reads Antigravity's
   * login from it first (a copy the person allowed from the Keychain: DAEX
   * checks it is this account before it signs agy out). Null otherwise.
   */
  const keyringReadOnSignOut = (): ProviderLoginKeyringStore | null => {
    const thisComputer = computers.find((entry) => entry.kind === "this");
    if (provider !== "antigravity" || !thisComputer) return null;
    const read = signIns.reads.get(thisComputer.id);
    const entry = read?.state === "ok" ? read.status.providers.find((candidate) => candidate.provider === "antigravity") : null;
    const fromKeychain = entry?.keychain?.allowedAt != null && entry.local.key != null && account.keys.includes(entry.local.key);
    const store = entry?.keychain?.store;
    return fromKeychain && keyringAsks(store) ? store : null;
  };

  const toggle = (row: AccountComputerRow) => {
    const { computer } = row;
    if (row.fixed || row.busy) return;
    const on = !row.on;
    // A verified Claude pass goes there at once, and stops there the same way; a sign-in of its own signs out below.
    if (usesPass(computer.id) && claudePassKey) {
      void (async () => {
        if (!on) {
          const ok = await confirmStopClaudePass({
            who: Who,
            where: computerWords(computer),
            isThisComputer: computer.kind === "this",
          });
          if (!ok) return;
        }
        await run(computer, on, () => write(computer, on, claudePassKey));
      })();
      return;
    }
    if (!copied && !placeOf.has(computer.id)) {
      setPicks((current) => {
        const next = new Set(current);
        if (!next.delete(computer.id)) next.add(computer.id);
        return next;
      });
      return;
    }
    void (async () => {
      if (provider === "claude") {
        await run(computer, on, async () => (await signOutClaude(computer) ? { result: "done", message: "" } : null));
        return;
      }
      // Signing out here can first read this Mac's Keychain: warn once, in whichever confirm comes first.
      const store = !on && computer.kind === "this" ? keyringReadOnSignOut() : null;
      if (!on && copied && rows.filter((other) => other.on).length === 1) {
        const { confirmed, checked } = await checkboxConfirmDialog({
          title: `Sign out of ${who}?`,
          message: [
            `${computerLabel(computer)} is the last computer with this account. ${BRAND.NAME} keeps a saved copy, so you can check a computer again later.`,
            keyringAskLine(store),
          ].filter(Boolean).join(" "),
          checkboxes: [{ key: "everywhere", label: "Remove the saved copy too", defaultChecked: false }],
          confirmLabel: "Sign out",
        });
        if (!confirmed) return;
        if (checked.everywhere) {
          await endEverywhere();
          return;
        }
      } else if (store && !(await confirmKeyringPrompt(store, `Before signing ${who} out here, ${BRAND.NAME} reads Antigravity's sign-in from this computer's ${keyringWords(store).name} to check it's this account.`))) return;
      await run(computer, on, () => write(computer, on));
    })();
  };

  const askSignOutEverywhere = () => void confirmDialog({
    title: "Sign out everywhere?",
    message: [
      `${Who} is signed out of ${providerLabel} on all your computers. A computer that is off signs out when it's back online.`,
      offOwnLine(),
      keyringAskLine(keyringReadOnSignOut()),
    ].filter(Boolean).join(" "),
    confirmLabel: "Sign out everywhere",
    destructive: true,
  }).then((ok) => (ok ? endEverywhere() : undefined));

  return {
    rows,
    toggle,
    picked: rows.flatMap((row) => (picks.has(row.computer.id) && row.on && !row.busy && !placeOf.has(row.computer.id) ? [row.computer] : [])),
    // Never for Claude: a pass is not ended from a computer list.
    signOutEverywhere: copied && !copyOff && copies.length ? askSignOutEverywhere : null,
    claudePassKey,
  };
}
