import { useCallback, useEffect, useRef, useState } from "react";
import { Folder } from "@phosphor-icons/react";

import {
  getProjectIconFromCache,
  publishProjectIcon,
  setProjectIconCache,
} from "../../lib/projectIconCache";
import { noteAccountProjectChange } from "../../state/accountProjectListClient";
import { useAccountProjectList } from "../../state/accountProjectListStore";
import type { ProjectIcon } from "../../../shared/types";
import { Banner } from "../ui/notice/Banner";
import { Dialog as AppDialog } from "../ui/dialog/Dialog";
import { BRAND } from "../../../shared/brand";

function projectIconErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, "")
    .replace(/^Error:\s*/i, "")
    .trim();
  return cleaned || "Failed to update project icon.";
}

export type ProjectIconDialogTarget = {
  accountProjectId?: string;
  rootPath: string;
  displayName: string;
  /** Set when the project lives on another machine; the icon is stored there. */
  hostTargetId: string | null;
  hostName: string | null;
  /** The icon the host reported, for a project on another machine. */
  hostIconDataUrl: string | null;
};

// Rasterize the selected image on the device that has it. An account
// project can have no checkout here, or no reachable host at all.
async function thumbnail(file: File): Promise<string> {
  if (file.size > 10 * 1024 * 1024) throw new Error("Choose an image under 10 MB.");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    for (const edge of [64, 48, 32]) {
      const ratio = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
      const context = canvas.getContext("2d");
      if (!context) break;
      context.imageSmoothingQuality = "high";
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = canvas.toDataURL("image/png");
      if (png.length <= 24 * 1024) return png;
    }
    throw new Error("Could not resize this image.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function ProjectIconDialog({
  target,
  onClose,
}: {
  target: ProjectIconDialogTarget | null;
  onClose: () => void;
}) {
  const account = useAccountProjectList().projects.find((row) => row.id === target?.accountProjectId);
  const [previewDataUrl, setPreviewDataUrl] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [iconError, setIconError] = useState<string | null>(null);
  // Bumped whenever the dialog opens on another target or closes, so a
  // request that finishes late cannot change the dialog that replaced it.
  const sessionRef = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    sessionRef.current += 1;
    setIconError(null);
  }, [target]);

  useEffect(() => {
    setPreviewFailed(false);
    if (!target) {
      setPreviewDataUrl(null);
      return;
    }
    if (account?.iconSource) {
      setPreviewDataUrl(account.iconDataUrl ?? null);
      return;
    }
    if (target.hostTargetId) {
      setPreviewDataUrl(target.hostIconDataUrl);
      return;
    }
    const cached = getProjectIconFromCache(target.rootPath);
    setPreviewDataUrl(cached?.dataUrl ?? null);
    let cancelled = false;
    window.ade.project
      .resolveIcon(target.rootPath)
      .then((icon) => {
        if (cancelled) return;
        setProjectIconCache(target.rootPath, icon);
        setPreviewDataUrl(icon.dataUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [target, account?.iconSource, account?.iconDataUrl]);

  const saveAccountIcon = async (file: File | null) => {
    if (!target?.accountProjectId || !window.ade.project.accountMetadata) return;
    const session = sessionRef.current;
    const setBusy = file ? setChoosing : setRemoving;
    setBusy(true);
    setIconError(null);
    try {
      const patch = file ? { iconSource: "custom" as const, iconDataUrl: await thumbnail(file) }
        : { iconSource: "none" as const };
      const project = await window.ade.project.accountMetadata(target.accountProjectId, patch);
      noteAccountProjectChange({ added: project });
      publishProjectIcon(target.hostTargetId ? project.id : target.rootPath, {
        dataUrl: project.iconDataUrl ?? null, sourcePath: null, mimeType: file ? "image/png" : null,
      });
      if (session === sessionRef.current) onClose();
    } catch (error) {
      if (session === sessionRef.current) setIconError(projectIconErrorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  const linked = Boolean(target?.accountProjectId && window.ade.project.accountMetadata);

  const handleChooseIcon = useCallback(async () => {
    if (!target || choosing) return;
    const session = sessionRef.current;
    setChoosing(true);
    setIconError(null);
    try {
      const nextIcon = target.hostTargetId
        ? await window.ade.remoteRuntime.chooseProjectIcon(target.hostTargetId, target.rootPath)
        : await window.ade.project.chooseIcon(target.rootPath);
      if (!nextIcon) return;
      // The new icon belongs to its project whatever the dialog shows now.
      publishProjectIcon(target.rootPath, nextIcon);
      if (session !== sessionRef.current) return;
      setPreviewFailed(false);
      setPreviewDataUrl(nextIcon.dataUrl);
      if (nextIcon.dataUrl) {
        onClose();
      } else {
        setIconError(
          `${BRAND.NAME} saved the path, but the image could not be rendered as a project icon.`,
        );
      }
    } catch (error) {
      // Keep the current icon while surfacing why replacement failed.
      if (session === sessionRef.current) setIconError(projectIconErrorMessage(error));
    } finally {
      setChoosing(false);
    }
  }, [choosing, onClose, target]);

  const handleRemoveIcon = useCallback(async () => {
    if (!target || removing) return;
    const session = sessionRef.current;
    setRemoving(true);
    setIconError(null);
    try {
      const icon = target.hostTargetId
        ? await window.ade.remoteRuntime.removeProjectIcon(target.hostTargetId, target.rootPath)
        : await window.ade.project.removeIcon(target.rootPath);
      publishProjectIcon(target.rootPath, icon ?? { dataUrl: null, mimeType: null, sourcePath: null });
      if (session === sessionRef.current) onClose();
    } catch (error) {
      // Keep the current icon while surfacing why removal failed.
      if (session === sessionRef.current) setIconError(projectIconErrorMessage(error));
    } finally {
      setRemoving(false);
    }
  }, [onClose, removing, target]);

  return (
    <AppDialog
      open={target != null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Project icon"
      description={
        target?.hostName
          ? `${target.displayName} on ${target.hostName}. Every device shows this icon.`
          : target?.displayName
      }
      size="sm"
      width={320}
      tone="accent"
      stopClickPropagation
      actions={[
        {
          label: "Remove",
          variant: "secondary",
          busy: removing,
          disabled: choosing || removing,
          onClick: () => linked ? void saveAccountIcon(null) : void handleRemoveIcon(),
        },
        {
          label: "Replace",
          variant: "solid",
          busy: choosing,
          disabled: choosing || removing,
          onClick: () => linked ? fileInput.current?.click() : void handleChooseIcon(),
        },
      ]}
    >
      <input ref={fileInput} type="file" hidden accept="image/png,image/jpeg,image/webp,image/svg+xml,.ico"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void saveAccountIcon(file);
        }} />
      <div className="flex items-center justify-center rounded-md border border-border bg-bg/60 p-5">
        {previewDataUrl && !previewFailed ? (
          <img
            src={previewDataUrl}
            alt=""
            className="h-20 w-20 rounded-md object-contain"
            draggable={false}
            onError={() => setPreviewFailed(true)}
          />
        ) : (
          <Folder size={52} className="text-muted-fg" />
        )}
      </div>

      {iconError ? (
        <Banner
          model={{ id: "project-icon-error", tone: "error", title: iconError }}
          layout="inline"
          style={{ marginTop: 12 }}
        />
      ) : null}
    </AppDialog>
  );
}

