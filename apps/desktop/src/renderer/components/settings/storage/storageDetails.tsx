import React from "react";
import { Archive, Broom, FileZip, FolderDashed, ShieldCheck } from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import type {
  DbBreakdownEntry,
  ProviderHistoryEntry,
  StorageCategorySnapshot,
  StorageItem,
  StorageSnapshotExtras,
} from "../../../../shared/types/storage";
import { relativeWhen } from "../../../lib/format";
import { SmartTooltip } from "../../ui/SmartTooltip";
import {
  CATEGORY_META,
  DB_COMPACTION_PENDING_HINT,
  baseName,
  buildCleanupTarget,
  cleanableEntries,
  dbBreakdownRows,
  groupRowsByLabel,
} from "./storageView";
import type { CleanupRequest } from "./useStorageActions";
import { useStorageBytes } from "./useStorageBytes";

/**
 * What is inside each row of Settings › Disk space, with the ways to remove
 * it. Every removal goes through the cleanup dialog, which measures and checks
 * the path again and asks first.
 */

/** One part of an open row. `title` only when the row holds several parts. */
function DetailBlock({ id, title, hint, children }: { id?: string; title?: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="ade-health-detail-block" id={id} data-settings-anchor={id}>
      <div className="ade-health-detail-head">
        {title ? <span className="ade-health-detail-title">{title}</span> : null}
        {hint ? <span className="ade-modern-muted">{hint}</span> : null}
      </div>
      <div className="ade-st-items">{children}</div>
    </div>
  );
}

export function ItemRow({
  id,
  label,
  path,
  size,
  detail,
  muted,
  action,
}: {
  id?: string;
  label: React.ReactNode;
  path?: string;
  size: string;
  detail?: React.ReactNode;
  muted?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <div className="ade-st-item" id={id} data-muted={muted || undefined}>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" }}>
          <span className="ade-st-item-label">{label}</span>
          <span className="ade-st-item-size kit-num">{size}</span>
        </div>
        {detail ? <div className="ade-st-item-detail">{detail}</div> : null}
        {path ? <div className="ade-st-item-path" title={path}>{path}</div> : null}
      </div>
      {action ? <div style={{ flexShrink: 0 }}>{action}</div> : null}
    </div>
  );
}

function ActionButton({ label, icon, onClick }: { label: string; icon: React.ReactNode; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="ade-modern-btn" data-size="sm">
      {icon}
      {label}
    </button>
  );
}

type Measured = (bytes: number, partial: boolean | undefined) => string;

/** "Build output removed 3d ago (1.2 GB): node_modules. Reinstall to rebuild." while those folders are still gone. */
function buildOutputNote(item: StorageItem, measured: Measured): string | null {
  const removed = item.buildOutputRemoved;
  if (!removed || removed.folders.length === 0) return null;
  const size = removed.bytes > 0 || removed.partial ? ` (${measured(removed.bytes, removed.partial)})` : "";
  return `Build output removed ${relativeWhen(removed.at)}${size}: ${removed.folders.join(", ")}. Reinstall or build to bring it back.`;
}

function withBuildOutputNote(line: string | undefined, item: StorageItem, measured: Measured): string | undefined {
  const note = buildOutputNote(item, measured);
  if (!note) return line;
  return line ? `${line}. ${note}` : note;
}

/** "…. Measured 3h ago" for a lane size from the background measurement. */
function withMeasuredNote(line: string | undefined, item: StorageItem): string | undefined {
  if (!item.measuredAt) return line;
  const note = `Measured ${relativeWhen(item.measuredAt)}`;
  return line ? `${line} · ${note}` : note;
}

