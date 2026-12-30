import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { useRef } from "react";

/** Search only public labels and descriptions, never credential values. */
export function ConnectionSearch({ label, value, onChange }: {
  label: string; value: string; onChange: (query: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="apc-search apc-filter">
      <MagnifyingGlass aria-hidden />
      <input ref={input} className="kit-input" aria-label={label} placeholder={label} autoComplete="off" spellCheck={false}
        data-ph-mask="" value={value} onChange={event => onChange(event.target.value)} />
      {value && <button type="button" aria-label="Clear search" onClick={() => { onChange(""); input.current?.focus(); }}>
        <X aria-hidden />
      </button>}
    </div>
  );
}
