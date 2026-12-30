import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type {
  AgentChatFileRef,
  AgentChatLocalFileRef,
  AppControlContextItem,
  BuiltInBrowserContextItem,
  IosElementContextItem,
  OpenProjectBinding,
} from "../../../shared/types";
import {
  getAppControlContextAttachmentPath,
  getBuiltInBrowserContextAttachmentPath,
  getIosContextAttachmentPath,
  stripDataUrlPrefix,
} from "../../lib/visualContextFormatting";
import { readAttachmentImageDataUrl } from "../../lib/attachmentImage";
import {
  attachmentMachine,
  draftAttachmentSource,
  isRecentDraftAttachmentPath,
  rememberAttachmentMachine,
  rememberDraftAttachmentSource,
} from "./draftAttachmentSources";
import type { AgentChatApi } from "./agentChatApi";
import { readAttachmentStagingMode } from "./chatAttachmentStaging";
import type { ChatNoticeAction } from "./chatNotice";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { personalAttachmentMachineId } from "../personalChats/personalAttachmentMachine";
import { isHeldAttachmentPath } from "./heldChatAttachments";
import { onAccountScopeChange } from "../../state/accountScopedStorage";


export type DraftAttachmentMachineScope = {
  machineId: string;
  bindingKey: string | null;
  scopeKey: string;
};

export function collectDraftVisualAttachmentPaths(args: {
  linkedAttachmentPaths: ReadonlySet<string>;
  iosContextItems: IosElementContextItem[];
  appControlContextItems: AppControlContextItem[];
  builtInBrowserContextItems: BuiltInBrowserContextItem[];
}): Set<string> {
  const paths = new Set(args.linkedAttachmentPaths);
  for (const item of args.iosContextItems) {
    const path = getIosContextAttachmentPath(item);
    if (path) paths.add(path);
  }
  for (const item of args.appControlContextItems) {
    const path = getAppControlContextAttachmentPath(item);
    if (path) paths.add(path);
  }
  for (const item of args.builtInBrowserContextItems) {
    const path = getBuiltInBrowserContextAttachmentPath(item);
    if (path) paths.add(path);
  }
  return paths;
}

export function shouldTransferDraftAttachments(
  previous: DraftAttachmentMachineScope | null,
  current: DraftAttachmentMachineScope,
): boolean {
  return Boolean(
    previous
    && previous.scopeKey === current.scopeKey
    && (
      previous.machineId !== current.machineId
      || previous.bindingKey !== current.bindingKey
    ),
  );
}

/** URLs, bytes held on this device, and references relative to the project travel as-is. */
export function isPortableDraftAttachment(attachment: AgentChatFileRef): boolean {
  return attachment.type === "image-url"
    || isHeldAttachmentPath(attachment.path)
    || !/^(?:[\\/~]|[A-Za-z]:)/.test(attachment.path);
}

/**
 * Sort a draft's attachments for a machine switch: portable attachments need nothing, an
 * attachment this window can stage again (any image, or a file whose bytes or
 * local path it kept, such as a long paste) moves, and the rest stays behind.
 */
export function partitionDraftMachineAttachments(
  attachments: AgentChatFileRef[],
  linkedVisualAttachmentPaths: ReadonlySet<string>,
): {
  portableAttachments: AgentChatFileRef[];
  movableAttachments: AgentChatLocalFileRef[];
  removedAttachments: AgentChatLocalFileRef[];
  /** Images of selected elements; they go with the selection they belong to. */
  linkedAttachments: AgentChatLocalFileRef[];
} {
  const portableAttachments: AgentChatFileRef[] = [];
  const movableAttachments: AgentChatLocalFileRef[] = [];
  const removedAttachments: AgentChatLocalFileRef[] = [];
  const linkedAttachments: AgentChatLocalFileRef[] = [];
  for (const attachment of attachments) {
    if (attachment.type !== "image-url" && linkedVisualAttachmentPaths.has(attachment.path)) {
      linkedAttachments.push(attachment);
    } else if (attachment.type === "image-url") portableAttachments.push(attachment);
    else if (isPortableDraftAttachment(attachment)) portableAttachments.push(attachment);
    else if (attachment.type === "image" || draftAttachmentSource(attachment.path)) movableAttachments.push(attachment);
    else removedAttachments.push(attachment);
  }
  return { portableAttachments, movableAttachments, removedAttachments, linkedAttachments };
}