/** Lanes you work in: always kept, so the only step is the lane list. */
export function ActiveLaneDetails({ items, hidden }: { items: readonly StorageItem[]; hidden: number }) {
  const { measured } = useStorageBytes();
  return (
    <DetailBlock hint={`${BRAND.NAME} never removes a lane in use. Archive one when its work is done.`}>
      {items.map((item) => (
        <ItemRow
          key={item.id}
          label={item.label}
          path={item.path}
          size={measured(item.bytes, item.partial)}
          detail={withMeasuredNote(buildOutputNote(item, measured) ?? undefined, item)}
        />
      ))}
      {hidden > 0 ? <div className="ade-modern-muted">And {hidden} smaller {hidden === 1 ? "folder" : "folders"}, counted in the total.</div> : null}
    </DetailBlock>
  );
}

/** Folders of archived lanes and of lanes that no longer exist. */
export function ClearableLaneDetails({
  archived,
  orphaned,
  laneIdByKey,
  archivedAtByKey,
  onRequestCleanup,
  onReclaim,
}: {
  archived: readonly StorageItem[];
  orphaned: readonly StorageItem[];
  laneIdByKey: Map<string, string>;
  archivedAtByKey: Map<string, string | null>;
  onRequestCleanup: (request: CleanupRequest) => void;
  onReclaim: (laneId: string) => void;
}) {
  const { measured } = useStorageBytes();
  return (
    <DetailBlock hint="The lane, its branch and its chats stay. Restore builds the folder again.">
      {archived.map((item) => {
        const laneId = item.laneId ?? laneIdByKey.get(baseName(item.path));
        const archivedAt = archivedAtByKey.get(baseName(item.path));
        return (
          <ItemRow
            key={item.id}
            label={<>{item.label} <span className="kit-tag">Archived</span></>}
            path={item.path}
            size={measured(item.bytes, item.partial)}
            detail={withMeasuredNote(withBuildOutputNote(archivedAt ? `Archived ${relativeWhen(archivedAt)}` : item.detail, item, measured), item)}
            action={laneId ? <ActionButton label="Free up space…" icon={<Archive size={13} />} onClick={() => onReclaim(laneId)} /> : undefined}
          />
        );
      })}
      {orphaned.map((item) => {
        const target = buildCleanupTarget("lanes_worktrees", item, laneIdByKey);
        return (
          <ItemRow
            key={item.id}
            label={<>{item.label} <span className="kit-tag" data-tone="warn">Left over</span></>}
            path={item.path}
            size={measured(item.bytes, item.partial)}
            detail={`Left over from a deleted lane. ${BRAND.NAME} checks it for unsaved work before it removes it.`}
            action={target && (item.bytes > 0 || item.partial) ? (
              <ActionButton
                label="Remove files…"
                icon={<FolderDashed size={13} />}
                onClick={() => onRequestCleanup({
                  title: "Remove leftover lane files",
                  intro: `These files were left behind by a lane that no longer exists. ${BRAND.NAME} checks the path again, and keeps the folder if it holds uncommitted changes or commits no branch has.`,
                  targets: [target],
                })}
              />
            ) : undefined}
          />
        );
      })}
    </DetailBlock>
  );
}

type LeftoverProps = {
  categories: readonly StorageCategorySnapshot[];
  laneIdByKey: Map<string, string>;
  onRequestCleanup: (request: CleanupRequest) => void;
};

const sumBytes = (entries: ReadonlyArray<{ item: StorageItem }>) => entries.reduce((total, entry) => total + entry.item.bytes, 0);

