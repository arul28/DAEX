import {
  ArrowClockwise,
  ArrowSquareOut,
  Clipboard,
  FileText,
  Funnel,
  ImageSquare,
  MagnifyingGlass,
  SpinnerGap,
  Trash,
  VideoCamera,
  WarningCircle,
  X,
} from "@phosphor-icons/react";
import React, {
  useCallback,
  useMemo,
  useState,
} from "react";
import type {
  ComputerUseArtifactDeleteResult,
  ComputerUseArtifactView,
  ComputerUseOwnerSnapshot,
  OpenProjectBinding,
} from "../../../shared/types";
import {
  proofRecordedBeforeRequestLine,
  readProofProvenance,
} from "../../../shared/proofProvenance";
import { cn } from "../ui/cn";
import { MediaLightbox } from "../ui/MediaLightbox";
import { readDemoChapters } from "../../../shared/demoVideo/demoProofText";
import { SectionHeader } from "./ChatSubagentsPanel";
import { INPUT_CLASS_NAME } from "../lanes/laneDialogTokens";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import {
  buildProofDrawerGroups,
  EMPTY_PROOF_DRAWER_FILTER,
  proofArtifactPullRequest,
  type ProofDrawerFilter,
  type ProofDrawerFocus,
  type ProofDrawerGroup,
  type ProofDrawerItem,
} from "../../../shared/proofDrawerModel";
import { Banner } from "../ui/notice/Banner";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { CHANGED_WHILE_ASLEEP_MESSAGE } from "../../../shared/chatActionsGuard";
import {
  isCitationOnlyProofArtifact,
  isShowOnlyProofArtifact,
  useChatActionsAvailabilityContext,
} from "./chatActionsCloudState";
import { useChatLinkOpener } from "./useChatLinkOpener";
import { ProofVideoPoster } from "./ProofVideoPoster";
import { useHelperSavedProof, useSavedChatProof } from "./SavedChatProof";
import {
  externalArtifactUrl,
  isBrokenArtifact,
  isImageArtifact,
  isVideoArtifact,
  recoverableArtifactSource,
  useArtifactPreview,
} from "./useArtifactPreview";
import { useProofFileSource } from "./proofFileSource";
import { runFileCopy } from "../files/v2/fileTransfer";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { requireChatPin } from "./chatMachinePin";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";

