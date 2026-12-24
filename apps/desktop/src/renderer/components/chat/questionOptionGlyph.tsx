import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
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

const WHITE = { r: 255, g: 255, b: 255 };

/** The real thing a choice names: its colors, a tool's logo or a model's. Null when it names none; nothing is guessed. */
export function useOptionGlyph(face: OptionFace): ReactNode {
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
  if (!tool) return null;
  const brand = parseColor(tool.color)!;
  return (
    <span className="ade-pq-glyph" style={{ background: tool.color, color: contrastRatio(WHITE, brand) >= 2 ? "#fff" : "#17171a" } as CSSProperties} aria-hidden>
      <svg viewBox="0 0 24 24" width="62%" height="62%" fill="currentColor"><path d={tool.path} /></svg>
    </span>
  );
}
