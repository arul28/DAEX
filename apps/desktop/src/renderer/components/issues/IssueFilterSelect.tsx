import { MagnifyingGlass } from "@phosphor-icons/react";

/** No filter: every value of a `<select>` in a list of issues passes. */
export const ANY_ISSUE = "";

/** One filter over a list of issues. Without a value to pick it is not there. */
export function IssueFilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: string[];
  onChange: (value: string) => void;
}) {
  if (options.length === 0) return null;
  return (
    <select
      aria-label={label}
      className="h-7 min-w-0 max-w-[140px] rounded-md border border-[color:var(--kit-rule)] bg-transparent px-1.5 text-[11.5px] text-fg/85 outline-none focus:border-[color:var(--color-accent)]"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value={ANY_ISSUE}>{label}: any</option>
      {options.map((option) => <option key={option} value={option}>{option}</option>)}
    </select>
  );
}

/** The words over a list of issues. */
export function IssueSearchField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="flex h-8 items-center gap-2 rounded-md border border-[color:var(--kit-rule)] px-2 text-[12px] focus-within:border-[color:var(--color-accent)]">
      <MagnifyingGlass size={13} className="shrink-0 text-[color:var(--kit-text-3)]" />
      <input
        className="min-w-0 flex-1 bg-transparent text-fg outline-none placeholder:text-[color:var(--kit-text-3)]"
        placeholder="Filter issues…"
        aria-label="Filter issues"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </label>
  );
}
