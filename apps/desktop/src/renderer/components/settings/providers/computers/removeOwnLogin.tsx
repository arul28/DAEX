/**
 * "Remove login": an account signed in to a computer's own Claude or Codex
 * login that isn't the person's (a coworker's, on a shared server). On each
 * computer the person picks, DAEX stops listing it, never starts a chat on it
 * and never copies it to the DAEX account; the login itself stays, so whoever
 * signed in there stays signed in. Where it was the only account, chats there
 * ask the person to sign in. Undone from that computer's page ("Use again").
 * The work is `provider_instances.removeOwnLogin` on each computer.
 *
 * One computer: a plain confirm. Several: a confirm with a checkbox per
 * computer, none checked to start. A computer where it can't be removed says
 * why on its row: offline, or added in DAEX there (its card's own Remove).
 */
import type { OpenProjectBinding } from "../../../../../shared/types";
import { isBaseProviderInstance, providerInstanceHasAccount, sameProviderEmail, type ProviderInstance, type ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { BRAND } from "../../../../../shared/brand";
import { isUnsupportedAdeActionError } from "../../../../../shared/codedError";
import { ipcErrorMessage } from "../../../../lib/format";
import { showToast } from "../../../app/toast/toastStore";
import { checkboxConfirmDialog, confirmDialog } from "../../../ui/dialog";
import { pinnedProviderInstances } from "../accounts/useProviderInstances";
import type { AccountsWhere } from "./AccountPlaces";
import { ComputerTile } from "./AccountPlaces";
import { CheckMark } from "./AccountComputersMenu";
import { computerLabel, computerWords, type ProviderAccount, type SignInComputer } from "./computerSignInsModel";

export type RemoveLoginTarget = {
  computer: SignInComputer;
  pin: OpenProjectBinding | null;
  /** Why it can't be removed there, in a few words; null when it can. */
  blocked: string | null;
  /** No other account of the person's there: chats there will ask them to sign in. */
  alone: boolean;
};

function readOn(instances: readonly ProviderInstance[], provider: ProviderInstanceProvider, email: string): Pick<RemoveLoginTarget, "blocked" | "alone"> {
  const mine = instances.filter((instance) => instance.provider === provider);
  const holder = mine.find((instance) => sameProviderEmail(instance.account?.email, email));
  if (!holder) return { blocked: "Not signed in there now", alone: false };
  if (!isBaseProviderInstance(holder)) return { blocked: `Added in ${BRAND.NAME}. Use Remove on its card.`, alone: false };
  const others = mine.some((instance) => instance.id !== holder.id && providerInstanceHasAccount(instance) && !sameProviderEmail(instance.account?.email, email));
  return { blocked: null, alone: !others };
}

/** The computers an account of the provider page is on, and whether it can be removed on each. DAEX Cloud is not one of them. */
export function removeLoginTargets(where: AccountsWhere, account: ProviderAccount, provider: ProviderInstanceProvider, email: string): RemoveLoginTarget[] {
  return account.places.filter((place) => place.computer.kind !== "cloud").map(({ computer }) => {
    const read = where.signIns.reads.get(computer.id);
    const reach = where.signIns.reach(computer.id);
    if (!computer.online || !reach || !read || read.state !== "ok" || !read.instances) {
      const blocked = !computer.online ? "Offline" : read?.state === "loading" ? "Checking…" : "Can't reach it";
      return { computer, pin: reach?.pin ?? null, blocked, alone: false };
    }
    return { computer, pin: reach.pin, ...readOn(read.instances, provider, email) };
  });
}

/** The one computer a page shows, as a target: no computers list to read. */
export function pageRemoveLoginTarget(args: {
  instances: readonly ProviderInstance[];
  provider: ProviderInstanceProvider;
  email: string;
  pin: OpenProjectBinding | null;
  isThisMachine: boolean;
  machineName: string;
}): RemoveLoginTarget {
  const computer: SignInComputer = {
    id: "page",
    name: args.isThisMachine ? "This computer" : args.machineName,
    kind: args.isThisMachine ? "this" : "own",
    online: true,
    lastSeenAt: null,
    machineKey: null,
    platform: "unknown",
  };
  return { computer, pin: args.pin, ...readOn(args.instances, args.provider, args.email) };
}

/** The confirm's one line. `where` is "on <computer>", or null for the several-computers picker. */
function removeLoginMessage(provider: ProviderInstanceProvider, where: string | null, alone: boolean): string {
  const stays = where ? `Stays signed in ${where}.` : "Stays signed in.";
  if (provider === "codex") return `${stays} Its copies elsewhere are removed.`;
  if (!where) return `${stays} Pick where ${BRAND.NAME} stops using it.`;
  return alone ? `${stays} Chats will ask you to sign in.` : `${stays} ${BRAND.NAME} stops using it.`;
}

/** Asks, then removes `email` on the computers the person confirms; `onDone` runs after any computer changed. */
export async function removeOwnLoginFlow(args: {
  provider: ProviderInstanceProvider;
  email: string;
  targets: readonly RemoveLoginTarget[];
  onDone: () => void;
}): Promise<void> {
  const { provider, email, targets } = args;
  if (!targets.length) return;
  let picked: RemoveLoginTarget[] = [];
  if (targets.length === 1) {
    const target = targets[0]!;
    const there = computerWords(target.computer);
    if (target.blocked) {
      await confirmDialog({ title: `Can't remove ${email}`, message: target.blocked, confirmLabel: "OK", cancelLabel: "Close" });
      return;
    }
    const ok = await confirmDialog({
      title: `Remove ${email}?`,
      message: removeLoginMessage(provider, `on ${there}`, target.alone),
      confirmLabel: "REMOVE",
      destructive: true,
      size: "md",
    });
    if (!ok) return;
    picked = [target];
  } else {
    const result = await checkboxConfirmDialog({
      title: `Remove ${email}?`,
      message: removeLoginMessage(provider, null, false),
      confirmLabel: "REMOVE",
      destructive: true,
      size: "md",
      checkboxes: targets.filter((target) => !target.blocked).map((target) => ({ key: target.computer.id, label: computerLabel(target.computer), defaultChecked: false })),
      children: (choices) => (
        <div style={{ display: "grid", gap: 2, marginTop: 4 }}>
          {targets.map((target) => {
            const label = computerLabel(target.computer);
            const row = (checked: boolean, status: string) => (
              <>
                <CheckMark on={checked} />
                <ComputerTile computer={target.computer} size={26} />
                <span className="ade-acm-text">
                  <span className="ade-acm-name" data-ph-mask="">{label}</span>
                  <span className="ade-acm-status" title={status}>{status}</span>
                </span>
              </>
            );
            if (target.blocked) {
              return (
                <div key={target.computer.id} className="ade-acm-row">
                  <div className="ade-acm-pick" aria-disabled="true" style={{ opacity: 0.55 }}>{row(false, target.blocked)}</div>
                </div>
              );
            }
            const box = choices.checkboxProps(target.computer.id);
            return (
              <div key={target.computer.id} className="ade-acm-row">
                <label className="ade-acm-pick" style={{ cursor: "pointer" }}>
                  <input type="checkbox" className="sr-only" aria-label={`Remove on ${label}`} {...box} />
                  {row(box.checked, target.alone ? "Only login there" : "Signed in")}
                </label>
              </div>
            );
          })}
        </div>
      ),
    });
    if (!result.confirmed) return;
    picked = targets.filter((target) => !target.blocked && result.checked[target.computer.id]);
    if (!picked.length) return;
  }

  let changed = false;
  for (const target of picked) {
    const there = computerWords(target.computer);
    const api = pinnedProviderInstances(target.pin);
    if (!api) continue;
    try {
      await api.removeOwnLogin({ provider, email });
      changed = true;
      showToast({ tone: "success", title: `Removed ${email}`, message: `Still signed in on ${there}.` });
    } catch (error) {
      const message = isUnsupportedAdeActionError(error) ? `Update ${BRAND.NAME} there first.` : ipcErrorMessage(error);
      showToast({ id: `remove-own-login-${target.computer.id}`, tone: "error", title: `Couldn't remove it on ${there}`, message, report: false });
    }
  }
  if (changed) args.onDone();
}
