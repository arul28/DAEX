import { AppleMachineSection } from "./devices/AppleMachineSection";

/** Settings › Simulators › Xcode and iPhone simulators, for the computer in the title. */
export function AppleDevicesSection() {
  return (
    <div className="ade-settings-stack">
      <AppleMachineSection />
    </div>
  );
}
