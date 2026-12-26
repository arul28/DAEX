/**
 * A project's view of Passwords & Secrets: "account" syncs to every computer,
 * "device" stays on the computer that saved it.
 */
export type ProjectSecretStorage = "account" | "device";

export type ProjectSecretSummary = {
  name: string;
  createdAt: string;
  updatedAt: string;
  valueLength: number;
  storage: ProjectSecretStorage;
};

export type ProjectSecretsListResult = {
  secrets: ProjectSecretSummary[];
  /** Set when some of the project's secrets may be missing from the list, in one sentence (see `ProjectSecretScopes.aliasesKnown`). */
  note?: string;
};

export type ProjectSecretValueResult = ProjectSecretSummary & {
  value: string;
};

/** Save a value under a name, replacing any value it has. */
export type ProjectSecretUpsertArgs = {
  name: string;
  value: string;
  storage?: ProjectSecretStorage;
  createOnly?: undefined;
  secretValue?: undefined;
};

/**
 * Save a value only while the project has no secret by that name; otherwise
 * nothing is written (`projectSecretCreateRefusal` reads the refusal).
 *
 * The value is `secretValue`, never `value`: a host from before this ignores
 * `createOnly` and would replace, but refuses a `set` with no `value`.
 */
export type ProjectSecretCreateArgs = {
  name: string;
  createOnly: true;
  secretValue: string;
  storage?: ProjectSecretStorage;
  value?: undefined;
};

export type ProjectSecretSetArgs = ProjectSecretUpsertArgs | ProjectSecretCreateArgs;

/** Why a `createOnly` save wrote nothing. */
export type ProjectSecretCreateRefusal =
  /** The project already has a secret by that name. */
  | "exists"
  /** The account could not be asked whether it has one. */
  | "unconfirmed"
  /** That computer's host is too old to check while saving. */
  | "unsupported";

export function projectSecretExistsMessage(name: string): string {
  return `${name} already exists in this project. Its value was not changed.`;
}

export function projectSecretUnconfirmedMessage(name: string): string {
  return `Couldn't confirm the save for ${name}. Check again before replacing it.`;
}

/**
 * Which refusal a failed `createOnly` save was, or null for any other failure.
 * Read from the text: only the message survives every hop to another computer.
 */
export function projectSecretCreateRefusal(message: string, name: string): ProjectSecretCreateRefusal | null {
  if (message.includes(projectSecretExistsMessage(name))) return "exists";
  if (message.includes(projectSecretUnconfirmedMessage(name)) || message.includes(`Couldn't check whether ${name} already exists, so it was not saved.`)) return "unconfirmed";
  // What older hosts say to a `set` with no `value`.
  if (message.includes(`${name} needs a value.`) || message.includes("Secret value is required")) return "unsupported";
  return null;
}

/**
 * `project_secret.answerWithSaved`: answer the open secret card (`itemId` in
 * chat `sessionId`) with an item already in Passwords & Secrets on the
 * chat's machine. `delivery` is required when the card asks where it goes.
 */
export type ProjectSecretAnswerWithSavedArgs = {
  sessionId: string;
  itemId: string;
  savedItemId: string;
  delivery?: "secrets" | "file";
};

export type ProjectSecretGetArgs = {
  name: string;
};

export type ProjectSecretDeleteArgs = {
  name: string;
  /** The name again; a delete without it is refused. */
  confirmName: string;
};

/** `project_secret.copy` (`ade secrets copy --from`): another project's own secrets, copied into this one. */
export type ProjectSecretCopyArgs = {
  /** That project's folder on the machine that copies, or its repository (`owner/name`, a GitHub URL). */
  from: string;
  /** Only these names; without it, every secret of that project's own. */
  names?: string[];
  /** Replace a name this project already has; without it, that name is skipped and reported. */
  overwrite?: boolean;
};

/** What a copy did, by name. Never a value. */
export type ProjectSecretCopyResult = {
  from: string;
  copied: string[];
  /** Names this project had, replaced because `overwrite` was set. */
  replaced: string[];
  /** Names this project had, left as they were. */
  skipped: string[];
};
