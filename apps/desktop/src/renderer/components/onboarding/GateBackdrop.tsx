import { useAppearanceStore } from "../../state/appearanceStore";
import { WorkToolPickerBackdrop } from "../terminals/WorkToolPickerBackdrop";

/** The default sky already includes the mist and vignette. Only a custom
 * scene needs a contrast layer over the user's own artwork. */
export function GateBackdrop() {
  const theme = useAppearanceStore((s) => s.theme);
  const chosen = useAppearanceStore((s) => s.interfacePreferences.scene.choiceMade);
  if (!chosen) return <div className="ade-gate-sky" aria-hidden="true" />;
  return (
    <>
      <WorkToolPickerBackdrop theme={theme} field="window" />
      <div className="ade-gate-vignette" aria-hidden="true" />
    </>
  );
}
