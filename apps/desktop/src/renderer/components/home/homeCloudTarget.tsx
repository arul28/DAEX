import { useEffect, useRef, useState } from "react";
import { adeCloudBinding } from "../../../shared/adeCloud/binding";
import { CLOUD_CONNECT_GITHUB_TITLE } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import { githubRepoOf } from "../../../shared/cloudLaneLaunch";
import { isDaexHostedRemote } from "../../../shared/codeHost";
import { extractError } from "../../lib/format";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";
import { AdeCloudTray } from "../chat/AdeCloudComposerParts";
import {
  cloudGithubAccessNotice,
  useGithubRepoAccessBlock,
  type AdeCloudTrayAction,
  type AdeCloudTrayNotice,
  type CloudGithubAccessBlock,
} from "../chat/useAdeCloudDraft";
import { GitHubAccessCard } from "../projects/GitHubAccessCard";
import { addRepoToAccount } from "../projects/useAddToAccount";
import { homePickKey, sameProjectRow, type HomeExecutionPick, type HomePickerSelection } from "./homeProjectPickerModel";

/** Run on's DAEX Cloud row for a project that has no cloud pick yet (not on the account, or not on GitHub). */
export const HOME_CLOUD_OPTION_ID = "home-cloud";
/** Run on's local computer row when creating a new project on Desktop. */
export const HOME_NEW_LOCAL_OPTION_ID = "home-new-local";

/** The Run-on choice, for one project. */
export type HomeMachineChoice = { project: string; key: string };

/**
 * Where Home's Send goes when DAEX Cloud may be the pick. DAEX Cloud is
 * always on Run on: a project the account doesn't list yet (a local folder
 * with a GitHub origin) is added to the account once the row is picked, then
 * runs there; one not on GitHub picks the row and is offered Publish.
 */
