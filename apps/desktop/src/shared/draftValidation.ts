import { MAX_DRAFT_ATTACHMENTS, MAX_SCHEDULED_DRAFTS } from "./types/chat";

// Electron drops custom error fields. Share the exact validation messages so
// clients can recognize refusals issued before insertion, including on older hosts.
export const DRAFT_VALIDATION = {
  invalidAttachments: "Draft attachments are invalid.",
  invalidPath: "Draft attachment path is invalid.",
  invalidImageUrl: "Draft image URL is invalid.",
  invalidType: "Draft attachment type is invalid.",
  uploadRequired: "Draft image must be uploaded before saving.",
  tooManyAttachments: `A draft can include at most ${MAX_DRAFT_ATTACHMENTS} attachments.`,
  missingTime: "A scheduled send needs a fire time.",
  invalidTime: "A scheduled send needs a valid fire time.",
  pastTime: "A scheduled send must be set in the future.",
  tooFarAhead: "A scheduled send cannot be more than a year away.",
  missingTarget: "A scheduled send needs a target: an existing chat or a new chat.",
  plainTerminal: "A scheduled send can go only to a chat or an agent CLI session; this one is a plain terminal.",
  missingChat: "Choose the chat this send should go to.",
  missingLane: "Choose the lane a new chat should start in.",
  missingModel: "Choose a model for the new chat.",
  invalidGrace: "A grace window needs a whole number of seconds.",
  longGrace: "A grace window cannot be longer than 24 hours.",
  missingSite: "Cannot save draft images without a local database site id.",
  empty: "A draft cannot be empty.",
  tooLarge: "This prompt is too large to save.",
  scheduleLimit: `You can have at most ${MAX_SCHEDULED_DRAFTS} scheduled sends. Cancel one first.`,
} as const;
