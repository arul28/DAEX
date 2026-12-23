import { BRAND } from "./brand";

/** What a person can read when a project has no commit yet, or its first upload didn't work. All of it is here. */
export const EMPTY_PROJECT_WORDS = {
  /** A lane's note: no commit here, and no answer from the remote. */
  startedEmptyOffline:
    `${BRAND.NAME} couldn't reach this project online, so the lane starts empty. If the project has files there, pull them when you're online.`,
  /** A push of a branch that never uploaded, while other work with the same branch name is online. */
  otherWorkOnline:
    "This branch already has work online from another computer. Choose Pull, then push again. Your files are safe here.",
  /** A new project whose folder is made. "Publish branch" is the button in the lane's Git panel. */
  firstUploadFailed:
    `Your project is on this computer, but its first upload didn't work. Open the folder, check your ${BRAND.NAME} sign-in, then choose Publish branch.`,
} as const;
