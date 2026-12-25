import { isWebClientMode } from "../../lib/webClientMode";
import { useVoiceModelInstall } from "../../hooks/useVoiceModelInstall";
import { VoiceConversationSection } from "./VoiceConversationSection";
import { DictationSection, SpeechModelLine } from "./DictationSection";
import "./VoiceSettingsSection.css";

/**
 * Settings → Voice: voice calls first (`#voice-conversations`), then dictation
 * (`#voice-input`), and everything else closed under More. Both anchors are on
 * parts that are always on the page.
 */
export function VoiceSettingsSection() {
  const web = isWebClientMode();
  // Read here, not in a closed line, so the row and the line show one download.
  // Even with dictation off, a downloaded model can still be removed.
  const install = useVoiceModelInstall(!web);
  return (
    <div className="ade-settings-stack ade-voice-page">
      <VoiceConversationSection
        dictation={<DictationSection install={web ? null : install} />}
        moreLines={web ? null : <SpeechModelLine install={install} />}
      />
    </div>
  );
}
