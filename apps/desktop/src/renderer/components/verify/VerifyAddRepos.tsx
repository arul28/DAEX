import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleNotch, DownloadSimple, LockSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { VerifyAvailableRepo, VerifyHome } from "../../../shared/verify/verifyTypes";
import { requestAddProject } from "../../state/addProjectRequest";
import { useAppStore } from "../../state/appStore";
import { readVerifyHome, useVerifyListFailed } from "../../state/verifyHomeStore";
import { enableVerify } from "./verifyActions";
import { ConnectGithub, VerifyRepoAvatar } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";

const SEARCH_FROM = 6;

/** The repositories that can be turned on, each with one click. Those that a computer has come first. */
export function VerifyAddRepos({ home, places, onAdded }: { home: VerifyHome; places: VerifyPlaces; onAdded?: () => void }) {
  const [filter, setFilter] = useState("");
  const failed = useVerifyListFailed();
  // The PRs tab reads the page without this list.
  const unlisted = home.availableRead === false;
  useEffect(() => {
    if (unlisted && !failed) void readVerifyHome({ available: true });
  }, [failed, unlisted]);
  if (unlisted && !failed) return <div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Looking for your repositories…</div>;
  // GitHub can name some repositories and then stop answering. Those can still be turned on.
  const partial = !unlisted && home.github === "unavailable" && home.availableRepos.length > 0;
  const again = <button type="button" className={partial ? "vf-link" : "kit-btn"} onClick={() => void readVerifyHome({ available: true })}>Try again</button>;
  if (unlisted || (home.github !== "ok" && !partial)) {
    return (
      <div className="vf-add-none">
        <p>{unlisted ? "Your repositories didn't load." : home.github === "not_connected" ? "Connect GitHub to see your repositories." : "GitHub didn't answer."}</p>
        {!unlisted && home.github === "not_connected" ? <ConnectGithub /> : again}
      </div>
    );
  }
  const wanted = filter.trim().toLowerCase();
  const ranked = home.availableRepos
    .filter((entry) => entry.repo.toLowerCase().includes(wanted))
    .map((entry) => ({ entry, on: places.of(entry.repo)[0] ?? null }))
    .sort((a, b) => Number(Boolean(b.on)) - Number(Boolean(a.on)) || Number(b.on?.online ?? 0) - Number(a.on?.online ?? 0));
  return (
    <div className="vf-add">
      {home.availableRepos.length >= SEARCH_FROM ? (
        <label className="vf-filter"><MagnifyingGlass size={13} aria-hidden /><input className="kit-input" type="search" value={filter} placeholder="Find a repository" aria-label="Find a repository" onChange={(event) => setFilter(event.target.value)} /></label>
      ) : null}
      {ranked.length
        ? <ul className="vf-add-list">{ranked.map(({ entry, on }) => <AddRow key={entry.repo} entry={entry} on={on} places={places} onAdded={onAdded} />)}</ul>
        : <p className="vf-none">{wanted ? `No repository matches “${filter.trim()}”.` : "Every repository you can change is here already."}</p>}
      {partial ? <p className="vf-note" role="status">GitHub didn't list every repository. {again}</p> : null}
    </div>
  );
}

function AddRow({ entry, on, places, onAdded }: { entry: VerifyAvailableRepo; on: ReturnType<VerifyPlaces["of"]>[number] | null; places: VerifyPlaces; onAdded?: () => void }) {
  const navigate = useNavigate();
  const openNewTab = useAppStore((state) => state.openNewTab);
  const [busy, setBusy] = useState(false);
  const enable = async () => {
    if (!on || busy) return;
    setBusy(true);
    const done = await enableVerify(entry.repo, on.machineKey, on.pin);
    setBusy(false);
    // Ready already: Home shows its card, with a first review one click away.
    if (done) onAdded?.();
  };
  const addProject = () => {
    requestAddProject("project-clone", `https://github.com/${entry.repo}`);
    openNewTab();
    navigate("/work");
  };
  return (
    <li className="vf-add-row">
      <VerifyRepoAvatar repo={entry.repo} size={30} />
      <div className="vf-add-text">
        <b><span className="vf-cut" title={entry.repo}>{entry.repo}</span>{entry.private ? <LockSimple size={11} aria-label="Private" /> : null}</b>
        <span>{on ? `On ${on.isThis ? "this computer" : on.name}${on.online ? "" : ", offline now"}` : places.known ? `Not in ${BRAND.NAME} yet` : "Looking for it…"}</span>
      </div>
      {on
        ? <button type="button" className="kit-btn kit-btn-primary" disabled={busy} onClick={() => void enable()}>{busy ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : null}Enable {BRAND.VERIFY_TAB_LABEL}</button>
        : <button type="button" className="kit-btn" disabled={!places.known} onClick={addProject}><DownloadSimple size={12} aria-hidden />Add to a computer</button>}
    </li>
  );
}
