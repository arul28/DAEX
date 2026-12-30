/**
 * The top of OpenCode's DAEX Cloud tab: its own plans, then the way to other
 * providers. API keys have their own page. The older OpenRouter key that DAEX
 * Cloud keeps for OpenCode and Pi shows only while one is saved; Pi's page adds one.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { SignIn } from "@phosphor-icons/react";
import { BRAND } from "../../../../../shared/brand";
import { CLOUD_SIGN_INS } from "../../../../../shared/cloudSignIns";
import { plainErrorText } from "../../../../lib/plainError";
import { accountReadStamp, isAccountReadCurrent, useAccountScope } from "../../../../state/accountScopedStorage";
import { Banner } from "../../../ui/notice/Banner";
import { OpenCodePlans } from "../opencode/OpenCodeServices";
import { OpenCodeTile } from "../opencode/OpenCodeTile";
import { useOpenApiKeysPage } from "../opencode/openCodeConsoleKey";
import "../opencode/openCodeAccounts.css";
import { CloudKeyDialog } from "./CloudKeyDialog";

const OPENROUTER = CLOUD_SIGN_INS.find((entry) => entry.id === "openrouter")!;

/** DAEX Web reads the account server itself; the desktop app goes through its own brain. */
async function readOpenRouter(): Promise<boolean | null> {
  const web = window.ade?.cloudLaunches;
  if (web) {
    const list = await web.signIns();
    if (list.unknown) throw new Error(`${BRAND.NAME} couldn't read your saved keys.`);
    return list.signIns.some((entry) => entry.id === OPENROUTER.id && entry.saved);
  }
  const status = await window.ade?.cloud?.cloudSignInStatus?.();
  return status ? status.saved.some((entry) => entry.id === OPENROUTER.id && entry.saved) : null;
}

async function writeOpenRouter(key: string | null): Promise<void> {
  const web = window.ade?.cloudLaunches;
  const cloud = window.ade?.cloud;
  if (web) await (key === null ? web.removeSignIn(OPENROUTER.id) : web.saveSignIn(OPENROUTER.id, key));
  else if (key === null && cloud?.cloudSignInRemove) await cloud.cloudSignInRemove(OPENROUTER.id);
  else if (key !== null && cloud?.cloudSignInSaveKey) await cloud.cloudSignInSaveKey(OPENROUTER.id, key);
  else throw new Error(`Update ${BRAND.NAME} to change this key.`);
}

export function OpenCodeCloudKeys() {
  const openApiKeys = useOpenApiKeysPage();
  const owner = useAccountScope();
  const [saved, setSaved] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const requestRef = useRef(0);
  const reload = useCallback(async () => {
    const request = ++requestRef.current;
    const stamp = accountReadStamp();
    const current = () => request === requestRef.current && isAccountReadCurrent(stamp);
    setError(null);
    try {
      const next = await readOpenRouter();
      if (current()) setSaved(next);
    } catch (err) {
      if (current()) setError(plainErrorText(err, `${BRAND.NAME} couldn't read your saved keys.`));
    }
  }, []);
  useEffect(() => {
    setSaved(null);
    setEditing(false);
    void reload();
    return () => { requestRef.current += 1; };
  }, [owner, reload]);
  const write = async (key: string | null) => {
    await writeOpenRouter(key);
    await reload();
  };

  return (
    <>
      <OpenCodePlans cloud where={BRAND.CLOUD_NAME} />
      <section className="kit-card" aria-label="Other providers">
        <header className="kit-card-head ade-oc-plans-head">
          <SignIn size={14} aria-hidden />
          Other providers
          <button type="button" className="kit-btn" data-size="sm" onClick={() => openApiKeys()}>Manage API keys</button>
        </header>
        <div className="kit-card-body ade-oc-providers">
          <p className="ade-oc-intro">Use OpenAI, Anthropic, OpenRouter and others with an API key.</p>
          {error ? (
            <Banner layout="inline" model={{
              id: "opencode-cloud-keys", tone: "warning", title: error,
              actions: [{ label: "Try again", variant: "secondary", onClick: () => void reload() }],
            }} />
          ) : null}
          {saved ? (
            <div className="ade-oc-tiles">
              <OpenCodeTile id="openrouter" name="OpenRouter" line="Shared with Pi" state="Key saved" label="Edit the OpenRouter key" onOpen={() => setEditing(true)} />
            </div>
          ) : null}
        </div>
      </section>
      {editing ? (
        <CloudKeyDialog
          label="OpenRouter"
          keyName={OPENROUTER.keyName}
          keyUrl={OPENROUTER.keyUrl ?? null}
          saved
          description="OpenCode and Pi use it on every cloud computer."
          save={write}
          remove={() => write(null)}
          onClose={() => setEditing(false)}
        />
      ) : null}
    </>
  );
}
