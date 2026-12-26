import { SettingsMore } from "../primitives";
import { BrowserAgentAccessSection } from "../BrowserAgentAccessSection";
import { BrowserLinksLead } from "../BrowserLinksSection";
import { BrowserAutoGrantLine, BrowserBehaviourSection, BrowserTrustedCertificatesLine } from "../BrowserSettingsSection";

/** Settings → Browser: where links open, what agents may do in it, and how it works. All of it is this computer's. */
export function BrowserPage() {
  return (
    <div className="ade-settings-stack">
      <BrowserLinksLead />
      <BrowserAgentAccessSection>
        <BrowserAutoGrantLine />
      </BrowserAgentAccessSection>
      <BrowserBehaviourSection />
      <SettingsMore>
        <BrowserTrustedCertificatesLine />
      </SettingsMore>
    </div>
  );
}
