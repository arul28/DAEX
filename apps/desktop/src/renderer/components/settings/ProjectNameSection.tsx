import React, { useEffect, useMemo, useState } from "react";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { ModernRow, ModernRows, ModernSection } from "./primitives";
import { announceProjectDisplayNameChanged, useProjectRecords } from "../../lib/useProjectRecords";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { projectRecordScope } from "../../../shared/projectRecord";
import { isAdeAvailable } from "../../lib/adeAvailability";
import { plainErrorText } from "../../lib/plainError";
import { showToast } from "../app/toast/toastStore";
import { BRAND } from "../../../shared/brand";

function folderNameOf(rootPath: string): string {
  return rootPath.split(/[\\/]/u).filter(Boolean).pop() ?? rootPath;
}

/**
 * Settings → Project → Location: the name the project shows. With a
 * repository it is the account's (every computer shows it, and a copy on
 * another computer is named from here: an account call, no pin); without one
 * it is this computer's, for a folder here. The folder keeps its name. With no
 * copy online (a DAEX Cloud pin) there is no folder to read a name from.
 */
export function ProjectNameSection() {
  const { pin, machineName } = useSettingsMachineScope();
  const api = window.ade?.project;
  const available = isAdeAvailable(api?.setDisplayName);
  const root = pin?.rootPath ?? null;
  const remote = pin?.kind === "remote";
  const origin = pin?.gitOriginUrl ?? null;
  const scope = projectRecordScope(origin);
  const scopes = useMemo(() => (scope ? [scope] : []), [scope]);
  // This computer's own name too: it shows while the account has none.
  const roots = useMemo(() => (root && !remote ? [root] : []), [remote, root]);
  const names = useProjectRecords(scopes, null, roots);
  const onAdeCloud = isAdeCloudBinding(pin);
  const folderName = root && !onAdeCloud ? folderNameOf(root) : "";
  const folderNote = `Empty shows the folder's name${folderName ? `, ${folderName}` : ""}.`;
  // A cleared name is final: the folder's shows, not this computer's own.
  const cleared = scope !== null && names.cleared.has(scope);
  const current = (scope ? names.byScope.get(scope) : undefined) ?? (root && !remote && !cleared ? names.byRoot.get(root) : undefined) ?? "";
  const [draft, setDraft] = useState(current);
  const [saving, setSaving] = useState(false);

  useEffect(() => setDraft(current), [current]);

  if (!root || !available || (onAdeCloud && !scope)) return null;
  const blocked = remote && !scope;
  const changed = draft.trim() !== current;

  const save = async () => {
    if (!changed || saving || blocked) return;
    setSaving(true);
    try {
      const result = await window.ade.project.setDisplayName({ name: draft, rootPath: remote ? null : root, gitOriginUrl: origin });
      announceProjectDisplayNameChanged();
      setDraft(result.name ?? "");
      if (result.accountProblem) {
        showToast({ tone: "warning", title: "Saved on this computer only", message: result.accountProblem });
      }
    } catch (cause) {
      showToast({ tone: "error", title: "Couldn't rename the project", message: plainErrorText(cause, `${BRAND.NAME} couldn't rename the project.`) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModernSection group="Project" anchor="project-name" title="Project name">
      <ModernRows>
        <ModernRow
          title="Display name"
          hint={blocked
            ? `This project has no repository, so its name is kept on ${machineName}. Rename it there.`
            : scope
              ? `Every computer on your account shows it. ${folderNote}`
              : `Shown on this computer. ${folderNote}`}
          control={(
            <div className="ade-loc-name-control">
              <input
                type="text"
                className="ade-modern-field ade-loc-name-input"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={folderName || folderNameOf(origin?.replace(/\.git$/u, "") ?? "")}
                aria-label="Display name"
                disabled={blocked || saving}
                spellCheck={false}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void save();
                }}
              />
              <button type="button" className="ade-modern-btn" disabled={!changed || saving || blocked} onClick={() => void save()}>
                {saving ? "Saving…" : "Save"}
              </button>
            </div>
          )}
        />
      </ModernRows>
    </ModernSection>
  );
}
