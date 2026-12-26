import React from "react";
import { ArrowLeft } from "@phosphor-icons/react";
import {
  laneShareRightsForHost,
  laneShareRiskLevel,
  type LaneShareCliTyping,
  type LaneShareRights,
} from "../../../shared/laneShareRights";
import type { LaneShareGivenEntry } from "../../../shared/types/laneShare";
import type { OpenProjectBinding } from "../../../shared/types";
import { requirePin } from "../../state/repositoryScope";
import { SettingsToggle } from "../settings/primitives/SettingsControls";
import { ModernRow } from "../settings/primitives/SettingsModern";
import { LaneShareRightsPanel, LaneShareRiskSummary } from "./LaneShareRightsPanel";
import { confirmHighRiskShare, useLaneShareDefaults } from "./laneShareDefaults";
import { useLaneShareDefaultModels } from "./laneShareDefaultModels";
import { laneShareProblem, laneShareRightsPreset, sameLaneShareRights, withLaneSharePreset } from "./laneShareModel";
import { LaneShareAvatar, requireVisibleRecipient, laneSharePerson, laneSharePresenceText, laneSharePresetOf, laneShareRoleOf } from "./laneShareIdentity";
import { LaneSharePrimaryWarning, laneShareStartsAgentWork } from "./laneShareUi";
import { LaneShareReveal, LaneShareRoleSeg } from "./laneShareRoleSeg";

/**
 * One person's exact rights, over the Share panel (it slides in from the
 * right and Back returns to the list). The roles are a start; every switch
 * below them is the person's own. The risk line follows each change.
 */
export function LaneShareCustomPane({
  entry,
  laneId,
  pin,
  cliTyping,
  isPrimary = false,
  now,
  onBack,
  onSaved,
}: {
  entry: LaneShareGivenEntry;
  laneId: string;
  pin: OpenProjectBinding | null;
  cliTyping: LaneShareCliTyping | null;
  /** The lane is the main checkout: rights that start agent work get the amber note. */
  isPrimary?: boolean;
  now: number;
  onBack: () => void;
  onSaved: () => void;
}) {
  const { defaults } = useLaneShareDefaults();
  const defaultModels = useLaneShareDefaultModels(pin);
  const forHost = (rights: LaneShareRights) => laneShareRightsForHost(rights, cliTyping);
  const saved = forHost(entry.rights ?? defaults.rights);
  const [rights, setRights] = React.useState<LaneShareRights>(saved);
  const [endsAt, setEndsAt] = React.useState<number | null>(entry.endsAt);
  const [endsOnMerge, setEndsOnMerge] = React.useState<boolean>(entry.endsWhenPrMerges === true);
  const [pr, setPr] = React.useState<{ number: number | null } | null | "loading">("loading");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const person = laneSharePerson(entry);
  const role = laneShareRoleOf(laneShareRightsPreset(rights));
  const dirty = !sameLaneShareRights(rights, saved) || endsAt !== entry.endsAt || endsOnMerge !== (entry.endsWhenPrMerges === true) || entry.needsRights;
  const pinKey = pin?.key ?? null;

  React.useEffect(() => {
    if (!pin) { setPr(null); return; }
    let live = true;
    void window.ade.prs.getForLane(laneId, pin).then(
      (summary) => { if (live) setPr(summary && summary.state === "open" ? { number: summary.githubPrNumber ?? null } : null); },
      () => { if (live) setPr(null); },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [laneId, pinKey]);

  const save = async () => {
    if (!requireVisibleRecipient(person.name)) return;
    const next = forHost({ ...rights, limits: { ...rights.limits, endsAt } });
    const level = laneShareRiskLevel(next).level;
    const wasHigh = entry.rights ? laneShareRiskLevel(entry.rights).level === "high" : false;
    if (level === "high" && !wasHigh && !(await confirmHighRiskShare(person.name, next))) return;
    setBusy(true);
    setError(null);
    try {
      await window.ade.laneShare.updateRights({
        grantId: entry.grantId,
        rights: next,
        ...(endsAt !== entry.endsAt ? { endsAt } : {}),
        ...(endsOnMerge !== (entry.endsWhenPrMerges === true) ? { endsWhenPrMerges: endsOnMerge } : {}),
        ...(level === "high" ? { confirmHighRisk: true } : {}),
      }, requirePin(pin, "No computer with this lane is online."));
      onSaved();
    } catch (failure) {
      setError(laneShareProblem(failure, { pin }).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ade-ls-panel ade-ls-custom" data-testid="lane-share-custom-pane">
      <header className="ade-ls-custom-head">
        <button type="button" className="ade-ls-icon-btn" aria-label="Back to people" title="Back" onClick={onBack}>
          <ArrowLeft size={14} />
        </button>
        <LaneShareAvatar person={person} here={entry.connectedDevices > 0} size={26} />
        <div className="ade-ls-custom-who">
          <h2 className="ade-ls-custom-name" title={person.handle ? `${person.name} (${person.handle})` : person.name}>{person.name}</h2>
          <p className="ade-ls-custom-sub">{laneSharePresenceText(entry, now)}</p>
        </div>
      </header>

      <LaneShareRoleSeg
        value={role}
        showCustom
        disabled={busy}
        ariaLabel={`Start from a role for ${person.name}`}
        onPick={(next) => setRights(forHost(withLaneSharePreset(rights, laneSharePresetOf(next), defaultModels)))}
      />
      <LaneShareRiskSummary rights={rights} />
      {isPrimary ? (
        <LaneShareReveal open={laneShareStartsAgentWork(rights)} className="ade-ls-reveal-wide">
          <LaneSharePrimaryWarning />
        </LaneShareReveal>
      ) : null}

      <div className="ade-ls-custom-scroll">
        <LaneShareRightsPanel
          rights={rights}
          endsAt={endsAt}
          now={now}
          disabled={busy}
          cliTyping={cliTyping}
          runtimePin={pin}
          detailsOpen
          onChange={(next) => setRights(forHost(next))}
          onEndsAtChange={setEndsAt}
          afterEnd={(
            <ModernRow
              title="End when PR merges"
              hint={pr === "loading" ? "Checking for open PR…"
                : pr ? `Revokes access once #${pr.number ?? "?"} merges.`
                : endsOnMerge ? "PR is closed. Access will end shortly."
                : "No open PR for this lane."}
              control={(
                <SettingsToggle
                  label="End when PR merges"
                  checked={endsOnMerge}
                  disabled={busy || (!pr && !endsOnMerge) || pr === "loading"}
                  onChange={setEndsOnMerge}
                />
              )}
            />
          )}
        />
      </div>

      {error ? <div className="ade-ls-line" data-tone="crit" role="alert">{error}</div> : null}
      <footer className="ade-ls-custom-foot">
        <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={onBack} disabled={busy}>Cancel</button>
        <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => { void save(); }} disabled={!dirty || busy} data-testid="lane-share-custom-save">
          {busy ? "Saving…" : "Save"}
        </button>
      </footer>
    </div>
  );
}
