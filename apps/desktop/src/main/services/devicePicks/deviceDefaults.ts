import type { DeviceDefaultSetArgs, DeviceDefaultsApi, DeviceDefaultsPanel } from "../../../shared/deviceDefaults";
import {
  DEVICE_PLACE_HERE,
  isDevicePickKind,
  machinePlace,
  normalizeDevicePlace,
  type DevicePick,
  type DevicePickKind,
} from "../../../shared/devicePicks";
import { AdeExpectedError } from "../../../shared/expectedError";
import type { DevicePickServiceDeps } from "./devicePickService";

function selectedDefault(place: string | null, options: DeviceDefaultsPanel["options"]) {
  if (place === null) return null;
  if (place === "ask" || place === "automatic") return { place, label: place === "ask" ? "Ask me" : "Automatic" };
  const option = options.find((row) => row.place === place);
  if (!option || option.unavailable) {
    throw new AdeExpectedError("That place is unavailable. Choose another place.", "user");
  }
  return { place, label: option.label };
}

/** Settings has no chat or lane. Only the person can call these actions. */
export function createDeviceDefaults({ store, places }: Pick<DevicePickServiceDeps, "store" | "places">): DeviceDefaultsApi {
  const panel = async (kind: DevicePickKind, change?: Omit<DeviceDefaultSetArgs, "kind">): Promise<DeviceDefaultsPanel> => {
    if (!isDevicePickKind(kind)) throw new Error("kind must be ios, android or mac.");
    const self = store.selfKey()?.trim();
    // Use the same identity on every computer, including the one showing Settings.
    const stable = (value: string) => {
      const place = normalizeDevicePlace(value, null);
      return place === DEVICE_PLACE_HERE ? (self ? machinePlace(self) : null) : place;
    };
    const options: DeviceDefaultsPanel["options"] = [];
    const discover = async () => {
      const rows = await places({ kind, chatSessionId: null, laneId: null }, { fresh: Boolean(change) });
      for (const row of rows) {
        const place = stable(row.place);
        if (!place || place === "automatic" || place === "ask" || row.option.id === "check-again") continue;
        options.push({
          place,
          label: row.option.label,
          unavailable: row.option.unavailable ?? null,
          price: row.option.costKind === "credits" ? row.option.costBadge : null,
        });
      }
      return change ? selectedDefault(change.place, options) : null;
    };
    if (change) await store.setDefault(kind, change.scope, discover);
    else await discover();
    const current = (pick: DevicePick | null) => pick && { ...pick, place: stable(pick.place) ?? pick.place };
    const { project, everywhere } = store.defaults(kind);
    return { kind, options, project: current(project), everywhere: current(everywhere) };
  };

  return {
    getDeviceDefaults: (args) => panel(args?.kind),
    async setDeviceDefault(args) {
      const { kind, scope, place } = args ?? {};
      if (scope !== "project" && scope !== "everywhere") throw new Error("Invalid device default scope.");
      if (place !== null && (typeof place !== "string" || !place.trim())) throw new Error("Invalid device default.");
      return panel(kind, { scope, place });
    },
  };
}
