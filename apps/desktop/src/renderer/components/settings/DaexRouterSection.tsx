import React, { useEffect, useMemo, useState } from "react";
import { Path, X } from "@phosphor-icons/react";
import {
  DAEX_ROUTER_ROUTABLE_PROVIDERS,
  type DaexRouterProvider,
  type DaexRouterSettings,
} from "../../../shared/daexRouter";
import { CHAT_PROVIDER_IDS } from "../../../shared/types/chat";
import { MODEL_REGISTRY, type ProviderFamily } from "../../../shared/modelRegistry";
import { daexRouterSupport } from "../../../shared/providerCapabilities";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import { BRAND } from "../../../shared/brand";
import {
  daexRouterSettingsAvailable,
  hydrateDaexRouterSettings,
  setDaexRouterSettings,
  useDaexRouterSettings,
} from "../../lib/daexRouterSettings";
import { showToast } from "../app/toast/toastStore";
import { ProviderLogo } from "../shared/ProviderLogos";
import { useProviderAuthStatus, type familiesFromStatus } from "../shared/ModelPicker/useProviderAuthStatus";
import { useSettingsMachineScope } from "./SettingsMachineScope";
import { ModernRow, ModernRows, ModernSection, SettingsTextField, SettingsToggle } from "./primitives";

const ROUTER_NAME = `${BRAND.NAME} Router`;

/** Router app -> the model picker's sign-in family. */
const AUTH_FAMILY: Record<DaexRouterProvider, ProviderFamily> = {
  claude: "anthropic",
  codex: "openai",
  opencode: "opencode",
  cursor: "cursor",
  antigravity: "antigravity",
};

type BlockOption = { id: string; label: string };

/**
 * Models a person can block by name. Router matches a blocked id by the bare
 * model id in every app (`blockedMatches` in the planner), so one entry per
 * bare id.
 */
