import { AndroidLogo, Check, DeviceMobileCamera, ExclamationMark, Hammer, X } from "@phosphor-icons/react";
import { SkyTile } from "./SettingsSky";
import "../devices/devTools.css";

export type AppleDevArtState = "ready" | "warn" | "missing" | "dim" | "loading";
export type AndroidDevArtState = "ready" | "warn" | "crit" | "loading";

type BadgeState = "ok" | "warn" | "crit";

function StateBadge({ state }: { state: BadgeState }) {
  return (
    <span className="ade-art-badge" data-state={state}>
      {state === "ok" ? (
        <Check size={18} weight="bold" />
      ) : state === "warn" ? (
        <ExclamationMark size={18} weight="bold" />
      ) : (
        <X size={17} weight="bold" />
      )}
    </span>
  );
}

/** Xcode / iPhone Simulator state tile for Settings › iPhone simulators. */
export function AppleDevState({
  state,
  kind = "device",
}: {
  state: AppleDevArtState;
  /** `xcode` when showing Xcode's state on a Mac; `device` for non-Mac/offline/simulator states. */
  kind?: "device" | "xcode";
}) {
  const badge: BadgeState | null = state === "ready"
    ? "ok"
    : state === "warn"
      ? "warn"
      : state === "missing"
        ? "crit"
        : null;
  const dim = state === "missing" || state === "dim" || state === "loading";
  return (
    <span className="ade-dev-art" aria-hidden>
      <SkyTile size={76} dim={dim}>
        {kind === "xcode" ? <Hammer size={36} weight="duotone" /> : <DeviceMobileCamera size={38} weight="duotone" />}
      </SkyTile>
      {badge ? <StateBadge state={badge} /> : null}
    </span>
  );
}

/** Android SDK / emulator state tile for Settings › Android emulators. */
export function AndroidDevState({ state }: { state: AndroidDevArtState }) {
  const badge: BadgeState | null = state === "ready"
    ? "ok"
    : state === "warn"
      ? "warn"
      : state === "crit"
        ? "crit"
        : null;
  const dim = state === "crit" || state === "loading";
  return (
    <span className="ade-dev-art" aria-hidden>
      <SkyTile size={76} dim={dim}>
        <AndroidLogo size={38} weight="duotone" />
      </SkyTile>
      {badge ? <StateBadge state={badge} /> : null}
    </span>
  );
}
