import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowCounterClockwise,
  BookmarkSimple,
  Check,
  Clock,
  Eye,
  GitMerge,
  PencilSimple,
  Play,
  Plus,
  RocketLaunch,
  Trash,
  X,
  type Icon,
} from "@phosphor-icons/react";
import { providerNamedBy, toolLogoFor, type OptionFace, type ToolLogo } from "../../../shared/questionOptions";
import { contrastRatio, parseColor } from "../../../shared/theme/color";
import { ProviderLogo } from "../shared/ProviderLogos";

/** Loaded with the first question that has choices, not with every chat. */
let logos: readonly ToolLogo[] | null = null;
let loading: Promise<void> | null = null;
function useToolLogos(): readonly ToolLogo[] {
  const [, setLoaded] = useState(logos !== null);
  useEffect(() => {
    if (logos) return;
    let mounted = true;
    // Without the file a choice keeps its words; the next card asks for it again.
    loading ??= import("../../../shared/toolLogos.json").then((file) => { logos = file.default.logos; }, () => { loading = null; });
    void loading.then(() => { if (mounted) setLoaded(true); });
    return () => { mounted = false; };
  }, []);
  return logos ?? [];
}

/** What an answer does, by its first word. */
const ACTIONS: readonly [words: RegExp, icon: Icon, tone: string][] = [
  [/^(delete|remove|discard|drop|erase|clear)\b/i, Trash, "red"],
  [/^(keep|save|leave)\b/i, BookmarkSimple, "indigo"],
  [/^(yes|allow|approve|accept|ok|okay|sure|confirm)\b/i, Check, "green"],
  [/^(no|not|don['’]t|deny|reject|cancel|stop|skip|never)\b/i, X, "grey"],
  [/^(wait|later|snooze|pause|hold)\b/i, Clock, "amber"],
  [/^merge\b/i, GitMerge, "purple"],
  [/^(ship|deploy|release|publish|launch)\b/i, RocketLaunch, "purple"],
  [/^(retry|try again|restart|rerun|re-run|refresh)\b/i, ArrowClockwise, "blue"],
  [/^(undo|revert|restore|roll back)\b/i, ArrowCounterClockwise, "amber"],
  [/^(edit|change|rename|rewrite|fix|update)\b/i, PencilSimple, "blue"],
  [/^(add|create|new|make)\b/i, Plus, "green"],
  [/^(run|start|continue|go)\b/i, Play, "green"],
  [/^(review|look|show|open|view|check)\b/i, Eye, "blue"],
];

function actionOf(label: string) {
  return ACTIONS.find(([words]) => words.test(label));
}

/** Every choice is something to do, so each wears its action: a list with only some of them reads as uneven. */
export function areActions(labels: readonly string[]): boolean {
  return labels.length > 1 && labels.every((label) => actionOf(label));
}

const WHITE = { r: 255, g: 255, b: 255 };

/**
 * The real thing a choice names: its colors, a tool's logo or a model's. With
 * `action`, else what it does. Null when it names none; nothing is guessed.
 */
export function useOptionGlyph(face: OptionFace, action = false): ReactNode {
  const tools = useToolLogos();
  const provider = providerNamedBy(face.label);
  const tool = useMemo(() => (provider ? null : toolLogoFor(face.label, tools)), [face.label, provider, tools]);
  if (face.colors.length) {
    return (
      <span className="ade-pq-glyph ade-pq-swatch" aria-hidden>
        {face.colors.map((color) => <span key={color} style={{ background: color }} />)}
      </span>
    );
  }
  if (provider) return <span className="ade-pq-glyph" data-plain="" aria-hidden><ProviderLogo family={provider} size={20} /></span>;
  if (!tool) {
    const [, ActionIcon, tone] = (action && actionOf(face.label)) || [];
    return ActionIcon ? <span className="ade-pq-glyph" data-action={tone} aria-hidden><ActionIcon size={17} weight="bold" /></span> : null;
  }
  const brand = parseColor(tool.color)!;
  return (
    <span className="ade-pq-glyph" style={{ background: tool.color, color: contrastRatio(WHITE, brand) >= 2 ? "#fff" : "#17171a" } as CSSProperties} aria-hidden>
      <svg viewBox="0 0 24 24" width="62%" height="62%" fill="currentColor"><path d={tool.path} /></svg>
    </span>
  );
}

/** A tool's own mark by itself, in the color of the words beside it. */
export function ToolMark({ name, size }: { name: string; size: number }) {
  const tool = toolLogoFor(name, useToolLogos());
  return tool ? <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden><path d={tool.path} /></svg> : null;
}
