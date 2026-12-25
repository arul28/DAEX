import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MagnifyingGlass, Sparkle, X } from "@phosphor-icons/react";
import {
  LEAD_AVATAR_CATALOG,
  LEAD_AVATAR_COLOR_PALETTE,
  LEAD_AVATAR_PROMPT_MAX_CHARS,
  type LeadAvatarCatalogCategory,
  type LeadAvatarConfig,
  type LeadAvatarMaterial,
  type LeadAvatarSpec,
} from "../../../shared/lead";
import type { OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { useClampedFixedPosition } from "../../hooks/useClampedFixedPosition";
import { isImeComposing } from "../../lib/imeComposition";
import { plainErrorText } from "../../lib/plainError";
import { primarySessionLabel } from "../../lib/sessions";
import { useLatestCallback } from "../../lib/stableIdentity";
import { showToast } from "../app/toast/toastStore";
import { cn } from "../ui/cn";
import { ContextMenuSurface } from "../ui/ContextMenu";
import { LeadAvatar } from "./LeadAvatar";
import {
  generateSessionLeadAvatar,
  setSessionLead,
  useEffectiveSessionLead,
} from "./leadApi";

/** The finishes in the order they are offered: a new Lead is fluffy. */
const FINISHES: readonly { id: LeadAvatarMaterial; label: string }[] = [
  { id: "fluffy", label: "Fluffy" },
  { id: "flat", label: "Flat" },
  { id: "glass", label: "Glass" },
];

type ShapeTab = "all" | LeadAvatarCatalogCategory;

const SHAPE_TABS: readonly { id: ShapeTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "build", label: "Build" },
  { id: "systems", label: "Systems" },
  { id: "product", label: "Product" },
  { id: "vibe", label: "Vibe" },
];

const SECTION_CLASS = "border-t border-fg/[0.06] py-3";
const SECTION_LABEL_CLASS = "text-[10.5px] font-medium uppercase tracking-[0.06em] text-muted-fg";
const PRESET_COLOR_HEXES = new Set(LEAD_AVATAR_COLOR_PALETTE.map((swatch) => swatch.hex.toLowerCase()));

/** The catalog search: every word must start a word of the shape's name, keywords or meaning. */
const SHAPE_SEARCH_TEXT = new Map(
  LEAD_AVATAR_CATALOG.map((item) => [
    item.spec.id,
    ` ${[item.spec.name, ...item.keywords, item.meaning].join(" ").toLowerCase()}`,
  ]),
);

function shapesFor(tab: ShapeTab, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  // A search looks everywhere, whichever tab was open.
  if (words.length > 0) {
    return LEAD_AVATAR_CATALOG.filter((item) => {
      const text = SHAPE_SEARCH_TEXT.get(item.spec.id) ?? "";
      return words.every((word) => text.includes(` ${word}`));
    });
  }
  return tab === "all" ? LEAD_AVATAR_CATALOG : LEAD_AVATAR_CATALOG.filter((item) => item.category === tab);
}

