/** "Test connection" for a saved API key: one run at a time, and what the provider said. */
import { useEffect, useRef, useState } from "react";
import { CheckCircle, CircleNotch, WarningCircle, XCircle } from "@phosphor-icons/react";
import type { ProviderKeyTestResult } from "../../../../../shared/types/apiCredentials";
import type { ProviderKeyState } from "./useAccountProviderKeys";

export function keyTestText(result: ProviderKeyTestResult): string {
  if (result.ok) return "Connected";
  if (result.kind === "invalid") return `Rejected: ${result.message}`;
  if (result.kind === "quota") return "Quota/rate limit — key kept";
  if (result.kind === "network") return "Network error — key kept";
  return result.message;
}

export type KeyConnectionTest = {
  testing: boolean;
  result: ProviderKeyTestResult | null;
  run: () => Promise<void>;
  clear: () => void;
};

export function useKeyConnectionTest(keys: Pick<ProviderKeyState, "testConnection" | "provider" | "place" | "pin">, onPassed?: (keyVersion: string) => void): KeyConnectionTest {
  // This computer and DAEX Cloud as a whole both have no pin, so the kind of place counts too.
  const subject = `${keys.provider}:${keys.place.kind}:${keys.pin?.key ?? ""}`;
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ProviderKeyTestResult | null>(null);
  const runningRef = useRef(false);
  const generationRef = useRef(0);
  // A test is about one key on one computer: its answer, late or shown, never carries over to another.
  useEffect(() => {
    runningRef.current = false;
    setTesting(false);
    setResult(null);
    return () => { generationRef.current += 1; };
  }, [subject]);
  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    const generation = generationRef.current;
    setTesting(true);
    setResult(null);
    const next = await keys.testConnection();
    if (generation !== generationRef.current) return;
    runningRef.current = false;
    setTesting(false);
    setResult(next);
    if (next.ok) onPassed?.(next.keyVersion);
  };
  return { testing, result, run, clear: () => setResult(null) };
}

export function TestConnectionButton({ test, disabled = false, blockedReason = null }: {
  test: KeyConnectionTest;
  disabled?: boolean;
  /** Why this place can't test the key. The button stays, dimmed. */
  blockedReason?: string | null;
}) {
  return (
    <button type="button" className="kit-btn" data-size="sm" disabled={disabled || test.testing} aria-busy={test.testing || undefined}
      aria-disabled={blockedReason ? true : undefined} title={blockedReason ?? undefined}
      onClick={() => { if (!blockedReason) void test.run(); }}>
      {test.testing ? <CircleNotch size={12} weight="bold" className="animate-spin motion-reduce:animate-none" aria-hidden /> : null}
      {test.testing ? "Testing…" : "Test connection"}
    </button>
  );
}

export function KeyTestStatus({ result }: { result: ProviderKeyTestResult | null }) {
  if (!result) return null;
  const Icon = result.ok ? CheckCircle : result.kind === "invalid" ? XCircle : WarningCircle;
  return (
    <p role="status" className="ade-sif-hint ade-pv-keytest" data-tone={result.ok ? "ok" : result.kind === "invalid" ? "crit" : undefined}>
      <Icon size={13} weight="fill" aria-hidden /> {keyTestText(result)}
    </p>
  );
}
