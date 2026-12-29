import { Clipboard, SpinnerGap, WarningCircle } from "@phosphor-icons/react";
import { SlowLinkHeldPicture } from "./SlowLinkHeldPicture";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ComputerUseArtifactView } from "../../../shared/types";
import type { ProofCompareBlock } from "../../../shared/proofCitation";
import { proofRecordedBeforeRequestLine, readProofProvenance } from "../../../shared/proofProvenance";
import { projectArtifactAbsolutePath } from "../../../shared/artifactStreamUrl";
import { Button } from "../ui/Button";
import { cn } from "../ui/cn";
import { DemoChapters } from "./DemoChapters";

const ArtifactLightbox = React.lazy(() =>
  import("./ChatComputerUsePanel").then((m) => ({ default: m.ArtifactLightbox })),
);
const ProofPreviewFailureNotice = React.lazy(() =>
  import("./ChatComputerUsePanel").then((m) => ({ default: m.ProofPreviewFailureNotice })),
);
import { ChatRuntimeScopeProvider, useChatRuntimeScope } from "./ChatRuntimeScope";
import { threadMediaAttributes } from "./threadCommentAnchors";
import { ChatMachineWakeProvider, chatMachineMediaSentence, chatMachineReach, useChatMachineWake } from "./useChatMachineWake";
import {
  externalArtifactUrl,
  isBrokenArtifact,
  isImageArtifact,
  isVideoArtifact,
  useArtifactPreview,
} from "./useArtifactPreview";
import { useChatPaneScope } from "./agentChatApi";
import { withChatPin } from "./chatMachinePin";
import { BRAND } from "../../../shared/brand";
import { SavedProofPicture, useHelperSavedProof, useSavedChatProof } from "./SavedChatProof";
import { isShowOnlyProofArtifact } from "./chatActionsCloudState";
import { useProofFileSource } from "./proofFileSource";
import { runFileCopy } from "../files/v2/fileTransfer";
import { sameBindingKey } from "../../lib/pathUtils";
import { registerAccountOwnedCache, useAccountOwnedDropEpoch } from "../../state/accountOwnedCaches";
import { forgetProofOwner, recheckProofOwner, type ProofOwner } from "../../state/proofOwners";
import { ProofFilePlace } from "./ProofFilePlace";
import { useRemoteTargetRemoved, useRemoteTargetState } from "../../state/projectMachines";
import { proofElsewhereSentence, useKnownProofOwner, useProofOwnerSearch, type ProofElsewhere } from "./useProofOwner";
import {
  proofImageDimensionsKey,
  rememberChatImageDimensions,
  reservedProofImageStyle,
} from "./chatImageDimensions";

/**
 * What the transcript already knows about proof, so a citation in an answer
 * does not ask the runtime for a record the chat has loaded.
 */
type ProofCitationContextValue = {
  artifactsById: ReadonlyMap<string, ComputerUseArtifactView>;
  allowLocalArtifactProtocol: boolean;
  /** The copy that the search found the proof in. */
  owner?: ProofOwner;
  /** The chat runs in that same copy, so a path there is a path for its agent. */
  ownCopy?: boolean;
};

const EMPTY_CONTEXT: ProofCitationContextValue = {
  artifactsById: new Map(),
  allowLocalArtifactProtocol: false,
};

const ProofCitationContext = createContext<ProofCitationContextValue>(EMPTY_CONTEXT);

export function ProofCitationProvider({
  artifacts,
  allowLocalArtifactProtocol,
  children,
}: {
  artifacts: readonly ComputerUseArtifactView[];
  allowLocalArtifactProtocol: boolean;
  children: React.ReactNode;
}) {
  const value = useMemo<ProofCitationContextValue>(() => ({
    artifactsById: new Map(artifacts.map((artifact) => [artifact.id, artifact])),
    allowLocalArtifactProtocol,
  }), [allowLocalArtifactProtocol, artifacts]);
  return <ProofCitationContext.Provider value={value}>{children}</ProofCitationContext.Provider>;
}

/**
 * What one lookup by id answered. `ok: false` means the machine could not say
 * (offline, too old, refused): that is not the same as the machine saying the
 * proof is not there, and the citation must not claim it is.
 */
type CitedArtifactLookup =
  | { ok: true; artifact: ComputerUseArtifactView | null }
  | { ok: false };

