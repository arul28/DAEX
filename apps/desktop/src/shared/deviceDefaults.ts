import type { DevicePick, DevicePickKind } from "./devicePicks";

/** Independent saved values. The UI adds Inherit, Automatic and Ask me. */
export type DeviceDefaultsPanel = {
  kind: DevicePickKind;
  project: DevicePick | null;
  everywhere: DevicePick | null;
  options: Array<{
    place: string;
    label: string;
    unavailable?: string | null;
    /** Display cost only. Choosing a default never approves a price. */
    price?: string | null;
  }>;
};

export type DeviceDefaultSetArgs = {
  kind: DevicePickKind;
  scope: "project" | "everywhere";
  /** Null inherits. An explicit "automatic" masks a wider default. */
  place: string | null;
};

export type DeviceDefaultsApi = {
  getDeviceDefaults(args: { kind: DevicePickKind }): Promise<DeviceDefaultsPanel>;
  setDeviceDefault(args: DeviceDefaultSetArgs): Promise<DeviceDefaultsPanel>;
};
