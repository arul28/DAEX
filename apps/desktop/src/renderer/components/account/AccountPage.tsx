import { useCallback, useMemo, type CSSProperties } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { ArrowLeft, ArrowRight, CircleNotch, Question, WarningCircle } from "@phosphor-icons/react";
import {
  COLORS,
  RADII,
  SANS_FONT,
  cardStyle,
  outlineButton,
  primaryButton,
} from "../lanes/laneDesignTokens";
import {
  accountProviderCaption,
  accountSessionState,
  accountSessionTitle,
  fetchAccountStatus,
  useAccountStatus,
  type AdeAccountSessionState,
} from "../../lib/account";
import { isWebClientMode } from "../../lib/webClientMode";
import { openExternalUrl } from "../../lib/openExternal";
import { useAppStore } from "../../state/appStore";
import { useProjectMachines } from "../../state/projectMachines";
import { docs } from "../../onboarding/docsLinks";
import { BrainRepairButton } from "../settings/BrainRepairButton";
import { SmartTooltip } from "../ui/SmartTooltip";
import { YouSky } from "../settings/general/YouSky";
import {
  SettingsMachinesContext,
  settingsMachineNames,
  type SettingsMachinesValue,
} from "../settings/machines/settingsMachinesContext";
import { resolveSettingsTab } from "../settings/settingsManifest";
import { ModernPage, SettingsMore } from "../settings/primitives";
import { AccountDetailsRows } from "./AccountDetailsRows";
import { AnotherDeviceSignInPanel } from "./AnotherDeviceSignInPanel";
import { phoneScreenDisclosure } from "../../lib/accountLogin";
import { useSignInFlow } from "./useSignInFlow";
import { YourMacsCard } from "./YourMacsCard";
import { AdeWordmark } from "../ui/AdeWordmark";
import { BRAND } from "../../../shared/brand";
import "./accountPage.css";

