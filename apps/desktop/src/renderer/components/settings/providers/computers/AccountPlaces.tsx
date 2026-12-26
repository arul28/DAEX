/**
 * The computers an account is on, as small chips. A chip shows the provider on
 * that computer (the page's picker); the caret says how the account got to
 * each one. A provider's accounts list draws it inside a usage card (no title)
 * and as a slim row (a title, and the actions its caller gives it).
 */
import { useId, useState, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { ArrowsClockwise, CaretDown } from "@phosphor-icons/react";
import type { ProviderLoginProvider } from "../../../../../shared/types/providerLogins";
import { MachineAvatar, machineFormFactor } from "../../../remoteTargets/MachineIdentity";
import { CloudMark } from "../../../remoteTargets/cloudBrand";
import { HintDot } from "../accounts/HintDot";
import { AccountComputersMenu, picksComputers } from "./AccountComputersMenu";
import { computerLabel, computerWords, isLocalOnlyAccount, NAMES_SHOWN, type AccountPlace, type ProviderAccount, type ProviderAccounts, type SignInComputer } from "./computerSignInsModel";
import type { ComputerSignIns } from "./useComputerSignIns";
import { useProviderComputers } from "./providerComputers";
import { useSettingsMachines } from "../../machines/settingsMachinesContext";
import { ADE_CLOUD_PLACE_ID, type ProvidersPlace } from "../../SettingsMachineScope";
import { BRAND } from "../../../../../shared/brand";
import "../../machines/machinesPage.css";
import "./computerSignIns.css";

/** What a provider page gives its accounts list: each account's computers, and the way to ask them again. */
export type AccountsWhere = ProviderAccounts & {
  provider: ProviderLoginProvider;
  /** The page's own computer. */
  computerId: string;
  /** Every computer, this one first, DAEX Cloud last. */
  computers: readonly SignInComputer[];
  refreshing: boolean;
  refresh: () => void;
  providerLabel: string;
  /** Each computer's answer, and the way to it. */
  signIns: ComputerSignIns;
};

/** Accounts move between computers here: the page about every computer, when there is more than one. */
export function choosesComputers(place: ProvidersPlace, where: AccountsWhere | null): where is AccountsWhere {
  return place === "everywhere" && where != null && where.computers.length > 1;
}

/** An account whose computers can be picked where it is shown. */
export type ChooseComputers = { where: AccountsWhere; account: ProviderAccount; onSignIn?: (computers: readonly SignInComputer[]) => void };

export function AskComputersButton({ where }: { where: Pick<AccountsWhere, "refreshing" | "refresh"> }) {
  const label = where.refreshing ? "Asking each computer…" : "Ask each computer again";
  return (
    <button type="button" className="kit-icon-btn" disabled={where.refreshing} aria-busy={where.refreshing || undefined} aria-label={label} title={label} onClick={where.refresh}>
      <ArrowsClockwise size={13} className={where.refreshing ? "animate-spin motion-reduce:animate-none" : undefined} />
    </button>
  );
}

export function ComputerTile({ computer, size }: { computer: SignInComputer; size: number }) {
  if (computer.kind === "cloud") {
    return <span aria-hidden className="ade-onpc-cloud" style={{ width: size, height: size }}><CloudMark brand size={Math.round(size * 0.85)} /></span>;
  }
  return (
    <MachineAvatar
      colorKey={computer.machineKey ?? computer.id}
      name={computer.name}
      platform={computer.platform}
      formFactor={machineFormFactor({ name: computer.name })}
      size={size}
      dimmed={!computer.online}
    />
  );
}

/**
 * The way to the provider on a computer: on a provider's page, shows its
 * Details (`useProviderComputers`); DAEX Cloud opens its own page of the
 * provider. Null for one the Details don't offer, or the one they already
 * show.
 */
export function useOpenOnComputer(provider: string | null = null): (computer: SignInComputer) => (() => void) | null {
  const picker = useProviderComputers();
  const { openMachine } = useSettingsMachines();
  const [params] = useSearchParams();
  return (computer) => {
    if (computer.kind === "cloud") return picker && provider ? () => openMachine(ADE_CLOUD_PLACE_ID, "agents", { provider, from: "provider", back: params.toString() }) : null;
    if (!picker || computer.id === picker.pickedId || !picker.pickable.has(computer.id)) return null;
    return () => picker.pick(computer.id);
  };
}

/** An account no listed computer has: the copy in the account is all there is. */
export const SAVED_ONLY = "Saved to your account";
/** More chips than this read as "+3"; the details list every one. */
const CHIPS_SHOWN = 4;

export function AccountPlaces({
  provider,
  account,
  title = null,
  subtitle = null,
  unused = false,
  places,
  note = null,
  badge = null,
  actions = null,
  lines = null,
  choose = null,
}: {
  provider: ProviderLoginProvider;
  choose?: ChooseComputers | null;
  /** Who it is, for a screen reader. */
  account: string;
  /** Shown before the chips; a usage card has its own title. */
  title?: string | null;
  /** Optional quiet sub-line under the title (e.g. local-only login explanation). */
  subtitle?: string | null;
  /** Visually quieter treatment for saved-only accounts currently on no computer. */
  unused?: boolean;
  places: readonly AccountPlace[];
  /** In place of the chips, on one computer's own page. */
  note?: string | null;
  badge?: ReactNode;
  /** Beside the row: its menu or button. */
  actions?: ReactNode;
  /** More about the account, shown when it is open. */
  lines?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const openOn = useOpenOnComputer(provider);
  if (!title && !places.length && !choose) return null;
  const chips = places.length > CHIPS_SHOWN ? places.slice(0, CHIPS_SHOWN - 1) : places;
  const hasDetails = (places.length > 0 && !choose && (!subtitle || places.length > 1)) || lines != null;
  return (
    <div className="ade-onpc-account" data-row={title ? "true" : undefined} data-open={(open && hasDetails) || undefined} data-unused={unused ? "true" : undefined}>
      <div className="ade-onpc-line">
        {title ? (
          <span className="ade-onpc-head">
            <span className="ade-onpc-title" data-ph-mask="" title={title}>{title}</span>
            {subtitle ? <span className="ade-onpc-sub" data-ph-mask="">{subtitle}</span> : null}
          </span>
        ) : null}
        {badge}
        <span className="ade-onpc-chips">
          {note && !choose ? <span className="ade-onpc-note" data-ph-mask="">{note}</span> : null}
          {choose ? <AccountComputersMenu {...choose} name={account} /> : chips.map(({ computer, how, lastKnown }) => {
            const label = computerLabel(computer);
            const onOpen = openOn(computer);
            const face = (
              <>
                <ComputerTile computer={computer} size={16} />
                <span className="ade-onpc-chip-name" data-ph-mask="">{label}</span>
              </>
            );
            return onOpen ? (
              <button key={computer.id} type="button" className="ade-onpc-chip" data-dim={lastKnown || undefined} title={`${how}. Open on ${label}`} aria-label={`${account}: open on ${label}`} onClick={onOpen}>
                {face}
              </button>
            ) : (
              <span key={computer.id} className="ade-onpc-chip" data-dim={lastKnown || undefined} title={how}>{face}</span>
            );
          })}
          {!choose && places.length > chips.length ? <span className="ade-onpc-note">+{places.length - chips.length}</span> : null}
        </span>
        {hasDetails ? (
          <button type="button" className="ade-onpc-more" aria-expanded={open} aria-controls={detailsId} aria-label={`${account}: details`} title="Details" onClick={() => setOpen((value) => !value)}>
            <CaretDown size={11} weight="bold" className="ade-onpc-caret" aria-hidden />
          </button>
        ) : null}
        {actions}
      </div>
      {open && hasDetails ? (
        <div id={detailsId} className="ade-onpc-details">
          {places.map((entry) => (
            <div key={entry.computer.id} className="ade-onpc-detail">
              <ComputerTile computer={entry.computer} size={20} />
              <span className="ade-onpc-detail-text">
                <span className="ade-onpc-detail-name" data-ph-mask="">{computerLabel(entry.computer)}</span>
                <span data-ph-mask="">{entry.how}{entry.note ? `. ${entry.note}` : ""}</span>
              </span>
            </div>
          ))}
          {lines ? <div className="ade-onpc-lines">{lines}</div> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The computers with no account, under the accounts and set apart from them:
 * one quiet row per reason ("Not signed in", "Offline"), with the computers as
 * chips on the right, where an account row has its own. A long list reads
 * "6 computers" and opens to their names. A chip shows the provider there.
 */
function ComputerGaps({ provider, gaps }: { provider: ProviderLoginProvider; gaps: ProviderAccounts["gaps"] }) {
  const openOn = useOpenOnComputer(provider);
  const namesId = useId();
  const [openLabel, setOpenLabel] = useState<string | null>(null);
  if (!gaps.length) return null;
  const chip = (computer: SignInComputer, detail: string | null) => {
    const label = computerLabel(computer);
    const onOpen = openOn(computer);
    const face = (
      <>
        <ComputerTile computer={computer} size={16} />
        <span className="ade-onpc-chip-name" data-ph-mask="">{label}</span>
      </>
    );
    const dim = !computer.online && computer.kind !== "cloud";
    return onOpen ? (
      <button key={computer.id} type="button" className="ade-onpc-chip" data-dim={dim || undefined} title={[detail, `Show ${label}`].filter(Boolean).join(". ")} onClick={onOpen}>{face}</button>
    ) : (
      <span key={computer.id} className="ade-onpc-chip" data-dim={dim || undefined} title={detail ?? undefined}>{face}</span>
    );
  };
  return (
    <div className="ade-onpc-gaps" role="group" aria-label="Computers with no account">
      {gaps.map((gap) => {
        const many = gap.computers.length > NAMES_SHOWN;
        const opened = many && gap.label === openLabel;
        return (
          <div key={gap.label} className="ade-onpc-gap" data-kind={gap.kind}>
            <div className="ade-onpc-gap-line">
              <span className="ade-onpc-gap-title">
                {gap.label}
                {gap.note ? <HintDot label={gap.label} text={gap.note} /> : null}
              </span>
              <span className="ade-onpc-chips">
                {many ? (
                  <button
                    type="button"
                    className="ade-onpc-chip"
                    aria-expanded={opened}
                    aria-controls={namesId}
                    onClick={() => setOpenLabel(opened ? null : gap.label)}
                  >
                    {gap.computers.length} computers
                    <CaretDown size={10} weight="bold" className="ade-onpc-caret" aria-hidden />
                  </button>
                ) : gap.computers.map(({ computer, detail }) => chip(computer, detail))}
              </span>
            </div>
            {opened ? (
              <div id={namesId} className="ade-onpc-details">
                {gap.computers.map(({ computer, detail }) => {
                  const onOpen = openOn(computer);
                  const label = computerLabel(computer);
                  return (
                    <div key={computer.id} className="ade-onpc-detail">
                      <ComputerTile computer={computer} size={20} />
                      <span className="ade-onpc-detail-text">
                        {onOpen
                          ? <button type="button" className="ade-onpc-gap-link ade-onpc-detail-name" data-ph-mask="" onClick={onOpen}>{label}</button>
                          : <span className="ade-onpc-detail-name" data-ph-mask="">{label}</span>}
                        {detail ? <span>{detail}</span> : null}
                      </span>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/** What a caller adds to one account's row: a button beside it, and the words that explain it. */
export type AccountRowExtra = { actions: ReactNode; subtitle: string };

/** The rows of a provider's accounts list: the caller's own (`children`), accounts with no card, the Claude passes, and the computers with none. */
export function AccountRows({ provider, accounts, where, choose = null, extra = null, children = null }: {
  provider: ProviderLoginProvider;
  /** Set when an account's computers can be picked here. */
  choose?: Omit<ChooseComputers, "account"> | ((account: ProviderAccount) => ChooseComputers | null) | null;
  accounts: readonly ProviderAccount[];
  where: ProviderAccounts | null;
  extra?: ((account: ProviderAccount) => AccountRowExtra | null) | null;
  children?: ReactNode;
}) {
  if (!children && !accounts.length && !where?.passes.length && !where?.gaps.length) return null;
  const chooseAccount = (account: ProviderAccount): ChooseComputers | null => {
    if (!choose) return null;
    if (typeof choose === "function") return choose(account);
    return picksComputers(provider, account) ? { ...choose, account } : null;
  };
  return (
    <div className="ade-onpc-rest">
      {children}
      {accounts.map((account) => {
        const only = account.places[0]?.computer;
        const added = extra?.(account) ?? null;
        const subtitle = added?.subtitle
          ?? (isLocalOnlyAccount(account) ? (account.places[0]?.note ?? `Only ${only ? computerWords(only) : "that computer"} can use it, and ${BRAND.NAME} can't see which account it is.`) : null);
        return (
          <AccountPlaces
            key={account.id}
            provider={provider}
            account={account.title}
            title={account.group ? (account.named ? `${account.title} · ${account.group}` : account.group) : account.title}
            subtitle={subtitle}
            actions={added?.actions ?? null}
            places={account.places}
            note={account.places.length ? null : SAVED_ONLY}
            choose={chooseAccount(account)}
          />
        );
      })}
      {where?.passes.length ? (
        <AccountPlaces
          provider={provider}
          account="Claude passes"
          title={where.passes.length === 1 ? "Claude pass" : `${where.passes.length} Claude passes`}
          places={where.passPlaces}
          lines={(
            <>
              {where.passes.map((pass) => (
                <span key={pass.key}>
                  <span className="ade-onpc-detail-name" data-ph-mask="">{pass.title}</span>
                  {pass.detail ? ` · ${pass.detail}` : ""}
                </span>
              ))}
              <span>Claude&apos;s own sign-in is never copied to another computer.</span>
            </>
          )}
        />
      ) : null}
      {where ? <ComputerGaps provider={provider} gaps={where.gaps} /> : null}
    </div>
  );
}