/**
 * Records fetched by id, per machine. A cited artifact the chat's list does not
 * hold (another chat's proof in the same lane, or a list that has not caught
 * up) is read once through the chat's runtime and kept. A miss or a failed read
 * is not kept, so the next render after the list changes asks again.
 */
type FetchedArtifactRequest = {
  promise: Promise<CitedArtifactLookup>;
  startedOnline: boolean;
  settled: boolean;
};

const fetchedArtifacts = new Map<string, FetchedArtifactRequest>();
registerAccountOwnedCache("cited proof records", () => fetchedArtifacts.clear());

type CitedArtifactState =
  | { status: "loading" }
  | { status: "missing" }
  | { status: "unreadable"; retry: () => void }
  | { status: "ready"; artifact: ComputerUseArtifactView };

/** `enabled` false: nothing is read (a cloud chat's saved copy answers first). */
function useCitedProofArtifact(artifactId: string, enabled = true): CitedArtifactState {
  const { artifactsById } = useContext(ProofCitationContext);
  const scope = useChatRuntimeScope();
  const paneScope = useChatPaneScope();
  // A scout's chat: its home answers, never the tab's machine.
  const ownProof = paneScope?.kind === "bot" ? paneScope.proof ?? null : undefined;
  const rawKnown = artifactsById.get(artifactId) ?? null;
  // Synthetic citation-only records built from saved transcripts carry no live
  // file address on the chat's computer and must not mask helper/peer lookup.
  const known = rawKnown && !isShowOnlyProofArtifact(rawKnown) && !rawKnown.uri?.startsWith("ade-proof://")
    && !(scope.isRemote && !scope.online && !paneScope && !externalArtifactUrl(rawKnown.uri))
    ? rawKnown
    : null;
  const [fetched, setFetched] = useState<{ key: string; lookup: CitedArtifactLookup } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const machineKey = ownProof === undefined
    ? `${JSON.stringify(scope.pin ?? null)}:${scope.rootPath ?? ""}`
    : `${paneScope?.modelCatalogScopeKey}:${ownProof ? "live" : "off"}`;
  // Another account reads under another key, so an answer for the last one is never shown.
  const accountEpoch = useAccountOwnedDropEpoch();
  const key = `${accountEpoch}|${machineKey}|${artifactId}`;
  // A failed lookup is not kept, so the pinned machine coming back asks again
  // instead of leaving the card on "couldn't load" until a remount.
  const online = scope.online;
  // Retry asks again through this same effect, with no remount. One press permits one read of an offline computer.
  const usedAttempt = useRef(attempt);
  const retry = () => {
    setFetched(null);
    setAttempt((count) => count + 1);
  };

  useEffect(() => {
    if (known || !enabled) return;
    // A read of a computer that is not connected would dial it. Only the person's Retry does that.
    const pressed = attempt !== usedAttempt.current;
    usedAttempt.current = attempt;
    if (!online && !pressed && ownProof === undefined) {
      setFetched({ key, lookup: { ok: false } });
      return;
    }
    let cancelled = false;
    const cached = fetchedArtifacts.get(key);
    // A lookup begun while the machine was offline may still be pending when it
    // comes back. Its failure would stick, so ask again rather than wait on it.
    const reusable = cached && !(online && !cached.startedOnline && !cached.settled);
    let pending = reusable ? cached.promise : null;
    if (!pending) {
      const read = ownProof === undefined
        ? withChatPin(scope.pin, (pin) => window.ade.computerUse.listArtifacts({ artifactId, limit: 1 }, pin))
          .then((rows) => rows.find((row) => row.id === artifactId) ?? null)
        : ownProof?.get(artifactId) ?? Promise.reject(new Error("The scout's home can't answer."));
      pending = read
        .then((artifact): CitedArtifactLookup => ({ ok: true, artifact }))
        .catch((): CitedArtifactLookup => ({ ok: false }));
      fetchedArtifacts.set(key, { promise: pending, startedOnline: online, settled: false });
    }
    const request = pending;
    void request.then((lookup) => {
      const current = fetchedArtifacts.get(key);
      if (current?.promise === request) {
        current.settled = true;
        if (!lookup.ok || !lookup.artifact) fetchedArtifacts.delete(key);
      }
      if (!cancelled) setFetched({ key, lookup });
    });
    return () => {
      cancelled = true;
    };
  }, [artifactId, attempt, enabled, key, known, online, ownProof, scope.pin]);

  if (known) return { status: "ready", artifact: known };
  if (!fetched || fetched.key !== key) return { status: "loading" };
  if (!fetched.lookup.ok) return { status: "unreadable", retry };
  return fetched.lookup.artifact ? { status: "ready", artifact: fetched.lookup.artifact } : { status: "missing" };
}