const ShapePicker = React.memo(function ShapePicker({
  selectedId,
  color,
  eyeColor,
  onSelect,
}: {
  selectedId: string | null;
  color: string;
  eyeColor: string | null;
  onSelect: (spec: LeadAvatarSpec) => void;
}) {
  const [tab, setTab] = useState<ShapeTab>("all");
  const [query, setQuery] = useState("");
  const gridRef = useRef<HTMLDivElement | null>(null);
  const searching = query.trim().length > 0;
  const shownTab: ShapeTab = searching ? "all" : tab;
  const shapes = useMemo(() => shapesFor(tab, query), [query, tab]);

  // Three complete rows (3 * 36px + 2 * 4px = 116px) show at a time;
  // centering moves in exact 40px row strides so no row is half-clipped.
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const chosen = grid.querySelector<HTMLElement>('[aria-pressed="true"]');
    grid.scrollTop = chosen ? Math.max(0, chosen.offsetTop - grid.clientHeight / 2 + chosen.offsetHeight / 2) : 0;
  }, [shapes]);

  return (
    <div className={SECTION_CLASS}>
      <div className="mb-2 flex items-center justify-between gap-3">
        <div className={SECTION_LABEL_CLASS}>Shape</div>
        <div className="relative w-[150px]">
          <MagnifyingGlass
            size={12}
            aria-hidden
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted-fg/60"
          />
          <input
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search shapes"
            aria-label="Search shapes"
            data-testid="lead-shape-search"
            className="kit-input w-full"
            style={{ paddingLeft: 25 }}
            data-size="sm"
          />
        </div>
      </div>
      <div className="kit-seg mb-2 w-full" data-case="sentence" role="group" aria-label="Shape categories">
        {SHAPE_TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={shownTab === id}
            onClick={() => {
              setTab(id);
              setQuery("");
            }}
            className="flex-1"
          >
            {label}
          </button>
        ))}
      </div>
      {/* Three complete rows (116px = 3 * 36px + 2 * 4px) so no silhouettes clip at the edge. */}
      <div ref={gridRef} className="relative h-[116px] overflow-y-auto overscroll-contain">
        {shapes.length === 0 ? (
          <div className="flex h-full items-center justify-center text-[11.5px] text-muted-fg">
            No shape matches. Describe one below.
          </div>
        ) : (
          <div className="grid grid-cols-8 gap-1">
            {shapes.map(({ spec }) => {
              const selected = selectedId === spec.id;
              return (
                <button
                  key={spec.id}
                  type="button"
                  title={spec.name}
                  aria-label={`Shape ${spec.name}`}
                  aria-pressed={selected}
                  data-testid={`lead-preset-${spec.id}`}
                  onClick={() => onSelect(spec)}
                  className={cn(
                    "flex h-9 items-center justify-center rounded-lg transition-colors",
                    selected ? "bg-fg/[0.12]" : "hover:bg-fg/[0.06]",
                  )}
                >
                  <LeadAvatar avatar={{ definition: spec, color, eyeColor, material: "flat" }} size={24} />
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});

/** Holds its own text, so typing renders neither the shapes nor the live preview. */
const CustomAvatarForm = React.memo(function CustomAvatarForm({
  initialPrompt,
  busy,
  onGenerate,
}: {
  initialPrompt: string;
  busy: boolean;
  /** `null` draws from the chat instead of a description. */
  onGenerate: (prompt: string | null) => void;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const cleaned = prompt.trim();
  const submit = () => {
    if (cleaned && !busy) onGenerate(cleaned);
  };
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="border-t border-fg/[0.06] pt-3"
    >
      <div className={cn(SECTION_LABEL_CLASS, "mb-2")}>Custom</div>
      <textarea
        rows={3}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || isImeComposing(event)) return;
          event.preventDefault();
          submit();
        }}
        placeholder="Describe any character: a sleepy storm cloud, a chunky toy submarine, a cactus in a pot…"
        aria-label="Describe a custom Lead avatar"
        data-testid="lead-avatar-prompt-input"
        maxLength={LEAD_AVATAR_PROMPT_MAX_CHARS}
        className="kit-input block w-full select-text"
        style={{ padding: "10px 12px", fontSize: 13, lineHeight: 1.5 }}
      />
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => onGenerate(null)}
          title="Draw a shape and color that fit this chat"
          data-testid="lead-avatar-match-chat-btn"
          className="rounded-md px-1.5 py-1 text-[11.5px] text-muted-fg transition-colors enabled:hover:bg-fg/[0.06] enabled:hover:text-fg disabled:opacity-50"
        >
          Match from chat
        </button>
        <button
          type="submit"
          disabled={!cleaned || busy}
          data-testid="lead-avatar-generate-btn"
          className="kit-btn kit-btn-primary shrink-0 gap-1.5"
        >
          <Sparkle size={12} weight="fill" aria-hidden />
          {busy ? "Generating…" : "Generate"}
        </button>
      </div>
    </form>
  );
});

export type LeadCustomizePopoverProps = {
  session: TerminalSessionSummary;
  anchor: { x: number; y: number };
  binding?: OpenProjectBinding | null;
  onClose: () => void;
};

