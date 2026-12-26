import { useEffect, useRef, useState } from "react";
import { codexPlanIncludesVoice } from "../../../shared/codexVoice";
import type { AiSettingsStatus } from "../../../shared/types";
import {
  AI_STATUS_CACHE_INVALIDATED_EVENT,
  AI_STATUS_CACHE_UPDATED_EVENT,
  aiStatusRootMatches,
  aiStatusUpdatedRoot,
  getAiStatusCached,
  peekAiStatusCached,
  type AiStatusCacheInvalidatedEventDetail,
} from "../../lib/aiDiscoveryCache";
import { isWebClientMode } from "../../lib/webClientMode";
import { selectActiveProjectRoot, useAppStore } from "../../state/appStore";

/** Whether a call can run on the person's ChatGPT sign-in here. Null until the sign-in was read. */
export function useCodexVoiceReady(): boolean | null {
  const web = isWebClientMode();
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const projectBindingKey = projectBinding?.key ?? null;
  const projectBindingRef = useRef(projectBinding);
  projectBindingRef.current = projectBinding;
  const [aiStatus, setAiStatus] = useState<AiSettingsStatus | null>(() => (
    web ? null : peekAiStatusCached(projectRoot, projectBinding)
  ));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (web) return;
    let disposed = false;
    let reqSeq = 0;
    const pin = projectBindingRef.current;
    setAiStatus(peekAiStatusCached(projectRoot, pin));
    setFailed(false);
    const refresh = (revalidate = false) => {
      const seq = ++reqSeq;
      void getAiStatusCached({ projectRoot, pin, ...(revalidate ? { revalidate: true } : {}) }).then((next) => {
        if (!disposed && seq === reqSeq) {
          setAiStatus(peekAiStatusCached(projectRoot, pin) ?? next);
          setFailed(false);
        }
      }).catch(() => {
        if (!disposed && seq === reqSeq) setFailed(true);
      });
    };
    refresh(false);
    const onUpdated = (event: Event) => {
      if (!aiStatusRootMatches(aiStatusUpdatedRoot(event), projectRoot)) return;
      const latest = peekAiStatusCached(projectRoot, pin);
      if (latest && !disposed) {
        reqSeq += 1;
        setAiStatus(latest);
        setFailed(false);
      }
    };
    const onInvalidated = (event: Event) => {
      const detail = (event as CustomEvent<AiStatusCacheInvalidatedEventDetail | undefined>).detail;
      if (detail && !detail.allProjects && !aiStatusRootMatches(detail.projectRoot, projectRoot)) return;
      refresh(false);
    };
    const onFocus = () => { refresh(true); };
    window.addEventListener(AI_STATUS_CACHE_UPDATED_EVENT, onUpdated);
    window.addEventListener(AI_STATUS_CACHE_INVALIDATED_EVENT, onInvalidated);
    window.addEventListener("focus", onFocus);
    return () => {
      disposed = true;
      window.removeEventListener(AI_STATUS_CACHE_UPDATED_EVENT, onUpdated);
      window.removeEventListener(AI_STATUS_CACHE_INVALIDATED_EVENT, onInvalidated);
      window.removeEventListener("focus", onFocus);
    };
  }, [projectBindingKey, projectRoot, web]);

  if (web) return false;
  if (!aiStatus) return failed ? false : null;
  const account = aiStatus.providerConnections?.codex;
  return aiStatus.availableProviders.codex === true
    && (!account || (account.authAvailable && (!account.signInState || account.signInState === "signed-in")))
    && codexPlanIncludesVoice(account?.accountPlan);
}
