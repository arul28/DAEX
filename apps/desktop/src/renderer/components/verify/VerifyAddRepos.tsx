import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleNotch, DownloadSimple, LockSimple, MagnifyingGlass } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { VERIFY_CLOUD_COMPUTERS } from "../../../shared/verify/verifyPolicy";
import type { VerifyAvailableRepo, VerifyHome } from "../../../shared/verify/verifyTypes";
import { requestAddProject } from "../../state/addProjectRequest";
import { useAppStore } from "../../state/appStore";
import { readVerifyHome, useVerifyListFailed } from "../../state/verifyHomeStore";
import { Dialog } from "../ui/dialog";
import { ConnectGithub, VerifyRepoAvatar } from "./verifyParts";
import type { VerifyPlace, VerifyPlaces } from "./verifyPlaces";

const loadSetup = () => import("./VerifyEnableSetup");
const VerifyEnableSetup = lazy(() => loadSetup().then((module) => ({ default: module.VerifyEnableSetup })));

const INITIAL_VISIBLE = 6;
const SEARCH_PAGE_SIZE = 20;

type IndexedRepo = {
  entry: VerifyAvailableRepo;
  lower: string;
  on: VerifyPlace | null;
};

/**
 * Fast, snappy repository picker for turning on DAEX Verify.
 * Shows active DAEX projects (up to 6) immediately instead of dumping hundreds
 * of DOM rows, with memoized search filtering and explicit 1-step setup.
 */
