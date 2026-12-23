import { z } from "zod";
import { CHAT_WAIT_EVENTS } from "../../../shared/chatEventWait";

export const createEventWaitSchema = z.object({
  sessionId: z.string().trim().min(1),
  event: z.string().refine((value) => CHAT_WAIT_EVENTS.some((type) => type === value), "Unknown event. Run daex chat events-list."),
  numbers: z.array(z.number().int().positive().max(2147483647)).min(1).max(10).optional(),
  match: z.enum(["any", "all"]).default("all"),
  targetBranch: z.string().trim().min(1).max(255).optional(),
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
