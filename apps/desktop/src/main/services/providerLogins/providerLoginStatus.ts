/**
 * The sync's status (`provider_logins.status`): this computer's capture,
 * the account's sign-ins, each provider's state here, and on a cloud
 * computer what apply wrote. Also checks the local Copilot and
 * Muse logins, including the GitHub CLI status for Copilot.
 * Returns no token, key, file content or hash.
 */

import { inspectAntigravityCredentials } from "../ai/antigravityAuth";
import { antigravityAccountLabel } from "../ai/antigravityStatusEmail";
import { readAgentCliSavedLogin } from "../ai/authDetector";
import {
  isProviderLoginProvider,
  type ProviderLoginApplied,
  type ProviderLoginLocalState,
  type ProviderLoginProvider,
  type ProviderLoginProviderStatus,
  type ProviderLoginStatus,
} from "../../../shared/types/providerLogins";
import { PROVIDER_LOGIN_CARRY } from "./providerLoginCarry";
import { createGhCliStatus } from "./providerLoginGhCli";
import { originId } from "./providerLoginPayload";
import { APPLY_MESSAGES, accountGithubLogin, accountGithubVaultSummary, isSavedKeySource, LOCAL_MESSAGES, LOCAL_STATE_RANK, OFF_MESSAGES, type SyncShared } from "./providerLoginSyncShared";
import { BRAND } from "../../../shared/brand";

export function createStatus(s: SyncShared) {
  const { deps, ctx, localStates, applyStates, ownerOff, jobs } = s;
  const { cloudSetting, captureOffReason, loadState, signInsFromVault } = s;

  const ghCliStatus = createGhCliStatus(s);

  async function status(provider?: ProviderLoginProvider | null): Promise<ProviderLoginStatus> {
    const off = await captureOffReason();
    const vault = deps.staticOff ? null : deps.vault();
    const machine = deps.staticOff ? null : deps.machine();
    const setting = cloudSetting();
    const origin12 = machine ? originId(machine.machineKey) : null;
    const signIns = signInsFromVault(deps.accountUserId() ? vault : null, origin12, setting, machine?.deviceId ?? null, true)
      .filter((signIn) => !provider || signIn.provider === provider);
    const accountUserId = deps.staticOff ? null : deps.accountUserId();
    const writtenBack = accountUserId ? loadState(accountUserId).writtenBack ?? {} : {};
    const ghCli = !provider || provider === "copilot" ? await ghCliStatus() : null;
    const ownLogins = new Map<ProviderLoginProvider, NonNullable<ProviderLoginProviderStatus["ownLogin"]>>(await Promise.all((["copilot", "muse"] as const)
      .filter((own) => !deps.cloudComputer && (!provider || provider === own))
      .map(async (own) => {
        const { signedIn, account } = await readAgentCliSavedLogin(own, ctx.env);
        return [own as ProviderLoginProvider, { signedIn, account: account ?? null }] as const;
      })));
    if (!deps.cloudComputer && (!provider || provider === "antigravity")) {
      const disk = await inspectAntigravityCredentials(ctx.env, { cachedKeysOnly: true, homeDir: ctx.homeDir, platform: ctx.platform });
      const { accountEmail } = antigravityAccountLabel(disk.authenticated, disk.effectiveMethod, false, ctx.homeDir);
      ownLogins.set("antigravity", {
        signedIn: disk.authenticated, account: accountEmail,
        authUnknown: disk.authUnknown ?? false, effectiveMethod: disk.effectiveMethod,
      });
    }
    const providers = PROVIDER_LOGIN_CARRY
      .filter((row) => !provider || row.provider === provider)
      .map((row) => {
        const slots = [...(localStates.get(row.provider)?.values() ?? [])];
        let best = slots.sort((left, right) => LOCAL_STATE_RANK.indexOf(left.state) - LOCAL_STATE_RANK.indexOf(right.state))[0]
          ?? { state: "not_checked" as ProviderLoginLocalState, key: null };
        if (off || row.carry !== "carried") best = { state: "not_checked", key: null };
        if ((best.state === "not_signed_in" || best.state === "not_checked") && row.carry !== "never" && row.osStore?.(ctx)) {
          best = { state: "os_store", key: null };
        }
        let message = row.carry === "carried" && best.state !== "not_checked" ? LOCAL_MESSAGES[best.state] : row.message;
        const back = best.state === "written_back" && best.key ? writtenBack[best.key] ?? null : null;
        if (back) message = `Renewed by ${back.renewedBy}. ${BRAND.NAME} wrote the newer copy into the login file here.`;
        return {
          provider: row.provider,
          carry: row.carry,
          message,
          local: {
            state: best.state,
            key: best.key,
            ...(back ? { writtenBack: { at: new Date(back.at).toISOString(), renewedBy: back.renewedBy } } : {}),
          },
          ...(row.provider === "copilot" && ghCli ? { ghCli } : {}),
          ...(ownLogins.has(row.provider) ? { ownLogin: ownLogins.get(row.provider) } : {}),
          ...(row.provider === "copilot" ? { gitHubLogin: Boolean(vault && accountUserId && accountGithubLogin(vault)) } : {}),
        };
      });
    return {
      thisComputer: {
        capture: off ? "off" : "on",
        reason: off,
        message: off ? OFF_MESSAGES[off] : null,
        label: machine?.label ?? null,
        cloudComputer: deps.cloudComputer,
        lastPassAt: s.lastPassAt ? new Date(s.lastPassAt).toISOString() : null,
      },
      cloud: { enabled: setting.enabled, inUse: { ...setting.inUse } },
      signIns,
      providers,
      offHere: jobs.offHereStatus(accountUserId, vault).filter((entry) => !provider || entry.provider === provider),
      ...(!provider ? { gitHub: vault && accountUserId ? accountGithubVaultSummary(vault) : { ghCli: false, pat: false } } : {}),
      applied: deps.cloudComputer && !deps.staticOff ? appliedStatus(provider ?? null) : null,
    };
  }

  function appliedStatus(provider: ProviderLoginProvider | null): ProviderLoginApplied[] {
    const entries = s.appliedCache?.applied ?? {};
    const places = [...new Set([...applyStates.keys(), ...Object.keys(entries)])]
      .filter((place) => entries[place]?.provider !== "opencode" || isSavedKeySource(entries[place]?.source))
      .sort();
    return places
      .map((place): ProviderLoginApplied => {
        const placeProvider = place.startsWith("pi:") ? "pi" : place;
        const entry = entries[place] ?? null;
        const local = applyStates.get(place) ?? { state: entry ? "applied" as const : "none" as const, key: entry?.source ?? null };
        return {
          place,
          provider: isProviderLoginProvider(placeProvider) ? placeProvider : null,
          state: local.state,
          key: local.key,
          accessOnly: entry?.accessOnly ?? false,
          renewalSafe: entry?.renewalSafe ?? true,
          appliedAt: entry ? new Date(entry.appliedAt).toISOString() : null,
          message: APPLY_MESSAGES[local.state],
          ownerOff: ownerOff.has(place) ? { ownerLabel: ownerOff.get(place)!.ownerLabel, at: new Date(ownerOff.get(place)!.at).toISOString() } : null,
        };
      })
      .filter((entry) => !provider || entry.provider === provider);
  }

  return { status };
}