export function VerifyAddRepos({
  home,
  places,
  onAdded,
  setupPresentation = "dialog",
  onStepChange,
  onBusyChange,
}: {
  home: VerifyHome;
  places: VerifyPlaces;
  onAdded?: () => void;
  /** `inline` switches inside the parent Add Repo dialog; `dialog` opens a clean setup sheet. */
  setupPresentation?: "dialog" | "inline";
  /** Notifies a hosting dialog when inline setup opens/closes so its title & focusKey stay in sync. */
  onStepChange?: (repo: string | null) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(INITIAL_VISIBLE);
  const [configuring, setConfiguring] = useState<VerifyAvailableRepo | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const failed = useVerifyListFailed();
  // The PRs tab reads the page without this list.
  const unlisted = home.availableRead === false;
  useEffect(() => {
    if (unlisted && !failed) void readVerifyHome({ available: true });
  }, [failed, unlisted]);

  // Speculative chunk preload so clicking Enable feels instant; real load errors surface via React.lazy ErrorBoundary.
  const ready = !unlisted && home.availableRepos.length > 0;
  useEffect(() => {
    if (ready) void loadSetup().catch(() => undefined);
  }, [ready]);

  const { indexed, localCount } = useMemo(() => {
    let locals = 0;
    const rows: IndexedRepo[] = home.availableRepos
      .map((entry) => {
        const on = places.of(entry.repo)[0] ?? null;
        if (on) locals += 1;
        return { entry, lower: entry.repo.toLowerCase(), on };
      })
      .sort((a, b) =>
        Number(Boolean(b.on)) - Number(Boolean(a.on))
        || Number(Boolean(b.on?.isThis)) - Number(Boolean(a.on?.isThis))
        || Number(Boolean(b.on?.online)) - Number(Boolean(a.on?.online))
        || a.lower.localeCompare(b.lower),
      );
    return { indexed: rows, localCount: locals };
  }, [home.availableRepos, places]);

  const wanted = filter.trim().toLowerCase();
  const matches = useMemo(
    () => (wanted ? indexed.filter((item) => item.lower.includes(wanted)) : indexed),
    [indexed, wanted],
  );

  const openSetup = (entry: VerifyAvailableRepo) => {
    setConfiguring(entry);
    onStepChange?.(entry.repo);
  };
  const closeSetup = () => {
    setConfiguring(null);
    setDialogBusy(false);
    onStepChange?.(null);
    onBusyChange?.(false);
  };

  // Inline setup flow when already hosted inside the "+ Add repo" dialog.
  if (configuring && setupPresentation === "inline") {
    return (
      <Suspense fallback={<div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Loading setup…</div>}>
        <VerifyEnableSetup
          key={configuring.repo}
          entry={configuring}
          places={places}
          onBack={closeSetup}
          onBusyChange={onBusyChange}
          onEnabled={() => {
            closeSetup();
            onAdded?.();
          }}
        />
      </Suspense>
    );
  }

  if (unlisted && !failed) {
    return <div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Looking for your repositories…</div>;
  }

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

  const effectiveLimit = wanted ? Math.max(SEARCH_PAGE_SIZE, limit) : limit;
  const visible = matches.slice(0, effectiveLimit);
  const hiddenCount = matches.length - visible.length;

  return (
    <div className="vf-add">
      {indexed.length > 0 ? (
        <div className="vf-add-search-bar">
          <label className="vf-filter">
            <MagnifyingGlass size={13} aria-hidden />
            <input
              className="kit-input"
              type="search"
              value={filter}
              placeholder="Search repositories…"
              aria-label="Search repositories"
              onChange={(event) => {
                setFilter(event.target.value);
                setLimit(event.target.value.trim() ? SEARCH_PAGE_SIZE : INITIAL_VISIBLE);
              }}
            />
          </label>
          {!wanted && indexed.length > INITIAL_VISIBLE ? (
            <span className="vf-add-count">
              {localCount > 0 ? `${localCount} in ${BRAND.NAME} · ` : ""}{indexed.length.toLocaleString("en-US")} total
            </span>
          ) : wanted ? (
            <span className="vf-add-count">{matches.length.toLocaleString("en-US")} {matches.length === 1 ? "match" : "matches"}</span>
          ) : null}
        </div>
      ) : null}

      {visible.length ? (
        <ul className="vf-add-list">
          {visible.map(({ entry, on }) => (
            <AddRow
              key={entry.repo}
              entry={entry}
              on={on}
              places={places}
              onConfigure={() => openSetup(entry)}
            />
          ))}
        </ul>
      ) : (
        <p className="vf-none">
          {wanted ? `No repository matches “${filter.trim()}”.` : "Every repository you have access to is already added."}
        </p>
      )}

      {hiddenCount > 0 ? (
        <div className="vf-add-more">
          <span>
            Showing {visible.length.toLocaleString("en-US")} of {matches.length.toLocaleString("en-US")} {wanted ? "matching " : ""}repositories.
            {!wanted ? " Search above to jump right to any repo." : ""}
          </span>
          <button
            type="button"
            className="kit-btn"
            data-size="sm"
            onClick={() => setLimit((prev) => Math.max(prev, effectiveLimit) + SEARCH_PAGE_SIZE)}
          >
            Show {Math.min(SEARCH_PAGE_SIZE, hiddenCount)} more
          </button>
        </div>
      ) : null}

      {partial ? <p className="vf-note" role="status">GitHub didn&apos;t list every repository. {again}</p> : null}

      {setupPresentation === "dialog" ? (
        <Dialog
          open={configuring !== null}
          onOpenChange={(open) => { if (!open && !dialogBusy) closeSetup(); }}
          dismissible={!dialogBusy}
          title={`Set up ${BRAND.VERIFY_TAB_LABEL}`}
          panelClassName="vf-portal"
          width={600}
          maxHeight="88vh"
          bodyPadding={false}
        >
          {configuring ? (
            <Suspense fallback={<div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Loading setup…</div>}>
              <VerifyEnableSetup
                key={configuring.repo}
                entry={configuring}
                places={places}
                onCancel={closeSetup}
                onBusyChange={setDialogBusy}
                onEnabled={() => {
                  closeSetup();
                  onAdded?.();
                }}
              />
            </Suspense>
          ) : null}
        </Dialog>
      ) : null}
    </div>
  );
}

function AddRow({
  entry,
  on,
  places,
  onConfigure,
}: {
  entry: VerifyAvailableRepo;
  on: VerifyPlace | null;
  places: VerifyPlaces;
  onConfigure: () => void;
}) {
  const navigate = useNavigate();
  const openNewTab = useAppStore((state) => state.openNewTab);
  const addProject = () => {
    requestAddProject("project-clone", `https://github.com/${entry.repo}`);
    openNewTab();
    navigate("/work");
  };
  return (
    <li className="vf-add-row">
      <VerifyRepoAvatar repo={entry.repo} size={30} />
      <div className="vf-add-text">
        <b>
          <span className="vf-cut" title={entry.repo}>{entry.repo}</span>
          {entry.private ? <LockSimple size={11} aria-label="Private" /> : null}
        </b>
        <span>
          {on
            ? `On ${on.isThis ? "this computer" : on.name}${on.online ? "" : " · offline now"}`
            : places.known ? `Not cloned in ${BRAND.NAME} yet` : "Checking your computers…"}
        </span>
      </div>
      {on || VERIFY_CLOUD_COMPUTERS ? (
        <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={onConfigure}>
          Enable {BRAND.VERIFY_TAB_LABEL}
        </button>
      ) : (
        <button type="button" className="kit-btn" data-size="sm" disabled={!places.known} onClick={addProject}>
          <DownloadSimple size={12} aria-hidden />Add to {BRAND.NAME}
        </button>
      )}
    </li>
  );
}
