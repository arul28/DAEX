import React from "react";

import { ChatSceneBackdrop } from "../personalChats/ChatSceneBackdrop";
import { ArtistOpener } from "./musicArtistLink";
import { musicActions } from "./musicStore";
import "./music.css";

/** The Music tab's page, whatever it shows. */
export function MusicFrame({ children, pageRef, openArtist = null }: {
  children: React.ReactNode;
  pageRef?: React.Ref<HTMLDivElement>;
  openArtist?: React.ContextType<typeof ArtistOpener>;
}) {
  return (
    <div ref={pageRef} className="ade-chat-scene ade-music relative flex h-full min-h-0 flex-col text-fg" data-testid="music-page">
      <ChatSceneBackdrop />
      <ArtistOpener.Provider value={openArtist}>
        <div className="ade-music-frame" data-onboarding-anchor="music-page">{children}</div>
      </ArtistOpener.Provider>
    </div>
  );
}

/** One message in the middle of the page: what is missing, and the way on. */
export function MusicGate({ icon, look, title, children, testId }: {
  icon: React.ReactNode;
  /** `muted`: something is wrong, rather than to be set up. `app`: the icon is an app's own tile. */
  look?: "muted" | "app";
  title: string;
  children: React.ReactNode;
  testId: string;
}) {
  return (
    <section className="ade-music-gate ade-chat-scene-plane" data-testid={testId} data-onboarding-anchor="music-setup">
      {look === "app" ? icon : <span className={`ade-music-gate-glyph${look ? ` is-${look}` : ""}`}>{icon}</span>}
      <h1>{title}</h1>
      {children}
    </section>
  );
}

const controlAt = (target: EventTarget | null) => (target instanceof Element ? target.closest("button, a, summary, [role='button']") : null);

/** Space plays and pauses while the tab is in front and no field has focus. */
export function useSpaceToggles(hasSong: boolean): void {
  React.useEffect(() => {
    if (!hasSong) return undefined;
    // A control the keyboard went to keeps its own Space; one that was only clicked does not.
    // `:focus-visible` cannot tell: Chromium turns it on for a clicked button at the next key.
    let clicked: Element | null = null;
    const onPointer = (event: PointerEvent) => {
      clicked = controlAt(event.target);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== "Space") {
        if (event.key === "Tab") clicked = null;
        return;
      }
      if (event.defaultPrevented || event.repeat) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable='true']")) return;
      const control = controlAt(event.target);
      if (control && control !== clicked) return;
      event.preventDefault();
      void musicActions.toggle();
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [hasSong]);
}
