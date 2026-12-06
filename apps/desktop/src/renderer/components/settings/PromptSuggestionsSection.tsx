import { ModernRow, ModernRows, ModernSection, SettingsToggle } from "./primitives";
import { useChatConfigToggle } from "./useChatConfigToggle";

/**
 * Whether ADE suggests the next prompt in the empty composer. Codex has its own
 * switch, on by default; Claude Code (native SDK suggestions) and every other
 * provider share `promptSuggestionsEnabled`, off by default. The same in every
 * project on every computer.
 */
export function PromptSuggestionsSection() {
  const codex = useChatConfigToggle("codexPromptSuggestionsEnabled", { defaultOn: true });
  const others = useChatConfigToggle("promptSuggestionsEnabled");
  if (others.onWeb) return null;

  const hintFor = (status: "loading" | "loaded" | "failed", loaded: string) => status === "loading"
    ? "Loading…"
    : status === "failed"
      ? "Couldn't load the configuration. The switch keeps its default until it loads."
      : loaded;

  return (
    <ModernSection
      group="Composer"
      title="Next prompt"
      hint="A one-line guess at your next message in the empty prompt box. Tab fills it in."
    >
      <ModernRows>
        <ModernRow
          anchor="prompt-suggestions-codex"
          title="Suggest the next prompt in Codex chats"
          hint={hintFor(codex.status, "One short call on Codex's small model per finished turn. If that fails, the chat's own model answers, which costs more.")}
          control={(
            <SettingsToggle
              label="Suggest the next prompt in Codex chats"
              checked={codex.enabled}
              disabled={codex.status !== "loaded" || codex.saving}
              onChange={(value) => void codex.save(value)}
            />
          )}
        />
        <ModernRow
          anchor="prompt-suggestions"
          title="Suggest the next prompt in Claude and other chats"
          hint={hintFor(others.status, "Uses Claude Code's native suggestion or a short small-model call per finished turn.")}
          control={(
            <SettingsToggle
              label="Suggest the next prompt in Claude and other chats"
              checked={others.enabled}
              disabled={others.status !== "loaded" || others.saving}
              onChange={(value) => void others.save(value)}
            />
          )}
        />
      </ModernRows>
    </ModernSection>
  );
}
