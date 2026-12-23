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
