import {
  descriptorsFromAgentChatModelCatalog,
} from "../shared/ModelPicker/modelCatalog";
import { getSharedRuntimeCatalog } from "../shared/ModelPicker/runtimeCatalogCache";

/**
 * The dynamic model ids the runtime catalog reports for one machine scope
 * (Ollama, LM Studio, OpenCode).
 *
 * Always read the composer's OWN machine scope. Reading the bound machine's
 * catalog offers models the target machine cannot run.
 */
export function runtimeCatalogModelIds(scopeKey: string): string[] {
  const catalog = getSharedRuntimeCatalog(scopeKey);
  if (!catalog) return [];
  return descriptorsFromAgentChatModelCatalog(catalog, undefined, scopeKey).availableModelIds;
}