/**
 * Where the chat's machine finds a proof file, for attaching it to a message:
 * an absolute path in its project (the root is that machine's own), or the
 * proof's web URL for a picture. Null when neither is known.
 */
function proofAttachPath(artifact: ComputerUseArtifactView, rootPath: string | null, image: boolean): string | null {
  const external = externalArtifactUrl(artifact.uri);
  if (external) return image ? external : null;
  return projectArtifactAbsolutePath(artifact.uri, rootPath);
}

function CitationPlaceholder({ children, tone = "muted" }: { children: React.ReactNode; tone?: "muted" | "warning" }) {
  return (
    <span
      className={cn(
        "my-2 flex min-h-12 items-center gap-2 rounded-xl border px-3 py-2 font-sans text-[length:calc(var(--chat-font-size)*11/14)] not-italic",
        tone === "warning"
          ? "border-amber-300/[0.14] bg-amber-400/[0.05] text-amber-100/70"
          : "border-fg/[0.06] bg-fg/[0.025] text-muted-fg/50",
      )}
    >
      {children}
    </span>
  );
}

function ProofLoadingTile({ reservedStyle }: { reservedStyle?: React.CSSProperties }) {
  return (
    <span
      className={cn(
        "flex max-w-full items-center justify-center rounded-xl border border-fg/[0.06] bg-black/20 text-muted-fg/35",
        reservedStyle ? null : "min-h-40 w-[420px]",
      )}
      style={reservedStyle}
    >
      <SpinnerGap size={18} className="animate-spin" aria-label="Loading proof" />
    </span>
  );
}

/**
 * One cited artifact: the picture or the video at a readable size, the
 * caption under it, and where it came from. Everything is a span, because a
 * markdown image sits inside a paragraph and a div there is invalid HTML.
 */
