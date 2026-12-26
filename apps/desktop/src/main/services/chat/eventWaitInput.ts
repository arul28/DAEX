import { z } from "zod";
import { CHAT_WAIT_EVENTS } from "../../../shared/chatEventWait";
import { normalizeWorkflowRunId } from "../../../shared/routineEventFilter";

export const createEventWaitSchema = z.object({
  sessionId: z.string().trim().min(1),
  event: z.string().refine((value) => CHAT_WAIT_EVENTS.some((type) => type === value), "Unknown event. Run daex chat events-list."),
  numbers: z.array(z.number().int().positive().max(2147483647)).min(1).max(10).optional(),
  match: z.enum(["any", "all"]).default("all"),
  targetBranch: z.string().trim().min(1).max(255).optional(),
  runId: z.string().trim().refine((value) => normalizeWorkflowRunId(value) !== null, "Workflow run ID must be a positive integer.").optional(),
  workflow: z.string().trim().min(1).max(255).optional(),
  branch: z.string().trim().min(1).max(255).optional(),
  sha: z.string().trim().regex(/^[0-9a-fA-F]{7,40}$/, "Commit SHA must be 7 to 40 hex characters.").optional(),
  issue: z.string().trim().min(1).max(128).optional(),
  state: z.string().trim().min(1).max(128).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  timeoutSeconds: z.number().int().min(1).max(604800).default(604800),
}).strict();

export const listEventWaitsSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  includeHistory: z.boolean().optional(),
}).strict();

export const cancelEventWaitSchema = z.object({
  sessionId: z.string().trim().min(1),
  id: z.string().trim().min(1),
}).strict();
