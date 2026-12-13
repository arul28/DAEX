/**
 * A folder becomes a DAEX project only when a person says so (the app's Add
 * project, or `daex projects add`). The CLI's own lookup of the project it runs
 * in sends `requireRegistered: true` with `projects.add`, and the brain refuses
 * a folder it does not already have with this code instead of registering it.
 * An older brain ignores the flag and registers as before.
 */
export const PROJECT_NOT_REGISTERED_CODE = "project_not_registered";

/** Whether `error` is the brain's refusal of an unregistered folder (by its data code). */
export function isProjectNotRegisteredError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const data = (error as { data?: unknown }).data;
  return Boolean(data && typeof data === "object" && (data as { code?: unknown }).code === PROJECT_NOT_REGISTERED_CODE);
}
