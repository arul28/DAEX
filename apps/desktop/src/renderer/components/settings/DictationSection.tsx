import { DownloadSimple } from "@phosphor-icons/react";
import { useAppStore } from "../../state/appStore";
import type { UseVoiceModelInstall } from "../../hooks/useVoiceModelInstall";
import { VOICE_MODEL_SIZE_LABEL } from "../../services/globalVoiceModelInstaller";
import { ModernRow, ModernRows, SettingsMoreRow, SettingsToggle } from "./primitives";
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

function downloadPercent(install: UseVoiceModelInstall): number | null {
  return install.totalBytes && install.totalBytes > 0
    ? Math.min(100, Math.round((install.receivedBytes / install.totalBytes) * 100))
    : null;
}

/** The download as it runs: its progress, then the one-time warm-up. */
function DownloadProgress({ install }: { install: UseVoiceModelInstall }) {
  const percent = downloadPercent(install);
  const isWarmingUp = install.warmingUp;
  return (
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
  );
}

/**
 * Settings → Voice, dictation: the row with its switch, and what the speech
 * model needs before the first dictation. The switch persists via the
 * preferences store and gates the mic in every composer. `install` is null on
 * the web client, which has no speech model: the row stays, dimmed.
 */
export function DictationSection({ install }: { install: UseVoiceModelInstall | null }) {
  const voiceInputEnabled = useAppStore((s) => s.voiceInputEnabled);
  const setVoiceInputEnabled = useAppStore((s) => s.setVoiceInputEnabled);
  const makeWay = useMusicState((s) => s?.makeWay !== false);
  const downloading = install?.phase === "downloading";
  const needsModel = install != null && voiceInputEnabled && install.probed && install.phase === "idle" && !install.modelInstalled;

  return (
    <ModernRows>
      <ModernRow
        anchor="voice-input"
        title="Dictation"
        hint={install
          ? "A mic in every chat's composer. This computer turns speech into text and never uploads it."
          : "Only in the desktop app."}
        control={(
          <SettingsToggle
            label="Dictation"
            checked={install != null && voiceInputEnabled}
            disabled={!install}
            onChange={setVoiceInputEnabled}
          />
        )}
      >
        {install && downloading ? <DownloadProgress install={install} /> : null}
        {install?.phase === "error" && install.error ? (
          <Banner
            layout="inline"
            model={{
              id: "dictation-model-download-error",
              tone: "error",
              title: "Couldn't download the speech model",
              detail: install.error,
              actions: [{ label: "Try again", onClick: () => install.start() }],
              report: { surface: "dictation_model_download", technicalDetail: install.error },
            }}
          />
        ) : null}
        {needsModel ? (
          <div className="ade-voice-model-ask">
            <span>Download the speech model once, about {VOICE_MODEL_SIZE_LABEL}. Then dictation works offline.</span>
            <button type="button" className="ade-modern-btn" data-tone="primary" onClick={() => install.start()}>
              <DownloadSimple size={13} weight="bold" />
              Download
            </button>
          </div>
        ) : null}
      </ModernRow>
      {musicAvailable() ? (
        <ModernRow
          title="Pause music while you talk"
          hint={`${BRAND.NAME}'s music waits while you dictate or are in a voice call. It also stops when a video starts in the Browser tab.`}
          control={<SettingsToggle label="Pause music while you talk" checked={makeWay} onChange={musicActions.setMakeWay} />}
        />
      ) : null}
    </ModernRows>
  );
}

/** The closed line for the speech model on this computer. It can be removed while dictation is off. */
export function SpeechModelLine({ install }: { install: UseVoiceModelInstall }) {
  const capturing = useDictation((state) => Boolean(state.capture));
  const downloading = install.phase === "downloading";
  const removing = install.phase === "removing";
  const installed = install.modelInstalled && !downloading;
  const size = install.removableModelBytes ? formatMb(install.removableModelBytes) : null;
  const percent = downloadPercent(install);

  const value = removing ? "Removing…"
    : downloading ? install.warmingUp ? "Finishing setup" : percent != null ? `Downloading, ${percent}%` : "Downloading"
      : installed ? size ?? "Installed"
        : install.probed ? "Not downloaded" : "Checking…";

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
    <SettingsMoreRow title="Speech model" value={value}>
      <ModernRows>
        <ModernRow
          title={installed ? "On this computer" : downloading ? "Downloading" : "Not on this computer"}
          hint={installed
            ? capturing && size ? "Finish dictation before you remove the model." : "Dictation uses it offline."
            : downloading ? `${install.warmingUp ? "Finishing setup" : percent != null ? `Downloading (${percent}%)` : "Downloading"} — keeps going if you leave Settings.` : `About ${VOICE_MODEL_SIZE_LABEL}. Dictation needs it, and then works offline.`}
          control={installed ? size ? (
            <button
              type="button"
              className="ade-modern-btn"
              disabled={capturing || removing}
              aria-label="Remove speech model"
              onClick={() => void remove()}
            >
              {removing ? "Removing…" : "Remove"}
            </button>
          ) : undefined : downloading ? undefined : (
            <button type="button" className="ade-modern-btn" disabled={!install.probed} onClick={() => install.start()}>
              <DownloadSimple size={13} weight="bold" />
              {install.phase === "error" ? "Try again" : "Download"}
            </button>
          )}
        />
      </ModernRows>
    </SettingsMoreRow>
  );
}
