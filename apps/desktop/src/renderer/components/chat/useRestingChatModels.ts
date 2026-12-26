import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { mergeCloudRestingModels, type CloudRestingModel } from "../../../shared/cloudSavedModels";
import type { OpenProjectBinding } from "../../../shared/types";
import {
  cloudComputerModelsAddressOfPin,
  loadCloudComputerModels,
  noteCloudComputerAwake,
  useCloudComputerModels,
  type CloudComputerModelsAddress,
} from "../../state/cloudComputerModels";
import { useCloudModelCatalog } from "../../state/cloudModelCatalog";
import { subscribeSavedChatLocations } from "../../state/cloudSavedChats";
import { rememberAccountModels } from "../shared/ModelPicker/modelCatalog";
import type { AccountModelsSource } from "../shared/ModelPicker/ModelPickerContent";
import { restingMentionAddress } from "./cloudMentionSnapshotCache";

/** `<machine>\n<project>`, so a render compares an address by value. */
function addressKeyOf(address: CloudComputerModelsAddress | null): string | null {
  return address ? `${address.machineKey}\n${address.projectKey}` : null;
}

function addressOf(key: string | null): CloudComputerModelsAddress | null {
  const [machineKey, projectKey] = key?.split("\n") ?? [];
  return machineKey && projectKey ? { machineKey, projectKey } : null;
}

/**
 * The models of a chat whose DAEX Cloud computer can't be asked (it is asleep
 * or deleted), for the chat's model picker, its "@" menu and its handoff: what
 * the computer last said it runs (`cloudComputerModels.ts`), with DAEX Cloud's
 * own list where the computer's may lack some (`mergeCloudRestingModels`). The
 * chat's own model and its preset's are always there.
 *
 * The computer's list is read only when a person opens the picker or the menu
 * (`source.read`). Nothing here wakes the computer.
 */
export function useRestingChatModels(args: {
  sessionId: string | null;
  /** The chat's computer is asleep or deleted. */
  away: boolean;
  /** The pane is on screen: a hidden one reads nothing. */
  visible: boolean;
  scopeKey: string;
  pin: OpenProjectBinding | null;
  /** The model the chat runs on. */
  currentModelId: string | null;
  /** The composer's pick, when the person changed it. */
  pickedModelId: string | null;
  /** The model of the Custom preset the chat runs on. */
  presetModelId: string | null;
}): {
  /** Null while the computer can be asked itself, and while no list is here yet. */
  models: CloudRestingModel[] | null;
  /** Null while the computer can be asked itself. */
  source: AccountModelsSource | null;
} {
  const { sessionId, away, visible, scopeKey, pin, currentModelId, pickedModelId, presetModelId } = args;
  // The chat's saved copy names the project as the computer saved it. A computer
  // that went to sleep just now has none here yet: its connection says the same.
  const pinAddressKey = away ? addressKeyOf(cloudComputerModelsAddressOfPin(pin)) : null;
  const readAddressKey = useCallback(
    () => (away ? addressKeyOf(sessionId ? restingMentionAddress(sessionId) : null) ?? pinAddressKey : null),
    [away, pinAddressKey, sessionId],
  );
  const addressKey = useSyncExternalStore(subscribeSavedChatLocations, readAddressKey, readAddressKey);
  const address = useMemo(() => addressOf(addressKey), [addressKey]);
  const { saved, signIns, waiting } = useCloudComputerModels(address);
  const { catalog } = useCloudModelCatalog(away && visible);

  // The model trigger and the effort control look a model up by its id alone.
  const savedModels = saved?.models;
  useLayoutEffect(() => {
    if (savedModels) rememberAccountModels(scopeKey, savedModels);
  }, [savedModels, scopeKey]);

  // This chat's computer woke up here: its next sleep has a new list to read.
  const restedRef = useRef<{ sessionId: string | null; address: CloudComputerModelsAddress } | null>(null);
  useEffect(() => {
    if (address) restedRef.current = { sessionId, address };
    else if (!away && restedRef.current?.sessionId === sessionId) {
      noteCloudComputerAwake(restedRef.current.address);
      restedRef.current = null;
    }
  }, [address, away, sessionId]);

  const models = useMemo(() => (away && (saved || catalog)
    ? mergeCloudRestingModels({
        saved,
        catalog,
        signIns,
        currentModelId,
        presetModelIds: [pickedModelId, presetModelId].filter((id) => id != null),
      })
    : null), [away, catalog, currentModelId, pickedModelId, presetModelId, saved, signIns]);

  const read = useCallback(async () => (address ? (await loadCloudComputerModels(address)).whole : false), [address]);
  // Neither list has a new key's models: only the computer can ask OpenRouter for them.
  const openRouterAfterStart = signIns.some((signIn) => signIn.id === "openrouter" && signIn.saved
      && signIn.savedAt != null && signIn.savedAt > (saved?.savedAt ?? 0))
    && !models?.some((model) => model.source === "openrouter");
  const source = useMemo(
    () => (away ? { read, loading: waiting && !saved, openRouterAfterStart } : null),
    [away, openRouterAfterStart, read, saved, waiting],
  );
  return { models, source };
}
