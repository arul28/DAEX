export const PROJECT_STARTER_TEMPLATES = ["blank", "expo", "swiftui"] as const;

/** The starter a new project is created from; `blank` is `git init` and a README, with no commit. */
export type ProjectStarterTemplate = (typeof PROJECT_STARTER_TEMPLATES)[number];

/**
 * A create request's `template`, read off the wire: absent (an older client)
 * is `blank`, a known name is itself, anything else is null so the caller
 * refuses it rather than making a project nobody asked for.
 */
export function readProjectStarterTemplate(value: unknown): ProjectStarterTemplate | null {
  if (value === undefined || value === null) return "blank";
  return PROJECT_STARTER_TEMPLATES.find((template) => template === value) ?? null;
}
