import React from "react";
import { DownloadSimple } from "@phosphor-icons/react";
import { useAppStore } from "../../state/appStore";
import type { UseVoiceModelInstall } from "../../hooks/useVoiceModelInstall";
import { VOICE_MODEL_SIZE_LABEL } from "../../services/globalVoiceModelInstaller";
import { ModernRow, ModernRows, SettingsToggle } from "./primitives";
import { Banner } from "../ui/notice";
import { useDictation } from "../../services/globalVoiceRecorder";
import { ipcErrorMessage } from "../../lib/format";
import { BRAND } from "../../../shared/brand";
import { confirmDialog } from "../ui/dialog";
import { showToast } from "../app/toast/toastStore";
import { musicActions, musicAvailable, useMusicState } from "../music/musicStore";

function formatMb(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MB`;
}

/**
 * Settings → Voice → Dictation. The toggle persists via the Zustand
 * user-preferences store and gates the mic in every composer; the install
 * state comes from the page so its option card shows the same progress.
 */
export function DictationSection({ install }: { install: UseVoiceModelInstall }) {
  const voiceInputEnabled = useAppStore((s) => s.voiceInputEnabled);
  const setVoiceInputEnabled = useAppStore((s) => s.setVoiceInputEnabled);
  const makeWay = useMusicState((s) => s?.makeWay !== false);

  const percent =
    install.totalBytes && install.totalBytes > 0
      ? Math.min(100, Math.round((install.receivedBytes / install.totalBytes) * 100))
      : null;

  const isDownloading = install.phase === "downloading";
  const isWarmingUp = isDownloading && install.warmingUp;
  const alreadyInstalled = install.modelInstalled && !isDownloading;
  const capturing = useDictation((state) => Boolean(state.capture));
  const removing = install.phase === "removing";
  const size = install.removableModelBytes ? formatMb(install.removableModelBytes) : null;
  const showModel = voiceInputEnabled || isDownloading || Boolean(size);
  const installedHint = voiceInputEnabled ? "Ready for offline dictation" : "Saved on this computer";
  const modelHint = removing ? size : alreadyInstalled
    ? capturing && size
      ? "Finish dictation before removing the model."
      : [size, installedHint].filter(Boolean).join(" · ")
    : isDownloading
      ? "Keeps going if you leave Settings."
      : "About " + VOICE_MODEL_SIZE_LABEL + " · Works offline";

  const remove = async () => {
    if (!size || removing || capturing) return;
    const confirmed = await confirmDialog({
      title: "Remove the speech model?",
      message: "Free " + size + " on this computer. You’ll need to download the model again before you can dictate. Your chats and drafts won’t change.",
      confirmLabel: "Remove model",
      cancelLabel: "Cancel",
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await install.remove();
      showToast({ tone: "success", title: "Speech model removed", message: "Download it again here to use dictation." });
    } catch (error) {
      showToast({
        tone: "error",
        title: "Couldn’t remove the speech model",
        message: ipcErrorMessage(error) || "Try again after dictation finishes.",
        report: false,
      });
    }
  };

  return (
    <section data-settings-group="Voice" className="ade-voice-section">
      <p className="ade-voice-lede">Dictate into any composer. Speech is transcribed on this computer and never uploaded.</p>
      <ModernRows>
        <ModernRow
          title="Voice input in chat"
          hint="A mic in every chat composer."
          control={(
            <SettingsToggle
              label="Enable voice input in chat"
              checked={voiceInputEnabled}
              onChange={setVoiceInputEnabled}
            />
          )}
        />
        {musicAvailable() ? (
          <ModernRow
            title="Pause music while you talk"
            hint={`${BRAND.NAME}'s music waits while you dictate or are in a voice call. It also stops when a video starts in the Browser tab.`}
            control={<SettingsToggle label="Pause music while you talk" checked={makeWay} onChange={musicActions.setMakeWay} />}
          />
        ) : null}
        <div
          className="ade-voice-collapse"
          data-open={showModel}
          aria-hidden={!showModel}
          ref={(el) => { if (el) el.inert = !showModel; }}
        >
          <div className="ade-voice-collapse-inner">
            <ModernRow
              title="Speech model"
              hint={modelHint}
              control={
                alreadyInstalled && size ? (
                  <button
                    type="button"
                    className="ade-modern-btn"
                    data-size="sm"
                    disabled={capturing || removing}
                    aria-label="Remove speech model"
                    onClick={() => void remove()}
                  >
                    {removing ? "Removing…" : "Remove"}
                  </button>
                ) : alreadyInstalled ? (
                  <span className="kit-tag" data-tone="ok">Installed</span>
                ) : isDownloading ? null : (
                  <button
                    type="button"
                    className="ade-modern-btn"
                    data-tone="primary"
                    onClick={() => install.start()}
                  >
                    <DownloadSimple size={13} weight="bold" />
                    {install.phase === "error" ? "Retry download" : "Download"}
                  </button>
                )
              }
            >
              {isDownloading ? (
                <div className="ade-voice-progress">
                  <div className="ade-voice-progress-head">
                    <span aria-live="polite">{isWarmingUp ? "Finishing setup" : "Downloading speech model"}</span>
                    {isWarmingUp ? null : (
                      <span className="kit-num">
                        {percent != null ? `${percent}%` : "Starting"}
                      </span>
                    )}
                  </div>
                  <div
                    className="kit-meter"
                    role="progressbar"
                    aria-label={isWarmingUp ? "Speech model setup" : "Speech model download"}
                    aria-valuenow={isWarmingUp ? undefined : percent ?? undefined}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <span style={{ width: percent != null ? `${percent}%` : "35%" }} />
                  </div>
                  <div className="ade-voice-progress-foot">
                    {isWarmingUp
                      ? "Loading the model once so your first dictation is fast. This can take up to a minute."
                      : percent != null
                        ? <span className="kit-num">{`${formatMb(install.receivedBytes)} of ~${VOICE_MODEL_SIZE_LABEL}`}</span>
                        : <span className="kit-num">{`Downloaded ${formatMb(install.receivedBytes)} so far`}</span>}
                  </div>
                </div>
              ) : install.phase === "error" && install.error ? (
                <Banner
                  layout="inline"
                  model={{
                    id: "dictation-model-download-error",
                    tone: "error",
                    title: "Couldn't download the speech model",
                    detail: install.error,
                    report: { surface: "dictation_model_download", technicalDetail: install.error },
                  }}
                />
              ) : null}
            </ModernRow>
          </div>
        </div>
      </ModernRows>
    </section>
  );
}
