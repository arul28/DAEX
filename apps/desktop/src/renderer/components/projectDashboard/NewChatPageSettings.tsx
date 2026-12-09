import { useEffect } from "react";
import { Check, Rows, SquaresFour, SquareSplitVertical, SlidersHorizontal, type Icon } from "@phosphor-icons/react";
import { useProjectDashboardStore } from "./projectDashboardLayout";
import { openNewChatPageEditor } from "./openPageEditor";
import { useActiveDashboardScope } from "./useActiveDashboardScope";
import "./newChatPageSettings.css";

type Layout = "focus" | "top" | "bottom";

const LAYOUTS: ReadonlyArray<{ id: Layout; label: string; icon: Icon }> = [
  { id: "focus", label: "Focus", icon: Rows },
  { id: "top", label: "Prompt on top", icon: SquareSplitVertical },
  { id: "bottom", label: "Prompt at the bottom", icon: SquaresFour },
];

/** A small window drawn in theme colors: the sidebar, then the new-chat page in this layout. */
function LayoutArt({ layout }: { layout: Layout }) {
  const prompt = <span className="ncp-art-prompt" />;
  const cards = (
    <span className="ncp-art-cards">
      <span className="ncp-art-card" data-tall="" />
      <span className="ncp-art-card" />
      <span className="ncp-art-card" />
    </span>
  );
  return (
    <div className="ncp-art" aria-hidden>
      <span className="ncp-art-side">
        <span />
        <span />
        <span />
      </span>
      <span className="ncp-art-page" data-layout={layout}>
        {layout === "focus" ? (
          <>
            <span className="ncp-art-switch" />
            {prompt}
          </>
        ) : layout === "top" ? (
          <>
            {prompt}
            {cards}
          </>
        ) : (
          <>
            {cards}
            {prompt}
          </>
        )}
      </span>
    </div>
  );
}

/**
 * Settings › Appearance › New chat page. The layout of the current project's
 * new-chat page, as pictures, and the way into edit mode for its widgets.
 * Each project (on each machine) saves its own layout, so the section names
 * the project it changes.
 */
export function NewChatPageSettings() {
  const { hasProject, machineId, projectKey, projectName } = useActiveDashboardScope();
  const activateScope = useProjectDashboardStore((s) => s.activateScope);
  const config = useProjectDashboardStore((s) => s.config);
  const setStyle = useProjectDashboardStore((s) => s.setStyle);
  const setPromptPlacement = useProjectDashboardStore((s) => s.setPromptPlacement);

  useEffect(() => {
    if (hasProject) activateScope(machineId, projectKey, projectName);
  }, [hasProject, activateScope, machineId, projectKey, projectName]);

  const current: Layout = config.style === "focus" ? "focus" : config.promptPlacement;
  const choose = (layout: Layout) => {
    if (layout === "focus") {
      setStyle("focus");
      return;
    }
    setStyle("widgets");
    setPromptPlacement(layout);
  };

  if (!hasProject) {
    return <p className="ncp-empty">Open a project to change its new chat page.</p>;
  }

  return (
    <div className="ncp">
      <div className="ade-ap-grid3" role="radiogroup" aria-label={`Layout of the new chat page for ${projectName}`}>
        {LAYOUTS.map(({ id, label, icon: LayoutIcon }) => {
          const active = current === id;
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={active}
              className="ade-ap-choice"
              data-active={active}
              onClick={() => choose(id)}
            >
              <LayoutArt layout={id} />
              <div className="ade-ap-choice-foot">
                <LayoutIcon size={13} />
                <span>{label}</span>
                {active ? <Check size={12} weight="bold" className="ade-ap-check" /> : null}
              </div>
            </button>
          );
        })}
      </div>
      <div className="ncp-foot">
        <span className="ncp-scope">
          Changes the page for <strong>{projectName}</strong>
        </span>
        <button type="button" className="kit-btn" data-size="sm" onClick={() => openNewChatPageEditor()}>
          <SlidersHorizontal size={13} aria-hidden />
          Customize widgets
        </button>
      </div>
    </div>
  );
}
