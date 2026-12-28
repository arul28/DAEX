/**
 * The launch snapshot and the later workspace overlay use the same selection.
 * A previous project-only setup is an explicit choice even if the default has
 * since changed. Never forward a caller-supplied script or environment.
 */
export function runnerSetupKey(runtime: {
  laneEnvironmentService?: { getProgress(laneId: string): { templateId?: string | null } | null } | null;
  laneTemplateService?: { getDefaultTemplateId(): string | null } | null;
}, laneId: string): string {
  const progress = runtime.laneEnvironmentService?.getProgress(laneId);
  return (progress ? progress.templateId : runtime.laneTemplateService?.getDefaultTemplateId())?.trim() ?? "";
}
