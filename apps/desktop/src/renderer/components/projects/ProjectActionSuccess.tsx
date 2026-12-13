import "./projectFlow.css";
import { ArrowRight, CheckCircle, Warning } from "@phosphor-icons/react";
import {
  COLORS,
  MONO_FONT,
  SANS_FONT,
} from "../lanes/laneDesignTokens";

export type ProjectActionSuccessProps = {
  verb: "Created" | "Cloned";
  displayName: string;
  rootPath: string;
  error?: string;
  onStay: () => void;
  onOpen: () => void;
};

export function ProjectActionSuccess({
  verb,
  displayName,
  rootPath,
  error,
  onStay,
  onOpen,
}: ProjectActionSuccessProps) {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        gap: 16,
        padding: "12px 4px",
        textAlign: "center",
      }}
    >
      <div className="ade-project-success" aria-hidden="true">
        <CheckCircle size={40} weight="fill" />
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "center" }}>
        <div
          style={{
            fontFamily: SANS_FONT,
            overflowWrap: "anywhere",
            fontSize: 18,
            fontWeight: 600,
            letterSpacing: "-0.025em",
            color: COLORS.textPrimary,
          }}
        >
          {verb} {displayName}
        </div>
        <div
          style={{
            fontFamily: MONO_FONT,
            fontSize: 12,
            color: COLORS.textMuted,
            wordBreak: "break-all",
            maxWidth: 480,
          }}
        >
          {rootPath}
        </div>
        {error ? (
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontFamily: SANS_FONT,
              fontSize: 12,
              color: COLORS.danger,
              maxWidth: 480,
            }}
          >
            <Warning size={12} weight="fill" />
            {error}
          </div>
        ) : null}
      </div>

      <div className="ade-project-actions">
        <button type="button" className="kit-btn" onClick={onStay}>
          Stay here
        </button>
        <button
          type="button"
          className="kit-btn ade-project-primary"
          onClick={onOpen}
          autoFocus
        >
          Open project
          <ArrowRight size={14} weight="bold" aria-hidden />
        </button>
      </div>
    </div>
  );
}