export function useHomeCloudTarget(args: {
  webMode: boolean;
  selected: HomePickerSelection | null;
  picks: HomeExecutionPick[];
  machine: HomeMachineChoice | null;
  setMachine: (next: HomeMachineChoice) => void;
}) {
  const { webMode, selected, picks, machine, setMachine } = args;
  const cloudPickOfProject = picks.find((candidate) => candidate.kind === "cloud") ?? null;
  const projectOrigin = selected?.kind === "project"
    ? selected.row.rp.gitOriginUrl ?? selected.row.rp.remote?.gitOriginUrl ?? null
    : null;
  const projectOnGithub = githubRepoOf(projectOrigin) != null;
  const projectOnDaex = isDaexHostedRemote(projectOrigin);
  const isNewProject = selected?.kind === "new";
  // A new project runs on this computer unless DAEX Cloud is picked. The
  // browser has no computer to create it on, so there DAEX Cloud is the only place.
  const newProjectRunsOnCloud = isNewProject
    && (webMode || (!selected.keepLocalOnly && machine?.project === selected.id && machine.key === HOME_CLOUD_OPTION_ID));
  const syntheticCloudChosen = selected != null
    && selected.kind !== "personal"
    && !isNewProject
    && !cloudPickOfProject
    && machine?.project === selected.id
    && machine.key === HOME_CLOUD_OPTION_ID;

  // Once the add lands, the account list takes the project into an account
  // row (a new id): keep its Run-on choice, now on the row's own cloud pick.
  const previousSelected = useRef(selected);
  useEffect(() => {
    const before = previousSelected.current;
    previousSelected.current = selected;
    if (!machine || !before || !selected || before.id === selected.id || machine.project !== before.id) return;
    if (!sameProjectRow(before, selected) || selected.kind !== "project") return;
    const cloud = selected.picks.find((candidate) => candidate.kind === "cloud");
    const key = machine.key === HOME_CLOUD_OPTION_ID && cloud ? homePickKey(cloud) : machine.key;
    // Only a choice the new row can run on; else its own first copy stands.
    if (key !== HOME_CLOUD_OPTION_ID && !selected.picks.some((candidate) => homePickKey(candidate) === key)) return;
    setMachine({ project: selected.id, key });
  }, [machine, selected, setMachine]);

  const [accountCloud, setAccountCloud] = useState<{
    selectedId: string;
    pick: HomeExecutionPick | null;
    error: string | null;
    /** The try it answers: a refusal stands until Try again or a new pick of DAEX Cloud. */
    attempt: number;
  } | null>(null);
  const [addAttempt, setAddAttempt] = useState(0);
  // Picking DAEX Cloud again tries a failed add again.
  useEffect(() => {
    if (!syntheticCloudChosen) setAddAttempt((count) => count + 1);
  }, [syntheticCloudChosen]);
  const accountCloudForSelection = syntheticCloudChosen && accountCloud?.selectedId === selected?.id ? accountCloud : null;
  // A GitHub project picked for DAEX Cloud that the account doesn't list:
  // add it (one account call), then run there. Not on GitHub: no call.
  const selectedId = selected?.id ?? null;
  useEffect(() => {
    if (!syntheticCloudChosen || !selectedId || !projectOnGithub || !projectOrigin) return undefined;
    // Settled for this project (added, or refused on this try): no second call.
    if (accountCloud?.selectedId === selectedId && (accountCloud.pick || (accountCloud.error && accountCloud.attempt === addAttempt))) return undefined;
    const attempt = addAttempt;
    let cancelled = false;
    const displayName = selected?.kind === "project" ? selected.displayName : "";
    const iconDataUrl = selected?.kind === "project" ? selected.row.iconDataUrl : null;
    setAccountCloud({ selectedId, pick: null, error: null, attempt });
    void addRepoToAccount(projectOrigin).then(({ answer, accountChanged }) => {
      if (cancelled || accountChanged) return;
      if (!answer.ok) {
        setAccountCloud({ selectedId, pick: null, error: answer.message, attempt });
        return;
      }
      noteAccountProjectChange({ added: answer.project });
      const binding = adeCloudBinding({
        accountProjectId: answer.project.id,
        displayName,
        gitOriginUrl: projectOrigin,
        iconDataUrl,
      });
      setAccountCloud({ selectedId, pick: { kind: "cloud", binding }, error: null, attempt });
    }, (error: unknown) => {
      if (!cancelled) setAccountCloud({ selectedId, pick: null, error: extractError(error), attempt });
    });
    return () => {
      cancelled = true;
    };
    // `selected` follows `selectedId`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addAttempt, projectOnGithub, projectOrigin, selectedId, syntheticCloudChosen]);

  const pick = isNewProject
    ? undefined
    : syntheticCloudChosen
      ? accountCloudForSelection?.pick ?? undefined
      : machine && machine.project === selected?.id
        ? picks.find((candidate) => homePickKey(candidate) === machine.key)
        : picks[0];
  return {
    cloudPickOfProject,
    projectOrigin,
    projectOnGithub,
    projectOnDaex,
    syntheticCloudChosen,
    pick,
    isCloudTarget: pick?.kind === "cloud" || syntheticCloudChosen || newProjectRunsOnCloud,
    accountAddError: accountCloudForSelection?.error ?? null,
    retryAccountAdd: () => setAddAttempt((count) => count + 1),
  };
}

/**
 * Whether DAEX for GitHub can't reach the repository a DAEX Cloud lane would
 * clone, asked only when that is what the clone would use: the server lets a
 * pasted token or `gh` login in the account's vault, or a public repository,
 * through without the App (`serverGitCheck`), and so does this. Read again
 * while it blocks, on window focus and when GitHub's connection changes: the
 * fix happens on GitHub.
 */
export function useHomeCloudRepoAccess(originUrl: string | null, wanted: boolean): CloudGithubAccessBlock | null {
  const [read, setRead] = useState(0);
  const [viaApp, setViaApp] = useState<{ originUrl: string; yes: boolean } | null>(null);
  useEffect(() => {
    if (!wanted || !originUrl) return undefined;
    const preflight = window.ade?.cloud?.gitPreflight;
    if (typeof preflight !== "function") return undefined;
    let cancelled = false;
    void preflight({ originUrl }).then(
      (result) => {
        if (!cancelled) setViaApp({ originUrl, yes: result?.ok === true && result.via === "app" });
      },
      (error: unknown) => {
        // Unknown is never a block: the launch's own check still says why.
        console.warn("[home] DAEX Cloud git preflight failed", error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [originUrl, read, wanted]);
  const gitViaApp = viaApp?.originUrl === originUrl && viaApp.yes;
  const block = useGithubRepoAccessBlock(originUrl, wanted && gitViaApp, read);
  const blocked = block != null;
  useEffect(() => {
    if (!wanted || !blocked) return undefined;
    const recheck = () => setRead((count) => count + 1);
    window.addEventListener("focus", recheck);
    const stopStatus = window.ade?.github?.onStatusChanged?.(recheck);
    return () => {
      window.removeEventListener("focus", recheck);
      stopStatus?.();
    };
  }, [blocked, wanted]);
  return block;
}

/** What stands before Send with DAEX Cloud picked, and the line that says so. */
export type HomeCloudGate =
  | { kind: "connect"; blocked: string | null }
  | { kind: "notice"; notice: AdeCloudTrayNotice; blocked: string };

function trayNotice(tone: AdeCloudTrayNotice["tone"], message: string, short: string, actions: AdeCloudTrayAction[] = []): AdeCloudTrayNotice {
  return { tone, message, short, actions };
}

/**
 * The first thing in the way: the project isn't on GitHub yet (Publish),
 * GitHub isn't connected (Connect), DAEX for GitHub can't reach the
 * repository (Select or Install), or the account add failed or still runs.
 */
export function homeCloudGate(input: {
  isCloudTarget: boolean;
  isNewProject?: boolean;
  syntheticCloudChosen: boolean;
  projectOnGithub: boolean;
  projectOnDaex?: boolean;
  hasPick: boolean;
  githubHold: boolean;
  githubNeedsConnect: boolean;
  access: CloudGithubAccessBlock | null;
  accountAddError: string | null;
}): HomeCloudGate | null {
  if (!input.isCloudTarget) return null;
  if (input.isNewProject) {
    // New private-sync projects run on DAEX Cloud without GitHub; only a real server hold blocks.
    if (input.githubHold) {
      return { kind: "connect", blocked: CLOUD_CONNECT_GITHUB_TITLE };
    }
    return null;
  }
  if (input.syntheticCloudChosen && !input.projectOnGithub && !input.projectOnDaex) {
    return {
      kind: "notice",
      notice: trayNotice(
        "blocked",
        `Sync this project with ${BRAND.NAME} or GitHub to run it on ${BRAND.CLOUD_NAME}.`,
        "Sync this project to use Cloud.",
        ["publish"],
      ),
      blocked: `Sync this project with ${BRAND.NAME} or GitHub to run it on ${BRAND.CLOUD_NAME}.`,
    };
  }
  if (input.githubHold || (input.githubNeedsConnect && !input.projectOnDaex)) {
    return { kind: "connect", blocked: input.githubHold ? CLOUD_CONNECT_GITHUB_TITLE : null };
  }
  if (input.access) {
    return { kind: "notice", notice: cloudGithubAccessNotice(input.access), blocked: `${BRAND.NAME} can't reach ${input.access.repo} yet.` };
  }
  if (input.syntheticCloudChosen && input.accountAddError) {
    return {
      kind: "notice",
      notice: trayNotice("blocked", input.accountAddError, "Couldn't add it to your account.", ["retry"]),
      blocked: input.accountAddError,
    };
  }
  if (input.syntheticCloudChosen && !input.hasPick) {
    const preparing = `Getting ${BRAND.CLOUD_NAME} ready for this project...`;
    return { kind: "notice", notice: trayNotice("notice", preparing, "Getting it ready..."), blocked: preparing };
  }
  return null;
}

/** The line above Home's box for a DAEX Cloud gate, the account's own block, or a send hint. */
export function HomeCloudSlot({
  gate,
  accountNotice,
  sendHint,
  onRetryHint,
  onAction,
}: {
  gate: HomeCloudGate | null;
  accountNotice: AdeCloudTrayNotice | null;
  sendHint: string | null;
  /** The hint names a failed read: its Retry runs it again. */
  onRetryHint?: () => void;
  onAction: (action: AdeCloudTrayAction) => void;
}) {
  if (gate?.kind === "connect") {
    return (
      <GitHubAccessCard
        compact
        state="not_connected"
        entry="home_composer"
        title={gate.blocked ?? "Connect GitHub to access this repository"}
        description=""
        className="adec-tray px-3 py-2"
        testId="home-cloud-github"
      />
    );
  }
  const notice = gate?.notice ?? accountNotice;
  if (notice) return <AdeCloudTray notice={notice} entry="home_composer" onAction={onAction} />;
  if (!sendHint) return null;
  return <AdeCloudTray
    notice={trayNotice("notice", sendHint, sendHint, onRetryHint ? ["retry"] : [])}
    entry="home_composer"
    onAction={action => action === "retry" && onRetryHint ? onRetryHint() : onAction(action)}
  />;
}
