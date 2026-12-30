/** One provider in OpenCode's "Other providers": its mark, its name, one quiet line, and its state on the right. */
import { CaretRight } from "@phosphor-icons/react";
import { ProviderLogo } from "../../../shared/ProviderLogos";
import "./openCodeAccounts.css";

export function OpenCodeTile({ id, name, line, state = null, label, onOpen }: {
  id: string;
  name: string;
  line: string;
  /** Shown only when there is something to say ("Connected"). */
  state?: string | null;
  /** What a click does, for a screen reader. */
  label: string;
  onOpen: () => void;
}) {
  return (
    <button type="button" className="ade-oc-tile" aria-label={[label, state, line].filter(Boolean).join(", ")} onClick={onOpen}>
      <span className="ade-oc-tile-mark" aria-hidden><ProviderLogo family={id} size={16} /></span>
      <span className="ade-oc-tile-text">
        <span>{name}</span>
        <small>{line}</small>
      </span>
      {/* One thing at the right edge, so every tile ends on the same line. */}
      {state ? <span className="ade-oc-tile-state">{state}</span> : <CaretRight className="ade-oc-tile-caret" size={12} aria-hidden />}
    </button>
  );
}
