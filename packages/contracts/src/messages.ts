import { z } from "zod";
import { idSchema, instantSchema, requiredTextSchema } from "./common";

/**
 * Conversation between a client and the salon. One thread per client record (merged records
 * share their root's thread). Emails only announce a new message; they never carry its text.
 */
export const MESSAGE_MAX_LENGTH = 2000;
export const messageAuthorSchema = z.enum(["client", "staff"]);
export const messageSchema = z.object({
  id: idSchema,
  author: messageAuthorSchema,
  /** Team member who answered; null for the client's own messages. */
  staffName: z.string().nullable(),
  body: z.string(),
  createdAt: instantSchema,
});
export type Message = z.infer<typeof messageSchema>;

export const messagePageSchema = z.object({
  messages: z.array(messageSchema),
  /** Older messages exist before the first one returned. */
  hasEarlier: z.boolean(),
  /** Messages from the other side not read yet. */
  unread: z.number().int().min(0),
});
export type MessagePage = z.infer<typeof messagePageSchema>;
/** A page of a client's thread as the team reads it: with the client's display name. */
export const staffMessagePageSchema = messagePageSchema.extend({ clientName: z.string() });
export type StaffMessagePage = z.infer<typeof staffMessagePageSchema>;
export const messagePageQuerySchema = z.object({ before: idSchema.optional() });

export const sendMessageSchema = z
  .object({ body: requiredTextSchema(MESSAGE_MAX_LENGTH), idempotencyKey: idSchema })
  .strict();
export type SendMessage = z.infer<typeof sendMessageSchema>;

export const messageThreadSchema = z.object({
  clientId: idSchema,
  clientName: z.string(),
  lastAuthor: messageAuthorSchema,
  /** First characters of the last message. */
  preview: z.string(),
  lastAt: instantSchema,
  unread: z.number().int().min(0),
});
export type MessageThread = z.infer<typeof messageThreadSchema>;
export const messageThreadsSchema = z.object({
  threads: z.array(messageThreadSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  pageSize: z.number().int().min(1),
  /** Threads with unread client messages across all pages. */
  unreadThreads: z.number().int().min(0),
});
export type MessageThreads = z.infer<typeof messageThreadsSchema>;
export const messageThreadsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  unread: z.enum(["1"]).optional(),
});