function relativeTime(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return "";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function assertArtifactDeletionSucceeded(result: ComputerUseArtifactDeleteResult | null): void {
  if (!result) throw new Error("Deleting proof is not available here.");
  if (result.failed.length === 0) return;
  throw new Error([...new Set(result.failed.map((failure) => failure.reason))].join("; "));
}

/**
 * Whether an attached video predates the request: the one provenance fact a
 * proof surface prints. Where the bytes came from is kept in the record and
 * not drawn; the owner found the "Captured by ADE" lines to be noise.
 */
export function ProofProvenanceLines({ artifact, warningClassName }: {
  artifact: ComputerUseArtifactView;
  warningClassName: string;
}) {
  const older = proofRecordedBeforeRequestLine(readProofProvenance(artifact.metadata));
  if (!older) return null;
  return (
    <div data-proof-recorded-before-request="" className={cn("truncate", warningClassName)} title={older}>
      {older}
    </div>
  );
}

export function ProofPreviewFailureNotice({ failureText, onRetry, retryLabel = "Retry" }: {
  failureText: string;
  /** Offered when another try can work (a machine that was slow or away). */
  onRetry?: (() => void) | null;
  /** "Wake" when the try wakes a sleeping cloud computer first. */
  retryLabel?: "Retry" | "Wake";
}) {
  return (
    <Banner
      model={{
        id: "proof-preview-failed",
        tone: "warning",
        title: failureText,
        ...(onRetry ? { actions: [{ label: retryLabel, onClick: onRetry }] } : {}),
      }}
      layout="inline"
    />
  );
}

function ArtifactKindIcon({ artifact, size = 14 }: {
  artifact: ComputerUseArtifactView;
  size?: number;
}) {
  if (isImageArtifact(artifact)) return <ImageSquare size={size} weight="duotone" />;
  if (isVideoArtifact(artifact)) return <VideoCamera size={size} weight="duotone" />;
  return <FileText size={size} weight="duotone" />;
}

/**
 * A proof picture or video opened full size, in ADE's one media viewer. Copy
 * and download read the bytes through the chat's runtime, so they work for
 * proof on this computer, on a paired one and in the web client.
 */
export function ArtifactLightbox({
  artifact,
  preview,
  placeholder = null,
  failed,
  failureText,
  onMediaError,
  onClose,
}: {
  artifact: ComputerUseArtifactView;
  preview: string;
  /** The tile's smaller copy, shown at once while `preview` (the original) loads. */
  placeholder?: string | null;
  failed: boolean;
  failureText: string;
  onMediaError: () => void;
  onClose: () => void;
}) {
  const scope = useChatRuntimeScope();
  const readDataUrl = useCallback(
    async () => window.ade.computerUse.readArtifactPreview({ uri: artifact.uri }, requireChatPin(scope.pin)),
    [artifact.uri, scope.pin],
  );
  const copySource = useProofFileSource(artifact);
  // A video that plays from main's media server is saved by main, which can
  // stream it whole; the preview read stops at 10 MB.
  const saveMediaAs = window.ade.computerUse.saveMediaAs;
  const video = isVideoArtifact(artifact);
  const saveToDisk = useMemo(() => (
    video && isAdeAvailable(saveMediaAs) && /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(preview)
      ? async () => {
        const extension = artifact.uri.match(/\.[a-z0-9]+$/i)?.[0] ?? ".mp4";
        await saveMediaAs({ url: preview, fileName: `${artifact.title || "ade-proof"}${extension}` });
      }
      : undefined
  ), [artifact.title, artifact.uri, preview, saveMediaAs, video]);
  return (
    <MediaLightbox
      src={preview}
      placeholderSrc={placeholder}
      kind={isImageArtifact(artifact) ? "image" : "video"}
      title={artifact.description?.trim() || artifact.title}
      readDataUrl={externalArtifactUrl(artifact.uri) ? undefined : readDataUrl}
      saveToDisk={saveToDisk}
      copySource={copySource ?? undefined}
      onMediaError={onMediaError}
      failureText={failed ? failureText : null}
      chapters={video ? readDemoChapters(artifact.metadata) : undefined}
      onClose={onClose}
    />
  );
}

/**
 * A drawer tile. The rail is ~322px wide, so this is a two-up thumbnail with
 * the label underneath rather than one full-width card at reduced height —
 * that layout truncated every title to "ADE Activity…" and collapsed the
 * metadata line to "screens… · 7h ago".
 */
function DrawerProofTile({
  artifact,
  allowLocalArtifactProtocol,
  busy,
  onDelete,
  onRecover,
}: {
  artifact: ComputerUseArtifactView;
  allowLocalArtifactProtocol: boolean;
  busy: boolean;
  onDelete: (artifact: ComputerUseArtifactView) => void;
  onRecover: (artifact: ComputerUseArtifactView) => void;
}) {
  const scope = useChatRuntimeScope();
  const availability = useChatActionsAvailabilityContext();
  const computerAway = availability.away;
  const image = isImageArtifact(artifact);
  const video = isVideoArtifact(artifact);
  const storedFileMissing = isBrokenArtifact(artifact);
  const showOnly = isShowOnlyProofArtifact(artifact);
  // Awake chats load live previews immediately with zero saved/helper lookups.
  // Saved copies are queried only when away, or after a live miss on cloud/helper-eligible proof.
  const livePreviewEnabled = !computerAway && !storedFileMissing;
  const {
    containerRef,
    preview: livePreview,
    fullPreview: liveFullPreview,
    loading: liveLoading,
    failed: liveFailed,
    explanation,
    onMediaError,
    retry,
  } = useArtifactPreview(artifact, allowLocalArtifactProtocol, { enabled: livePreviewEnabled });
  const eligibleForSavedFallback = computerAway
    || scope.isRemote
    || isCitationOnlyProofArtifact(artifact)
    || artifact.uri.startsWith("ade-proof://");
  const wantSaved = (image || video) && !storedFileMissing && eligibleForSavedFallback && (computerAway || liveFailed);
  const savedProof = useSavedChatProof(artifact.id, wantSaved);
  const helperProof = useHelperSavedProof(
    artifact.id,
    wantSaved && (savedProof.status === "off" || savedProof.status === "none"),
  );
  const readySaved = savedProof.status === "ready"
    ? savedProof.proof
    : helperProof.status === "ready"
      ? helperProof.proof
      : null;
  const savedLoading = wantSaved && (savedProof.status === "loading" || helperProof.status === "loading");
  const savedIsVideoStill = readySaved?.source === "video";
  const useSavedForDisplay = readySaved != null && (computerAway || liveFailed);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [savedLightboxOpen, setSavedLightboxOpen] = useState(false);
  const externalUrl = externalArtifactUrl(artifact.uri);
  const preview = useSavedForDisplay && readySaved ? readySaved.dataUrl : livePreview;
  const fullPreview = useSavedForDisplay && readySaved ? readySaved.dataUrl : liveFullPreview;
  const loading = !useSavedForDisplay && (computerAway ? savedLoading : (liveLoading || savedLoading));
  const awayWithoutSaved = computerAway && !useSavedForDisplay && !savedLoading && !storedFileMissing && !externalUrl;
  const failed = !useSavedForDisplay && !awayWithoutSaved && !savedLoading && liveFailed;
  const hasPreviewProblem = storedFileMissing || failed;
  const failureText = externalUrl ? "Stored at its source." : explanation;
  const recoverable = !showOnly && recoverableArtifactSource(artifact) !== null;
  const copySource = useProofFileSource(artifact);
  const openChatLink = useChatLinkOpener();
  const pullRequest = proofArtifactPullRequest(artifact);
  const mutateBlocked = Boolean(availability.blockedReason);
  const itemWaking = availability.isItemWaking("proof", artifact.id);
  const itemPending = availability.isItemPending("proof", artifact.id);

  return (
    <div
      ref={containerRef}
      data-chat-proof-artifact={artifact.id}
      className={cn(
        "group/tile relative flex min-w-0 flex-col gap-1",
        busy && "pointer-events-none opacity-45",
      )}
    >
      <div
        className={cn(
          "relative overflow-hidden rounded-lg border bg-black/22",
          hasPreviewProblem
            ? "border-amber-200/[0.11] bg-amber-300/[0.03]"
            : "border-fg/[0.07]",
        )}
      >
        {hasPreviewProblem ? (
          // Missing or unpreviewable items shrink to a short strip instead of
          // wasting the drawer rail on an empty thumbnail.
          retry ? (
            <button
              type="button"
              onClick={retry}
              aria-label={`${failureText} Retry`}
              title={`${failureText} Click to try again.`}
              className="flex h-14 w-full items-center justify-center gap-1.5 px-2 font-sans text-[10px] text-amber-100/70 hover:bg-amber-200/[0.06] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-amber-200/45"
            >
              <WarningCircle size={15} weight="duotone" className="text-amber-200/45" />
              Retry
            </button>
          ) : (
            <div className="flex h-14 items-center justify-center px-2">
              <WarningCircle size={15} weight="duotone" className="text-amber-200/45" />
            </div>
          )
        ) : loading ? (
          <div className="flex h-[50px] items-center justify-center text-muted-fg/30">
            <SpinnerGap size={15} className="animate-spin" aria-label="Loading proof preview" />
          </div>
        ) : useSavedForDisplay && readySaved ? (
          <button
            type="button"
            className="relative block w-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-300/45"
            aria-label={`Enlarge ${artifact.title}`}
            onClick={() => setSavedLightboxOpen(true)}
          >
            <img
              src={readySaved.dataUrl}
              alt={artifact.title}
              className="block h-[50px] w-full object-cover"
            />
            {savedIsVideoStill ? (
              <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/75 px-1 py-px font-mono text-[8.5px] text-white/85">
                still
              </span>
            ) : null}
          </button>
        ) : awayWithoutSaved ? (
          availability.canWake ? (
            <button
              type="button"
              disabled={itemWaking}
              onClick={() => void availability.runOnAwakeComputer("proof", () => undefined, {
                itemId: artifact.id,
                errorTitle: availability.isMac ? "Couldn't start" : "Couldn't wake",
              })}
              title={availability.isMac ? "Start to load this preview" : "Wake to load this preview"}
              className="flex h-[50px] w-full items-center justify-center gap-1.5 px-2 font-sans text-[10px] text-fg/55 transition-colors hover:bg-fg/[0.05] hover:text-fg/80 disabled:cursor-default disabled:opacity-50"
            >
              <ArtifactKindIcon artifact={artifact} size={14} />
              <span>{itemWaking ? availability.wakingLabel : (availability.isMac ? "Start to view" : "Wake to view")}</span>
            </button>
          ) : (
            <div
              className="flex h-[50px] items-center justify-center gap-1.5 px-2 font-sans text-[10px] text-fg/40"
              title={availability.blockedTitle ?? undefined}
            >
              <ArtifactKindIcon artifact={artifact} size={14} />
              <span>{availability.blockedReason ?? "Unavailable"}</span>
            </div>
          )
        ) : preview && image ? (
          <button
            type="button"
            className="block w-full focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-300/45"
            aria-label={`Enlarge ${artifact.title}`}
            onClick={() => setLightboxOpen(true)}
          >
            <img
              src={preview}
              alt={artifact.title}
              onError={onMediaError}
              className="block h-[50px] w-full object-cover"
            />
          </button>
        ) : preview && video ? (
          <ProofVideoPoster
            artifact={artifact}
            preview={preview}
            badgeSize="sm"
            className="h-[50px]"
            onOpen={() => setLightboxOpen(true)}
            onError={onMediaError}
          />
        ) : (
          <div className="flex h-[50px] items-center justify-center text-muted-fg/28">
            <ArtifactKindIcon artifact={artifact} size={17} />
          </div>
        )}

        <div className="absolute right-1 top-1 flex gap-1 opacity-0 transition-opacity group-hover/tile:opacity-100 focus-within:opacity-100">
          {externalUrl ? (
            <button
              type="button"
              aria-label={`Open ${artifact.title} at its source`}
              onClick={() => void window.ade.app.openExternal(externalUrl)}
              className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-black/78 text-fg/60 transition-colors hover:text-fg/95"
            >
              <ArrowSquareOut size={10} weight="bold" />
            </button>
          ) : null}
          {copySource && !hasPreviewProblem && !computerAway ? (
            <button
              type="button"
              title="Copy file"
              aria-label={`Copy file ${artifact.title}`}
              onClick={() => void runFileCopy(copySource)}
              className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-black/78 text-fg/60 transition-colors hover:text-fg/95"
            >
              <Clipboard size={10} weight="bold" />
            </button>
          ) : null}
          {storedFileMissing && recoverable && isAdeAvailable(window.ade.computerUse.recoverArtifact) ? (
            <button
              type="button"
              disabled={mutateBlocked || itemPending}
              title={mutateBlocked ? (availability.blockedTitle ?? availability.blockedReason ?? undefined) : `Locate ${artifact.title} in its lane`}
              aria-label={`Locate ${artifact.title} in its lane`}
              onClick={() => onRecover(artifact)}
              className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-black/78 text-fg/60 transition-colors hover:text-fg/95 disabled:cursor-default disabled:opacity-40"
            >
              <MagnifyingGlass size={10} weight="bold" />
            </button>
          ) : null}
          {!showOnly && isAdeAvailable(window.ade.computerUse.deleteArtifacts) ? (
            <button
              type="button"
              disabled={mutateBlocked || itemPending}
              title={mutateBlocked ? (availability.blockedTitle ?? availability.blockedReason ?? undefined) : `Delete ${artifact.title}`}
              aria-label={`Delete ${artifact.title}`}
              onClick={() => onDelete(artifact)}
              className="inline-flex h-5 w-5 items-center justify-center rounded-md bg-black/78 text-fg/60 transition-colors hover:bg-red-500/70 hover:text-white disabled:cursor-default disabled:opacity-40 disabled:hover:bg-black/78 disabled:hover:text-fg/60"
            >
              <Trash size={10} weight="bold" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-1">
          <div className="min-w-0 flex-1 truncate font-sans text-[10.5px] font-medium leading-[14px] text-fg/74" title={artifact.title}>
            {artifact.title}
          </div>
          {pullRequest ? (
            <button
              type="button"
              title={`Posted to ${pullRequest.label}`}
              onClick={(event) => openChatLink(pullRequest.url, event)}
              className="shrink-0 rounded-full border border-emerald-300/[0.16] bg-emerald-400/[0.07] px-1.5 font-mono text-[8.5px] leading-[14px] text-emerald-200/75 transition-colors hover:text-emerald-100"
            >
              {pullRequest.label}
            </button>
          ) : null}
          <span className="shrink-0 whitespace-nowrap font-mono text-[8.5px] leading-[14px] text-muted-fg/45">
            {relativeTime(artifact.createdAt)}
          </span>
        </div>
        <ProofProvenanceLines
          artifact={artifact}
          warningClassName="font-sans text-[9px] leading-[13px] text-amber-200/55"
        />
        {hasPreviewProblem ? (
          <div className="mt-1 font-sans text-[9px] leading-[13px] text-amber-200/40">
            {failureText}
          </div>
        ) : null}
      </div>

      {savedLightboxOpen && useSavedForDisplay && readySaved ? (
        <MediaLightbox
          src={readySaved.dataUrl}
          kind="image"
          title={artifact.description?.trim() || artifact.title}
          onClose={() => setSavedLightboxOpen(false)}
        />
      ) : null}

      {lightboxOpen && preview && (image || video) && !useSavedForDisplay ? (
        <ArtifactLightbox
          artifact={artifact}
          preview={fullPreview ?? preview}
          placeholder={preview}
          failed={failed}
          failureText={failureText}
          onMediaError={onMediaError}
          onClose={() => setLightboxOpen(false)}
        />
      ) : null}
    </div>
  );
}

const EMPTY_EVENTS: readonly AgentChatEventEnvelope[] = [];

/** Tile slots the rail shows before "+N more": one row of two. */
const PROOF_RAIL_TILE_SLOTS = 2;

/** A pair is two artifacts and fills a whole row; a single is one tile. */
function proofItemSlots(item: ProofDrawerItem): number {
  return item.kind === "pair" ? 2 : 1;
}

/**
 * The first whole row of tiles, newest group first, and how many artifacts
 * that leaves out. A pair takes a full row, so it never splits.
 */
function limitProofDrawerGroups(groups: ProofDrawerGroup[], slots: number): {
  shownGroups: ProofDrawerGroup[];
  hiddenProofCount: number;
} {
  let left = slots;
  let hidden = 0;
  const shownGroups: ProofDrawerGroup[] = [];
  for (const group of groups) {
    const take = (items: ProofDrawerItem[]) => items.filter((item) => {
      if (left >= proofItemSlots(item)) {
        left -= proofItemSlots(item);
        return true;
      }
      hidden += proofItemSlots(item);
      return false;
    });
    const inAnswer = take(group.inAnswer);
    const other = take(group.other);
    if (inAnswer.length || other.length) shownGroups.push({ ...group, inAnswer, other });
  }
  return { shownGroups, hiddenProofCount: hidden };
}

const SUBAGENT_WAKE_PROMPT = /^Your subagent "([^"]+)" finished a turn\b/;

/**
 * A proof group's title is the prompt of the turn that filed it. A turn woken
 * by a subagent has the wake text as its prompt, so name the subagent instead
 * of repeating the sentence.
 */
function proofGroupTitle(prompt: string | null | undefined): React.ReactNode {
  const text = prompt?.trim();
  if (!text) return "A turn";
  const wake = SUBAGENT_WAKE_PROMPT.exec(text);
  return wake ? <><span className="font-normal text-fg/45">Subagent · </span>{wake[1]}</> : text;
}

const MEDIA_FILTERS: ReadonlyArray<{ value: ProofDrawerFilter["media"]; label: string }> = [
  { value: "all", label: "All" },
  { value: "pictures", label: "Pictures" },
  { value: "videos", label: "Videos" },
];

function DrawerSectionLabel({ children }: { children: React.ReactNode }) {
  return (
    <div className="col-span-2 font-sans text-[9px] font-semibold uppercase tracking-[0.08em] text-muted-fg/40">
      {children}
    </div>
  );
}

function DrawerItems({
  items,
  tileProps,
}: {
  items: ProofDrawerItem[];
  tileProps: Omit<React.ComponentProps<typeof DrawerProofTile>, "artifact" | "busy"> & { busyIds: ReadonlySet<string> };
}) {
  const { busyIds, ...rest } = tileProps;
  return (
    <>
      {items.map((item) => item.kind === "pair" ? (
        <div key={`${item.before.id}:${item.after.id}`} data-proof-drawer-pair="" className="col-span-2 flex min-w-0 flex-col gap-1.5">
          <div className="grid min-w-0 grid-cols-2 gap-x-2">
            {([["Before", item.before], ["After", item.after]] as const).map(([side, artifact]) => (
              <div key={side} className="min-w-0">
                <div className="mb-1 font-sans text-[8.5px] font-semibold uppercase tracking-[0.08em] text-muted-fg/40">{side}</div>
                <DrawerProofTile {...rest} artifact={artifact} busy={busyIds.has(artifact.id)} />
              </div>
            ))}
          </div>
          {item.caption ? (
            <div className="font-sans text-[10px] leading-[14px] text-fg/60">{item.caption}</div>
          ) : null}
        </div>
      ) : (
        <DrawerProofTile key={item.artifact.id} {...rest} artifact={item.artifact} busy={busyIds.has(item.artifact.id)} />
      ))}
    </>
  );
}

export function ChatComputerUsePanel({
  snapshot,
  events = EMPTY_EVENTS,
  onRefresh,
  allowLocalArtifactProtocol = false,
  listIsSaved = false,
  focus = null,
  onClearFocus,
}: {
  snapshot: ComputerUseOwnerSnapshot | null;
  /** The chat's transcript, which says what each turn's answer showed. */
  events?: readonly AgentChatEventEnvelope[];
  /**
   * Reads the list again and replaces it. `livePin`: through the pin a click just
   * woke, past every cache. "old": a read that started later answered first.
   */
  onRefresh: (livePin?: OpenProjectBinding) => Promise<ComputerUseOwnerSnapshot | "old" | null> | void;
  allowLocalArtifactProtocol?: boolean;
  /** The shown list has no live read since the computer was last away: a change reads it again first. */
  listIsSaved?: boolean;
  /** Narrowed to the records a thread link counted; its chip clears it. */
  focus?: ProofDrawerFocus | null;
  onClearFocus?: () => void;
}) {
  const scope = useChatRuntimeScope();
  const availability = useChatActionsAvailabilityContext();
  // Stable identity: `?? []` would hand every memo below a fresh array each
  // render and defeat them.
  const artifacts = useMemo(() => snapshot?.artifacts ?? [], [snapshot]);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  const [filter, setFilter] = useState<ProofDrawerFilter>(EMPTY_PROOF_DRAWER_FILTER);
  const [collapsed, setCollapsed] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchShown = searchOpen || filter.query !== "";
  const groups = useMemo(
    () => buildProofDrawerGroups(artifacts, events, filter, focus),
    [artifacts, events, filter, focus],
  );
  const filtered = filter.query.trim() !== "" || filter.media !== "all" || filter.inAnswerOnly || focus !== null;
  // The rail shows one whole row of tiles and a "+N more" line, so a tile is
  // never cut mid-image by the section below. A filter or "+N more" shows all.
  const [showAllProof, setShowAllProof] = useState(false);
  const { shownGroups, hiddenProofCount } = useMemo(
    () => (showAllProof || filtered
      ? { shownGroups: groups, hiddenProofCount: 0 }
      : limitProofDrawerGroups(groups, PROOF_RAIL_TILE_SLOTS)),
    [filtered, groups, showAllProof],
  );

  const brokenArtifacts = useMemo(
    () => artifacts.filter((artifact) => isBrokenArtifact(artifact) && !isShowOnlyProofArtifact(artifact)),
    [artifacts],
  );
  const brokenCount = brokenArtifacts.length;

  /**
   * One change to `targets`, from a click. It wakes the computer first. When the
   * shown list is a saved one, a complete live list replaces it, and the change
   * goes on only if each target is still there in the same form.
   */
  const changeProof = useCallback(
    async (itemId: string, targets: ComputerUseArtifactView[], change: (pin: OpenProjectBinding) => Promise<void>) => {
      if (targets.length === 0 || targets.some(isShowOnlyProofArtifact) || availability.isItemPending("proof", itemId)) return;
      setError(null);
      setBusyIds((current) => new Set([...current, ...targets.map((target) => target.id)]));
      try {
        await availability.runOnAwakeComputer("proof", async ({ livePin, woke, isCurrent, assertCheckCurrent }) => {
          const pin = requireChatPin(livePin ?? scope.pin);
          // An old answer says nothing about the targets: read again (three
          // reads at most).
          let newest = !(woke || listIsSaved);
          for (let reads = 0; !newest && reads < 3; reads += 1) {
            // No new read after the computer went away.
            assertCheckCurrent();
            const live = await onRefresh(pin);
            if (!isCurrent()) return;
            if (live === "old") continue;
            newest = true;
            if (!live) throw new Error(`${BRAND.NAME} couldn't read this chat's proof from its computer. Try again.`);
            const byId = new Map(live.artifacts.map((artifact) => [artifact.id, artifact]));
            if (!targets.every((target) => {
              const now = byId.get(target.id);
              return now != null && isBrokenArtifact(now) === isBrokenArtifact(target) && now.uri === target.uri;
            })) {
              setError(CHANGED_WHILE_ASLEEP_MESSAGE);
              return;
            }
          }
          assertCheckCurrent(newest);
          try {
            await change(pin);
          } finally {
            // Also after a refusal: the computer has another list than this one.
            if (isCurrent()) await onRefresh(pin);
          }
        }, { itemId, onError: setError });
      } catch (cause) {
        setError(plainErrorText(cause, `${BRAND.NAME} couldn't finish that action.`));
      } finally {
        setBusyIds((current) => {
          const next = new Set(current);
          for (const target of targets) next.delete(target.id);
          return next;
        });
      }
    },
    [availability, listIsSaved, onRefresh, scope.pin],
  );

  const handleDelete = useCallback((artifact: ComputerUseArtifactView) => {
    void changeProof(artifact.id, [artifact], async (pin) => {
      assertArtifactDeletionSucceeded(await window.ade.computerUse.deleteArtifacts({
        artifactId: artifact.id,
        expectedUris: { [artifact.id]: artifact.uri },
        ...(isBrokenArtifact(artifact) ? { onlyIfBroken: true } : {}),
      }, pin));
    });
  }, [changeProof]);

  const handleRecover = useCallback((artifact: ComputerUseArtifactView) => {
    void changeProof(artifact.id, [artifact], async (pin) => {
      await window.ade.computerUse.recoverArtifact({ artifactId: artifact.id }, pin);
    });
  }, [changeProof]);

  const handlePruneBroken = useCallback(() => {
    void changeProof("prune-broken", brokenArtifacts, async (pin) => {
      assertArtifactDeletionSucceeded(await window.ade.computerUse.deleteArtifacts({
        artifactIds: brokenArtifacts.map((artifact) => artifact.id),
        expectedUris: Object.fromEntries(brokenArtifacts.map((artifact) => [artifact.id, artifact.uri])),
        onlyIfBroken: true,
      }, pin));
    });
  }, [brokenArtifacts, changeProof]);

  if (!snapshot) return null;

  return (
    <section data-testid="chat-proof-panel" className="flex min-w-0 flex-col pb-3">
      <SectionHeader
        label="Proof"
        hint={availability.isRowWaking("proof") ? availability.wakingLabel : String(artifacts.length)}
        tone="proof"
        emphasized
        sticky
        collapsible
        collapsed={collapsed}
        onToggle={() => setCollapsed((current) => !current)}
        action={availability.away ? undefined : (
          <button
            type="button"
            title="Refresh proof"
            aria-label="Refresh proof"
            onClick={() => void onRefresh()}
            className="inline-flex h-5 w-5 items-center justify-center rounded text-fg/35 transition-colors hover:bg-fg/[0.05] hover:text-fg/70"
          >
            <ArrowClockwise size={11} weight="bold" />
          </button>
        )}
      />
      {collapsed ? null : artifacts.length === 0 ? (
        <p className="px-4 pt-1 font-sans text-[12px] text-fg/50">This chat has no proof yet.</p>
      ) : (
    <div className="flex min-w-0 flex-col gap-2 px-4 pt-1">

      {brokenCount > 0 ? (
        <Banner
          model={{
            id: "proof-artifacts-missing-files",
            tone: "warning",
            title: `${brokenCount} item${brokenCount === 1 ? " has" : "s have"} no stored file.`,
            actions: isAdeAvailable(window.ade.computerUse.deleteArtifacts) && !availability.blockedReason
              ? [{
                  label: availability.isItemWaking("proof", "prune-broken")
                    ? availability.wakingLabel
                    : `Remove ${brokenCount === 1 ? "it" : "them"}`,
                  disabled: availability.isItemPending("proof", "prune-broken"),
                  busy: availability.isItemPending("proof", "prune-broken"),
                  onClick: handlePruneBroken,
                }]
              : [],
          }}
          layout="inline"
        />
      ) : null}

      {error ? (
        <Banner model={{ id: "proof-artifact-error", tone: "error", title: error }} layout="inline" />
      ) : null}

      <div className="flex min-w-0 flex-col gap-1.5">
        {focus ? (
          <div className="flex min-w-0 items-center gap-1.5" data-testid="chat-proof-focus">
            <button
              type="button"
              onClick={onClearFocus}
              aria-label={`Filtered to ${focus.label.toLowerCase()}. Show all proof`}
              title="Show all proof"
              className="inline-flex min-w-0 items-center gap-1 rounded-md bg-violet-400/[0.12] px-2 py-0.5 font-sans text-[10.5px] text-violet-100/85 transition-colors hover:bg-violet-400/[0.18]"
            >
              <Funnel size={10} weight="fill" className="shrink-0" aria-hidden />
              <span className="truncate">{focus.label} · {focus.artifactIds.length}</span>
              <X size={9} weight="bold" className="shrink-0 opacity-70" aria-hidden />
            </button>
          </div>
        ) : null}
        {/* One row: the filters, then search behind its icon. The field
            opens on click and stays open while it holds a query. */}
        <div className="flex min-w-0 items-center gap-1">
          {MEDIA_FILTERS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={filter.media === option.value}
              onClick={() => setFilter((current) => ({ ...current, media: option.value }))}
              className={cn(
                "whitespace-nowrap rounded-md px-2 py-0.5 font-sans text-[10px] transition-colors",
                filter.media === option.value
                  ? "bg-fg/[0.09] text-fg/85"
                  : "text-muted-fg/50 hover:bg-fg/[0.05] hover:text-fg/70",
              )}
            >
              {option.label}
            </button>
          ))}
          <span className="mx-0.5 h-3 w-px bg-fg/[0.08]" aria-hidden />
          <button
            type="button"
            aria-pressed={filter.inAnswerOnly}
            onClick={() => setFilter((current) => ({ ...current, inAnswerOnly: !current.inAnswerOnly }))}
            className={cn(
              "whitespace-nowrap rounded-md px-2 py-0.5 font-sans text-[10px] transition-colors",
              filter.inAnswerOnly
                ? "bg-fg/[0.09] text-fg/85"
                : "text-muted-fg/50 hover:bg-fg/[0.05] hover:text-fg/70",
            )}
          >
            In answers
          </button>
          <button
            type="button"
            aria-label="Show proof search"
            aria-expanded={searchShown}
            title="Search proof"
            onClick={() => {
              if (searchShown && filter.query === "") setSearchOpen(false);
              else setSearchOpen(true);
            }}
            className={cn(
              "ml-auto inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md transition-colors",
              searchShown ? "bg-fg/[0.09] text-fg/80" : "text-muted-fg/50 hover:bg-fg/[0.05] hover:text-fg/70",
            )}
          >
            <MagnifyingGlass size={11} weight="bold" aria-hidden />
          </button>
        </div>
        {searchShown ? (
          <div className="relative">
            <MagnifyingGlass
              size={12}
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-fg/50"
            />
            <input
              autoFocus={searchOpen}
              value={filter.query}
              onChange={(event) => setFilter((current) => ({ ...current, query: event.target.value }))}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                setFilter((current) => ({ ...current, query: "" }));
                setSearchOpen(false);
              }}
              placeholder="Search proof"
              aria-label="Search proof"
              className={cn(INPUT_CLASS_NAME, "mt-0 h-7 pl-7 text-[11px]")}
            />
          </div>
        ) : null}
      </div>

      {groups.length === 0 ? (
        <div className="px-0.5 py-3 font-sans text-[11px] text-muted-fg/50">
          {filtered ? "No proof matches." : "No proof yet."}
        </div>
      ) : null}

      {shownGroups.map((group, groupIndex) => (
        <section key={group.key} data-proof-drawer-turn={group.turnId ?? "earlier"} className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <div
              className="min-w-0 flex-1 truncate font-sans text-[11px] font-medium leading-[15px] text-fg/78"
              title={group.prompt ?? undefined}
            >
              {group.turnId ? proofGroupTitle(group.prompt) : "Earlier in this chat"}
            </div>
            <div className="shrink-0 whitespace-nowrap font-mono text-[8.5px] text-muted-fg/45">{relativeTime(group.at)}</div>
            {/* The rail shows one whole row; the rest sit behind this. */}
            {groupIndex === 0 && hiddenProofCount > 0 ? (
              <button
                type="button"
                onClick={() => setShowAllProof(true)}
                className="shrink-0 whitespace-nowrap rounded px-1.5 py-0.5 font-sans text-[10.5px] text-fg/60 transition-colors hover:bg-fg/[0.06] hover:text-fg/85"
              >
                +{hiddenProofCount} more
              </button>
            ) : null}
          </div>
          <div className="grid min-w-0 grid-cols-2 gap-x-2 gap-y-2">
            {group.inAnswer.length > 0 && group.other.length > 0 ? <DrawerSectionLabel>In the answer</DrawerSectionLabel> : null}
            <DrawerItems
              items={group.inAnswer}
              tileProps={{ allowLocalArtifactProtocol, busyIds, onDelete: handleDelete, onRecover: handleRecover }}
            />
            {/* Label the split only when there is one: a group with nothing
                in its answer needs no "not in an answer" eyebrow. */}
            {group.other.length > 0 && group.inAnswer.length > 0 ? (
              <DrawerSectionLabel>Also filed</DrawerSectionLabel>
            ) : null}
            <DrawerItems
              items={group.other}
              tileProps={{ allowLocalArtifactProtocol, busyIds, onDelete: handleDelete, onRecover: handleRecover }}
            />
          </div>
        </section>
      ))}
      {showAllProof && !filtered ? (
        <button
          type="button"
          onClick={() => setShowAllProof(false)}
          className="self-start whitespace-nowrap rounded px-1.5 py-0.5 font-sans text-[10.5px] text-fg/55 transition-colors hover:bg-fg/[0.06] hover:text-fg/85"
        >
          Show less
        </button>
      ) : null}
    </div>
      )}
    </section>
  );
}
