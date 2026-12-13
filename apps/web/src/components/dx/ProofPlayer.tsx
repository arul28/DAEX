import { useEffect, useRef, useState } from "react";
import { Pause, Play, Download } from "lucide-react";
import { useReducedMotion } from "../../lib/scrollFrame";
import { useInView } from "./useInView";

const CHAPTERS = [
  { at: 0, label: "Open the app", short: "Open app", note: "The agent opens Crumb on a Cloud iPhone." },
  { at: 4.0, label: "Test the hinge", short: "Test folds", note: "The iPhone Duo moves from 90° tabletop to 65° book mode." },
  { at: 8.0, label: "Catch the typo", short: "Find typo", note: "The agent flags “1 steps” and attaches the recording to the lane." },
] as const;

export function ProofPlayer({ compact = false }: { compact?: boolean }) {
  const { ref: wrapRef, inView } = useInView<HTMLDivElement>({ live: true });
  const videoRef = useRef<HTMLVideoElement>(null);
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  const still = useReducedMotion();
  const active = CHAPTERS.reduce((idx, ch, i) => (time >= ch.at ? i : idx), 0);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (!inView || still) {
      v.pause();
      return;
    }
    void v.play().catch(() => {});
  }, [inView, still]);

  function jump(t: number) {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = t;
    setTime(t);
    if (v.paused && !still) {
      void v.play().catch(() => {});
    }
  }

  function togglePlay() {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) void v.play().catch(() => setPlaying(false));
    else v.pause();
  }

  return (
    <div ref={wrapRef} className={"proof-wide " + (compact ? "is-compact" : "")}>
      <div className="proof-frame">
        <video
          ref={videoRef}
          muted
          loop
          playsInline
          preload={compact ? "none" : "metadata"}
          poster="/images/redesign/art/devices-poster.webp"
          src="/film/devices-iphone.mp4"
          aria-label="DAEX agent chatting on the left while driving a folding iPhone Duo simulator on DAEX Cloud on the right"
          onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
        />
        <div className="playbar">
          <button type="button" aria-label={playing ? "Pause proof recording" : "Play proof recording"} onClick={togglePlay}>
            {playing ? <Pause size={18} /> : <Play size={18} />}
          </button>
          <input
            aria-label="Proof timeline"
            type="range"
            min={0}
            max={10.2}
            step={0.1}
            value={Math.min(time, 10.2)}
            onChange={(e) => jump(+e.target.value)}
          />
          <span className="proof-time">
            0:{String(Math.floor(time)).padStart(2, "0")} / 0:10
          </span>
          <a href="/images/redesign/art/devices-poster.webp" download="DAEX-simulator-proof.webp" aria-label="Download proof frame">
            <Download size={17} />
          </a>
        </div>
      </div>

      <div className="proof-chapters" role="group" aria-label="Recording highlights">
        {CHAPTERS.map((ch, i) => (
          <button key={ch.label} type="button" aria-pressed={active === i} onClick={() => jump(ch.at)}>
            <span className="proof-ch-head">
              <span className="proof-ch-time">0:{String(Math.floor(ch.at)).padStart(2, "0")}</span>
              <strong>{compact ? ch.short : ch.label}</strong>
            </span>
            {!compact && <span className="proof-ch-note">{ch.note}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}
