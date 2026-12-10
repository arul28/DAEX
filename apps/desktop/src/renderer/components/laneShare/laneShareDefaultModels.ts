import React from "react";
import type { OpenProjectBinding } from "../../../shared/types";
import { logRendererDebugEvent } from "../../lib/debugLog";

/**
 * The model a new Collaborate share may start chats with: the default model
 * of the lane's computer when it is usable, else its first usable one. So
 * picking Collaborate turns on "New chat" without a trip into the Custom pane.
 * Read once per computer per window; [] until it answers or when none is usable.
 */
const cache = new Map<string, Promise<string[]>>();

function readDefaultModels(pin: OpenProjectBinding): Promise<string[]> {
  const cached = cache.get(pin.key);
  if (cached) return cached;
  const catalogApi = window.ade?.agentChat?.modelCatalog;
  if (typeof catalogApi !== "function") return Promise.resolve([]);
  const read = catalogApi({}, pin).then((catalog) => {
    let first: string | null = null;
    for (const group of catalog?.groups ?? []) {
      for (const provider of group.providers ?? []) {
        for (const subsection of provider.subsections ?? []) {
          for (const model of subsection.models ?? []) {
            const id = model.isAvailable ? model.id?.trim() : "";
            if (!id) continue;
            if (model.isDefault) return [id];
            first ??= id;
          }
        }
      }
    }
    return first ? [first] : [];
  }).catch((error: unknown) => {
    cache.delete(pin.key);
    logRendererDebugEvent("lane_share.default_models_failed", { error: error instanceof Error ? error.message : String(error) });
    return [];
  });
  cache.set(pin.key, read);
  return read;
}

export function useLaneShareDefaultModels(pin: OpenProjectBinding | null): string[] {
  const [models, setModels] = React.useState<string[]>([]);
  const pinKey = pin?.key ?? null;
  React.useEffect(() => {
    setModels([]);
    if (!pin) return;
    let live = true;
    void readDefaultModels(pin).then((ids) => { if (live) setModels(ids); });
    return () => { live = false; };
    // `pinKey` carries the pin's identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinKey]);
  return models;
}