function CitedProofMedia({
  artifact,
  caption,
  compact = false,
  fallback,
  onBytesUnavailable,
}: {
  artifact: ComputerUseArtifactView;
  caption: string | null;
  compact?: boolean;
  /** Shown in place of the failure notice when this machine cannot load the file. */
  fallback?: React.ReactNode;
  /** Reports when this machine has metadata for a media proof but its bytes could not be loaded. */
  onBytesUnavailable?: (unavailable: boolean) => void;
}) {
  const { allowLocalArtifactProtocol, owner, ownCopy } = useContext(ProofCitationContext);
  const scope = useChatRuntimeScope();
  const { containerRef, preview, fullPreview, loading, failed, explanation, onMediaError, retry, retryLabel, held, showHeld } = useArtifactPreview<HTMLSpanElement>(
    artifact,
    allowLocalArtifactProtocol,
    { holdOnSlowLink: true },
  );
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const image = isImageArtifact(artifact);
  const video = isVideoArtifact(artifact);
  const externalUrl = externalArtifactUrl(artifact.uri);
  const failureText = externalUrl ? "This proof lives at its source." : explanation;
  const text = caption?.trim() || artifact.description?.trim() || artifact.title;
  const olderLine = proofRecordedBeforeRequestLine(readProofProvenance(artifact.metadata));
  const mediaHeight = compact ? "max-h-[300px]" : "max-h-[440px]";
  const dimsKey = proofImageDimensionsKey(artifact.id);
  const reservedStyle = image ? reservedProofImageStyle(artifact.id, compact) : undefined;
  const copySource = useProofFileSource(artifact);
  // The computer rests or is gone: the copy it saved before it rested, read from the account.
  const saved = useSavedChatProof(artifact.id, failed && fallback == null);
  const bytesUnavailable = failed
    && !loading
    && fallback == null
    && (image || video)
    && !externalUrl
    && saved.status !== "ready"
    && saved.status !== "loading";
  useEffect(() => {
    onBytesUnavailable?.(bytesUnavailable);
  }, [bytesUnavailable, onBytesUnavailable]);
  // The file may be gone because the proof was deleted there: then the search starts again.
  const recheck = failed && scope.online ? owner : undefined;
  useEffect(() => {
    if (recheck) void recheckProofOwner(recheck);
  }, [recheck]);

  if (failed && fallback != null) return <>{fallback}</>;
  // Marked while it loads too, so a comment keeps its place; only a proof
  // that shows can be attached.
  const mediaAttributes = image || video
    ? threadMediaAttributes({
      kind: image ? "image" : "video",
      source: `ade-proof://${artifact.id}`,
      label: text,
      attachPath: preview && !failed ? proofAttachPath(artifact, owner && !ownCopy ? null : scope.rootPath, image) : null,
    })
    : null;
  // By the caption: the media's top corner holds the thread's own actions.
  const captionLine = (
    <span className="flex min-w-0 items-start gap-1.5">
      <span className="block min-w-0 font-sans text-[length:calc(var(--chat-font-size)*11.5/14)] not-italic leading-5 text-fg/70">
        {text}
      </span>
      {copySource && preview && !failed ? (
        <button
          type="button"
          title="Copy file"
          aria-label={`Copy file ${text}`}
          onClick={() => void runFileCopy(copySource)}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-fg/70 opacity-0 transition-opacity hover:text-fg focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-300/45 group-hover/proof:opacity-100"
        >
          <Clipboard size={12} aria-hidden />
        </button>
      ) : null}
    </span>
  );
  return (
    <span
      ref={containerRef}
      data-proof-citation={artifact.id}
      className="group/proof block min-w-0"
      {...mediaAttributes}
    >
      {held ? (
        // One width for every waiting tile: a message that fits its text
        // would otherwise give each tile its caption's width.
        <SlowLinkHeldPicture title={text} bytes={held.bytes} onShow={showHeld} className="min-h-40 w-[420px] max-w-full" />
      ) : loading || (failed && saved.status === "loading") || (!failed && !preview && (image || video)) ? (
        <ProofLoadingTile reservedStyle={reservedStyle} />
      ) : failed && saved.status === "ready" ? (
        <SavedProofPicture artifactId={artifact.id} proof={saved.proof} label={text} compact={compact} onWake={retryLabel === "Wake" ? retry : null} />
      ) : failed ? (
        <span className="block">
          <React.Suspense fallback={null}>
            <ProofPreviewFailureNotice failureText={failureText} onRetry={retry} retryLabel={retryLabel} />
          </React.Suspense>
        </span>
      ) : preview && image ? (
        <button
          type="button"
          className="block max-w-full overflow-hidden rounded-xl border border-fg/[0.07] bg-black/25 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-300/45"
          aria-label={`Enlarge ${text}`}
          onClick={() => setLightboxOpen(true)}
        >
          <img
            src={preview}
            alt={text}
            style={reservedStyle}
            onLoad={(event) => rememberChatImageDimensions(dimsKey, event.currentTarget.naturalWidth, event.currentTarget.naturalHeight)}
            onError={onMediaError}
            className={cn("m-0 block h-auto max-w-full object-contain", mediaHeight)}
          />
        </button>
      ) : preview && video ? (
        <video
          ref={videoRef}
          src={preview}
          controls
          playsInline
          preload="metadata"
          onError={onMediaError}
          aria-label={text}
          className={cn("m-0 block h-auto max-w-full rounded-xl border border-fg/[0.07] bg-black", mediaHeight)}
        />
      ) : !image && !video ? (
        <CitationPlaceholder>
          <span className="min-w-0">
            {`${text} (${artifact.kind.replace(/_/g, " ")}) cannot show inline. It is ${owner ? `on ${owner.machineName}` : "in the proof drawer"}.`}
            {owner ? <>{" "}<ProofFilePlace artifact={artifact} rootPath={owner.pin.rootPath} /></> : null}
          </span>
        </CitationPlaceholder>
      ) : null}
      {preview && video ? (
        <DemoChapters metadata={artifact.metadata} videoRef={videoRef}>{captionLine}</DemoChapters>
      ) : (
        <span className="mt-1.5 block min-w-0">{captionLine}</span>
      )}
      {/* The one provenance fact worth a line in an answer: a video older than the request. */}
      {olderLine ? (
        <span className="block font-sans text-[length:calc(var(--chat-font-size)*10/14)] not-italic text-amber-200/65">
          {olderLine}
        </span>
      ) : null}
      {lightboxOpen && preview ? (
        <React.Suspense fallback={null}>
          <ArtifactLightbox
            artifact={artifact}
            preview={fullPreview ?? preview}
            placeholder={preview}
            failed={failed}
            failureText={failureText}
            onMediaError={onMediaError}
            onClose={() => setLightboxOpen(false)}
          />
        </React.Suspense>
      ) : null}
    </span>
  );
}