/** Whether moving this attachment has to read it back from its old machine. */
function needsSourceMachine(attachment: AgentChatLocalFileRef): boolean {
  return !draftAttachmentSource(attachment.path);
}

/**
 * Stage each attachment again on the target machine: from the bytes or local
 * path this window kept, else (an image) read back from the source machine.
 * `api` and `onTarget` let a send make the writes the way it reaches the
 * chat's machine (`prepareDeviceHeldForSend`); a draft uses the project API.
 */
export async function copyDraftAttachmentsToMachine(args: {
  attachments: AgentChatLocalFileRef[];
  sourceBinding: OpenProjectBinding | null;
  targetBinding: OpenProjectBinding;
  api?: Pick<AgentChatApi, "stageBrowserAttachment" | "saveTempAttachment" | "stageFileAttachment" | "getAttachmentStagingMode">;
  onTarget?: <T>(write: (pin: OpenProjectBinding) => Promise<T>) => Promise<T>;
  /** Draft switches only. A send owns its own route and lifetime. */
  cancelled?: () => boolean;
}): Promise<AgentChatLocalFileRef[]> {
  const api = args.api ?? window.ade.agentChat;
  const checkCurrent = () => {
    if (args.cancelled?.()) throw new Error("Attachment transfer cancelled.");
  };
  const onTarget = args.onTarget ?? (<T>(write: (pin: OpenProjectBinding) => Promise<T>) => write(args.targetBinding));
  // One run on the target per file: the staging probe and the copy both go
  // to the pin the route reached (a woken computer's, on a send).
  const copyOn = async (
    attachment: AgentChatLocalFileRef,
    source: ReturnType<typeof draftAttachmentSource>,
    pin: OpenProjectBinding,
  ): Promise<{ path: string }> => {
    checkCurrent();
    const readBack = async (sourceBinding: OpenProjectBinding) => {
      const { dataUrl } = await readAttachmentImageDataUrl(attachment.path, sourceBinding);
      checkCurrent();
      const filename = attachment.path.split(/[\\/]/).pop() || "attachment.png";
      return api.saveTempAttachment({ data: stripDataUrlPrefix(dataUrl), filename }, pin);
    };
    // A carried file can still be on its original host. A restored draft
    // with no durable owner must still fail closed.
    const sourceBinding = args.sourceBinding && (attachmentMachine(attachment.path) ?? args.sourceBinding);
    if (source?.kind === "bytes") return api.saveTempAttachment({ data: source.data, filename: source.filename }, pin);
    if (source?.kind === "browser") {
      const { mode } = await readAttachmentStagingMode(pin, api);
      checkCurrent();
      if (mode === "chunked" && api.stageBrowserAttachment) {
        return api.stageBrowserAttachment({
          file: source.file,
          filename: source.filename,
          cancelled: args.cancelled,
        }, pin);
      }
      if (attachment.type === "image" && sourceBinding) return readBack(sourceBinding);
      throw new Error("This machine cannot receive browser files. Update it and try again.");
    }
    if (source?.kind === "local") {
      // A path only travels to a host that can copy or stream it; an older
      // host (or a relay route) takes base64 alone. An image can still be
      // read back from the machine it was saved on.
      const { mode } = await readAttachmentStagingMode(pin, api);
      checkCurrent();
      if (mode === "upload" || mode === "copy") return api.stageFileAttachment({ sourcePath: source.sourcePath, filename: source.filename }, pin);
      if (attachment.type !== "image" || !sourceBinding) {
        throw new Error(`${BRAND.NAME} on that machine can't receive files from this computer; attach it again there`);
      }
      return readBack(sourceBinding);
    }
    if (!sourceBinding) throw new Error("the machine it was attached on is not connected");
    return readBack(sourceBinding);
  };
  return Promise.all(args.attachments.map(async (attachment) => {
    const source = draftAttachmentSource(attachment.path);
    const { path } = await onTarget((pin) => copyOn(attachment, source, pin));
    checkCurrent();
    rememberAttachmentMachine(path, args.targetBinding);
    if (source) rememberDraftAttachmentSource(path, source);
    return { ...attachment, path };
  }));
}

/** "the image", "3 images", "the attachment", "2 attachments". */
function attachmentNoun(attachments: AgentChatLocalFileRef[]): string {
  const word = attachments.every((attachment) => attachment.type === "image") ? "image" : "attachment";
  return attachments.length === 1 ? `the ${word}` : `${attachments.length} ${word}s`;
}

function attachmentName(attachment: AgentChatLocalFileRef): string {
  return attachment.path.split(/[\\/]/).pop() || "a file";
}

