import { useCallback, type MutableRefObject } from "react";
import type { IosSimulatorDeviceSettings, OpenProjectBinding } from "../../../../shared/types";
import { useDeviceDrawerActions, type DeviceDrawerActions } from "../../device/deviceDrawerState";
import { useDeviceInputActions } from "../../device/deviceInputSignal";

/**
 * The Apple drawer's one serialized `act()` and settings snapshot: the shared
 * device drawer state, reading `iosSimulator.getDeviceSettings`. Every command
 * it runs is input on the device (`onDeviceInput`, `useDeviceInputActions`).
 */

export type AppleDrawerScope = {
  laneId: string;
  deviceUdid: string;
  chatSessionId: null;
};

export type AppleDrawerActions = DeviceDrawerActions<IosSimulatorDeviceSettings>;

export function useAppleDrawerActions({
  scope,
  pinRef,
  visible,
  onDeviceInput,
}: {
  scope: AppleDrawerScope;
  pinRef: MutableRefObject<OpenProjectBinding>;
  visible: boolean;
  onDeviceInput?: (() => void) | undefined;
}): AppleDrawerActions {
  const { laneId, deviceUdid } = scope;
  const read = useCallback(
    () => window.ade.iosSimulator.getDeviceSettings({ laneId, deviceUdid, chatSessionId: null }, pinRef.current),
    [deviceUdid, laneId, pinRef],
  );
  return useDeviceInputActions(useDeviceDrawerActions({ read, visible }), onDeviceInput);
}