function accountReturnRoute(state: unknown): string {
  if (!state || typeof state !== "object" || !("returnTo" in state)) return "/work";
  const returnTo = (state as { returnTo?: unknown }).returnTo;
  if (
    typeof returnTo !== "string" ||
    !returnTo.startsWith("/") ||
    returnTo.startsWith("//") ||
    /^\/account(?:[/?#]|$)/.test(returnTo)
  ) {
    return "/work";
  }
  return returnTo;
}

// ---------------------------------------------------------------------------
// Signed-out: the rich sign-in card.
// ---------------------------------------------------------------------------

/** Buttons on a card inside a draggable window region must opt out of the drag. */
const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;

export function SignInCard({
  configured,
  onSignedIn,
  sessionState = "signed_out",
}: {
  configured: boolean;
  onSignedIn: () => void;
  /**
   * Why there is no account here. "unreadable" is the one that must not lead
   * with a sign-in button — the stored session is probably fine and a new one
   * would overwrite it.
   */
  sessionState?: AdeAccountSessionState;
}) {
  const phoneAccess = phoneScreenDisclosure();
  const { phase, error, beginLogin, cancel, busy, unreadable, expired, notice, repair, signInLabel, otherDevice } = useSignInFlow({
    onSignedIn,
    sessionState,
  });
  return (
    <div
      style={{
        display: "flex",
        width: "100%",
        maxWidth: 440,
        flexDirection: "column",
        alignItems: "center",
        gap: 14,
      }}
    >
      <AdeWordmark alt={BRAND.NAME} style={{ height: 30, opacity: 0.95 }} draggable={false} />
      <div
        style={cardStyle({
          padding: 28,
          width: "100%",
          borderRadius: RADII.lg,
          background: COLORS.cardBgSolid,
          backdropFilter: "none",
          WebkitBackdropFilter: "none",
        })}
      >
        <div style={{ textAlign: "center" }}>
          <div style={{ fontFamily: SANS_FONT, fontSize: 19, fontWeight: 700, color: COLORS.textPrimary }}>
            {/*
              One source for the state's own words: `unreadable` and `expired`
              both take their title from the label table, so the header never
              drifts from the notice under it. `signed_out` keeps the call to
              action -- the table's "Signed out" describes the state, but
              this card is where you act on it.
            */}
            {unreadable || expired ? accountSessionTitle(sessionState) : `Sign in to ${BRAND.NAME}`}
          </div>
          {phoneAccess && (
            <div style={{ marginTop: 8, fontSize: 12.5, lineHeight: 1.5, color: COLORS.textSecondary }}>
              {phoneAccess}
            </div>
          )}
          {notice ? (
            <div
              style={{
                marginTop: 8,
                fontFamily: SANS_FONT,
                fontSize: 12.5,
                lineHeight: 1.5,
                color: COLORS.textSecondary,
              }}
            >
              {notice}
            </div>
          ) : null}
        </div>

        {!configured ? (
          <div
            style={{
              marginTop: 20,
              display: "flex",
              gap: 8,
              alignItems: "flex-start",
              padding: "10px 12px",
              borderRadius: RADII.md,
              background: "color-mix(in srgb, var(--color-warning) 10%, transparent)",
              border: "1px solid color-mix(in srgb, var(--color-warning) 26%, transparent)",
              color: COLORS.textSecondary,
              fontFamily: SANS_FONT,
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <WarningCircle size={16} weight="fill" color={COLORS.warning} style={{ flexShrink: 0, marginTop: 1 }} />
            <span>Account sign-in isn't available in this build.</span>
          </div>
        ) : null}

        {unreadable ? (
          // Repair first, sign-in demoted: the fix here is regaining access to
          // the session that already exists, not replacing it.
          <div style={{ marginTop: 22, display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
            {repair.available ? (
              <BrainRepairButton repair={repair} height={40} />
            ) : (
              <button
                type="button"
                onClick={() => void fetchAccountStatus({ force: true })}
                style={outlineButton({ height: 40, fontSize: 13, padding: "0 16px" })}
              >
                Try again
              </button>
            )}
            <button
              type="button"
              className="ade-acct-btn"
              data-variant="ghost"
              disabled={busy || !configured}
              onClick={() => void beginLogin()}
              style={NO_DRAG}
            >
              Sign in anyway
            </button>
          </div>
        ) : otherDevice.prompt ? (
          <div style={{ marginTop: 22, color: COLORS.textPrimary }}>
            <AnotherDeviceSignInPanel prompt={otherDevice.prompt} onCancel={otherDevice.cancel} />
          </div>
        ) : (
          <div style={{ marginTop: 22 }}>
            <button
              type="button"
              disabled={busy || !configured}
              onClick={() => void beginLogin()}
              style={primaryButton({
                width: "100%",
                height: 44,
                fontSize: 14,
                gap: 8,
                opacity: busy || !configured ? 0.55 : 1,
                cursor: busy || !configured ? "not-allowed" : "pointer",
                WebkitAppRegion: "no-drag",
              } as CSSProperties)}
            >
              {busy ? <CircleNotch size={16} weight="bold" className="animate-spin" /> : <ArrowRight size={17} weight="bold" />}
              {signInLabel}
            </button>
            {otherDevice.available ? (
              <button
                type="button"
                className="ade-acct-btn"
                data-variant="ghost"
                disabled={!configured || otherDevice.starting}
                onClick={() => void otherDevice.begin()}
                style={{ ...NO_DRAG, display: "flex", margin: "10px auto 0" }}
              >
                Sign in with your phone or another device
              </button>
            ) : null}
            <div
              style={{
                marginTop: 10,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                color: COLORS.textMuted,
                fontFamily: SANS_FONT,
                fontSize: 11.5,
              }}
            >
              <span>Sign in to use {BRAND.NAME} Relay</span>
              <SmartTooltip content={{ label: `${BRAND.NAME} Relay`, description: `${BRAND.NAME}'s hosted relay pairs this machine with your account so phones and other Macs can reach it.`, docUrl: docs.adeRelay }}>
                <button
                  type="button"
                  aria-label={`Learn about ${BRAND.NAME} Relay`}
                  onClick={() => openExternalUrl(docs.adeRelay)}
                  style={{
                    display: "inline-flex",
                    width: 18,
                    height: 18,
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 0,
                    border: 0,
                    borderRadius: "50%",
                    background: "transparent",
                    color: COLORS.textMuted,
                    cursor: "pointer",
                    WebkitAppRegion: "no-drag",
                  } as CSSProperties}
                >
                  <Question size={13} weight="bold" />
                </button>
              </SmartTooltip>
            </div>
          </div>
        )}

        {phase === "awaiting" ? (
          <div
            style={{
              marginTop: 16,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              padding: "9px 12px",
              borderRadius: RADII.md,
              background: COLORS.recessedBg,
              border: `1px solid ${COLORS.borderMuted}`,
            }}
          >
            <span style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: SANS_FONT, fontSize: 12, color: COLORS.textSecondary }}>
              <CircleNotch size={14} weight="bold" className="animate-spin" />
              Finish signing in in your browser…
            </span>
            <button
              type="button"
              onClick={cancel}
              style={outlineButton({ height: 26, fontSize: 11, padding: "0 10px" })}
            >
              Cancel
            </button>
          </div>
        ) : null}

        {error ? (
          <div style={{ marginTop: 14, fontFamily: SANS_FONT, fontSize: 12, color: COLORS.danger, lineHeight: 1.5 }}>
            {error}
          </div>
        ) : null}
      </div>
    </div>
  );
}


// ---------------------------------------------------------------------------
// Page.
// ---------------------------------------------------------------------------

/**
 * The account with no project open: sign in, or who you are, your computers
 * and sign out. With a project open this is the top page of Settings
 * (`GeneralPage`), built from the same parts.
 */
export function AccountPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const { status, refresh } = useAccountStatus();
  const { machines, thisMachineDeviceName } = useProjectMachines(status.signedIn && !isWebClientMode(), { ownOnly: true });

  const machinesValue = useMemo<SettingsMachinesValue>(() => ({
    machines,
    thisMachineName: thisMachineDeviceName,
    machineNames: settingsMachineNames(machines, thisMachineDeviceName),
    openMachine: (machineId, tab = "machines", page) => {
      const params = new URLSearchParams({ tab });
      if (machineId) params.set("machine", machineId);
      if (page?.provider) params.set("provider", page.provider);
      if (page?.from) params.set("from", page.from);
      if (page?.addAccount) params.set("add", "1");
      if (page?.back) params.set("back", page.back);
      useAppStore.getState().setStandaloneSettingsOpen(true);
      navigate({ pathname: "/settings", search: `?${params.toString()}` });
    },
    openTab: (tab, anchor) => {
      const resolved = resolveSettingsTab(tab);
      if (!resolved) return;
      useAppStore.getState().setStandaloneSettingsOpen(true);
      navigate({ pathname: "/settings", search: `?tab=${encodeURIComponent(resolved)}`, hash: anchor ? `#${anchor}` : "" });
    },
  }), [machines, thisMachineDeviceName, navigate]);

  const goBack = useCallback(() => {
    navigate(accountReturnRoute(location.state), { replace: true });
  }, [location.state, navigate]);

  const backButton = (
    <button
      type="button"
      onClick={goBack}
      style={outlineButton({ alignSelf: "flex-start", height: 30, padding: "0 9px", background: "transparent", border: "none" })}
    >
      <ArrowLeft size={14} weight="bold" />
      Back
    </button>
  );

  return (
    <div style={{ height: "100%", width: "100%", overflowY: "auto", background: COLORS.pageBg }}>
      {status.signedIn ? (
        <div className="ade-acct-standalone">
          {backButton}
          <SettingsMachinesContext.Provider value={machinesValue}>
            <ModernPage>
              <YouSky status={status} line={accountProviderCaption(status)} />
              <YourMacsCard />
              <SettingsMore title="Account"><AccountDetailsRows status={status} /></SettingsMore>
            </ModernPage>
          </SettingsMachinesContext.Provider>
        </div>
      ) : (
        <div
          style={{
            maxWidth: 920,
            margin: "0 auto",
            padding: "36px clamp(20px, 5vw, 40px) 64px",
            display: "flex",
            flexDirection: "column",
            gap: 16,
            minHeight: "100%",
          }}
        >
          {backButton}
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", flex: 1, gap: 16 }}>
            <SignInCard
              configured={status.configured !== false}
              onSignedIn={() => void refresh()}
              sessionState={accountSessionState(status)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

export default AccountPage;
