import { useCallback, type MutableRefObject } from "react";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { AndroidDeviceSettings } from "../../../../shared/types/androidEmulator";
import { useDeviceDrawerActions, useDeviceDrawerGroup, type DeviceDrawerActions } from "../../device/deviceDrawerState";
import { useDeviceInputActions } from "../../device/deviceInputSignal";

/*
 * The Android Tools drawer's state: the shared device drawer state (the open
 * group, the settings snapshot, the one serialized `act()`), reading
 * `androidEmulator.getDeviceSettings`.
 */

/** The groups, in the order the drawer stacks them (plan §5). */
export const ANDROID_DRAWER_GROUPS = ["device", "app", "capture", "emulator", "logs", "previews"] as const;
export type AndroidDrawerGroupId = (typeof ANDROID_DRAWER_GROUPS)[number];

/** Which group is open: per chat, or for the session on a chatless surface. */
export function useAndroidDrawerGroup(chatSessionId: string | null): {
  open: AndroidDrawerGroupId | null;
  toggle: (id: AndroidDrawerGroupId) => void;
} {
  return useDeviceDrawerGroup({ chatSessionId, groups: ANDROID_DRAWER_GROUPS, defaultGroup: "device", storageKey: "androidToolsGroup" });
}

/** `actWithSettings` takes `setDeviceSetting`, which answers with a fresh read. */
export type AndroidDrawerActions = DeviceDrawerActions<AndroidDeviceSettings>;

/** Every command it runs is input on the device (`onDeviceInput`, `useDeviceInputActions`). */
export function useAndroidDrawerActions({
  laneId,
  pinRef,
  visible,
  onDeviceInput,
}: {
  laneId: string;
  pinRef: MutableRefObject<OpenProjectBinding | null>;
  visible: boolean;
  onDeviceInput?: (() => void) | undefined;
}): AndroidDrawerActions {
  const read = useCallback(
    () => window.ade.androidEmulator.getDeviceSettings({ laneId }, pinRef.current),
    [laneId, pinRef],
  );
  return useDeviceInputActions(useDeviceDrawerActions({ read, visible }), onDeviceInput);
}

/** What every section gets from the drawer. */
export type AndroidDrawerContext = {
  laneId: string;
  pinRef: MutableRefObject<OpenProjectBinding | null>;
  visible: boolean;
  actions: AndroidDrawerActions;
  /** The machine that runs the emulator, when it is not this one. Files there cannot be revealed here. */
  remoteMachineName: string | null;
  /** The packages ADE installed for the lane, oldest first: the Logs group's "lane's app". */
  lanePackages: readonly string[];
  /** Writes text into the chat's draft; absent where there is no chat. */
  onInsertDraft?: ((text: string) => void) | undefined;
  /** Input on the device outside `actions.act` (a test run); absent where nothing holds. */
  onDeviceInput?: (() => void) | undefined;
};
