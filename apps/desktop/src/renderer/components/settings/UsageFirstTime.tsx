import { useNavigate } from "react-router-dom";
import { cloudCatalogOf, cloudSmallHoursSentence, type CloudAccountState } from "../../../shared/adeCloud";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { useAppStore } from "../../state/appStore";
import { headerCloudCredits } from "../usage/HeaderCloudMeter";
import { SettingsLead } from "./primitives/SettingsLead";

/**
 * Settings › Usage before anyone has used anything: what the account has to
 * use, and the way to the first task. People open this page to learn what they
 * get, and an empty chart says nothing about that.
 */
export function UsageFirstTime({ account }: { account: CloudAccountState | null }) {
  const navigate = useNavigate();
  const setStandaloneSettingsOpen = useAppStore((state) => state.setStandaloneSettingsOpen);
  const credits = account ? headerCloudCredits(account) : null;
  const words = account ? cloudUnitWords(account) : null;
  const hasCredits = account != null && words != null && credits != null && credits.leftMilli > 0;
  const goHome = () => {
    setStandaloneSettingsOpen(false);
    navigate("/work");
  };
  return (
    <SettingsLead
      fact={hasCredits ? `You have ${words.num(credits.leftMilli)} ${words.noun} to use` : "Nothing used yet"}
      sub={hasCredits
        ? `${cloudSmallHoursSentence(cloudCatalogOf(account), words)} Credits are for bigger computers. Your usage shows here after your first task.`
        : "Your usage shows here after your first task."}
      action={<button type="button" className="ade-modern-btn" data-tone="primary" onClick={goHome}>Start your first task</button>}
    />
  );
}
