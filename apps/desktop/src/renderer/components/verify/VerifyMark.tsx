/** Verify's mark, where the other tabs have an icon: a check with its proof, two dots that agree. It keeps its colours in every theme. */
export function VerifyMark({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden className="shrink-0">
      <rect width="32" height="32" rx="8" fill="#0d6b50" />
      <path d="M0 8a8 8 0 0 1 8-8h16a8 8 0 0 1 8 8v5C22 9.5 10 9.5 0 13z" fill="#18946f" />
      <path d="m8.2 16.8 5.3 5.3L24 11.3" stroke="#eafff5" strokeWidth="3.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="21.4" cy="23.6" r="1.9" fill="#7df0c0" />
      <circle cx="26" cy="23.6" r="1.9" fill="#7df0c0" />
    </svg>
  );
}