function blockOptions(): BlockOption[] {
  const families = new Set<ProviderFamily>(Object.values(AUTH_FAMILY));
  const byId = new Map<string, string>();
  for (const model of MODEL_REGISTRY) {
    if (!families.has(model.family)) continue;
    const id = model.providerModelId.trim().toLowerCase();
    if (id && !byId.has(id)) byId.set(id, model.displayName);
  }
  return [...byId].map(([id, label]) => ({ id, label }));
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

/**
 * DAEX Router's account-wide settings, under the provider list in Providers: the
 * apps Router may pick (all on means every routable app, now and later), each
 * with its sign-in state on the machine these Settings show, the apps it does
 * not route yet, and models it must never pick.
 *
 * The lists are one row in the account store (`window.ade.router`), so they
 * take no machine scope: the laptop, the phone and a cloud lane read the same
 * answer. Only the sign-in line is the machine's (the Settings machine pin).
 */
export function DaexRouterSection({
  signedIn,
}: {
  /** Sign-in per family on the shown machine; null while it loads. The Providers page passes its own read. */
  signedIn: ReturnType<typeof familiesFromStatus> | null;
}) {
  const { settings, loaded } = useDaexRouterSettings();
  const available = daexRouterSettingsAvailable();
  const { machineName, isThisMachine } = useSettingsMachineScope();
  const machine = isThisMachine ? "this computer" : machineName;
  const [blockDraft, setBlockDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    void hydrateDaexRouterSettings();
    const onFocus = () => { void hydrateDaexRouterSettings(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const notRoutedLine = useMemo(() => {
    const notRouted = CHAT_PROVIDER_IDS.filter((provider) => !(DAEX_ROUTER_ROUTABLE_PROVIDERS as readonly string[]).includes(provider));
    const selfRouting: string[] = [];
    const unscored: string[] = [];
    for (const provider of notRouted) {
      const support = daexRouterSupport(provider, "chat");
      const reason = support?.level === "none" ? support.reason : "";
      (/own auto routing/i.test(reason) ? selfRouting : unscored).push(providerDisplayLabel(provider, provider));
    }
    const parts = [];
    if (unscored.length) parts.push(`Router doesn't pick ${joinNames(unscored)} yet: it has no scores or plan readings for them.`);
    if (selfRouting.length) parts.push(`${joinNames(selfRouting)} ${selfRouting.length === 1 ? "routes" : "route"} itself.`);
    parts.push("You can still pick their models yourself.");
    return parts.join(" ");
  }, []);

  const options = useMemo(blockOptions, []);
  const labelFor = useMemo(() => new Map(options.map((option) => [option.id, option.label])), [options]);

  const save = (next: DaexRouterSettings) => {
    void setDaexRouterSettings(next).then((error) => {
      if (!error) return;
      showToast({ tone: "error", title: `Couldn't change ${ROUTER_NAME}`, message: error });
    });
  };

  const chosen = new Set<DaexRouterProvider>(settings.apps ?? DAEX_ROUTER_ROUTABLE_PROVIDERS);

  const setApp = (provider: DaexRouterProvider, on: boolean) => {
    const next = DAEX_ROUTER_ROUTABLE_PROVIDERS.filter((entry) => (entry === provider ? on : chosen.has(entry)));
    if (next.length === 0) {
      showToast({ tone: "warning", title: "Router needs at least one app", message: "Keep one app on, or pick a model yourself instead of Router." });
      return;
    }
    // Every app on is "every app": a routable app added later is allowed too.
    save({ ...settings, apps: next.length === DAEX_ROUTER_ROUTABLE_PROVIDERS.length ? null : next });
  };

  const blocked = new Set(settings.blockedModels.map((id) => id.toLowerCase()));

  const block = (raw: string) => {
    const id = raw.trim();
    setBlockDraft("");
    setPickerOpen(false);
    if (!id || blocked.has(id.toLowerCase())) return;
    save({ ...settings, blockedModels: [...settings.blockedModels, id] });
  };

  const removeBlocked = (id: string) => {
    save({ ...settings, blockedModels: settings.blockedModels.filter((entry) => entry !== id) });
  };

  const query = blockDraft.trim().toLowerCase();
  const matches = options
    .filter((option) => !blocked.has(option.id))
    .filter((option) => !query || option.label.toLowerCase().includes(query) || option.id.includes(query))
    .slice(0, 8);
  const exact = options.some((option) => option.id === query);

  const disabled = !available || !loaded;
  const signInLine = (provider: DaexRouterProvider): string => {
    if (!signedIn) return "Checking sign-in…";
    return signedIn[AUTH_FAMILY[provider]] === "ok"
      ? `Signed in on ${machine}.`
      : `Not signed in on ${machine}, so Router skips it there.`;
  };

  return (
    <ModernSection
      group={ROUTER_NAME}
      anchor="daex-router"
      title={ROUTER_NAME}
      hint={`Turn on ${ROUTER_NAME} at the bottom of the model picker. The model you pick runs the chat. ${ROUTER_NAME} moves the chat to another plan when yours runs out, runs reviews and research that edit nothing on a cheaper model in the same app (Claude chats), and gives long, simple work (setup, installs, test runs) to cheaper helper models in the apps below. These choices follow your account to every computer.`}
      icon={<Path size={16} weight="bold" />}
      tone="violet"
    >
      <ModernRows>
        {!available ? (
          <ModernRow
            title="Not available here"
            hint={`This version of ${BRAND.NAME} can't read Router settings yet.`}
          />
        ) : null}
        {DAEX_ROUTER_ROUTABLE_PROVIDERS.map((provider) => {
          const on = chosen.has(provider);
          const name = providerDisplayLabel(provider, provider);
          return (
            <ModernRow
              key={provider}
              anchor={provider === DAEX_ROUTER_ROUTABLE_PROVIDERS[0] ? "daex-router-apps" : undefined}
              leading={<ProviderLogo family={provider} size={18} />}
              title={name}
              hint={on ? signInLine(provider) : "Off: Router never picks it."}
              control={(
                <SettingsToggle
                  label={`Let Router use ${name}`}
                  checked={on}
                  disabled={disabled}
                  onChange={(next) => setApp(provider, next)}
                />
              )}
            />
          );
        })}
        <ModernRow
          anchor="daex-router-blocked"
          title="Blocked models"
          hint="Router never uses these as helpers or backup plans, in any app. A model you pick yourself still runs."
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
            {settings.blockedModels.length > 0 ? (
              <div data-daex-router-blocked="" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {settings.blockedModels.map((id) => (
                  <span
                    key={id}
                    title={id}
                    className="inline-flex items-center gap-1 rounded-md border border-fg/[0.08] bg-fg/[0.03] py-0.5 pl-2 pr-1 text-[12px] text-fg/85"
                  >
                    {labelFor.get(id.toLowerCase()) ?? <span className="font-mono text-[11px]">{id}</span>}
                    <button
                      type="button"
                      aria-label={`Unblock ${labelFor.get(id.toLowerCase()) ?? id}`}
                      disabled={disabled}
                      onClick={() => removeBlocked(id)}
                      className="inline-flex h-4 w-4 items-center justify-center rounded text-muted-fg/70 hover:bg-fg/[0.08] hover:text-fg"
                    >
                      <X size={10} weight="bold" />
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <div
              style={{ maxWidth: 420 }}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setPickerOpen(false);
              }}
            >
              <SettingsTextField
                value={blockDraft}
                onChange={(next) => { setBlockDraft(next); setPickerOpen(true); }}
                placeholder="Search a model to block"
                ariaLabel="Model to block"
                disabled={disabled}
                autoComplete="off"
                spellCheck={false}
                onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
                  if (event.key === "Escape") { setPickerOpen(false); return; }
                  if (event.key !== "Enter") return;
                  event.preventDefault();
                  // Enter takes the top match; a typed id with no match blocks as typed (OpenCode's many models).
                  const top = matches[0];
                  block(top ? top.id : blockDraft);
                }}
              />
              {pickerOpen && !disabled && (matches.length > 0 || (query && !exact)) ? (
                <div
                  role="listbox"
                  aria-label="Models to block"
                  data-daex-router-block-options=""
                  className="mt-1 overflow-hidden rounded-md border border-fg/[0.1] bg-fg/[0.03]"
                >
                  {matches.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      role="option"
                      aria-selected={false}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => block(option.id)}
                      className="flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-[12px] text-fg/85 hover:bg-fg/[0.06]"
                    >
                      <span>{option.label}</span>
                      <span className="font-mono text-[11px] text-muted-fg/60">{option.id}</span>
                    </button>
                  ))}
                  {query && !exact && matches.length === 0 ? (
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => block(blockDraft)}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-fg/85 hover:bg-fg/[0.06]"
                    >
                      Block <span className="font-mono text-[11px]">{blockDraft.trim()}</span> by its model id
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </ModernRow>
        <ModernRow anchor="daex-router-not-routed" title="Not routed yet" hint={notRoutedLine} />
      </ModernRows>
    </ModernSection>
  );
}

/** The web client's Providers tab has no provider status of its own, so this reads it. */
export function WebDaexRouterSection() {
  const { pin } = useSettingsMachineScope();
  const auth = useProviderAuthStatus({ runtimePin: pin });
  return <DaexRouterSection signedIn={auth.loaded ? auth.status : null} />;
}
