/**
 * OpenCode's own ways to sign in, made readable: a clean name, what happens,
 * the one to suggest first, and which ones fold away. OpenCode names them for
 * a terminal ("Login with GitLab (OAuth)", "Codex browser (legacy)").
 */
import type { ReactNode } from "react";
import { Browser, CloudCheck, Password } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { isDeviceCodeSignIn } from "../../../../../shared/opencodeOAuth";
import type { OpenCodeProviderAuthMethod } from "../../../../../shared/types/config";
import type { SignInMethodRow } from "../SignInMethodRows";
import type { OpenCodeHostSignIn } from "./openCodeHostSignIn";

const LEGACY = /\blegacy\b/iu;
const CODE_PROVIDER_IDS: ReadonlySet<string> = new Set(["xai", "github-copilot"]);

const CLOUD_METHOD_NAMES: Record<string, string> = {
  "google-adc": "Google Cloud login",
  "aws-profile": "AWS profile",
  "azure-cli": "Azure CLI login",
  "claude-login": "Claude Code login",
};

export function cloudMethodName(methodId: string | undefined): string {
  return CLOUD_METHOD_NAMES[methodId ?? ""] ?? "Cloud login";
}

/** "Login with GitLab (OAuth)" reads "Sign in with GitLab". */
function plainLabel(label: string, providerName: string): string {
  const name = label
    .replace(/\s*\((?:legacy|oauth|browser|external browser)\)/giu, "")
    .replace(/^log ?in with\b/iu, "Sign in with")
    .trim();
  return !name || /^oauth$/iu.test(name) ? `Sign in with ${providerName}` : name;
}

/** "OpenAI's". A name too long for a one-line row is just the provider. */
export function providerPossessive(providerName: string): string {
  const owner = providerName.length > 28 ? "the provider" : providerName;
  return /s$/iu.test(owner) ? `${owner}'` : `${owner}'s`;
}

/** Each method's readable name, by index. OpenCode's own label stays where two would read the same. */
function openCodeMethodNames(
  methods: readonly OpenCodeProviderAuthMethod[],
  providerName: string,
): string[] {
  const names = methods.map((method) => plainLabel(method.label, providerName));
  return names.map((name, index) => (names.indexOf(name) === names.lastIndexOf(name) ? name : methods[index]!.label));
}

type Entry = { row: SignInMethodRow; legacy: boolean };

/**
 * The rows for a provider's browser and cloud sign-ins. `rows` starts with the
 * one to suggest; ways that cannot finish from this screen come last. `more`
 * holds the ones OpenCode calls legacy, unless nothing newer works here.
 */
export function openCodeMethodRows({
  providerId,
  providerName,
  methods,
  hostSignIn,
  machineLabel,
  disabled,
  onPick,
}: {
  providerId: string;
  providerName: string;
  /** The provider's full list; indexes are OpenCode's. */
  methods: readonly OpenCodeProviderAuthMethod[];
  hostSignIn: Pick<OpenCodeHostSignIn, "isBlocked">;
  /** The computer inside a sentence ("this computer", "Mac Studio"). */
  machineLabel: string;
  disabled: boolean;
  onPick: (index: number) => void;
}): { rows: SignInMethodRow[]; more: SignInMethodRow[] } {
  const names = openCodeMethodNames(methods, providerName);
  const entries: Entry[] = methods.flatMap((method, index): Entry[] => {
    if (method.type !== "oauth" && method.type !== "cloud") return [];
    let icon: ReactNode;
    let line: string;
    if (method.type === "cloud") {
      icon = <CloudCheck size={17} />;
      line = `Uses the ${cloudMethodName(method.methodId)} already on ${machineLabel}. ${BRAND.NAME} stores no key.`;
    } else if (isDeviceCodeSignIn(method.label) || CODE_PROVIDER_IDS.has(providerId)) {
      icon = <Password size={17} />;
      line = `Gives you a code for ${providerPossessive(providerName)} page.`;
    } else {
      icon = <Browser size={17} />;
      line = `Opens ${providerPossessive(providerName)} page in your browser.`;
    }
    return [{
      legacy: LEGACY.test(method.label),
      row: {
        id: String(index),
        icon,
        name: names[index]!,
        line,
        blocked: hostSignIn.isBlocked(method)
          ? `Works in the ${BRAND.NAME} desktop app. A web page can't finish it.`
          : null,
        disabled,
        onPick: () => onPick(index),
      },
    }];
  });
  const usable = (entry: Entry) => !entry.row.blocked;
  const current = entries.filter((entry) => !entry.legacy);
  const legacy = entries.filter((entry) => entry.legacy);
  const promoted = current.some(usable) ? [] : legacy.filter(usable);
  const rows = [...current.filter(usable), ...promoted, ...current.filter((entry) => !usable(entry))];
  const more = legacy.filter((entry) => !promoted.includes(entry));
  return { rows: rows.map((entry) => entry.row), more: more.map((entry) => entry.row) };
}