/** Files DAEX makes again when it needs them: build staging and caches. */
export function CacheDetails({ categories, laneIdByKey, onRequestCleanup }: LeftoverProps) {
  const { bytes: storageBytes, measured: storageMeasured } = useStorageBytes();
  const build = categories.find((category) => category.id === "build_release");
  const caches = categories.find((category) => category.id === "caches");
  // Build and release staging: one row per kind, with a count and a total.
  const buildCleanable = build ? cleanableEntries("build_release", build, laneIdByKey) : [];
  const buildRows = groupRowsByLabel((build?.items ?? []).map((item) => ({ label: item.label, bytes: item.bytes })));
  const cacheCleanable = caches ? cleanableEntries("caches", caches, laneIdByKey) : [];
  const cacheRows = (caches?.items ?? []).filter((item) => item.bytes > 0 || item.partial);
  return (
    <>
      {buildRows.length > 0 ? (
        <DetailBlock title={CATEGORY_META.build_release.name} hint={CATEGORY_META.build_release.description}>
          {buildRows.map((row) => (
            <ItemRow
              key={row.label}
              label={row.count > 1 ? `${row.label} (${row.count})` : row.label}
              size={storageBytes(row.bytes)}
            />
          ))}
          {sumBytes(buildCleanable) > 0 ? (
            <div>
              <ActionButton
                label={`Remove old staging · ${storageBytes(sumBytes(buildCleanable))}…`}
                icon={<Broom size={13} />}
                onClick={() => onRequestCleanup({
                  title: "Remove old build and release staging",
                  intro: "Leftover staging from building and releasing, older than a week. It is recreated when needed.",
                  targets: buildCleanable.map((entry) => entry.target),
                })}
              />
            </div>
          ) : null}
        </DetailBlock>
      ) : null}

      {cacheRows.length > 0 ? (
        <DetailBlock title={CATEGORY_META.caches.name} hint={CATEGORY_META.caches.description}>
          {cacheRows.map((item) => (
            <ItemRow
              key={item.id}
              label={item.label}
              size={storageMeasured(item.bytes, item.partial)}
              detail={item.detail}
              muted={item.safety === "protected"}
            />
          ))}
          {sumBytes(cacheCleanable) > 0 ? (
            <div>
              <ActionButton
                label={`Clear caches · ${storageBytes(sumBytes(cacheCleanable))}…`}
                icon={<Broom size={13} />}
                onClick={() => onRequestCleanup({
                  title: "Clear caches",
                  intro: `These are rebuildable files ${BRAND.NAME} recreates when it needs them. Removing them is safe.`,
                  targets: cacheCleanable.map((entry) => entry.target),
                })}
              />
            </div>
          ) : null}
        </DetailBlock>
      ) : null}

    </>
  );
}

/** What agents attached as proof. `children`: warnings about recordings on this machine. */
export function ProofDetails({ categories, laneIdByKey, onRequestCleanup, children }: LeftoverProps & { children?: React.ReactNode }) {
  const { measured: storageMeasured } = useStorageBytes();
  const proof = categories.find((category) => category.id === "proof_attachments");
  const proofCleanable = proof ? cleanableEntries("proof_attachments", proof, laneIdByKey).filter((entry) => entry.item.bytes > 0) : [];
  return (
    <>
      <DetailBlock hint={CATEGORY_META.proof_attachments.description}>
          {proofCleanable.length > 0 ? proofCleanable.map((entry) => (
            <ItemRow
              key={entry.item.id}
              label={entry.item.label}
              size={storageMeasured(entry.item.bytes, entry.item.partial)}
              detail={entry.item.lastModifiedAt ? `Last added ${relativeWhen(entry.item.lastModifiedAt)}` : entry.item.detail}
              action={(
                <ActionButton
                  label="Remove…"
                  icon={<Archive size={13} />}
                  onClick={() => onRequestCleanup({
                    title: `Remove ${entry.item.label}`,
                    intro: "These are the screenshots, recordings, and files agents attached as proof. Removing them deletes the files and the entries in every chat's proof drawer. Nothing else is affected.",
                    targets: [entry.target],
                  })}
                />
              )}
            />
          )) : (
            <div className="ade-modern-muted">
              Proof storage is in use but cannot be removed from here. Open the proof drawer in a chat to delete individual items.
            </div>
          )}
      </DetailBlock>
      {children}
    </>
  );
}

