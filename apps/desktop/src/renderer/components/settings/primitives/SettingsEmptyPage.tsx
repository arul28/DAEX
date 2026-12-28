import type { ReactNode } from "react";
import { SkyWindow } from "../art/SettingsSky";
import "./settingsEmptyPage.css";

export type SettingsEmptyPoint = { icon: ReactNode; title: string; text: string };

/**
 * A settings page before it has anything of its own: a picture of what the
 * page holds, what it is for, how it fills, the one thing to do next, and what
 * will be here. Never a bare headline: people open these pages to learn.
 */
export function SettingsEmptyPage({ art, sky, title, text, actions, points }: {
  art: ReactNode;
  /** The part of the sky behind the picture. */
  sky?: string;
  title: ReactNode;
  text: ReactNode;
  actions: ReactNode;
  points: readonly SettingsEmptyPoint[];
}) {
  return (
    <section className="ade-empty-page">
      <SkyWindow at={sky} className="ade-empty-page-sky">{art}</SkyWindow>
      <div className="ade-empty-page-body">
        <h2>{title}</h2>
        <p>{text}</p>
        <div className="ade-empty-page-actions">{actions}</div>
      </div>
      <ul className="ade-empty-page-points">
        {points.map((point) => (
          <li key={point.title}>
            <span className="ade-empty-page-icon" aria-hidden>{point.icon}</span>
            <b>{point.title}</b>
            <span>{point.text}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
