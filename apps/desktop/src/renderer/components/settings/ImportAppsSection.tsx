import { T3ImportEntry } from "../onboarding/T3ImportEntry";
import { ModernRow, ModernRows, ModernSection } from "./primitives";

/** Settings › Advanced › Import from another app. One row per app DAEX can read on this computer. */
export function ImportAppsSection() {
  return (
    <ModernSection
      group="Import from another app"
      anchor="import-apps"
      title="Import from another app"
      hint="You choose what comes over, and nothing in the other app changes."
    >
      <ModernRows>
        <ModernRow title="T3 Code" hint="Projects, chats and matching preferences." control={<T3ImportEntry />} />
      </ModernRows>
    </ModernSection>
  );
}