/** Snapshots saved before a risky change. */
export function BackupDetails({ items, onRequestCleanup }: { items: readonly StorageItem[]; onRequestCleanup: (request: CleanupRequest) => void }) {
  const { bytes: storageBytes } = useStorageBytes();
  const backupItems = items.filter((item) => item.bytes > 0);
  return (
    <>
      {backupItems.length > 0 ? (
        <DetailBlock title={CATEGORY_META.recovery_backups.name} hint={CATEGORY_META.recovery_backups.description}>
          {backupItems.map((item) => (
            <ItemRow
              key={item.id}
              label={item.label}
              size={storageBytes(item.bytes)}
              detail={item.lastModifiedAt ? `Saved ${relativeWhen(item.lastModifiedAt)}` : undefined}
              action={(
                <ActionButton
                  label="Remove…"
                  icon={<Archive size={13} />}
                  onClick={() => onRequestCleanup({
                    title: "Remove recovery backup",
                    intro: `${BRAND.NAME} saved this snapshot before a risky change. Remove it once you're confident you no longer need to roll back.`,
                    targets: [{ kind: "recovery_backup", path: item.path }],
                  })}
                />
              )}
            />
          ))}
        </DetailBlock>
      ) : null}
    </>
  );
}

export function HistoryDetails({
  category,
  compressing,
  onCompress,
  laneIdByKey,
  onRequestCleanup,
}: {
  category: StorageCategorySnapshot | undefined;
  compressing: boolean;
  onCompress: (() => void) | null;
  laneIdByKey: Map<string, string>;
  onRequestCleanup: (request: CleanupRequest) => void;
}) {
  const { bytes: storageBytes, measured: storageMeasured } = useStorageBytes();
  if (!category || (category.bytes <= 0 && !category.partial)) return null;
  const compressible = category.compressibleBytes ?? 0;
  const removable = new Map(
    cleanableEntries("chats_history", category, laneIdByKey).map((entry) => [entry.item.id, entry.target] as const),
  );
  return (
    <DetailBlock
      id="storage-chat-history"
      hint="Kept so you can reopen past chats and terminals. Old and finished chats are compressed automatically."
    >
      {category.items.filter((item) => item.bytes > 0 || item.partial).map((item) => {
        const target = removable.get(item.id);
        return (
          <ItemRow
            key={item.id}
            id={target ? "storage-deleted-chats" : undefined}
            label={item.label}
            size={storageMeasured(item.bytes, item.partial)}
            detail={target ? item.detail : undefined}
            path={target ? item.path : undefined}
            action={target ? (
              <ActionButton
                label="Remove…"
                icon={<Archive size={13} />}
                onClick={() => onRequestCleanup({
                  title: "Remove chats from deleted lanes",
                  intro: `These chats belonged to lanes that were deleted. ${BRAND.NAME} no longer tracks or shows them, but their transcripts are still on this machine in ${item.path}, and you can open those .jsonl files yourself if you want them. Removing deletes them for good, together with any Claude and Codex session files ${BRAND.NAME} started for them. Chats in existing or archived lanes are not affected.`,
                  targets: [target],
                })}
              />
            ) : undefined}
          />
        );
      })}
      {removable.size === 0 ? (
        <ItemRow
          id="storage-deleted-chats"
          label="Chats from deleted lanes"
          size="None"
          muted
          detail={`When you delete a lane, its chats stay on disk but ${BRAND.NAME} stops showing them. They are listed here so you can remove them.`}
        />
      ) : null}
      {compressible > 0 && onCompress ? (
        <ItemRow
          label="Older than two weeks"
          size={storageBytes(compressible)}
          detail={`${storageBytes(compressible)} of old history can be compressed. Nothing is lost; the saving shows after it runs.`}
          action={(
            <button type="button" onClick={onCompress} disabled={compressing} className="ade-modern-btn" data-size="sm">
              <FileZip size={13} className={compressing ? "animate-spin" : undefined} />
              {compressing ? "Compressing…" : "Compress now"}
            </button>
          )}
        />
      ) : null}
    </DetailBlock>
  );
}

/**
 * Each agent CLI's own copy of its conversations, in its own folder. ADE
 * reports these; the only ones it offers to remove are the Claude and Codex
 * sessions it started for chats from deleted lanes.
 */