/** Floating customizer for a Lead's avatar: color, finish, shape, or one drawn to order. */
export function LeadCustomizePopover({
  session,
  anchor,
  binding = null,
  onClose,
}: LeadCustomizePopoverProps) {
  const lead = useEffectiveSessionLead(session.id, session.lead);
  const title = primarySessionLabel(session);
  const [submitting, setSubmitting] = useState(false);
  const generationSeqRef = useRef(0);
  // Keep an AI-drawn hex (not in the fixed preset palette) selectable for this edit session.
  const [customColor, setCustomColor] = useState<{ hex: string; eyeColor: string | null } | null>(() => {
    const initial = lead?.avatar.color;
    return initial && !PRESET_COLOR_HEXES.has(initial.toLowerCase())
      ? { hex: initial, eyeColor: lead.avatar.eyeColor ?? null }
      : null;
  });
  // Also one started before this popover opened.
  const isGenerating = submitting || lead?.avatar.generating === true;
  // A drawing goes on after the popover closes.
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const prevSessionIdRef = useRef(session.id);
  useEffect(() => {
    if (prevSessionIdRef.current === session.id) return;
    prevSessionIdRef.current = session.id;
    generationSeqRef.current += 1;
    setSubmitting(false);
    const initial = lead?.avatar.color;
    setCustomColor(
      initial && !PRESET_COLOR_HEXES.has(initial.toLowerCase())
        ? { hex: initial, eyeColor: lead?.avatar.eyeColor ?? null }
        : null,
    );
  }, [lead?.avatar.color, lead?.avatar.eyeColor, session.id]);
  const leadColor = lead?.avatar.color ?? null;
  const leadEyeColor = lead?.avatar.eyeColor ?? null;
  useEffect(() => {
    if (!leadColor || PRESET_COLOR_HEXES.has(leadColor.toLowerCase())) return;
    setCustomColor((prev) =>
      prev && prev.hex.toLowerCase() === leadColor.toLowerCase() && prev.eyeColor === leadEyeColor
        ? prev
        : { hex: leadColor, eyeColor: leadEyeColor },
    );
  }, [leadColor, leadEyeColor]);
  const { ref: positionRef, position } = useClampedFixedPosition(anchor, session.id);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose]);

  /** Every pick is the person's own choice, which no automatic upgrade may replace. */
  const pick = useLatestCallback((patch: Partial<LeadAvatarConfig>) => {
    if (!lead) return;
    const cancelsGeneration = patch.generating === false;
    void setSessionLead(
      { sessionId: session.id, lead: { ...lead, avatar: { ...lead.avatar, ...patch, manuallyCustomized: true } } },
      binding,
      session.lead ?? null,
    )
      .then((updated) => {
        if ((cancelsGeneration || updated?.lead?.avatar.generating === false) && mountedRef.current) {
          generationSeqRef.current += 1;
          setSubmitting(false);
        }
      })
      .catch((error: unknown) => {
        showToast({
          title: "Couldn't update Lead",
          message: plainErrorText(error, "Please try again."),
          tone: "error",
        });
      });
  });

  const pickShape = useCallback(
    (definition: LeadAvatarSpec) => pick({ definition, generating: false }),
    [pick],
  );

  const generate = useLatestCallback((prompt: string | null) => {
    if (!lead || isGenerating) return;
    const seq = ++generationSeqRef.current;
    setSubmitting(true);
    void generateSessionLeadAvatar(
      {
        sessionId: session.id,
        prompt,
        // The model picks a color that suits what it draws; a swatch click changes it after.
        color: undefined,
        material: lead.avatar.material,
      },
      binding,
      lead,
    )
      .catch((error: unknown) => {
        if (generationSeqRef.current !== seq) return;
        showToast({
          title: "Couldn't generate avatar",
          message: plainErrorText(error, "Please try again."),
          tone: "error",
        });
      })
      .finally(() => {
        if (mountedRef.current && generationSeqRef.current === seq) setSubmitting(false);
      });
  });

  if (!lead) return null;

  const activeColor = lead.avatar.color.toLowerCase();
  const panelPosition = position ?? { left: anchor.x, top: anchor.y };

  return (
    <ContextMenuSurface
      menuRef={positionRef}
      left={panelPosition.left}
      top={panelPosition.top}
      positioned={Boolean(position)}
      onClose={onClose}
      label={`Customize Lead ${title}`}
      testId="lead-customize-popover"
      portal
      className="max-h-[calc(100vh-16px)] w-[360px] max-w-[calc(100vw-16px)] select-none overflow-y-auto px-3.5 pb-3.5 pt-3.5"
    >
      <div className="flex items-center gap-3 pb-3">
        <LeadAvatar lead={lead} seed={title || session.id} size={56} generating={isGenerating} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-semibold text-fg" title={title}>
            {title}
          </div>
          <div className="text-[11.5px] text-muted-fg">
            {isGenerating ? "Drawing in background — you can close this" : "Lead avatar"}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Lead customizer"
          className="kit-icon-btn h-6 w-6 self-start text-muted-fg hover:text-fg"
        >
          <X size={13} weight="bold" aria-hidden />
        </button>
      </div>

      <div className={SECTION_CLASS}>
        <div className={cn(SECTION_LABEL_CLASS, "mb-2")}>Color</div>
        <div className="flex items-center justify-between px-0.5">
          {customColor ? (
            <>
              <button
                type="button"
                title={`Current (${customColor.hex})`}
                aria-label="Color Current"
                aria-pressed={activeColor === customColor.hex.toLowerCase()}
                data-testid="lead-color-current"
                onClick={() => pick({ color: customColor.hex, eyeColor: customColor.eyeColor })}
                className={cn(
                  "h-[22px] w-[22px] shrink-0 rounded-full transition-transform hover:scale-110",
                  activeColor === customColor.hex.toLowerCase()
                    ? "ring-2 ring-fg ring-offset-2 ring-offset-[var(--color-card)]"
                    : "ring-1 ring-inset ring-fg/15",
                )}
                style={{ backgroundColor: customColor.hex }}
              />
              <span aria-hidden className="h-3.5 w-px shrink-0 bg-fg/15" />
            </>
          ) : null}
          {LEAD_AVATAR_COLOR_PALETTE.map((swatch) => {
            const selected = activeColor === swatch.hex.toLowerCase();
            return (
              <button
                key={swatch.id}
                type="button"
                title={swatch.label}
                aria-label={`Color ${swatch.label}`}
                aria-pressed={selected}
                data-testid={`lead-color-${swatch.id}`}
                onClick={() => pick({ color: swatch.hex, eyeColor: swatch.eyeColor ?? null })}
                className={cn(
                  "h-[22px] w-[22px] rounded-full transition-transform hover:scale-110",
                  selected
                    ? "ring-2 ring-fg ring-offset-2 ring-offset-[var(--color-card)]"
                    : "ring-1 ring-inset ring-fg/15",
                )}
                style={{ backgroundColor: swatch.hex }}
              />
            );
          })}
        </div>
      </div>

      <div className={SECTION_CLASS}>
        <div className={cn(SECTION_LABEL_CLASS, "mb-2")}>Finish</div>
        <div className="kit-seg w-full" data-case="sentence" role="group" aria-label="Avatar finish">
          {FINISHES.map(({ id, label }) => {
            const selected = lead.avatar.material === id;
            return (
              <button
                key={id}
                type="button"
                aria-pressed={selected}
                data-testid={`lead-material-${id}`}
                onClick={() => {
                  if (!selected) pick({ material: id });
                }}
                className="flex-1"
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <ShapePicker
        selectedId={lead.avatar.definition?.id ?? null}
        color={lead.avatar.color}
        eyeColor={lead.avatar.eyeColor ?? null}
        onSelect={pickShape}
      />

      <CustomAvatarForm
        initialPrompt={lead.avatar.prompt ?? ""}
        busy={isGenerating}
        onGenerate={generate}
      />
    </ContextMenuSurface>
  );
}
