/** The questions OpenCode asks before a sign-in (a GitLab address, a cloud project), as plain fields. */
import { useId, type ReactNode } from "react";
import { isImeComposing } from "../../../../lib/imeComposition";
import type { OpenCodeProviderAuthPrompt } from "../../../../../shared/types/config";

function promptVisible(prompt: OpenCodeProviderAuthPrompt, answers: Record<string, string>): boolean {
  if (!prompt.when) return true;
  const current = answers[prompt.when.key] ?? "";
  return prompt.when.op === "eq" ? current === prompt.when.value : current !== prompt.when.value;
}

export function visiblePrompts(
  prompts: readonly OpenCodeProviderAuthPrompt[],
  answers: Record<string, string>,
): OpenCodeProviderAuthPrompt[] {
  return prompts.filter((prompt) => promptVisible(prompt, answers));
}

export function promptDefaults(prompts: readonly OpenCodeProviderAuthPrompt[]): Record<string, string> {
  return Object.fromEntries(prompts.map((prompt) => [
    prompt.key,
    prompt.defaultValue ?? (prompt.type === "select" ? prompt.options?.[0]?.value ?? "" : ""),
  ]));
}

/** True while a question that needs an answer has none. */
export function promptsMissing(
  prompts: readonly OpenCodeProviderAuthPrompt[],
  answers: Record<string, string>,
): boolean {
  return visiblePrompts(prompts, answers).some((prompt) => prompt.required && !answers[prompt.key]?.trim());
}

function PromptField({
  prompt,
  value,
  disabled,
  focus,
  onChange,
}: {
  prompt: OpenCodeProviderAuthPrompt;
  value: string;
  disabled: boolean;
  focus: boolean;
  onChange: (value: string) => void;
}) {
  const id = useId();
  const hintId = prompt.description ? `${id}-hint` : undefined;
  const options = prompt.options ?? [];
  const hint = prompt.description ? <span className="ade-sif-hint" id={hintId}>{prompt.description}</span> : null;
  if (prompt.type === "select" && options.length <= 3) {
    return (
      <fieldset className="ade-sif-field" aria-describedby={hintId}>
        <legend className="ade-sif-label" style={{ marginBottom: 6 }}>{prompt.message}</legend>
        <div className="ade-sif-choices">
          {options.map((option) => (
            <label key={option.value} className="ade-sif-choice">
              <input
                type="radio"
                name={id}
                value={option.value}
                checked={value === option.value}
                disabled={disabled}
                data-sheet-focus={focus && value === option.value ? "" : undefined}
                onChange={() => onChange(option.value)}
              />
              <span>
                {option.label}
                {option.hint ? <small>{option.hint}</small> : null}
              </span>
            </label>
          ))}
        </div>
        {hint}
      </fieldset>
    );
  }
  return (
    <div className="ade-sif-field">
      <label className="ade-sif-label" htmlFor={id}>
        {prompt.message}
        {prompt.required ? null : <span className="ade-sif-optional">optional</span>}
      </label>
      {prompt.type === "select" ? (
        <select
          id={id}
          className="ade-sif-input"
          value={value}
          disabled={disabled}
          aria-describedby={hintId}
          data-sheet-focus={focus ? "" : undefined}
          onChange={(event) => onChange(event.target.value)}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>{option.hint ? `${option.label} (${option.hint})` : option.label}</option>
          ))}
        </select>
      ) : (
        <>
          <input
            id={id}
            className="ade-sif-input"
            value={value}
            placeholder={prompt.placeholder}
            disabled={disabled}
            list={options.length ? `${id}-options` : undefined}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={hintId}
            data-sheet-focus={focus ? "" : undefined}
            onChange={(event) => onChange(event.target.value)}
          />
          {options.length ? (
            <datalist id={`${id}-options`}>
              {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </datalist>
          ) : null}
        </>
      )}
      {hint}
    </div>
  );
}

export function OpenCodePromptFields({
  prompts,
  answers,
  disabled = false,
  onAnswer,
}: {
  /** The full list; a question that depends on another shows only when it applies. */
  prompts: readonly OpenCodeProviderAuthPrompt[];
  answers: Record<string, string>;
  disabled?: boolean;
  onAnswer: (key: string, value: string) => void;
}) {
  return (
    <>
      {visiblePrompts(prompts, answers).map((prompt, index) => (
        <PromptField
          key={prompt.key}
          prompt={prompt}
          value={answers[prompt.key] ?? ""}
          disabled={disabled}
          focus={index === 0}
          onChange={(value) => onAnswer(prompt.key, value)}
        />
      ))}
    </>
  );
}

/** A form whose button is in the footer of its sheet. Its own hidden one makes Enter submit. */
export function SheetForm({ children, submitLabel, canSubmit, onSubmit }: {
  children: ReactNode;
  submitLabel: string;
  canSubmit: boolean;
  onSubmit: () => void;
}) {
  return (
    <form
      className="ade-sif"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
      onKeyDown={(event) => {
        // Enter that ends an IME word is not a submit.
        if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();
      }}
    >
      {children}
      <button type="submit" className="ade-sis-sr-only" tabIndex={-1} aria-hidden disabled={!canSubmit}>{submitLabel}</button>
    </form>
  );
}
