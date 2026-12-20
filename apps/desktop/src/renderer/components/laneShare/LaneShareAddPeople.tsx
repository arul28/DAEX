import { useStreamerMode } from "../../lib/streamerMode";
import React from "react";
import { GithubLogo } from "@phosphor-icons/react";
import { cn } from "../ui/cn";
import { LaneShareAvatar } from "./laneShareIdentity";
import type { LaneShareSuggestion } from "./laneShareSuggestions";

export function LaneShareAddPeople({
  query,
  onQuery,
  roleLabel,
  valid,
  suggestions: allSuggestions,
  disabled,
  busy,
  atLimit,
  onSubmit,
  onPick,
}: {
  query: string;
  onQuery: (value: string) => void;
  /** The level the invite gives (the control above). */
  roleLabel: string;
  /** The text is an address or a known GitHub login. */
  valid: boolean;
  suggestions: LaneShareSuggestion[];
  disabled: boolean;
  busy: boolean;
  atLimit: boolean;
  onSubmit: () => void;
  onPick: (item: LaneShareSuggestion) => void;
}) {
  const [focused, setFocused] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const blurTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearBlurTimer = React.useCallback(() => {
    if (blurTimerRef.current != null) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
  }, []);
  React.useEffect(() => clearBlurTimer, [clearBlurTimer]);
  const streamerMode = useStreamerMode();
  const hidden = streamerMode && query.length > 0 && !/^@[a-z0-9-]*$/i.test(query);
  const suggestions = streamerMode ? allSuggestions.filter((item) => item.kind === "github") : allSuggestions;
  const blocked = disabled || busy || hidden;
  const open = focused && !blocked && suggestions.length > 0;
  React.useEffect(() => setActive(0), [query]);
  const activeIndex = open ? Math.min(active, suggestions.length - 1) : -1;
  const activeOptionId = activeIndex >= 0 ? `lane-share-sug-${activeIndex}` : undefined;
  const typed = query.trim().length > 0;
  return (
    <div className="ade-ls-add">
      <div className="ade-ls-add-row">
        <input
          className="ade-ls-add-input"
          type="text"
          inputMode="email"
          data-streamer-private={hidden ? "" : undefined}
          autoComplete="off"
          spellCheck={false}
          placeholder={atLimit ? "Guest limit reached" : "Email or @github"}
          aria-label={`Invite by email or GitHub, as ${roleLabel}`}
          aria-expanded={open}
          aria-controls="lane-share-suggestions"
          aria-activedescendant={activeOptionId}
          role="combobox"
          value={query}
          disabled={disabled && !busy}
          onFocus={() => {
            clearBlurTimer();
            setFocused(true);
          }}
          onBlur={() => {
            clearBlurTimer();
            blurTimerRef.current = setTimeout(() => {
              blurTimerRef.current = null;
              setFocused(false);
            }, 120);
          }}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setActive((index) => (Math.min(index, suggestions.length - 1) + (event.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (blocked) return;
              const chosen = open && query.trim() && activeIndex >= 0 ? suggestions[activeIndex] : null;
              if (chosen && !(chosen.kind === "email" && chosen.email === query.trim())) onPick(chosen);
              else onSubmit();
            }
          }}
          data-testid="lane-share-add-input"
        />
        <button
          type="button"
          className={cn("kit-btn ade-ls-add-btn", valid && "kit-btn-primary")}
          disabled={blocked || !typed}
          onClick={onSubmit}
          title={`Invite as ${roleLabel}`}
          data-testid="lane-share-invite"
        >
          {busy ? "Inviting…" : "Invite"}
        </button>
      </div>
      {hidden ? (
        <div className="ade-ls-line" role="status">Use @github, or stop sharing your screen and turn off Streamer mode to verify an email.</div>
      ) : null}
      {open ? (
        <ul className="ade-ls-suggest" id="lane-share-suggestions" role="listbox" aria-label="Suggestions">
          {suggestions.map((item, index) => (
            <li key={item.key} id={`lane-share-sug-${index}`} role="option" aria-selected={index === activeIndex}>
              <button
                type="button"
                className="ade-ls-suggest-item"
                data-active={index === activeIndex || undefined}
                disabled={blocked}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => { if (!blocked) onPick(item); }}
              >
                {item.kind === "github" && item.avatarUrl ? (
                  <img className="ade-ls-avatar-img" src={item.avatarUrl} alt="" width={20} height={20} />
                ) : (
                  <LaneShareAvatar person={{ name: item.label, seed: item.seed }} size={20} />
                )}
                <span className="ade-ls-suggest-text">
                  <span className="ade-ls-suggest-name">{item.label}</span>
                  <span className="ade-ls-suggest-hint">{item.hint}</span>
                </span>
                {item.kind === "github" ? <GithubLogo size={12} className="ade-ls-suggest-glyph" aria-hidden /> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
