import { dialog } from "electron";
import {
  clearPhysicalConsent, effectivePhysicalConsent, readPhysicalConsent, writePhysicalConsent,
} from "./services/shared/machineDesktopPhysicalConsent";

let showing = false;

export function screenSharingStatus(adeDir: string, userId: string | null): "off" | "view" | "control" {
  const grant = effectivePhysicalConsent(readPhysicalConsent(adeDir), () => userId);
  if (!grant) return "off";
  return grant.control ? "control" : "view";
}

/** This native menu is the local override. Never accept a mode from a remote caller. */
export async function showScreenSharing(adeDir: string, userId: string | null): Promise<void> {
  if (showing || (process.platform !== "darwin" && process.platform !== "win32")) return;
  showing = true;
  try {
    const current = { control: "View and Control", view: "View Only", off: "Off" }[screenSharingStatus(adeDir, userId)];
    const { response, checkboxChecked } = await dialog.showMessageBox({
      type: "question",
      message: "Screen Sharing",
      detail: `Current access: ${current}.\n\n${userId ? "Paired iPhones and iPads on your account" : "Locally paired iPhones and iPads"} can see this computer’s screen, including notifications, when sharing is on.`,
      buttons: ["View Only", "View and Control", "Cancel", "Turn Off"],
      checkboxLabel: "Include system audio",
      checkboxChecked: effectivePhysicalConsent(readPhysicalConsent(adeDir), () => userId)?.systemAudio === true,
      defaultId: 2,
      cancelId: 2,
      noLink: true,
    });
    if (response === 3) clearPhysicalConsent(adeDir);
    if (response === 0 || response === 1) {
      writePhysicalConsent(adeDir, {
        ...(userId ? { accountOwnerUserId: userId } : {}),
        control: response === 1,
        systemAudio: checkboxChecked,
        expiresAtMs: null,
      });
    }
  } catch (error) {
    dialog.showErrorBox("Couldn’t update screen sharing", error instanceof Error ? error.message : String(error));
  } finally {
    showing = false;
  }
}
