import { connectGithubForCloud } from "../../lib/githubConnect";
import { askToPublishToGitHub } from "../projects/accountProjectCopies";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject } from "react";
import { isDaexHostedRemote } from "../../../shared/codeHost";
import { captureError } from "../../../shared/sentry/capture";
import {
  CLOUD_CONNECT_GITHUB_TITLE,
  cloudCatalogOf,
  cloudHoursLeftMilli,
  cloudOutOfHours,
  type CloudAccountState,
  type CloudMachine,
} from "../../../shared/adeCloud";
import { cloudLaneLaunchStartRefusal, cloudLaneStartBlock, githubRepoOf } from "../../../shared/cloudLaneLaunch";
import type { CloudGitPreflight } from "../../../shared/cloudGitCredential";
import type { AgentChatFileRef, AgentChatProvider, ChatLaunchChatArgs, ChatLaunchLaneConfig, OpenProjectBinding } from "../../../shared/types";
import type { RemoteRuntimeConnectionStatus } from "../../../shared/types/remoteRuntime";
import { cloudOfferedSize, cloudSizeShortLabel, cloudTierHoursAt, cloudTiers, cloudTierUsesHours, type CloudSizeId, type CloudTier } from "../../../shared/cloudTiers";
import { cloudAdsViewOf, cloudPricingOf, cloudTierRateNowMilli } from "../../../shared/cloudAdPriceWords";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { openCloudComputerLimitCard } from "../cloudLane/CloudComputerLimitCard";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { adeCloudDoBlock, useAdeCloudAccess, useAdeCloudEnabled } from "../../state/cloudAccess";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountCloudLaunchesAvailable } from "../../state/accountCloudLaunches";
import { cloudRemoteSignInOf, cloudRemoteSignInRefusal } from "../../../shared/accountCloudLaunches";
import { cloudNothingSignedIn, cloudSignInFactsOfSignIns } from "../../../shared/freeModels";
import { rootAppStoreApi, useRootAppStore } from "../../state/appStore";
import { cloudMacOfferOf, cloudMacProviderRefusal, cloudMacTimeAt, type CloudComputerOs } from "../../../shared/cloudMac";
import { pickCloudDefaultTier } from "../../lib/cloudDefaultTier";
import { useAdeCloudLaneComputers, type AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { useCloudMachines } from "../remoteTargets/useCloudMachines";
import { laneRecipeName, type NewLaneDraftConfig } from "../lanes/createLaneRecipe";
import { originUrlForBinding, projectOriginMemoryVersion, subscribeProjectOriginMemory } from "../lanes/laneMachines";
import { settingsRouteFor } from "../settings/settingsManifest";
import { ADE_CLOUD_FREE_SPACE_ANCHOR, ADE_CLOUD_PLAN_ANCHOR, adeCloudSettingsRoute } from "../settings/settingsHash";
import { isAutoCreateLaneOptionId } from "../terminals/LaneCombobox";
import { AUTO_CREATE_DRAFT_LANE_OPTION as AUTO_CREATE_LANE_OPTION, type RoutedDraftLane } from "./useDraftMachineRouting";
import {
  freePlanGithubHold,
  type CloudFreeGithubHoldFacts,
} from "../settings/cloudDashboard/CloudFreeGithubNotice";

const NO_MACHINES: readonly CloudMachine[] = [];

/** The Run on menu's ADE Cloud entry. One entry for every ADE Cloud lane. */
import { ADE_CLOUD_MACHINE_ID } from "../../../shared/adeCloudMachine";
import { BRAND } from "../../../shared/brand";
import { setCloudAdsOn, showCloudAdsAnswerFailure } from "./sponsored/cloudAdsAnswer";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../state/accountScopedStorage";
import { useAccountProjectList } from "../../state/accountProjectListStore";
import { sameRepository } from "../../../shared/repositoryAliases";
export { ADE_CLOUD_MACHINE_ID };

/**
 * What can open from the label above the box: the plan row, the Free up space
 * flow, the ADE Cloud page, GitHub's settings, the computer limit card
 * (all the plan's cloud computers in use: free one up, delete a lane, or a
 * bigger plan), or the ads answer itself (`ads-on`, the Settings switch's yes).
 */
export type AdeCloudTrayAction = "upgrade" | "free-space" | "settings" | "github" | "computer-limit" | "ads-on" | "publish" | "retry";

/**
 * The label above the prompt box while ADE Cloud is picked and Send can't go:
 * `blocked` is a fact of the account (hours, computers, disk); `notice` is
 * something about this message the person can change (a file, a setting).
 */
export type AdeCloudTrayNotice = {
  tone: "blocked" | "notice";
  message: string;
  /** One short line for a narrow prompt box, so the label never wraps there. */
  short: string;
  actions: AdeCloudTrayAction[];
  /** The read this answer waits for is still running: a prompt handed over from Home waits for it too. */
  checking?: boolean;
  /**
   * The free plan's GitHub rule is why the hours are 0 (not hours spent):
   * the tray shows the hold, with "Add a card (no charge)" or "Connect
   * GitHub", instead of an out-of-credits line.
   */
  hold?: CloudFreeGithubHoldFacts;
  /**
   * The GitHub App is connected but can't reach this repository: the
   * composer shows the GitHub access card (Select repo / Install on GitHub)
   * in place of the tray, never "Connect GitHub".
   */
  githubAccess?: CloudGithubAccessBlock;
};

/** Why DAEX for GitHub can't reach the repository a cloud lane would clone. */
export type CloudGithubAccessBlock = {
  state: "repo_not_selected" | "app_not_installed" | "needs_approval";
  owner: string;
  /** `owner/name`. */
  repo: string;
  /** GitHub's own page for the fix (the installation's settings, or the install page). */
  manageUrl: string | null;
};

/**
 * Whether DAEX for GitHub can reach this origin's repository, asked once per
 * repository while `enabled` (one direct diagnosis read, never on a
 * keystroke). An App installed for selected repositories that leaves this
 * one out is a block before Send, not a refused launch after it. No answer,
 * or any other state, is never a block: the launch's own checks still speak.
 */
export function useGithubRepoAccessBlock(
  originUrl: string | null,
  enabled: boolean,
  recheckKey = 0,
): CloudGithubAccessBlock | null {
  const repo = useMemo(() => githubRepoOf(originUrl), [originUrl]);
  const key = repo ? `${repo.owner}/${repo.repo}`.toLowerCase() : null;
  const [entry, setEntry] = useState<{ key: string; block: CloudGithubAccessBlock | null } | null>(null);
  useEffect(() => {
    if (!enabled || !repo || !key) return undefined;
    const api = window.ade?.githubDirect;
    if (typeof api?.request !== "function") return undefined;
    let cancelled = false;
    void api.request({ op: "diagnoseRepositories", params: { repos: [{ owner: repo.owner, name: repo.repo }] } }, { force: recheckKey > 0 })
      .then((result) => {
        if (cancelled) return;
        if (!result.ok) {
          setEntry({ key, block: null });
          return;
        }
        const issue = result.data.issues.find((candidate) => (
          candidate.owner.toLowerCase() === repo.owner.toLowerCase()
          && candidate.name.toLowerCase() === repo.repo.toLowerCase()
        ));
        const state: CloudGithubAccessBlock["state"] | null = issue?.cause === "repo_not_selected"
          ? "repo_not_selected"
          : issue?.cause === "app_not_installed"
            ? "app_not_installed"
            : issue?.cause === "org_approval_pending"
              ? "needs_approval"
              : null;
        setEntry({
          key,
          block: state && issue
            ? { state, owner: repo.owner, repo: `${repo.owner}/${repo.repo}`, manageUrl: issue.fixUrl || null }
            : null,
        });
      }, () => {
        if (!cancelled) setEntry({ key, block: null });
      });
    return () => {
      cancelled = true;
    };
    // `repo` follows `key`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, key, recheckKey]);
  return enabled && entry && entry.key === key ? entry.block : null;
}

/** The access block as the tray's words, for a surface that shows only text. */
export function cloudGithubAccessNotice(block: CloudGithubAccessBlock): AdeCloudTrayNotice {
  const message = block.state === "repo_not_selected"
    ? `${BRAND.NAME} doesn't have access to ${block.repo} yet. Select it in ${BRAND.NAME} for GitHub on GitHub.`
    : block.state === "app_not_installed"
      ? `Install ${BRAND.NAME} for GitHub on ${block.owner} to use ${block.repo} on ${BRAND.CLOUD_NAME}.`
      : `${block.owner}'s owners need to approve ${BRAND.NAME} for GitHub before ${BRAND.CLOUD_NAME} can use ${block.repo}.`;
  const short = block.state === "repo_not_selected"
    ? "Select this repo on GitHub."
    : block.state === "app_not_installed"
      ? "Install on GitHub."
      : "Waiting on approval.";
  return { tone: "blocked", message, short, actions: [], githubAccess: block };
}

/**
 * Why the account can't start a new ADE Cloud lane now, or null. Unknown
 * (no account read yet) is never a block: the server still refuses and the
 * step card says why.
 */
export function adeCloudAccountBlock(
  account: CloudAccountState | null,
  options: { newLane: boolean; sizeId?: string | null; personMessage?: boolean; os?: CloudComputerOs | null; upstream?: boolean },
): AdeCloudTrayNotice | null {
  // One wording with `cloud.status` and the launch's early refusal.
  const block = cloudLaneStartBlock(account, options);
  if (!account || !block) return null;
  // Out of hours because the GitHub rule holds the free plan's: the hold, not "out of credits".
  const hold = block.code === "out_of_hours" ? freePlanGithubHold(account) : null;
  if (hold?.reason === "no_github") {
    return { tone: "blocked", message: CLOUD_CONNECT_GITHUB_TITLE, short: "Connect GitHub", actions: [], hold };
  }
  if (hold) return { tone: "blocked", message: block.message, short: block.short, actions: [], hold };
  const upgrade: AdeCloudTrayAction[] = account.rules === "free" ? ["upgrade"] : [];
  // Out of credits with ads off where they're shown: with ads on, a message starts a Small for free.
  // That free way out (the Settings switch's answer) comes first: a narrow tray keeps only its first
  // action, and it must never hide the one that costs nothing. Upgrade follows it.
  const ads = block.code === "out_of_hours" ? cloudAdsViewOf(account) : null;
  const adsOn: AdeCloudTrayAction[] = ads?.available && !ads.on ? ["ads-on"] : [];
  const actions: AdeCloudTrayAction[] = block.code === "computer_limit"
    ? ["computer-limit"]
    : [...adsOn, ...(upgrade.length ? upgrade : ["settings" as const])];
  return { tone: "blocked", message: block.message, short: block.short, actions };
}

/**
 * Where a tray action opens: Settings › ADE Cloud where the action is,
 * "Upgrade" on the Plan and billing row, "Free up space" with the dashboard's
 * flow already open, or GitHub's settings.
 */
export function adeCloudTrayActionRoute(action: AdeCloudTrayAction): string {
  return action === "upgrade" || action === "computer-limit"
    ? adeCloudSettingsRoute(ADE_CLOUD_PLAN_ANCHOR)
    : action === "free-space"
      ? adeCloudSettingsRoute(ADE_CLOUD_FREE_SPACE_ANCHOR)
      : action === "github"
        ? settingsRouteFor("integrations.github")
        : settingsRouteFor("integrations.ade-cloud");
}

/**
 * Runs a tray action: the computer limit card opens in place (the account
 * read gives its facts); every other action opens its Settings route.
 */
export function runAdeCloudTrayAction(
  action: AdeCloudTrayAction,
  navigate: (route: string) => void,
  entry: "new_chat" | "home_composer" = "new_chat",
): void {
  if (action === "computer-limit") {
    openCloudComputerLimitCard();
    return;
  }
  if (action === "ads-on") {
    // The Settings switch's yes: its "Turn on ads?" confirm when the server asks for one, and `noticeSeen`.
    // The account read that follows lifts the block, so Send works.
    void setCloudAdsOn(true, cloudAccountNow() ?? {}).catch((error: unknown) => showCloudAdsAnswerFailure(error, "Couldn't turn on ads"));
    return;
  }
  if (action === "publish") {
    // Publish to GitHub opens over this screen, for the open project; Send unlocks once it has a GitHub origin.
    askToPublishToGitHub();
    return;
  }
  if (action === "github") {
    // GitHub opens in place: the typed draft stays, and Send unlocks when the account reads again.
    connectGithubForCloud(entry);
    return;
  }
  navigate(adeCloudTrayActionRoute(action));
}

/** Keeps one array identity while its signature does not change, so memos downstream hold. */
function useStableList<T>(list: T[], signatureOf: (item: T) => string): T[] {
  const ref = useRef<{ signature: string; list: T[] }>({ signature: "", list });
  const signature = list.map(signatureOf).join("\u0002");
  if (signature !== ref.current.signature) ref.current = { signature, list };
  return ref.current.list;
}

/**
 * Everything the composer needs for "Run on ADE Cloud", from data already in
 * memory: the account's computers (one shared read while the draft shows, see
 * `useCloudMachines`), the last list of lane computers (`adeCloudLaneIndex`)
 * until that read answers, and the saved default size. Nothing here reads on
 * a keystroke or on a menu open.
 */
export function useAdeCloudDraft({
  enabled,
  originUrl,
  savedOs = true,
}: {
  /** The draft's launch controls show. */
  enabled: boolean;
  /** The tab project's git origin: which lanes on ADE Cloud are this project's. */
  originUrl: string | null;
  /**
   * Start from the person's saved Linux or Mac pick. False where lanes start
   * for work no person looks at one by one (a Linear batch): Linux until the
   * person picks a Mac there.
   */
  savedOs?: boolean;
}) {
  const cloudEnabled = useAdeCloudEnabled();
  const access = useAdeCloudAccess();
  // Reading the account's computers needs the account to be allowed in; a
  // blocked account still sees the entry, read-only, with the server's sentence.
  const active = enabled && cloudEnabled && access.state !== "blocked";
  // No settle re-reads from here: the menu needs the list in memory, not a timer.
  const machines = useCloudMachines(active, { settle: false });
  const index = useAdeCloudLaneComputers();
  const result = machines.result?.state === "ok" ? machines.result : null;
  const account = result?.account ?? null;
  const origin = useMemo(() => normalizeGitRemoteIdentity(originUrl), [originUrl]);

  // The index is filled by the same read, and keeps the last list while a
  // new read runs: the Run on menu never waits on it.
  const computers = useStableList(
    index.computers.slice(),
    (computer) => `${computer.instanceId}:${computer.laneId}:${computer.laneName}:${computer.projectOrigin ?? ""}:${computer.state}`,
  );
  /** This project's lanes on ADE Cloud, by name: under any address of a renamed repository. */
  const accountProjects = useAccountProjectList();
  const projectLanes = useMemo<AdeCloudLaneComputer[]>(
    () => (origin
      ? computers.filter((computer) => sameRepository(computer.projectOrigin, origin, accountProjects.state === "ready" ? accountProjects.projects : null))
      : []),
    [accountProjects, computers, origin],
  );

  const catalog = useMemo(() => cloudCatalogOf(account), [account]);
  const tiers = useMemo<CloudTier[]>(() => cloudTiers(catalog), [catalog]);
  const defaultTier = useRootAppStore((state) => state.cloudDefaultTier);
  // The person's size pick in this draft, or null while nobody picked one here.
  const [pickedTier, setPickedTier] = useState<CloudSizeId | null>(null);
  const savedTierId: CloudSizeId = cloudOfferedSize(catalog, defaultTier)?.id ?? tiers[0]?.id ?? defaultTier;
  // The draft's own pick wins (a person's, or a saved draft's coming back); else the saved size.
  // Outside batch work a person's pick is also the saved size, like Linux or Mac (a synced
  // account setting), so a draft with no pick of its own starts on the size picked last.
  const tierId: CloudSizeId = pickedTier && tiers.some((tier) => tier.id === pickedTier) ? pickedTier : savedTierId;
  const chooseTier = useCallback((next: CloudSizeId) => {
    setPickedTier(next);
    if (savedOs) pickCloudDefaultTier(next);
  }, [savedOs]);
  // A saved draft's pick coming back: marks the size as picked, never writes the saved size.
  const restoreTier = useCallback((next: CloudSizeId) => setPickedTier(next), []);
  const resetTier = useCallback(() => setPickedTier(null), []);
  // Linux or a DAEX Cloud Mac: offered only while the catalog has `mac`.
  const macOffer = useMemo(() => cloudMacOfferOf(account), [account]);
  const defaultOs = useRootAppStore((state) => state.cloudDefaultOs);
  // Batch work keeps its own pick (Linux until the person picks a Mac there).
  const [pickedOs, setPickedOs] = useState<CloudComputerOs | null>(null);
  // A batch dialog stays mounted between opens: each open starts on Linux again.
  useEffect(() => {
    if (!enabled) setPickedOs(null);
  }, [enabled]);
  const os: CloudComputerOs = macOffer ? (savedOs ? defaultOs : pickedOs ?? "linux") : "linux";
  // Elsewhere the last pick is the saved one (a synced account setting), so
  // the composer, the new lane dialog and every other window show one answer.
  const chooseOs = useCallback((next: CloudComputerOs) => {
    if (savedOs) rootAppStoreApi.getState().setCloudDefaultOs(next);
    else setPickedOs(next);
  }, [savedOs]);
  // Hours left now (the plan's and earned ones), and the Run on row's line: the
  // size a new lane gets and how long those hours last at it.
  const hoursLeftMilli = account ? cloudHoursLeftMilli(account) : null;
  const words = useMemo(() => cloudUnitWords(account), [account]);
  // Pricing v3: the size menu shows each size's two prices (the account's ads decide which leads).
  const priced = useMemo(() => (cloudPricingOf(account) ? { view: cloudAdsViewOf(account) } : null), [account]);
  // The ads that price this start: none for a start that pays the full price.
  const startView = priced?.view ?? null;
  const runOnLine = useMemo(() => {
    if (os === "mac" && macOffer && account) {
      if (cloudOutOfHours(account) && hoursLeftMilli === 0) return `Mac · no ${words.noun} left`;
      return `Mac · ${cloudMacTimeAt(macOffer, hoursLeftMilli ?? 0, startView)} left`;
    }
    const tier = tiers.find((entry) => entry.id === tierId) ?? null;
    if (!account || !tier) return null;
    const label = cloudSizeShortLabel(tier);
    // Small never uses hours: it stays unlimited, also at 0 hours left (`cloudTierHoursAt` says so).
    if (!cloudTierUsesHours(tier)) return `${label} · ${cloudTierHoursAt(tier, 0).toLowerCase()}`;
    // Pricing v3: free with ads on here (Free's Small), whatever credits are left.
    if (startView?.available && startView.on && tier.adMultiplierMilli === 0) return `${label} · free with ads`;
    if (cloudOutOfHours(account) && hoursLeftMilli === 0) return `${label} · no ${words.noun} left`;
    // Time at the price this start pays now, from the credits it can spend (Settings' "Left at this size" also counts free credits that wait on GitHub).
    return `${label} · ${cloudTierHoursAt({ multiplierMilli: cloudTierRateNowMilli(tier, startView) }, hoursLeftMilli ?? 0)} left at this size`;
  }, [account, hoursLeftMilli, macOffer, os, startView, tierId, tiers, words]);

  return {
    /**
     * ADE Cloud is one machine every account has: the Run on menu always
     * lists it (also before the server answers). ADE Web starts the lane
     * through the account server (`POST /cloud/launches`).
     */
    available: true,
    /**
     * Why ADE Cloud can't start or wake anything from here, or null: the
     * account is blocked (the server's sentence), ADE is signed out, or ADE
     * Web has no account sign-in in this browser. The entry still shows, off.
     */
    doBlock: adeCloudDoBlock(access)
      ?? (isWebClientMode() && !accountCloudLaunchesAvailable() ? `Sign in to ${BRAND.NAME} in this browser to use ${BRAND.CLOUD_NAME}.` : null),
    account,
    /** The account's computers from the shared read (empty until it answers). */
    machines: result?.machines ?? NO_MACHINES,
    /** True once any read (or the saved copy) said which lanes exist. */
    // A lane that matches only through a renamed repository's other address
    // is missing until the account's project list loads: not known before then.
    lanesKnown: index.known && accountProjects.state !== "unknown",
    projectLanes,
    /** The account's lane computers: the Run on menu lists them under ADE Cloud, not as computers. */
    computers,
    /** Every ADE Cloud computer of the account (`isAdeCloudComputer`), a lane's or not. */
    index,
    tiers,
    tierId,
    /** The size picked in this draft, or null while nobody picked one here (what a saved pick keeps). */
    pickedTier,
    defaultTier,
    /** A person's size pick: outside batch work it is also the saved size. */
    chooseTier,
    restoreTier,
    /** Back to the saved size: after a launch, the next draft starts on the size picked last. */
    resetTier,
    /** The DAEX Cloud Mac offer, or null (nothing about a Mac shows). */
    macOffer,
    /** Linux or Mac for this draft: always `linux` while the catalog has no Mac. */
    os,
    chooseOs,
    hoursLeftMilli,
    /** The account's words (`cloudUnitWords`). */
    words,
    /** Pricing v3's ads for the size menu's two prices; null without Pricing v3. */
    priced,
    runOnLine,
    refresh: machines.refresh,
  };
}

export type AdeCloudDraft = ReturnType<typeof useAdeCloudDraft>;

/** What a send to ADE Cloud needs, written each render by `useAdeCloudComposer` (the pane's send callback is defined earlier). */
export type AdeCloudSend = {
  tierId: CloudSizeId;
  /** `default` while the size follows the default (nobody picked one): a Small may move to Medium when its setup needs more memory. */
  sizeChoice: "default" | "picked";
  /** `mac` only while the catalog offers a Mac and this draft shows it picked. */
  os: CloudComputerOs;
  originUrl: string | null;
  tabBinding: OpenProjectBinding | null;
  /** The ADE Cloud lane picked, or null for a new lane. */
  lane: AdeCloudLaneComputer | null;
  /** Set while Send is off; the send never starts then. */
  notice: AdeCloudTrayNotice | null;
  connections: readonly RemoteRuntimeConnectionStatus[];
  /** After a new lane starts: the draft drops its pick, so the next one starts on the saved size. */
  resetTier: () => void;
};

/**
 * The composer's ADE Cloud pick, derived each render from the draft's Run on
 * state: the lane list, the picked lane, the label above the box (why Send
 * can't go), what Send needs (`sendRef`), and where the label's actions open.
 */
/**
 * Antigravity on ADE Cloud uses the Google sign-in ADE carries from a
 * person's own computer. Without it a computer would wait for a browser
 * sign-in it can't do.
 */
export const ANTIGRAVITY_NOT_CARRIED_SENTENCE =
  `Sign in to Antigravity in ${BRAND.NAME} on your computer once (Allow the Keychain or Credential Manager if asked). ${BRAND.CLOUD_NAME} then uses that sign-in.`;

/**
 * Whether the account carries an Antigravity sign-in to ADE Cloud: true,
 * false, or null while unknown (no answer yet, or a server that doesn't say).
 * Read once when Antigravity is picked with ADE Cloud, and again on window
 * focus (a sign-in on the computer, then back here). No timer. Account level,
 * so no pin.
 *
 * On ADE Web the same read (`GET /cloud/sign-ins`) also answers whether the
 * account has nothing to run a chat with on DAEX Cloud
 * (`cloudNothingSignedIn`), for a fresh draft's free default: one read per
 * fresh draft (`freeDefaultDraftKey`), not again on a model change. The
 * answer belongs to the account and to that draft: the read is keyed on both,
 * a read that started under another account is not kept, and the answer is
 * dropped when the draft stops being fresh, so the next fresh draft reads
 * again. Never stored; a failed read is "not known" (null), which keeps
 * today's default.
 */
function useAntigravityCarried(
  wanted: boolean,
  freeDefaultDraftKey: string | null,
  codexKeyWanted = false,
  visible = true,
): {
  carried: boolean | null;
  /** The first read hasn't answered or failed yet. */
  checking: boolean;
  nothingSignedIn: boolean | null;
  codexSavedKeyStatus: "loading" | "saved" | "absent" | "unknown";
} {
  const [answer, setAnswer] = useState<{
    key: string;
    carried: boolean | null;
    nothingSignedIn: boolean | null;
    codexSavedKey: boolean | null;
  } | null>(null);
  const scope = useAccountScope();
  const readSeqRef = useRef(0);
  // A fresh web draft keys the read on the draft, so Antigravity coming and
  // going reads nothing more. Both keys name the account: another account reads again.
  const base = freeDefaultDraftKey != null ? `draft:${freeDefaultDraftKey}` : wanted ? "antigravity" : codexKeyWanted ? "codex-key" : null;
  const readKey = base && scope !== undefined ? `${base}@${scope ?? "signed-out"}` : null;
  const read = useCallback((key: string, isCancelled: () => boolean) => {
    const seq = ++readSeqRef.current;
    const stamp = accountReadStamp();
    // ADE Web reads the account's sign-ins (`GET /cloud/sign-ins`), whose
    // `carried` answers Antigravity and whose facts answer the free default.
    // Its `cloud.carriedSignIns` reads the same route for `carried` alone, so
    // web takes this one. The desktop has no `cloudLaunches`: it asks main.
    const webRead = isWebClientMode() ? window.ade?.cloudLaunches?.signIns : undefined;
    const desktopRead = window.ade?.cloud?.carriedSignIns;
    const reply: Promise<{ carried: boolean | null; nothingSignedIn: boolean | null; codexSavedKey: boolean | null }> = webRead
      // With no account client the web's read throws at once: a failed read like any other, never a throw here.
      ? Promise.resolve().then(webRead).then((signIns) => ({
        carried: typeof signIns.carried?.antigravity === "boolean" ? signIns.carried.antigravity : null,
        nothingSignedIn: cloudNothingSignedIn(cloudSignInFactsOfSignIns(signIns)),
        codexSavedKey: signIns.unknown
          ? null
          : signIns.signIns?.some((entry) => entry.id === "codex" && entry.saved) === true,
      }))
      : desktopRead
        ? desktopRead().then((value) => ({
          carried: typeof value?.antigravity === "boolean" ? value.antigravity : null,
          nothingSignedIn: null,
          codexSavedKey: null,
        }))
        : Promise.resolve({ carried: null, nothingSignedIn: null, codexSavedKey: null });
    void reply.then(
      (value) => {
        if (!isCancelled() && seq === readSeqRef.current && isAccountReadCurrent(stamp)) {
          setAnswer((last) => ({
            key,
            ...value,
            // Preserve the last confirmed Codex key status for this key when a refresh comes back unknown.
            codexSavedKey: value.codexSavedKey ?? (last?.key === key ? last.codexSavedKey : null),
          }));
        }
      },
      // Unknown stays unknown; the next focus or visibility return reads again.
      (error: unknown) => {
        if (!isCancelled() && seq === readSeqRef.current) {
          setAnswer((last) => last?.key === key ? last : { key, carried: null, nothingSignedIn: null, codexSavedKey: null });
        }
        captureError(error, { level: "warning", handled: true, fingerprint: ["ade-cloud", "carried-sign-ins-read"] });
      },
    );
  }, []);
  useEffect(() => {
    // The last draft's or account's answer is not this one's (the next fresh draft reads again).
    readSeqRef.current += 1;
    setAnswer(null);
    if (!readKey) return undefined;
    let cancelled = false;
    read(readKey, () => cancelled);
    return () => {
      cancelled = true;
      readSeqRef.current += 1;
    };
  }, [read, readKey]);
  // Only while Antigravity or Codex key check is active: a sign-in on the computer/settings, then back here.
  useEffect(() => {
    if ((!wanted && !codexKeyWanted) || !readKey) return undefined;
    let cancelled = false;
    const onFocus = () => read(readKey, () => cancelled);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, [codexKeyWanted, read, readKey, wanted]);
  // Back from Settings in the same tab is a route change (no window focus): re-read when the tile returns.
  const wasVisible = useRef(visible);
  useEffect(() => {
    const cameBack = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (!cameBack || (!wanted && !codexKeyWanted) || !readKey) return undefined;
    let cancelled = false;
    read(readKey, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [codexKeyWanted, read, readKey, visible, wanted]);
  const current = answer && answer.key === readKey ? answer : null;
  const codexSavedKeyStatus: "loading" | "saved" | "absent" | "unknown" = !isWebClientMode() || !codexKeyWanted
    ? "absent"
    : !current
      ? "loading"
      : current.codexSavedKey === true
        ? "saved"
        : current.codexSavedKey === false
          ? "absent"
          : "unknown";
  return {
    carried: wanted ? current?.carried ?? null : null,
    checking: wanted && !current,
    nothingSignedIn: freeDefaultDraftKey != null ? current?.nothingSignedIn ?? null : null,
    codexSavedKeyStatus,
  };
}

export function useAdeCloudComposer(input: {
  draft: ReturnType<typeof useAdeCloudDraft>;
  mode: boolean;
  laneId: string | null;
  setLaneId: (laneId: string | null) => void;
  showControls: boolean;
  parallelChatMode: boolean;
  isCliDraft: boolean;
  /** The draft chat's provider: ADE Web can't start one that signs in only from the desktop. */
  provider: AgentChatProvider | null;
  /** The provider's name, for a Mac's refusal sentence when the server sent none. */
  providerLabel?: string | null;
  attachments: AgentChatFileRef[];
  newLaneConfig: NewLaneDraftConfig | null;
  /** Stable (module level): the launch's lane config from the "+" lane's draft. */
  laneConfigOf: (config: NewLaneDraftConfig) => ChatLaunchLaneConfig;
  selectorLanes: readonly RoutedDraftLane[];
  tabBinding: OpenProjectBinding | null;
  connections: readonly RemoteRuntimeConnectionStatus[];
  sendRef: MutableRefObject<AdeCloudSend | null>;
  navigate: (to: string) => void;
  /** Whether the composer is on screen (the Work tab shown and its tile visible); coming back re-reads a refusal. */
  visible: boolean;
  /**
   * ADE Web only: the key of a fresh DAEX Cloud chat draft that may start on
   * a free model. The account's sign-ins are read once for it; null otherwise.
   */
  freeDefaultDraftKey?: string | null;
}) {
  const { draft, mode, laneId, setLaneId, navigate } = input;
  /**
   * The lane list with ADE Cloud picked: Auto-create lane first (or the "+"
   * lane's name), then this project's lanes on ADE Cloud by name, read from
   * the computers' metadata with no wake. No Primary: ADE Cloud has none.
   */
  const shelfLanes = useMemo<RoutedDraftLane[]>(() => {
    const autoRow = input.selectorLanes.find((lane) => isAutoCreateLaneOptionId(lane.id))
      ?? (AUTO_CREATE_LANE_OPTION as RoutedDraftLane);
    const recipeName = laneRecipeName(input.newLaneConfig);
    return [
      // A recipe with only a start picked (the lane capsule's start menu) keeps the row's name.
      recipeName ? { ...autoRow, name: recipeName, detail: "New" } : { ...autoRow, detail: null },
      ...draft.projectLanes.map((lane) => ({ id: lane.laneId, name: lane.laneName } as RoutedDraftLane)),
    ];
  }, [draft.projectLanes, input.selectorLanes, input.newLaneConfig]);
  const selectedLane = laneId
    ? draft.projectLanes.find((lane) => lane.laneId === laneId) ?? null
    : null;
  // A lane that went away (deleted elsewhere) falls back to a new lane.
  useEffect(() => {
    if (laneId && draft.lanesKnown && !selectedLane) setLaneId(null);
  }, [draft.lanesKnown, laneId, selectedLane, setLaneId]);
  const newLane = mode && !selectedLane;
  // The origin of a local tab comes from the recent projects read, which can
  // land after this renders (a project just cloned or opened): read it again
  // when that memory changes, or "no GitHub origin" stays on Send.
  useSyncExternalStore(subscribeProjectOriginMemory, projectOriginMemoryVersion, projectOriginMemoryVersion);
  const originUrl = originUrlForBinding(input.tabBinding);
  const isDaexOrigin = isDaexHostedRemote(originUrl);
  // Can a new computer clone this repository with the account's credentials?
  // Asked before Send (account-level, no pin), once per repository, so a
  // private repository with no git credential that follows the account is a
  // label here, never a failed "Clone repository" step after the computer was
  // made (C4, beta.12 #15). Asked again when GitHub's connection changes
  // (main tells again once the account's copy is written), and while it
  // refuses, when the composer comes back into view (back from Settings, the
  // tile shown again), on window focus and on a blocked Send: the Work tab
  // stays mounted while the person connects GitHub in Settings.
  const [gitPreflight, setGitPreflight] = useState<{ originUrl: string; result: CloudGitPreflight | null } | null>(null);
  const [gitPreflightRead, setGitPreflightRead] = useState(0);
  const preflightWanted = mode && newLane && input.showControls && Boolean(originUrl) && !isDaexOrigin;
  useEffect(() => {
    if (!preflightWanted || !originUrl) return undefined;
    const read = window.ade?.cloud?.gitPreflight;
    if (typeof read !== "function") return undefined;
    let cancelled = false;
    void read({ originUrl }).then(
      (result) => {
        if (!cancelled) setGitPreflight({ originUrl, result });
      },
      (error: unknown) => {
        // Unknown is never a block: the launch's own check still says why.
        console.warn("[chat] ADE Cloud git preflight failed", error);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [gitPreflightRead, originUrl, preflightWanted]);
  const gitRefusal = gitPreflight && gitPreflight.originUrl === originUrl && gitPreflight.result && !gitPreflight.result.ok
    ? gitPreflight.result
    : null;
  // The App counts as the account's git credential whenever it is connected,
  // at account level. An installation for selected repositories may leave
  // this one out: ask once, so Send stops here with the one-click fix.
  const gitViaApp = Boolean(
    gitPreflight && gitPreflight.originUrl === originUrl && gitPreflight.result?.ok && gitPreflight.result.via === "app",
  );
  const githubAccessBlock = useGithubRepoAccessBlock(originUrl, preflightWanted && gitViaApp, gitPreflightRead);
  const recheckGitPreflight = useCallback(() => setGitPreflightRead((count) => count + 1), []);
  useEffect(() => {
    if (!preflightWanted) return undefined;
    return window.ade?.github?.onStatusChanged?.(() => recheckGitPreflight()) ?? undefined;
  }, [preflightWanted, recheckGitPreflight]);
  const refusedNow = gitRefusal != null || githubAccessBlock != null;
  useEffect(() => {
    if (!preflightWanted || !refusedNow) return undefined;
    window.addEventListener("focus", recheckGitPreflight);
    return () => window.removeEventListener("focus", recheckGitPreflight);
  }, [preflightWanted, recheckGitPreflight, refusedNow]);
  // Back from Settings is a route change (no window focus): the parked Work
  // surface's tile turns visible again, and that re-reads while a refusal
  // holds Send. So does a hidden tile shown again.
  const visible = input.visible;
  const wasVisible = useRef(visible);
  useEffect(() => {
    const cameBack = visible && !wasVisible.current;
    wasVisible.current = visible;
    if (cameBack && preflightWanted && refusedNow) recheckGitPreflight();
  }, [preflightWanted, recheckGitPreflight, refusedNow, visible]);
  /**
   * Why Send can't go to ADE Cloud now, shown above the box before Send:
   * a fact of the account (out of hours, all computers in use, disk full) or
   * a start refusal the composer can already see (a local file, an
   * "uncommitted" start, no GitHub origin, parallel models). A CLI draft
   * starts on the new computer once its setup and provider sign-in finish.
   * The same sentences main would refuse with, so none appears after Send.
   */
  const {
    carried: antigravityCarried,
    checking: antigravityChecking,
    nothingSignedIn: accountNothingSignedIn,
    codexSavedKeyStatus,
  } = useAntigravityCarried(
    Boolean(mode && input.showControls && !input.isCliDraft && input.provider === "antigravity"),
    mode && input.showControls && !input.isCliDraft ? input.freeDefaultDraftKey ?? null : null,
    Boolean(isWebClientMode() && mode && input.showControls && input.provider === "codex"),
    visible,
  );
  const notice = useMemo<AdeCloudTrayNotice | null>(() => {
    if (!mode || !input.showControls) return null;
    // One rule for every start refusal, new lane or existing lane: while the
    // pick can't run this draft, the label says why and Send is off. The pick
    // stays, so switching back (to one model, to a chat) runs it again.
    if (input.parallelChatMode) {
      return {
        tone: "notice",
        message: "Parallel models runs on this computer. Pick This computer to use it.",
        short: "Parallel models runs here only.",
        actions: [],
      };
    }
    // Blocked or signed out: nothing can start or wake; reading still works.
    if (draft.doBlock) {
      return { tone: "blocked", message: draft.doBlock, short: `${BRAND.CLOUD_NAME} can't start work now.`, actions: [] };
    }
    // A new lane's size decides whether hours matter (Small never uses them).
    const mac = newLane && draft.os === "mac";
    const accountBlock = adeCloudAccountBlock(draft.account, { newLane, sizeId: newLane ? draft.tierId : null, personMessage: true, os: mac ? "mac" : null });
    if (accountBlock) return accountBlock;
    // A provider the server says can't run on a Mac, before the person starts.
    const macRefusal = mac ? cloudMacProviderRefusal(draft.macOffer, input.provider, input.isCliDraft ? "cli" : "chat", input.providerLabel) : null;
    if (macRefusal) return { tone: "notice", message: macRefusal, short: "This one can't run on a Mac.", actions: [] };
    // Antigravity runs on the sign-in the account carries from a computer of
    // the person's own. Known not carried, say how; on the web, also while
    // unknown (it can't carry one itself).
    if (!input.isCliDraft && input.provider === "antigravity" && (antigravityCarried === false || (antigravityCarried == null && isWebClientMode()))) {
      return {
        tone: "notice",
        message: ANTIGRAVITY_NOT_CARRIED_SENTENCE,
        short: "Sign in to Antigravity on your computer first.",
        actions: [],
        checking: antigravityChecking,
      };
    }
    if (!newLane) return null;
    // The account server can't finish a sign-in that runs only on the desktop:
    // the computer would wait on it until it gives up. Antigravity has its own
    // rule above (the carried sign-in).
    const remoteSignIn = isWebClientMode() && !input.isCliDraft && input.provider !== "antigravity" ? cloudRemoteSignInOf(input.provider) : null;
    if (remoteSignIn?.remoteSignIn === "desktop") {
      return {
        tone: "notice",
        message: cloudRemoteSignInRefusal(remoteSignIn),
        short: `${remoteSignIn.label} on ${BRAND.CLOUD_NAME}: desktop app only.`,
        actions: [],
      };
    }
    const rawProblem = cloudLaneLaunchStartRefusal({
      args: {
        kind: input.isCliDraft ? "cli" : "chat",
        mode: "foreground",
        launchId: "",
        prompt: "",
        attachments: input.attachments,
        cloud: { sizeId: draft.tierId },
        ...(input.newLaneConfig ? { laneConfig: input.laneConfigOf(input.newLaneConfig) } : {}),
        ...(input.isCliDraft ? {} : { chat: { create: {} as ChatLaunchChatArgs["create"], message: { text: "", attachments: input.attachments } } }),
      },
      originUrl,
    });
    // Validated DAEX-hosted origins (`git.ade-app.dev/p/<slug>`) boot Cloud directly without GitHub.
    const problem = rawProblem && isDaexOrigin && (rawProblem.code === "no_github" || rawProblem.short === "Needs GitHub.")
      ? null
      : rawProblem;
    // Not on GitHub: Publish is the way through, right where Send stopped (the desktop's header owns it).
    if (problem) return { tone: "notice", message: problem.message, short: problem.short, actions: problem.code === "no_github" && !isWebClientMode() ? ["publish"] : [] };
    if (!isDaexOrigin && gitRefusal) {
      return {
        tone: "blocked",
        message: gitRefusal.message,
        short: "Connect GitHub to clone this repository.",
        actions: ["github"],
      };
    }
    if (!isDaexOrigin && githubAccessBlock) return cloudGithubAccessNotice(githubAccessBlock);
    return null;
  }, [
    antigravityCarried,
    antigravityChecking,
    draft.account,
    draft.doBlock,
    gitRefusal,
    githubAccessBlock,
    isDaexOrigin,
    draft.tierId,
    draft.os,
    draft.macOffer,
    mode,
    newLane,
    originUrl,
    input.attachments,
    input.newLaneConfig,
    input.laneConfigOf,
    input.isCliDraft,
    input.parallelChatMode,
    input.provider,
    input.providerLabel,
    input.showControls,
  ]);
  input.sendRef.current = mode
    ? {
        tierId: draft.tierId,
        sizeChoice: draft.pickedTier ? "picked" : "default",
        os: newLane ? draft.os : "linux",
        originUrl,
        tabBinding: input.tabBinding,
        lane: selectedLane,
        notice,
        connections: input.connections,
        resetTier: draft.resetTier,
      }
    : null;
  const openSettings = useCallback((action: AdeCloudTrayAction) => runAdeCloudTrayAction(action, navigate), [navigate]);

  /** A blocked Send: ask GitHub again when its refusal is what holds Send. */
  const recheckSendBlock = useCallback(() => {
    if (refusedNow) recheckGitPreflight();
  }, [recheckGitPreflight, refusedNow]);

  return { shelfLanes, selectedLane, newLane, notice, openSettings, recheckSendBlock, accountNothingSignedIn, codexSavedKeyStatus };
}