/** `owner` is null when the scope's own copy holds the proof. */
type RenderNonMedia = (artifact: ComputerUseArtifactView, owner: ProofOwner | null) => React.ReactNode;

/**
 * A proof that another of the person's computers holds. Everything below reads
 * its computer from the chat scope (the picture, the full-size view, Copy,
 * Save, the offline line and its retry), so the scope here names the proof's
 * computer in place of the chat's.
 */
function ProofOnOtherComputer({ owner, caption, compact, renderNonMedia }: {
  owner: ProofOwner;
  caption: string | null;
  compact?: boolean;
  renderNonMedia?: RenderNonMedia;
}) {
  const { artifact, pin } = owner;
  // The chat can run in the copy that holds the proof: a path there is then a path for its agent.
  const ownCopy = sameBindingKey(useChatRuntimeScope().binding?.key, pin.key);
  const targetId = pin.kind === "remote" ? pin.targetId : null;
  // From the same connection list as the search that found it.
  const online = useRemoteTargetState(targetId) !== "offline";
  const removed = useRemoteTargetRemoved(targetId);
  useEffect(() => {
    if (removed) forgetProofOwner(owner);
  }, [owner, removed]);
  const context = useMemo<ProofCitationContextValue>(() => ({
    artifactsById: new Map([[artifact.id, artifact]]),
    allowLocalArtifactProtocol: pin.kind === "local",
    owner,
    ownCopy,
  }), [artifact, owner, ownCopy, pin.kind]);
  if (renderNonMedia && !isImageArtifact(artifact) && !isVideoArtifact(artifact)) return <>{renderNonMedia(artifact, owner)}</>;
  // The chat that made it: a cloud computer's saved copy is under that chat.
  const madeBy = artifact.links?.find((link) => link.ownerKind === "chat_session")?.ownerId ?? null;
  return (
    <ChatRuntimeScopeProvider pin={pin} binding={pin} laneId={null} sessionId={madeBy} onlineOverride={online}>
      <ChatMachineWakeProvider>
        <ProofCitationContext.Provider value={context}>
          <CitedProofMedia artifact={artifact} caption={caption} compact={compact} />
        </ProofCitationContext.Provider>
      </ChatMachineWakeProvider>
    </ChatRuntimeScopeProvider>
  );
}

/** Asks the person's other computers for the proof while it shows; `children` draws what is known so far. */
function ProofOwnerSearching({ artifactId, children }: { artifactId: string; children: (elsewhere: ProofElsewhere) => React.ReactNode }) {
  return <>{children(useProofOwnerSearch(artifactId))}</>;
}

/** Runs `useProofOwnerSearch` as a sibling without wrapping or remounting the visible tile. */
function ProofOwnerSearchProbe({ artifactId, allowCloudPeers }: { artifactId: string; allowCloudPeers?: boolean }) {
  useProofOwnerSearch(artifactId, { allowCloudPeers });
  return null;
}

function ProofLoadingFigure({ artifactId, caption, compact }: { artifactId: string; caption: string | null; compact?: boolean }) {
  return (
    <span data-proof-citation={artifactId} className="block min-w-0">
      <ProofLoadingTile reservedStyle={reservedProofImageStyle(artifactId, compact)} />
      {caption?.trim() ? (
        <span className="mt-1.5 block min-w-0 font-sans text-[length:calc(var(--chat-font-size)*11.5/14)] not-italic leading-5 text-fg/70">
          {caption.trim()}
        </span>
      ) : null}
    </span>
  );
}