/**
 * What the person reads when part of a draft cannot follow it: which items,
 * and what to do. Not an ADE failure — a file picked on one machine is not on
 * the other.
 */
function leftBehindMessage(args: {
  removed: AgentChatLocalFileRef[];
  visualContextCount: number;
  from: string;
  to: string;
}): string | null {
  const parts: string[] = [];
  if (args.removed.length === 1) {
    parts.push(`"${attachmentName(args.removed[0]!)}" stayed on ${args.from}; attach it again on ${args.to}.`);
  } else if (args.removed.length > 1) {
    parts.push(`${args.removed.length} files stayed on ${args.from}; attach them again on ${args.to}.`);
  }
  if (args.visualContextCount > 0) {
    parts.push(
      `${args.visualContextCount === 1 ? "The selected element" : `${args.visualContextCount} selected elements`} `
      + `from ${args.from} ${args.visualContextCount === 1 ? "was" : "were"} cleared; select again on ${args.to}.`,
    );
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

type DraftCopy = {
  paths: Map<string, string>;
  inFlight?: Promise<AgentChatLocalFileRef>;
};

// Only a staged, immutable source can stand for the same bytes later. A
// native path picked for a remote project may still refer to the user's
// editable file. A saved draft alone doesn't establish source identity.
function reusablePath(attachment: AgentChatLocalFileRef, copy: DraftCopy, target: OpenProjectBinding): string | null {
  const source = draftAttachmentSource(attachment.path);
  // Keep no more routes than the bounded source/owner caches still know.
  for (const [key, path] of copy.paths) {
    if (!source || draftAttachmentSource(path) !== source || attachmentMachine(path)?.key !== key
      || !isRecentDraftAttachmentPath(path)) copy.paths.delete(key);
  }
  if (source?.kind === "local" && attachmentMachine(source.sourcePath)?.kind !== "local") return null;
  return copy.paths.get(target.key) ?? null;
}

export function useDraftAttachmentTransfer(args: {
  enabled: boolean;
  machine: {
    id: string;
    name: string;
    binding: OpenProjectBinding | null;
    /** A personal chat's own API: the copies are saved through it. Absent: the project API. */
    api?: AgentChatApi;
  };
  scopeKey: string;
  scopeReady: boolean;
  /** True when the caller isolates and clears draft attachments per account owner (unsent personal drafts). */
  isolatedByAccount?: boolean;
  attachments: AgentChatFileRef[];
  attachmentsRef: MutableRefObject<AgentChatFileRef[]>;
  attachmentDraftIdsRef: MutableRefObject<string[]>;
  /**
   * Sets the list. Give one that renumbers the draft's `[Image #k]` tokens
   * with it, so a file left behind takes its token along and the rest keep
   * pointing at their own attachment.
   */
  setAttachments: Dispatch<SetStateAction<AgentChatFileRef[]>>;
  /**
   * Puts each moved attachment (by object identity) in place, keeping its stable
   * draft id and its spot in the list and the text.
   */
  replaceAttachmentPaths: (moved: ReadonlyMap<AgentChatFileRef, AgentChatFileRef>) => void;
  attachmentOwnerBindingRef: MutableRefObject<OpenProjectBinding | null>;
  getLinkedVisualAttachmentPaths: () => ReadonlySet<string>;
  visualContextCount: number;
  clearVisualContext: () => void;
  setError: Dispatch<ChatNoticeAction>;
}): {
  pending: boolean;
  pendingPaths: ReadonlySet<string> | null;
  blockedReason: string | null;
} {
  const {
    enabled,
    machine,
    scopeKey,
    scopeReady,
    isolatedByAccount = false,
    attachments,
    attachmentsRef,
    attachmentDraftIdsRef,
    setAttachments,
    replaceAttachmentPaths,
    attachmentOwnerBindingRef,
    getLinkedVisualAttachmentPaths,
    visualContextCount,
    clearVisualContext,
    setError,
  } = args;
  const previousMachineRef = useRef<(typeof machine & { scopeKey: string }) | null>(null);
  const attachmentOwnerMachineIdRef = useRef<string | null>(null);
  const lastTransferAttemptRef = useRef<{ key: string; list: AgentChatFileRef[] } | null>(null);
  // The pane preserves objects through reordering/removal. Annotation, a new
  // attachment at the same path, and draft restore all give us new objects.
  const copiesRef = useRef(new Map<AgentChatFileRef, DraftCopy>());
  // Hydration recreates objects, but preserves the id of each attachment.
  // A mode change can pause transfers without removing these files.
  const [interruptedIds, setInterruptedIds] = useState<ReadonlySet<string> | null>(null);
  const interrupted = interruptedIds && attachmentDraftIdsRef.current.some((id) => interruptedIds.has(id));
  const [pendingPaths, setPendingPaths] = useState<ReadonlySet<string> | null>(null);
  const [transferFailure, setBlockedReason] = useState<string | null>(null);
  const hasMachineOwnedDraftContent = attachments.some((attachment) => !isPortableDraftAttachment(attachment))
    || visualContextCount > 0;
  // Older personal drafts stored the window's project (or nothing), which
  // cannot identify the machine that staged a file. Never read a guessed
  // path, discard the chip, or send it on the newly selected computer.
  const unknownPersonalOwner = enabled && scopeReady && hasMachineOwnedDraftContent
    && Boolean(personalAttachmentMachineId(machine.binding))
    && !personalAttachmentMachineId(attachmentOwnerBindingRef.current);
  const blockedReason = interrupted
    ? "The account changed. Remove the affected attachments and attach them again."
    : unknownPersonalOwner
      ? "This draft doesn’t say which computer holds its files. Remove and reattach the files or selections before sending."
      : transferFailure;

  // Invalidate before a late promise can land between commit and passive
  // effects. A target that disappears while reconnecting also ends the run.
  useLayoutEffect(() => {
    const copies = copiesRef.current;
    return () => {
      lastTransferAttemptRef.current = null;
      for (const copy of copies.values()) copy.inFlight = undefined;
    };
  }, [enabled, machine.id, machine.binding?.key, scopeKey, scopeReady]);

  useLayoutEffect(() => {
    const copies = copiesRef.current;
    return () => copies.clear();
  }, [scopeKey]);

  useLayoutEffect(() => onAccountScopeChange(() => {
    const copies = copiesRef.current;
    // A batch publishes one owner. Even siblings with a reusable destination
    // still belong to the old account until that commit. A remote draft can
    // also be between attempts (reconnecting or switched to Cloud).
    // A completed return to this computer leaves only local files. Cached
    // routes still need to go, but those files can stay in the draft.
    // Unsent personal drafts (`isolatedByAccount`) clear live attachments and
    // switch to per-owner storage keys on account change, so they cancel active
    // copies here without poisoning that owner's restored draft on return.
    if (!isolatedByAccount) {
      const owner = attachmentOwnerBindingRef.current;
      const personalId = personalAttachmentMachineId(owner);
      if (owner?.kind === "remote" || (personalId && personalId !== THIS_MACHINE_ID)
        || (copies.size && (!owner || owner.key !== machine.binding?.key))) {
        const ids = attachmentDraftIdsRef.current.filter((_, index) => {
          const file = attachmentsRef.current[index];
          return file && !isPortableDraftAttachment(file);
        });
        if (ids.length) setInterruptedIds((previous) => new Set([...(previous ?? []), ...ids]));
      }
    }
    copies.clear();
    lastTransferAttemptRef.current = null;
    setPendingPaths(null);
  }), [attachmentDraftIdsRef, attachmentOwnerBindingRef, attachmentsRef, isolatedByAccount, machine.binding?.key]);

  useEffect(() => {
    if (!blockedReason) return;
    if (interrupted) setError(blockedReason);
    else if (unknownPersonalOwner) setError({ kind: "hint", message: blockedReason });
    return () => setError((current) => current === blockedReason ? null : current);
  }, [blockedReason, interrupted, setError, unknownPersonalOwner]);

  useEffect(() => {
    const copies = copiesRef.current;
    for (const file of copies.keys()) {
      if (!attachments.includes(file)) copies.delete(file);
    }
    if (interrupted || unknownPersonalOwner) {
      lastTransferAttemptRef.current = null;
      setPendingPaths(null);
      setBlockedReason(null);
      return;
    }
    if (!enabled) {
      previousMachineRef.current = null;
      attachmentOwnerMachineIdRef.current = null;
      lastTransferAttemptRef.current = null;
      setPendingPaths(null);
      setBlockedReason(null);
      return;
    }
    // Hydration can replace the live list in an earlier effect of this
    // render. Never send a leaving draft's files to the incoming machine.
    if (attachments !== attachmentsRef.current || !scopeReady) {
      setPendingPaths(null);
      return;
    }
    const currentMachine = { ...machine, scopeKey };
    let previousMachine = previousMachineRef.current;
    if (!previousMachine || previousMachine.scopeKey !== currentMachine.scopeKey) {
      copies.clear();
      setPendingPaths(null);
      setBlockedReason(null);
      previousMachineRef.current = currentMachine;
      // A saved draft being opened names its files' owner before this run sees the files: it stays.
      const ownerBinding = attachmentOwnerBindingRef.current;
      if (hasMachineOwnedDraftContent || ownerBinding) {
        attachmentOwnerMachineIdRef.current = ownerBinding?.kind === "remote"
          ? ownerBinding.targetId
          : ownerBinding?.key === currentMachine.binding?.key
            ? currentMachine.id
            : null;
        if (!hasMachineOwnedDraftContent || ownerBinding?.key === currentMachine.binding?.key) return;
        previousMachine = currentMachine;
      } else {
        attachmentOwnerMachineIdRef.current = currentMachine.id;
        attachmentOwnerBindingRef.current = currentMachine.binding;
        return;
      }
    }
    // A binding can disappear transiently while a selected machine reconnects.
    // Do not treat that as a machine transfer: partitioning below removes
    // non-portable attachments and clears visual context.
    if (!currentMachine.binding) {
      lastTransferAttemptRef.current = null;
      setPendingPaths(null);
      if (!hasMachineOwnedDraftContent) setBlockedReason(null);
      return;
    }
    const ownerBinding = attachmentOwnerBindingRef.current;
    const machineChanged = shouldTransferDraftAttachments({
      machineId: previousMachine.id,
      bindingKey: previousMachine.binding?.key ?? null,
      scopeKey: previousMachine.scopeKey,
    }, {
      machineId: currentMachine.id,
      bindingKey: currentMachine.binding?.key ?? null,
      scopeKey: currentMachine.scopeKey,
    });
    const transferAttemptKey = [
      currentMachine.scopeKey,
      ownerBinding?.key ?? "unknown-owner",
      currentMachine.binding.key,
    ].join("\0");
    // Nothing is left to copy, so files that come later from that same machine
    // (a draft moved here from another prompt box) get their own attempt.
    if (!hasMachineOwnedDraftContent || ownerBinding?.key === currentMachine.binding.key) {
      lastTransferAttemptRef.current = null;
      setPendingPaths(null);
      setBlockedReason(null);
    }
    const restoredContentNeedsTransfer = hasMachineOwnedDraftContent
      && ownerBinding?.key !== currentMachine.binding.key
      && (lastTransferAttemptRef.current?.key !== transferAttemptKey || lastTransferAttemptRef.current.list !== attachments);
    previousMachineRef.current = currentMachine;
    // A restored personal draft can first render without a connection. When
    // its owner comes back, even files without a retained source stay put.
    if (personalAttachmentMachineId(ownerBinding) && ownerBinding?.key === currentMachine.binding.key) return;
    if (!machineChanged && !restoredContentNeedsTransfer) return;

    const {
      portableAttachments,
      movableAttachments,
      removedAttachments,
      linkedAttachments,
    } = partitionDraftMachineAttachments(attachments, getLinkedVisualAttachmentPaths());
    setBlockedReason(null);
    setPendingPaths(null);
    // What stays keeps its order: `[Image #k]` tokens are positional, so a
    // reordered list would point them at other pictures. The same objects
    // keep their draft ids.
    const staying = new Set<AgentChatFileRef>([...portableAttachments, ...movableAttachments]);
    if (staying.size !== attachments.length) setAttachments(attachments.filter((attachment) => staying.has(attachment)));
    const attempt = { key: transferAttemptKey, list: attachmentsRef.current };
    lastTransferAttemptRef.current = attempt;
    clearVisualContext();

    // A file picked on one machine is not on the other: a status, not a failure.
    const leftBehind = leftBehindMessage({
      // A selection's images are named with the selection; with no selection
      // left to name them, they are named as files.
      removed: visualContextCount > 0 ? removedAttachments : [...removedAttachments, ...linkedAttachments],
      visualContextCount,
      from: previousMachine.name,
      to: currentMachine.name,
    });
    setError(leftBehind ? { message: leftBehind, kind: "status" } : null);

    if (movableAttachments.length === 0) {
      attachmentOwnerMachineIdRef.current = currentMachine.id;
      attachmentOwnerBindingRef.current = currentMachine.binding;
      return;
    }
    const ownerMachineId = attachmentOwnerMachineIdRef.current;
    const sourceBinding = ownerBinding
      ?? (ownerMachineId === previousMachine.id ? previousMachine.binding : null);
    if (!sourceBinding && movableAttachments.some(needsSourceMachine)) {
      if (ownerMachineId === currentMachine.id) {
        attachmentOwnerMachineIdRef.current = currentMachine.id;
        attachmentOwnerBindingRef.current = currentMachine.binding;
        return;
      }
      const message =
        `Couldn't move ${attachmentNoun(movableAttachments)} `
        + `to ${currentMachine.name} because the source machine is disconnected. Reconnect or switch back `
        + `to the source machine, or remove ${movableAttachments.length === 1 ? "it" : "them"} before sending.`;
      setBlockedReason(message);
      setError(message);
      return;
    }
    if (sourceBinding?.key === currentMachine.binding.key) {
      attachmentOwnerMachineIdRef.current = currentMachine.id;
      attachmentOwnerBindingRef.current = currentMachine.binding;
      return;
    }
    const target = currentMachine.binding;
    let failed = false;
    const current = () => !failed && lastTransferAttemptRef.current === attempt
      && attachmentsRef.current === attempt.list
      && attachmentOwnerBindingRef.current?.key === ownerBinding?.key;
    const moved = new Map<AgentChatFileRef, AgentChatLocalFileRef>();
    const commit = () => {
      if (!current()) return;
      // The persisted draft has one owner. Publish every path together.
      for (const [file, next] of moved) {
        const copy = copies.get(file)!;
        copy.inFlight = undefined;
        copies.delete(file);
        copies.set(next, copy);
      }
      replaceAttachmentPaths(moved);
      attachmentOwnerMachineIdRef.current = currentMachine.id;
      attachmentOwnerBindingRef.current = target;
      setPendingPaths(null);
    };
    const pending = new Set<string>();
    const writes: Promise<void>[] = [];
    for (const file of movableAttachments) {
      const copy: DraftCopy = copies.get(file) ?? { paths: new Map() };
      copies.set(file, copy);
      const savedOn = attachmentMachine(file.path);
      if (savedOn) copy.paths.set(savedOn.key, file.path);
      const path = reusablePath(file, copy, target);
      if (path) {
        moved.set(file, { ...file, path });
        continue;
      }
      pending.add(file.path);
      // Removing a sibling starts a new batch, but keeps this upload. A
      // replacement at the same path or a new destination cannot inherit it.
      if (!copy.inFlight) {
        const cancelled = (): boolean => copy.inFlight !== work
          || copies.get(file) !== copy
          || !attachmentsRef.current.includes(file)
          || attachmentOwnerBindingRef.current?.key !== ownerBinding?.key;
        const work = Promise.resolve().then(async () => {
          const [result] = await copyDraftAttachmentsToMachine({
            attachments: [file], sourceBinding, targetBinding: target, cancelled, api: currentMachine.api,
          });
          if (!cancelled()) copy.paths.set(target.key, result!.path);
          return result!;
        }).finally(() => {
          if (copy.inFlight === work) copy.inFlight = undefined;
        });
        copy.inFlight = work;
      }
      writes.push(copy.inFlight.then((result) => {
        if (!current()) return;
        moved.set(file, result);
        pending.delete(file.path);
        if (pending.size) setPendingPaths(new Set(pending));
      }));
    }
    if (!writes.length) {
      commit();
      return;
    }
    setPendingPaths(new Set(pending));
    void Promise.all(writes).then(commit).catch((transferError: unknown) => {
      if (!current()) return;
      failed = true;
      setPendingPaths(null);
      const from = previousMachine.binding?.key === sourceBinding?.key ? previousMachine.name : "the source machine";
      const message =
        `Couldn't move ${attachmentNoun(movableAttachments)} `
        + `to ${currentMachine.name}. Switch back to ${from} or remove `
        + `${movableAttachments.length === 1 ? "it" : "them"} before sending: `
        + `${plainErrorText(transferError, "the copy did not finish.")}`;
      setBlockedReason(message);
      setError(message);
    });
  }, [
    attachmentOwnerBindingRef,
    attachments,
    attachmentsRef,
    clearVisualContext,
    enabled,
    getLinkedVisualAttachmentPaths,
    hasMachineOwnedDraftContent,
    interrupted,
    machine,
    replaceAttachmentPaths,
    scopeReady,
    scopeKey,
    setAttachments,
    setError,
    unknownPersonalOwner,
    visualContextCount,
  ]);

  return { pending: Boolean(pendingPaths), pendingPaths, blockedReason };
}
