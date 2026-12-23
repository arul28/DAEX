import React, { useEffect, useState } from "react";
import { X } from "@phosphor-icons/react";
import { publicAssetUrl } from "../../lib/publicAssetUrl";
import { botMotionReduced } from "./avatar/botSprites";
import "./textingScene.css";

/** The DAEX sky behind the texting note and card. Its parent sets `position` and `isolation`. `small`: a picture sized for the panel. */
export function TextingSky({ small = false }: { small?: boolean }) {
  return <span className="ade-txt-sky" aria-hidden><img src={publicAssetUrl(`scenes/${small ? "thumbs" : "1920"}/twilight-sky.webp`)} alt="" draggable={false} decoding="async" /></span>;
}

/** The round close button in the scene's corner. */
export function SceneClose({ label, title = label, disabled = false, onClick, testId }: { label: string; title?: string; disabled?: boolean; onClick: () => void; testId: string }) {
  return <button type="button" className="ade-txt-close" aria-label={label} title={title} disabled={disabled} onClick={onClick} data-testid={testId}><X size={12} weight="bold" /></button>;
}

export function BubbleTail() {
  return (
    <svg className="ade-txt-tail" viewBox="0 0 20 20" aria-hidden>
      <path d="M6 0V8C6 13.5 4.6 17 0.6 18.9C0.1 19.1 0.2 19.6 0.8 19.7C5 20.2 8.7 19.3 11.6 17.4C14.2 19.1 17.1 20 20 20V0Z" fill="currentColor" />
    </svg>
  );
}

const TYPING_MS = 750;

/** Something the scout says: it types first, then says it. New words are typed again. */
export function ScoutBubble({ words, problem }: { /** Null: still typing. */ words: string | null; problem: boolean }) {
  const [said, setSaid] = useState<string | null>(() => (botMotionReduced() ? words : null));
  useEffect(() => {
    if (words === null || botMotionReduced()) { setSaid(words); return undefined; }
    setSaid((now) => (now === words ? now : null));
    const timer = window.setTimeout(() => setSaid(words), TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [words]);
  return (
    <div className="ade-txt-bubble" key={said ?? "typing"} data-from="scout" role={problem ? "alert" : "status"} aria-label={words ?? "Loading"}>
      {said === null ? <span className="ade-txt-dots" aria-hidden><i /><i /><i /></span> : <span>{said}</span>}
      <BubbleTail />
    </div>
  );
}

/** Fixed pieces, so it is the same burst every time: x and y travel, turn, colour, delay. */
const BURST = Array.from({ length: 48 }, (_, index) => {
  const angle = (index / 48) * Math.PI * 2 + (index % 3) * 0.21;
  const reach = 110 + ((index * 53) % 190);
  return {
    "--x": `${Math.round(Math.cos(angle) * reach * 1.7)}px`,
    "--y": `${Math.round(Math.sin(angle) * reach * 0.8 - 60)}px`,
    "--turn": `${(index * 97) % 540}deg`,
    background: ["#0a84ff", "#ffffff", "#ff9f45", "#ff6fae", "#a78bfa", "#5ee7a8"][index % 6],
    animationDelay: `${(index % 5) * 28}ms`,
  } as React.CSSProperties;
});

/** One burst of confetti, the moment texting turns on. */
export function TextingBurst() {
  return <span className="ade-txt-burst" aria-hidden>{BURST.map((style, index) => <i key={index} style={style} />)}</span>;
}