/**
 * One cited artifact. `fallback` is another copy of the same proof (a pull
 * request's uploaded picture): it shows while the record is read and when this
 * machine does not hold the record or its file, instead of the spinner and
 * the failure notes.
 */
export function CitedProofSlot({ artifactId, caption, compact, fallback, renderNonMedia }: {
  artifactId: string;
  caption: string | null;
  compact?: boolean;
  fallback?: React.ReactNode;
  /** A standalone viewer may have no surrounding chat or proof drawer. */
  renderNonMedia?: RenderNonMedia;
}) {
  const scope = useChatRuntimeScope();
  const paneScope = useChatPaneScope();
  const machine = useChatMachineWake();
  const reach = chatMachineReach(machine);
  // A project chat's proof can be on any computer with the project. A scout's,
  // a personal or a shared chat's is only where that chat lives.
  const searchable = fallback == null && paneScope == null && scope.binding != null;
  // Found on another computer before: read there at once, and ask nobody else.
  const owner = useKnownProofOwner(artifactId, searchable);
  // A cloud chat's picture comes from the account's saved copy first, its
  // computer awake or not, so viewing it never wakes the computer or keeps it
  // awake. The computer is asked only when no copy is saved (not cited yet,
  // or a file the save could not make small enough), and for a video while
  // the computer is awake, since only the computer plays it.
  const saved = useSavedChatProof(artifactId, fallback == null && owner == null);
  const savedShown = saved.status === "ready" && !(saved.proof.source === "video" && reach == null);
  const own = useCitedProofArtifact(artifactId, !(owner != null || saved.status === "loading" || savedShown));
  const ownMediaKey = `${artifactId}\0${scope.pin?.key ?? ""}\0${scope.online ? 1 : 0}`;
  const [ownBytesFailedKey, setOwnBytesFailedKey] = useState<string | null>(null);
  const handleOwnBytesUnavailable = useCallback((unavailable: boolean) => {
    setOwnBytesFailedKey((current) => (unavailable ? ownMediaKey : current === ownMediaKey ? null : current));
  }, [ownMediaKey]);
  const state: CitedArtifactState = searchable && own.status === "ready" && isBrokenArtifact(own.artifact) ? { status: "missing" } : own;
  const ownBytesUnavailable = state.status === "ready" && ownBytesFailedKey === ownMediaKey;
  // Neither has it (or own bytes failed): a chat this one started may have made it, on another computer (a Lead's helper).
  const ownMissed = saved.status !== "ready"
    && (state.status === "missing" || state.status === "unreadable" || ownBytesUnavailable);
  const helper = useHelperSavedProof(artifactId, fallback == null && owner == null && ownMissed);
  if (owner) {
    return <ProofOnOtherComputer key={owner.pin.key} owner={owner} caption={caption} compact={compact} renderNonMedia={renderNonMedia} />;
  }
  if (fallback != null && state.status !== "ready") return <>{fallback}</>;
  // Shown first, or (a video while the computer is awake) when the live read has nothing.
  const shown = saved.status === "ready" && (savedShown || state.status === "unreadable" || state.status === "missing")
    ? saved.proof
    : helper.status === "ready" ? helper.proof : null;
  if (shown) {
    // The account also answers from the project's other chats: a video the chat's own computer doesn't know is one of theirs.
    const fromHelper = helper.status === "ready" || state.status === "missing";
    const label = caption?.trim() || (shown.source === "video" ? "Video proof" : "Proof");
    const retry = state.status === "unreadable" ? state.retry : () => undefined;
    // Marked as the live picture is, so Comment works on it too; it has no file path to attach.
    const mediaAttributes = threadMediaAttributes({
      kind: shown.source === "video" ? "video" : "image",
      source: `ade-proof://${artifactId}`,
      label,
      attachPath: null,
    });
    const picture = (
      <span data-proof-citation={artifactId} className="block min-w-0" {...mediaAttributes}>
        <SavedProofPicture
          artifactId={artifactId}
          proof={shown}
          label={label}
          compact={compact}
          fromHelper={fromHelper}
          onWake={fromHelper ? null : reach === "asleep" || reach === "waking" ? () => void machine.wakeThen(retry, { pressed: true }) : reach == null && state.status === "unreadable" ? retry : null}
        />
        {caption?.trim() ? (
          <span className="mt-1.5 block min-w-0 font-sans text-[length:calc(var(--chat-font-size)*11.5/14)] not-italic leading-5 text-fg/70">
            {caption.trim()}
          </span>
        ) : null}
      </span>
    );
    // A helper's still: its computer plays the video when it is connected, so look for it behind the still.
    return fromHelper && shown.source === "video" && searchable
      ? <ProofOwnerSearching artifactId={artifactId}>{() => picture}</ProofOwnerSearching>
      : picture;
  }
  if (saved.status === "loading" || state.status === "loading" || (state.status !== "ready" && helper.status === "loading")) {
    // While helper saved-proof pagination runs for a missed or sleeping parent,
    // ask connected own machines (e.g. a local or paired Mac helper) in parallel
    // without poking awake Cloud computers or waking sleeping ones.
    const probeOwnMachines = searchable && ownMissed && saved.status !== "loading" && helper.status === "loading";
    return (
      <>
        <ProofLoadingFigure artifactId={artifactId} caption={caption} compact={compact} />
        {probeOwnMachines ? <ProofOwnerSearchProbe artifactId={artifactId} allowCloudPeers={false} /> : null}
      </>
    );
  }
  const cited = caption?.trim() ? ` It was cited as "${caption.trim()}".` : "";
  if (state.status === "missing") {
    const missing = (elsewhere: ProofElsewhere | null) => {
      if (elsewhere?.status === "searching") return <ProofLoadingFigure artifactId={artifactId} caption={caption} compact={compact} />;
      return (
        <CitationPlaceholder tone="warning">
          <WarningCircle size={14} aria-hidden />
          <span className="min-w-0">
            {`${elsewhere ? proofElsewhereSentence(elsewhere) : `${BRAND.NAME} has no proof with the id ${artifactId}.`}${cited}`}
          </span>
          {elsewhere?.status === "unanswered" ? (
            <Button type="button" variant="outline" size="sm" casing="sentence" className="ml-auto shrink-0" onClick={elsewhere.retry}>
              Retry
            </Button>
          ) : null}
        </CitationPlaceholder>
      );
    };
    if (!searchable) return missing(null);
    return <ProofOwnerSearching artifactId={artifactId}>{missing}</ProofOwnerSearching>;
  }
  if (state.status === "unreadable") {
    const { retry } = state;
    // A cloud computer asleep or deleted says so; anything else is a failed read.
    const text = reach
      ? `${chatMachineMediaSentence(reach, "proof", scope.machineName, machine.error, machine.mac)}${reach === "waking" ? "" : cited}`
      : `Couldn't load this proof from ${paneScope?.machineName ?? (scope.isRemote ? scope.machineName : "this computer")}.${cited}`;
    // The person's click wakes the chat's own machine; once it is online, read again.
    const action = reach === "asleep"
      ? { label: machine.mac ? "Start" : "Wake", run: () => void machine.wakeThen(retry, { pressed: true }) }
      : reach == null ? { label: "Retry", run: retry } : null;
    const unreadable = (elsewhere: ProofElsewhere | null) => {
      // Only what helps: a computer that probably has it, or one to ask again.
      const helps = elsewhere?.status === "unanswered" || (elsewhere?.status === "absent" && elsewhere.helperNames.length > 0);
      const hint = helps ? proofElsewhereSentence(elsewhere) : null;
      const askAgain = elsewhere?.status === "unanswered" ? elsewhere.retry : null;
      const button = action ?? (askAgain ? { label: "Retry", run: () => undefined } : null);
      return (
        <CitationPlaceholder tone="warning">
          {reach === "waking" ? <SpinnerGap size={14} className="animate-spin" aria-hidden /> : <WarningCircle size={14} aria-hidden />}
          <span className="min-w-0">{hint ? `${text} ${hint}` : text}</span>
          {button ? (
            // A button, not a notice: the citation sits inside a paragraph, where a block is invalid HTML.
            <Button type="button" variant="outline" size="sm" casing="sentence" className="ml-auto shrink-0" onClick={() => { button.run(); askAgain?.(); }}>
              {button.label}
            </Button>
          ) : null}
        </CitationPlaceholder>
      );
    };
    // The chat's computer can't say, and another one may hold it: its card stays up while they are asked.
    return searchable ? <ProofOwnerSearching artifactId={artifactId}>{unreadable}</ProofOwnerSearching> : unreadable(null);
  }
  if (renderNonMedia && !isImageArtifact(state.artifact) && !isVideoArtifact(state.artifact)) {
    return <>{renderNonMedia(state.artifact, null)}</>;
  }
  return (
    <>
      <CitedProofMedia
        artifact={state.artifact}
        caption={caption}
        compact={compact}
        fallback={fallback}
        onBytesUnavailable={fallback == null ? handleOwnBytesUnavailable : undefined}
      />
      {ownBytesUnavailable && searchable && owner == null
        ? <ProofOwnerSearchProbe artifactId={artifactId} allowCloudPeers={helper.status !== "loading"} />
        : null}
    </>
  );
}

