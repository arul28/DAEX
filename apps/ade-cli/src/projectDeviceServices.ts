import { createAndroidStreamHub } from "../../desktop/src/main/services/android/androidStream";

// Imported once by the first full project. Chat and embedded runtimes
// never own these services. Keep the hub shared across every project.
export { createIosSimulatorService } from "../../desktop/src/main/services/ios/iosSimulatorService";
export { createAppControlService } from "../../desktop/src/main/services/appControl/appControlService";
export { readAppStoreConnectCredentialHere } from "../../desktop/src/main/services/appStoreConnect/ascProcess";
export { APPDROP_VAULT_KIND } from "../../desktop/src/main/services/apple/appDropShareProvider";
export { getSharedExpoMetroTunnelHost } from "./services/sync/expoMetroTunnelHost";
export { createAndroidEmulatorService } from "../../desktop/src/main/services/android/androidEmulatorService";
export { sqlAndroidLaneDeviceRepo } from "../../desktop/src/main/services/android/androidLaneRelease";
export { createDevServerWatcher } from "../../desktop/src/main/services/devServers/devServerWatcher";

export const androidStreamHub = createAndroidStreamHub();
