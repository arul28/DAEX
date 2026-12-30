import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { CheckCircle } from "@phosphor-icons/react";
import { COLORS, LABEL_STYLE, MONO_FONT, SANS_FONT, primaryButton } from "../lanes/laneDesignTokens";
import { isDegradedSyncSnapshot, readLocalSyncStatus } from "../../lib/localSyncStatusReader";
import { extractError } from "../../lib/format";
import { stripElectronErrorWrapper } from "../../../shared/codedError";
import { useAsyncAction } from "../../hooks/useAsyncAction";
import type { RemoteRuntimeParsedPairingInput } from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { captureError, markReportedToSentry, wasReportedToSentry } from "../../../shared/sentry/capture";

const fieldStyle: CSSProperties = {
  width: "100%",
  height: 38,
  borderRadius: 8,
  border: `1px solid ${COLORS.border}`,
  background: COLORS.cardBg,
  color: COLORS.textPrimary,
  fontFamily: MONO_FONT,
  fontSize: 12,
  padding: "0 10px",
  outline: "none",
};

function friendlyPairError(error: unknown): string {
  const message = stripElectronErrorWrapper(extractError(error));
  if (/pin|unauthor|forbidden|401|403|invalid code/i.test(message)) {
    return "That code didn't work. Check the six digits shown on the other computer and try again.";
  }
  if (/unreachable|timed out|timeout|ECONN|ENOTFOUND|network|connect|offline/i.test(message)) {
    return `Couldn't reach that computer. Make sure ${BRAND.NAME} is open there, then try again.`;
  }
  return message || "Pairing failed.";
}

type PairMachineFormProps = {
  /** The canonical pairing URL synthesized from the discovered nearby machine. */
  initialInput: string | null;
  /** The machine turned away this computer's saved pairing; this replaces it. */
  pairingAgain?: boolean;
  busy?: boolean;
  /** Runs after pairing succeeds; parent connects on the returned target id. */
  onPaired: (targetId: string) => void | Promise<void>;
};

/**
 * First-time pairing with a nearby Mac: ADE discovered it on the network and
 * synthesized its pairing URL internally, so the user only confirms the machine
 * and types the 6-digit code shown in ADE on that computer. There is no manual link
 * or address entry — nearby discovery is the only entry point.
 */
export function PairMachineForm({
  initialInput,
  pairingAgain = false,
  busy = false,
  onPaired,
}: PairMachineFormProps) {
  const [parsed, setParsed] = useState<RemoteRuntimeParsedPairingInput | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [parsing, setParsing] = useState(false);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState<string | null>(null);

  useEffect(() => {
    // We only need this computer's name. Requesting pairing info would start
    // a sync host and issue a grant for pairing in the opposite direction.
    let cancelled = false;
    void readLocalSyncStatus().then((status) => {
      if (cancelled) return;
      const name = isDegradedSyncSnapshot(status) ? "" : status.localDevice.name.trim();
      setDeviceName(name || "This computer");
    }).catch((error: unknown) => {
      if (cancelled) return;
      // The shared reader can replay the same rejection during backoff.
      if (!wasReportedToSentry(error)) {
        const eventId = captureError(error instanceof Error ? error : new Error("Pairing name lookup failed"), {
          fingerprint: ["connections", "pairing_name"],
          level: "warning",
          handled: true,
        });
        if (eventId) markReportedToSentry(error);
      }
      setDeviceName("This computer");
    });
    return () => { cancelled = true; };
  }, []);

  const trimmedInput = initialInput?.trim() ?? "";

  useEffect(() => {
    if (!trimmedInput) {
      setParsed(null);
      setParseError(null);
      setParsing(false);
      return;
    }
    let cancelled = false;
    setParsing(true);
    void (async () => {
      try {
        const result = await window.ade.remoteRuntime.parsePairingInput(trimmedInput);
        if (cancelled) return;
        setParsed(result);
        setParseError(null);
      } catch (err) {
        if (cancelled) return;
        setParsed(null);
        setParseError(
          stripElectronErrorWrapper(extractError(err)) ||
            "That doesn't look like a valid pairing target.",
        );
      } finally {
        if (!cancelled) setParsing(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [trimmedInput]);

  const pinValid = /^\d{6}$/.test(pin.trim());

  const { run: submitPairing, pending: submitting } = useAsyncAction({
    action: async () => {
      if (deviceName === null) return;
      setError(null);
      const { targetId } = await window.ade.remoteRuntime.pairWithMachine({
        input: trimmedInput,
        pin: pin.trim(),
        deviceName,
      });
      await onPaired(targetId);
    },
    onError: (err) => setError(friendlyPairError(err)),
  });

  const canSubmit = useMemo(
    () => Boolean(parsed) && deviceName !== null && pinValid && !busy && !submitting,
    [parsed, deviceName, pinValid, busy, submitting],
  );

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !trimmedInput) return;
    submitPairing();
  }

  return (
    <form onSubmit={handleSubmit} style={{ display: "grid", gap: 12 }}>
      <div style={{ color: COLORS.textMuted, fontFamily: SANS_FONT, fontSize: 12, lineHeight: 1.45 }}>
        {pairingAgain
          ? `This computer's pairing is out of date there. Enter the pairing code shown in ${BRAND.NAME} on that computer to pair again.`
          : `You haven't connected to this computer before. Enter the pairing code shown in ${BRAND.NAME} on that computer.`}
      </div>
      <div style={{ display: "grid", gap: 6 }}>
        <span style={LABEL_STYLE}>Nearby computer</span>
        {parsing || (parsed && deviceName === null) ? (
          <span style={{ color: COLORS.textMuted, fontFamily: SANS_FONT, fontSize: 11.5 }}>
            Checking…
          </span>
        ) : parsed ? (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              color: COLORS.success,
              fontFamily: SANS_FONT,
              fontSize: 11.5,
            }}
          >
            <CheckCircle size={14} weight="fill" />
            {parsed.machineName?.trim() || parsed.hostIdentity.name || "Machine"} ready to pair
          </span>
        ) : parseError ? (
          <span style={{ color: COLORS.danger, fontFamily: SANS_FONT, fontSize: 11.5 }}>
            {parseError}
          </span>
        ) : null}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "140px minmax(0,1fr)", gap: 12, alignItems: "end" }}>
        <label style={{ display: "grid", gap: 6 }}>
          <span style={LABEL_STYLE}>6-digit code</span>
          <input
            data-streamer-private=""
            value={pin}
            onChange={(event) => setPin(event.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            placeholder="000000"
            style={{ ...fieldStyle, letterSpacing: "0.24em" }}
            disabled={busy || submitting}
            autoComplete="off"
            autoFocus
          />
        </label>
        <div style={{ color: COLORS.textMuted, fontFamily: SANS_FONT, fontSize: 11.5, lineHeight: 1.4 }}>
          This confirms that you can see the code on the other computer.
        </div>
      </div>

      {error ? (
        <div style={{ color: COLORS.danger, fontFamily: SANS_FONT, fontSize: 12, lineHeight: 1.45 }}>
          {error}
        </div>
      ) : null}

      <div style={{ display: "flex", justifyContent: "flex-end" }}>
        <button
          type="submit"
          disabled={!canSubmit}
          style={{
            ...primaryButton({ height: 36, padding: "0 16px", fontSize: 12 }),
            opacity: canSubmit ? 1 : 0.55,
          }}
        >
          {submitting ? "Connecting…" : "Connect"}
        </button>
      </div>
    </form>
  );
}
