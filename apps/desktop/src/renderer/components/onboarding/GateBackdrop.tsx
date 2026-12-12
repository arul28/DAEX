import { useAppearanceStore } from "../../state/appearanceStore";
import { WorkToolPickerBackdrop } from "../terminals/WorkToolPickerBackdrop";

/** Keep the installer's sky through setup. An explicit scene always wins. */
export function GateBackdrop() {
  const theme = useAppearanceStore((s) => s.theme);
  const chosen = useAppearanceStore((s) => s.interfacePreferences.scene.choiceMade);
  return (
    <>
      {chosen ? <WorkToolPickerBackdrop theme={theme} field="window" /> : (
        <div className="ade-gate-sky" aria-hidden="true" />
      )}
      <div className="ade-gate-vignette" aria-hidden="true" />
    </>
  );
}
