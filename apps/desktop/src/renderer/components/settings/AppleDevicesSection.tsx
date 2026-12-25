import { AppleMachineSection } from "./devices/AppleMachineSection";
import "./AppleDevicesSection.css";

/** Settings › Simulators › Xcode and iPhone simulators, for the computer in the title. */
export function AppleDevicesSection() {
  return (
    <div className="ade-as">
      <AppleMachineSection />
    </div>
  );
}
