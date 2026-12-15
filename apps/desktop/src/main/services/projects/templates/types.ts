/**
 * Bundled offline project starters. Every starter is plain text compiled into
 * the app, so making one needs no network and finishes in milliseconds (a
 * phone or a synced machine asking for a new project never waits on npm or
 * GitHub).
 */

export const PROJECT_TEMPLATE_IDS = ["blank", "expo", "swiftui"] as const;

export type ProjectTemplateId = (typeof PROJECT_TEMPLATE_IDS)[number];

/** The names one project name becomes, each valid where it is used. */
export type ProjectTemplateNames = {
  /** What a person sees (README title, iOS home-screen name). Unicode kept, control characters dropped. */
  displayName: string;
  /** npm package name and Expo slug: lowercase ASCII, digits and single hyphens. */
  slug: string;
  /** Swift module, Xcode target and product name: an ASCII identifier that never starts with a digit. */
  swiftModuleName: string;
  /** Reverse-DNS iOS bundle identifier (`com.example.myapp`); a placeholder until the person sets theirs. */
  bundleIdentifier: string;
};

export type ProjectTemplateFile = {
  /** Path inside the project, POSIX separators, never absolute and never `..`. */
  path: string;
  /** Text, or bytes for a binary file (a placeholder icon). */
  contents: string | Uint8Array;
  /** Written only when this run also wrote that file (a test that needs the new package.json's test tools). */
  onlyWith?: string;
};

export type ScaffoldProjectTemplateInput = {
  /** The project folder. Created when missing; an existing folder keeps every file it already has. */
  targetDir: string;
  /** What the person typed. Any text; every derived name is sanitized for its own use. */
  projectName: string;
  template: ProjectTemplateId;
  /** Reverse-DNS prefix for the iOS bundle identifier. Default `com.example`. */
  bundleIdPrefix?: string;
};

export type ScaffoldProjectTemplateResult = {
  template: ProjectTemplateId;
  targetDir: string;
  names: ProjectTemplateNames;
  /** Files written, relative POSIX paths. */
  written: string[];
  /** Files left alone because something already existed at that path. */
  skipped: string[];
};

export function isProjectTemplateId(value: unknown): value is ProjectTemplateId {
  return typeof value === "string" && (PROJECT_TEMPLATE_IDS as readonly string[]).includes(value);
}
