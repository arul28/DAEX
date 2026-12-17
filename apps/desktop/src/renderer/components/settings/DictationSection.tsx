import React from "react";
import { CheckCircle, DownloadSimple } from "@phosphor-icons/react";
import { useAppStore } from "../../state/appStore";
import type { UseVoiceModelInstall } from "../../hooks/useVoiceModelInstall";
import { VOICE_MODEL_SIZE_LABEL } from "../../services/globalVoiceModelInstaller";
import { ModernRow, ModernRows, SettingsToggle } from "./primitives";
import { Banner } from "../ui/notice";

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

  const percent =
    install.totalBytes && install.totalBytes > 0
      ? Math.min(100, Math.round((install.receivedBytes / install.totalBytes) * 100))
      : null;

  const isDownloading = install.phase === "downloading";
  const isWarmingUp = isDownloading && install.warmingUp;
  const alreadyInstalled = install.modelInstalled && !isDownloading;

  return (
    <section data-settings-group="Voice" className="ade-voice-section">
      <p className="ade-voice-lede">Dictate into any composer. Speech is transcribed on this machine and never uploaded.</p>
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
        <div
          className="ade-voice-collapse"
          data-open={voiceInputEnabled}
          aria-hidden={!voiceInputEnabled}
          ref={(el) => { if (el) el.inert = !voiceInputEnabled; }}
        >
          <div className="ade-voice-collapse-inner">
            <ModernRow
              title="Speech model"
              hint={
                alreadyInstalled
                  ? "Ready. Tap the mic in any composer, fully offline."
                  : isDownloading
                    ? "Keeps going if you leave Settings."
                    : `One ~${VOICE_MODEL_SIZE_LABEL} download, then fully offline.`
              }
              control={
                alreadyInstalled ? (
                  <span className="kit-tag" data-tone="ok" aria-label="Speech model installed">
                    <CheckCircle size={11} weight="fill" style={{ marginRight: 4 }} />
                    Installed
                  </span>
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