/** `![caption](ade-proof://<id>)` in an answer. */
export function ProofCitationFigure({ artifactId, caption }: { artifactId: string; caption: string | null }) {
  return (
    <span data-proof-citation-figure="" className="my-3 block max-w-[720px]">
      <CitedProofSlot artifactId={artifactId} caption={caption} />
    </span>
  );
}

/** A ```proof-compare block: before and after, side by side. */
export function ProofCompareFigure({ block }: { block: ProofCompareBlock }) {
  return (
    <div data-proof-compare="" className="my-4 max-w-[960px]">
      <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
        {([
          ["Before", block.before],
          ["After", block.after],
        ] as const).map(([side, entry]) => (
          <div key={side} className="min-w-0">
            <div className="mb-1 font-sans text-[length:calc(var(--chat-font-size)*10/14)] font-semibold uppercase tracking-[0.06em] text-muted-fg/50">
              {side}
            </div>
            <CitedProofSlot artifactId={entry.artifactId} caption={entry.label} compact />
          </div>
        ))}
      </div>
      {block.caption ? (
        <p className="mb-0 mt-2 font-sans text-[length:calc(var(--chat-font-size)*12/14)] leading-5 text-fg/74">
          {block.caption}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The small picture under a "Filed proof" action row. A click opens it full
 * size in place, as the proof drawer would, without going through the drawer.
 * It draws nothing until the record loads, and nothing for a record that is
 * gone or cannot show a picture: the row's words already say what was filed.
 */
export function ProofActionThumbnail({ artifactId, height }: { artifactId: string; height: number }) {
  const state = useCitedProofArtifact(artifactId);
  if (state.status !== "ready") return null;
  return <ProofActionThumbnailMedia artifact={state.artifact} height={height} />;
}

function ProofActionThumbnailMedia({ artifact, height }: { artifact: ComputerUseArtifactView; height: number }) {
  const { allowLocalArtifactProtocol } = useContext(ProofCitationContext);
  const { containerRef, preview, fullPreview, failed, explanation, onMediaError } = useArtifactPreview<HTMLSpanElement>(
    artifact,
    allowLocalArtifactProtocol,
  );
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const image = isImageArtifact(artifact);
  const video = isVideoArtifact(artifact);
  const text = artifact.description?.trim() || artifact.title;
  if (!image && !video) return null;
  return (
    <span ref={containerRef} data-proof-action-thumbnail={artifact.id} className="block" style={{ height }}>
      {preview && !failed ? (
        <button
          type="button"
          className="block h-full overflow-hidden rounded-md border border-fg/[0.08] bg-black/25 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-violet-300/45"
          aria-label={`Enlarge ${text}`}
          onClick={() => setLightboxOpen(true)}
        >
          {image ? (
            <img src={preview} alt={text} onError={onMediaError} className="m-0 block h-full w-auto object-contain" />
          ) : (
            <video src={preview} muted playsInline preload="metadata" onError={onMediaError} aria-label={text} className="m-0 block h-full w-auto object-contain" />
          )}
        </button>
      ) : null}
      {lightboxOpen && preview ? (
        <React.Suspense fallback={null}>
          <ArtifactLightbox
            artifact={artifact}
            preview={fullPreview ?? preview}
            placeholder={preview}
            failed={failed}
            failureText={externalArtifactUrl(artifact.uri) ? "This proof lives at its source." : explanation}
            onMediaError={onMediaError}
            onClose={() => setLightboxOpen(false)}
          />
        </React.Suspense>
      ) : null}
    </span>
  );
}