type DeletedLaneProviderCopies = NonNullable<StorageSnapshotExtras["deletedLaneProviderCopies"]>;

export function ProviderHistoryDetails({
  entries,
  copies,
  onRequestCleanup,
}: {
  entries: ProviderHistoryEntry[];
  copies: DeletedLaneProviderCopies | null;
  onRequestCleanup: (request: CleanupRequest) => void;
}) {
  const { bytes: storageBytes, measured: storageMeasured } = useStorageBytes();
  if (entries.length === 0 && !copies) return null;
  return (
    <DetailBlock
      id="storage-provider-history"
      hint={`Claude, Codex and the others keep their own copy of every session, for all projects. These files are theirs, not ${BRAND.NAME}'s.`}
    >
      {entries.map((entry) => (
        <ItemRow
          key={entry.provider}
          label={entry.label}
          size={storageMeasured(entry.bytes, entry.partial)}
          detail={entry.note}
          path={entry.paths.join(" · ")}
        />
      ))}
      {copies ? (
        <ItemRow
          label="Copies of chats from deleted lanes"
          size={storageBytes(copies.bytes)}
          detail={`Claude and Codex session files ${BRAND.NAME} started for ${copies.chatCount} ${copies.chatCount === 1 ? "chat" : "chats"} it no longer has. Sessions you imported from your own CLI are never included.`}
          action={(
            <ActionButton
              label="Remove…"
              icon={<Archive size={13} />}
              onClick={() => onRequestCleanup({
                title: "Remove provider copies of deleted chats",
                intro: `These are the Claude and Codex session files ${BRAND.NAME} created for chats whose lane was deleted. ${BRAND.NAME} no longer has those chats, so it cannot resume them. Removing them deletes only those files from the providers' folders; your own CLI sessions and every chat ${BRAND.NAME} still has stay.`,
                targets: [{ kind: "deleted_lane_provider_sessions", path: copies.chatSessionsDir }],
              })}
            />
          )}
        />
      ) : null}
    </DetailBlock>
  );
}

export function DatabaseDetails({
  category,
  snapshot,
}: {
  category: StorageCategorySnapshot | undefined;
  snapshot: { extras?: { dbBreakdown?: DbBreakdownEntry[] } };
}) {
  const { measured: storageMeasured, platform } = useStorageBytes();
  const rows = dbBreakdownRows(snapshot.extras?.dbBreakdown, platform);
  if (!category) return null;
  return (
    <DetailBlock
      title={`${CATEGORY_META.database.name}, ${storageMeasured(category.bytes, category.partial)}`}
      hint="The database file with its write-ahead log. Table sizes are the space each table's pages take."
    >
      {rows.length === 0 ? (
        <div className="ade-st-item-detail" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <ShieldCheck size={14} style={{ color: "var(--kit-ok)" }} />
          This is your project&apos;s live data. {BRAND.NAME} protects it automatically.
        </div>
      ) : rows.map((row) => (
        <div key={row.table} className="ade-st-item">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span className="ade-st-item-label">{row.label}</span>
              {row.isProtected ? (
                <span className="kit-tag" data-tone="ok">
                  <ShieldCheck size={11} weight="fill" style={{ marginRight: 4 }} />Protected
                </span>
              ) : null}
              {row.trimmedByCleanup ? <span className="kit-tag">Trimmed by Clear safely</span> : null}
              {row.isPending ? (
                <SmartTooltip forceEnabled side="top" content={{ label: "Waiting to compact", description: DB_COMPACTION_PENDING_HINT }}>
                  <span className="kit-tag">Waiting to compact</span>
                </SmartTooltip>
              ) : null}
            </div>
            <div className="ade-st-item-detail">{row.hint}</div>
          </div>
          <span className="ade-st-item-size kit-num">{row.size}</span>
        </div>
      ))}
    </DetailBlock>
  );
}
