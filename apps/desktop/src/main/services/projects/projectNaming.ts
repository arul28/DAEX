import { deriveDeterministicProjectName, type ResolvedProjectName } from "../../../shared/projectName";

// Compatibility for existing IPC and sync clients.
export async function resolveProjectNameFromPrompt(
  args: { prompt: string; sessionModelId?: string | null },
): Promise<ResolvedProjectName> {
  return { name: deriveDeterministicProjectName(args.prompt), source: "fallback", modelId: null };
}
