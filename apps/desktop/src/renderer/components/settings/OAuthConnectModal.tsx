import { useCallback, useEffect, useMemo, useRef } from "react";
import type { OpenCodeProviderAuthMethod } from "../../../shared/types/config";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { SignInMethodRows } from "./providers/SignInMethodRows";
import { openCodeMethodRows } from "./providers/opencode/openCodeMethods";
import { useOpenCodeHostSignIn } from "./providers/opencode/openCodeHostSignIn";
import {
  OpenCodeSheet,
  OpenCodeSignInBody,
  openCodeSignInFooter,
  useOpenCodePlace,
} from "./providers/opencode/OpenCodeSignInSheet";
import { useOpenCodeSignIn } from "./providers/opencode/useOpenCodeSignIn";
import { signInMachineWords } from "./providers/signInSheetParts";
import { useSuccessHold } from "./providers/signInSheetFrame";

/**
 * Sign in to one provider inside OpenCode, in a sheet of its own: the ways to
 * sign in, then the sign-in. With one way and no questions it starts at once.
 */
export function OAuthConnectModal({
  providerId,
  providerName,
  methods,
  initialMethodIndex,
  onClose,
  onConnected,
}: {
  providerId: string;
  providerName: string;
  /** The provider's full auth-method list (index is meaningful to the backend). */
  methods: OpenCodeProviderAuthMethod[];
  /** The way to start with, when the person already picked one. */
  initialMethodIndex?: number;
  onClose: () => void;
  /** Runs once "Signed in" has been seen, or when the sheet closes before that. */
  onConnected: () => void;
}) {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const target = useMemo(() => ({ providerId, providerName, methods }), [methods, providerId, providerName]);
  const connectedRef = useRef(false);
  const latest = useRef({ onClose, onConnected });
  latest.current = { onClose, onConnected };
  const finish = useCallback(() => {
    if (connectedRef.current) {
      connectedRef.current = false;
      latest.current.onConnected();
    }
    latest.current.onClose();
  }, []);
  // The caller must hear of a saved login also when the page takes the sheet away.
  useEffect(() => () => {
    if (connectedRef.current) latest.current.onConnected();
  }, []);

  const signIn = useOpenCodeSignIn({ target, onConnected: () => { connectedRef.current = true; } });
  const hostSignIn = useOpenCodeHostSignIn(providerId, methods);
  const { rows, more } = openCodeMethodRows({
    providerId,
    providerName,
    methods,
    hostSignIn,
    machineLabel: signInMachineWords(isThisMachine, machineName),
    disabled: false,
    onPick: signIn.pick,
  });
  const oauthRows = rows.filter((row) => methods[Number(row.id)]?.type === "oauth");
  const oauthMore = more.filter((row) => methods[Number(row.id)]?.type === "oauth");
  const [lead, ...rest] = oauthRows;

  // Nothing to choose: go straight to the one way there is.
  const only = initialMethodIndex ?? (oauthRows.length === 1 && oauthMore.length === 0 && !lead?.blocked ? Number(lead!.id) : null);
  const startedRef = useRef(false);
  const { pick } = signIn;
  useEffect(() => {
    if (startedRef.current || only === null) return;
    startedRef.current = true;
    pick(only);
  }, [only, pick]);

  useSuccessHold(signIn.stage === "done" ? "done" : "form", finish);
  const choosing = signIn.stage === "idle";
  // Closing takes the sheet away, and that stops a sign-in that runs.
  const toList = () => {
    if (signIn.stage === "done" || only !== null) finish();
    else signIn.leave();
  };
  const footer = choosing
    ? { status: null, actions: [{ label: "Close", onClick: finish, variant: "secondary" as const }] }
    : openCodeSignInFooter(signIn, { back: only === null ? "Back" : "Close", onBack: toList });
  const place = useOpenCodePlace();

  return (
    <OpenCodeSheet
      providerId={providerId}
      providerName={providerName}
      title={`Sign in to ${providerName}`}
      place={place}
      viewKey={signIn.stage}
      turn={signIn.stage === "done"}
      status={footer.status}
      actions={footer.actions}
      onClose={finish}
    >
      {choosing ? (
        <SignInMethodRows
          label={`Ways to sign in to ${providerName}`}
          rows={lead ? [{ ...lead, action: lead.blocked ? null : "Sign in" }, ...rest] : []}
          more={oauthMore}
        />
      ) : <OpenCodeSignInBody signIn={signIn} />}
    </OpenCodeSheet>
  );
}
