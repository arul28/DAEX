import React from "react";
import { Check, Warning, X } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { DialogTitle } from "../ui/dialog";
import { T3Mark } from "./T3Mark";
import "./t3ImportHeader.css";

export type T3ImportHeaderState = "loading" | "review" | "importing" | "success" | "warning";

export type T3ImportHeaderProps = {
  title: string;
  subtitle: string;
  state: T3ImportHeaderState;
  onClose?: () => void;
};

const STATE_LABEL: Record<T3ImportHeaderState, string> = {
  loading: "Reading T3 Code",
  review: "Ready to review",
  importing: "Importing",
  success: "Imported",
  warning: "Needs attention",
};

export function T3ImportHeader({ title, subtitle, state, onClose }: T3ImportHeaderProps) {
  return <header className="t3-hero" data-state={state} aria-busy={state === "loading" || state === "importing"}>
    <div className="t3-hero-sky" aria-hidden="true" />
    <div className="t3-hero-copy">
      <p className="t3-hero-status"><span className="t3-hero-dot" aria-hidden="true" />{STATE_LABEL[state]}</p>
      <DialogTitle className="t3-hero-title">{title}</DialogTitle>
      <p className="t3-hero-subtitle">{subtitle}</p>
    </div>
    <div className="t3-hero-route" role="img" aria-label={`T3 Code to ${BRAND.NAME}`}>
      <span className="t3-hero-node"><T3Mark size={40} /></span>
      <span className="t3-hero-path" aria-hidden="true"><i /></span>
      <span className="t3-hero-node">
        <span className="t3-hero-daex">
          <img alt="" draggable={false} src={`${import.meta.env.BASE_URL}logo.png`} />
        </span>
        {state === "success" && <span className="t3-hero-badge" aria-hidden="true"><Check weight="bold" /></span>}
        {state === "warning" && <span className="t3-hero-badge" aria-hidden="true"><Warning weight="fill" /></span>}
      </span>
    </div>
    {onClose && <button type="button" className="t3-hero-close" aria-label="Close" onClick={onClose}><X weight="bold" aria-hidden /></button>}
  </header>;
}
