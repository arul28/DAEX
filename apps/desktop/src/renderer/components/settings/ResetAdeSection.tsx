import { ResetAdeButton } from "../app/ResetAdeDialog";
import { ModernRow } from "./primitives";
import { BRAND } from "../../../shared/brand";

/**
 * The hard reset, as a setting. Last on Repair & reset and apart from the rest,
 * so it is never mistaken for a routine control. It is also
 * how to remove DAEX's data before deleting the app: a Mac or Linux install
 * has no uninstaller, and the Windows one deletes the data only when asked.
 *
 * Always this computer: the reset runs in its main process. The dialog itself
 * carries the warnings, the lane-rescue choices and the typed confirmation.
 */
export function ResetAdeRow() {
  return (
    <ModernRow
      anchor="reset-ade"
      title={`Reset or uninstall ${BRAND.NAME}`}
      hint={`Deletes ${BRAND.NAME}'s data, saved secrets and lanes in every project on this computer. Your code and repositories stay. Do this before you delete the app, or its data stays here.`}
      control={<ResetAdeButton label={`Reset ${BRAND.NAME}…`} className="ade-modern-btn ade-modern-btn-danger" />}
    />
  );
}
