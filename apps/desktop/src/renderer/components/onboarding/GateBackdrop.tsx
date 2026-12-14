/**
 * Every gate screen (sign-in, first run, the bootstrap wait, update required,
 * DAEX Web's sign-in) opens on the twilight sky. A wallpaper the account
 * synced in is the person's own space and shows once DAEX opens, never behind
 * "Choose your projects". The sky already includes the mist and vignette.
 */
export function GateBackdrop() {
  return <div className="ade-gate-sky" aria-hidden="true" />;
}
