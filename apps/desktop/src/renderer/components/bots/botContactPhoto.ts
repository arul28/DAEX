import type { BotLook } from "../../../shared/types/bots";
import { CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES } from "../../../../../account-directory/src/cloud/contract";
import { botSkinHue, loadSkinnedUrl } from "./avatar/botSkinArt";
import { botStillUrl } from "./avatar/botSprites";
import { botLookTintVar } from "./botTheme";

const SIZE = 320;
/** The still fills this much of the square, so Apple's round crop keeps the ears. */
const FACE_SHARE = 0.78;

/** The scout's tint as a colour a canvas can use (`var(--color-sky-400)` read from the page). */
function contactTint(look: BotLook): string {
  const name = /var\((--[\w-]+)\)/.exec(botLookTintVar(look))?.[1];
  return (name && getComputedStyle(document.documentElement).getPropertyValue(name).trim()) || "#94a3b8";
}

/**
 * The scout's face as a base64 JPEG for its contact in the phone. Null when
 * the picture can't be made: the contact then has its name and number only.
 */
export async function botContactPhoto(look: BotLook): Promise<string | null> {
  try {
    const image = new Image();
    image.src = await loadSkinnedUrl(botStillUrl(look.animal, 192), botSkinHue(look.skin), "still");
    await image.decode();
    const canvas = Object.assign(document.createElement("canvas"), { width: SIZE, height: SIZE });
    const context = canvas.getContext("2d");
    if (!context) return null;
    // JPEG has no transparency: the scout's own colour, softened, sits behind it.
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, SIZE, SIZE);
    context.globalAlpha = 0.35;
    context.fillStyle = contactTint(look);
    context.fillRect(0, 0, SIZE, SIZE);
    context.globalAlpha = 1;
    const face = SIZE * FACE_SHARE;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (SIZE - face) / 2, (SIZE - face) / 2, face, face);
    const base64 = canvas.toDataURL("image/jpeg", 0.88).split(",")[1] ?? "";
    return base64.startsWith("/9j/") && base64.length * 0.75 <= CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES ? base64 : null;
  } catch {
    return null;
  }
}
