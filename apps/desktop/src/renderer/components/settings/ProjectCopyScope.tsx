import React, { useMemo } from "react";
import { ADE_CLOUD_MACHINE_ID, ADE_CLOUD_NAME, adeCloudBinding, isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { THIS_MACHINE_ID, THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import { isMachineScopePin, machineScopePin } from "../../../shared/machineScope";
import type { OpenProjectBinding } from "../../../shared/types";
import { isWebClientMode } from "../../lib/webClientMode";
import { adeCloudProjectForTabId } from "../../state/adeCloudTabs";
import { useAppStore } from "../../state/appStore";
import type { ProjectMachine } from "../../state/projectMachines";
import {
  copyMachineName,
  useActiveRepositoryCopies,
  useActiveRepositoryTab,
  useCopyPick,
  useTabCopyPin,
  type CopyPick,
} from "../../state/repositoryScope";
import { useAccountProjectList } from "../../state/useRepositoryCopies";
import { NoProjectCopyNotice } from "./ProjectComputersNotice";
import { MachinePicker } from "./ProvidersMachinePicker";
import { settingsMachineScope, SettingsMachineScopeProvider, useSettingsMachineScope } from "./SettingsMachineScope";
import { MachineUnavailableNotice, settingsMachinePageFor, type SettingsMachinePage } from "./SettingsMachinesNav";
import { useSettingsMachines } from "./machines/settingsMachinesContext";
import "./machines/machinesPage.css";

/**
 * Settings › Project pages read one copy of the open project, on one computer.
 * The person picks the copy (`useCopyPick`, remembered per project and page);
 * the default is the copy the tab is on, which is where these pages read
 * before they had a picker.
 *
 * Every section under the page reads the copy's pin from
 * `useSettingsMachineScope()`. The pin is never null here, the tab's own copy
 * included, so no call takes the tab's default route.
 */

/**
 * Who answers for the GitHub sign-in of a page on `pin`. A GitHub sign-in is
 * each computer's own: with no copy of the project online, this computer
 * answers for itself. Undefined for a browser, which has no sign-in.
 */
export function githubStatusPin<Pin extends OpenProjectBinding | null>(pin: Pin): Pin | OpenProjectBinding | undefined {
  if (!isAdeCloudBinding(pin)) return pin;
  return isWebClientMode() ? undefined : machineScopePin({ kind: "this", name: THIS_MACHINE_NAME });
}

/**
 * The pin for a read on the machine a Settings page is about. A pinned page
 * gives its pin. A page about This computer while the tab is on this computer
 * has no pin (its calls take the tab's route); this gives the tab's own copy,
 * which is the same computer and shares the same caches, so the read names its
 * machine. Null otherwise, which keeps the old route.
 */
export function useSettingsReadPin(): OpenProjectBinding | null {
  const scope = useSettingsMachineScope();
  const tabPin = useTabCopyPin();
  if (scope.pin) return scope.pin;
  return scope.isThisMachine && tabPin?.kind === "local" ? tabPin : null;
}

/** How long a Settings read or write of a project copy may take before the page says why. */
export const PROJECT_SETTINGS_BOUND_MS = 8_000;

/**
 * A read or write of a project's own settings, bounded: the project's folder
 * can sit on a drive that stops answering (a network drive, or macOS asking
 * on that computer's screen), and the page shows why instead of waiting. The
 * call itself is left to settle on its own.
 */
export function withProjectSettingsBound<T>(
  call: Promise<T>,
  machineName: string,
  isThisMachine: boolean,
  ms = PROJECT_SETTINGS_BOUND_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const where = isThisMachine ? "this computer" : machineName;
    const timer = setTimeout(() => reject(new Error(
      `This project's settings on ${where} did not answer in ${Math.round(ms / 1000)} s. Its folder may be on a drive that is not answering; the rest of the page does not need it.`,
    )), ms);
    call.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * The pin of this repository's copy on the page's machine, for the parts of a
 * machine page that are the project's (Providers' project AI config). The
 * page's own pin when that is the copy; when the page runs on the machine
 * route, its `projectTarget`. Null when the machine has no copy, and never the
 * machine route: the machine scope does not answer project settings.
 */
export function useSettingsProjectPin(): OpenProjectBinding | null {
  const scope = useSettingsMachineScope();
  const tabPin = useTabCopyPin();
  const target = scope.projectTarget !== undefined ? scope.projectTarget : scope.target;
  if (!target) return null;
  if (target.kind === "pinned") return isMachineScopePin(target.binding) ? null : target.binding;
  return scope.isThisMachine && tabPin?.kind === "local" ? tabPin : null;
}

/** The `useCopyPick` scope of a Settings page. */
export function settingsCopyScope(page: string): string {
  return `settings.${page}`;
}

const INTEGRATIONS_COPY_SCOPE = settingsCopyScope("integrations");

function machineForPin(machines: readonly ProjectMachine[], pin: OpenProjectBinding): ProjectMachine | null {
  return machines.find((machine) => machine.pin?.key === pin.key)
    ?? machines.find((machine) => machine.binding?.key === pin.key)
    ?? null;
}

/**
 * The page scope for one copy: the machine's own page facts when Settings
 * knows the machine, else facts read off the copy. The target is always the
 * copy's pin.
 */
function copyPageFor(
  pin: OpenProjectBinding,
  machine: ProjectMachine | null,
  fallback: { machineId: string; machineName: string; isThisMachine: boolean },
  tabPinKey: string | null,
): SettingsMachinePage {
  const base = machine ? settingsMachinePageFor(machine) : null;
  return {
    ...settingsMachineScope({
      machineId: base?.machineId ?? fallback.machineId,
      machineName: base?.machineName ?? fallback.machineName,
      target: { kind: "pinned", binding: pin },
      isThisMachine: base?.isThisMachine ?? fallback.isThisMachine,
      isActiveBinding: pin.key === tabPinKey,
      // The tab's own copy is offered even while its machine is away; the
      // page then says so instead of calling it.
      online: base?.online ?? true,
    }),
    // A project page reads the copy, never the machine route.
    machineRoute: null,
    machineRouteOutdated: false,
    machineRouteDomains: null,
    hasRepo: true,
    version: base?.version ?? null,
  };
}

export type ProjectCopyPage = {
  pick: CopyPick;
  /** The picked copy as a Settings page scope. Null when no copy is online. */
  page: SettingsMachinePage | null;
  /** The machines of the online copies, for the picker. */
  choices: ProjectMachine[];
  thisMachineName: string | null;
};

/**
 * The copy a Settings page reads, picked per project and page. Integrations
 * has no picker, so it reads this computer's copy when there is one.
 */
export function useProjectCopyPage(scope: string, active = true): ProjectCopyPage {
  const pick = useCopyPick(scope, active, scope === INTEGRATIONS_COPY_SCOPE);
  const tabPin = useTabCopyPin();
  const copies = useActiveRepositoryCopies(active);
  const { machines, thisMachineName } = useSettingsMachines();
  const tabPinKey = tabPin?.key ?? null;

  const page = useMemo(() => {
    const pin = pick.pin;
    if (!pin) return null;
    const copy = copies.find((candidate) => candidate.address?.key === pin.key) ?? null;
    const isThisMachine = copy?.isThisMachine ?? pin.kind === "local";
    return copyPageFor(pin, machineForPin(machines, pin), {
      machineId: copy?.machineId ?? (pin.kind === "remote" ? pin.targetId : THIS_MACHINE_ID),
      machineName: copyMachineName(pin, copy?.machineName, thisMachineName),
      isThisMachine,
    }, tabPinKey);
  }, [copies, machines, pick.pin, tabPinKey, thisMachineName]);

  const choices = useMemo(() => {
    const seen = new Set<string>();
    const list: ProjectMachine[] = [];
    for (const pin of pick.pins) {
      const machine = machineForPin(machines, pin);
      if (!machine || seen.has(machine.machineId)) continue;
      seen.add(machine.machineId);
      list.push(machine);
    }
    return list;
  }, [machines, pick.pins]);

  return { pick, page, choices, thisMachineName };
}

/**
 * The project as the account holds it, as a page scope: DAEX Cloud answers the
 * calls on its pin. For the parts of a project page that need no computer,
 * while no computer with a copy is online. It is not a copy, so a section keeps
 * whatever a computer does off (`isAdeCloudBinding(pin)`). Null when signed
 * out, with no project open, and for a folder with no repository.
 */
export function useAccountProjectPage(active = true): SettingsMachinePage | null {
  const tab = useActiveRepositoryTab();
  const tabBinding = useAppStore((state) => state.projectBinding);
  const list = useAccountProjectList();
  return useMemo(() => {
    if (!active || tab?.kind !== "account" || list.state === "signed_out") return null;
    const pin = isAdeCloudBinding(tabBinding) && tabBinding.gitOriginUrl
      ? tabBinding
      // Reads the account's list, so a new list makes a new pin.
      : adeCloudBinding(adeCloudProjectForTabId(tab.id, tab.displayName, tab.repoKeys[0]?.slice("repo:".length)));
    return copyPageFor(pin, null, { machineId: ADE_CLOUD_MACHINE_ID, machineName: ADE_CLOUD_NAME, isThisMachine: false }, tabBinding?.key ?? null);
  }, [active, list, tab, tabBinding]);
}

/**
 * The line above a project page that names the computer it reads, with a
 * picker when the project has copies on more than one online computer. With
 * no picker, it names the computer only when it is not this one.
 */
export function ProjectCopyBar({ copy, subject = "settings" }: {
  copy: ProjectCopyPage;
  /** What the page shows of that computer, as in "Showing integrations on Mac Studio". */
  subject?: string;
}) {
  const { page, pick, choices, thisMachineName } = copy;
  if (!page) return null;
  const pickable = choices.length >= 2;
  if (!pickable && page.isThisMachine) return null;
  const name = page.isThisMachine ? (thisMachineName ?? page.machineName) : page.machineName;
  // The page shows the project's settings as they are on that computer,
  // viewed from here; the tooltip says so in full.
  const explain = `This project is on ${pickable ? "more than one computer" : name}. Its ${subject} here are the ones on ${name}, and changes are made there.`;
  return (
    <div className="ade-copy-scope" data-testid="settings-copy-scope" title={explain}>
      <span className="ade-copy-scope-label">{`Showing ${subject} on`}</span>
      {pickable ? (
        <MachinePicker
          machines={choices}
          selectedId={page.machineId}
          thisMachineName={thisMachineName}
          onPick={(machineId) => {
            const machine = choices.find((candidate) => candidate.machineId === machineId);
            const key = machine?.pin?.key ?? machine?.binding?.key ?? null;
            if (key) pick.pick(key);
          }}
        />
      ) : (
        <span className="ade-copy-scope-name" title={name}>{name}</span>
      )}
    </div>
  );
}

/** The pin a project block calls through: the picked copy, only while its computer is online. */
export function onlineCopyPin(copy: ProjectCopyPage): OpenProjectBinding | null {
  return copy.page?.online ? copy.page.pin : null;
}

/**
 * What a project block shows in place of its settings when it cannot call:
 * the picked copy's computer is offline (the line still offers the others),
 * or no computer with a copy is online.
 */
export function ProjectCopyUnavailable({ copy }: { copy: ProjectCopyPage }) {
  if (!copy.page) return <NoProjectCopyNotice />;
  return (
    <>
      <ProjectCopyBar copy={copy} />
      <MachineUnavailableNotice machine={copy.page} />
    </>
  );
}

/**
 * A name for the open project that stays while its computers come and go: its
 * repository's address. A project with no Git remote is one folder on one
 * computer, so there it is that copy's key. Null with no project open.
 */
export function useOpenProjectKey(): string | null {
  const tab = useActiveRepositoryTab();
  const bindingKey = useAppStore((state) => state.projectBinding?.key ?? null);
  if (tab?.kind === "account") return tab.repoKeys[0] ?? tab.id;
  return bindingKey ?? tab?.id ?? null;
}

/**
 * Hands a project page the picked copy as its machine scope. Keyed by the
 * copy, so nothing one copy loaded lingers into, or is saved onto, another.
 * `project` keys it by the project instead (`useOpenProjectKey`), for a page
 * whose settings are the project's on every copy.
 */
export function ProjectCopyScopeProvider({
  page,
  project,
  children,
}: {
  page: SettingsMachinePage;
  project?: string | null;
  children: React.ReactNode;
}) {
  return (
    <SettingsMachineScopeProvider key={project ?? page.pin?.key ?? page.machineId} scope={page}>
      {children}
    </SettingsMachineScopeProvider>
  );
}

/**
 * A block of project settings on a page that is not a project page (App ›
 * Chat): it names the copy it reads, offers the others, and hands its
 * sections the copy's pin. With no copy online it says so.
 */
export function ProjectCopyBlock({ page, children }: { page: string; children: React.ReactNode }) {
  const copy = useProjectCopyPage(settingsCopyScope(page));
  if (!copy.page || !onlineCopyPin(copy)) return <ProjectCopyUnavailable copy={copy} />;
  return (
    <ProjectCopyScopeProvider page={copy.page}>
      {/* Sits close above the sections it names, in a stack with wide gaps. */}
      <div className="ade-copy-scope-block">
        <ProjectCopyBar copy={copy} />
      </div>
      {children}
    </ProjectCopyScopeProvider>
  );
}
