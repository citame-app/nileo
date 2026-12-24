import {
  messagePageSchema,
  messageThreadsSchema,
  type SendMessage,
  staffMessagePageSchema,
} from "@sob/contracts";
import type { ApiClient } from "./client";

export const messagesQueryKey = ["messages"] as const;

export function messageEndpoints(client: ApiClient) {
  return {
    mine: (signal?: AbortSignal) => client.get("/me/messages", messagePageSchema, { signal }),
    sendMine: (input: SendMessage) => client.post("/me/messages", input, messagePageSchema),
    readMine: () => client.post("/me/messages/read", {}, messagePageSchema),
    threads: (query: { page: number; unread?: "1" }, signal?: AbortSignal) =>
      client.get("/admin/messages", messageThreadsSchema, { query, signal }),
    /** The newest page of a client's thread, or the page of messages older than `before`. */
    thread: (clientId: string, signal?: AbortSignal, before?: string) =>
      client.get(`/admin/messages/${clientId}`, staffMessagePageSchema, {
        query: before ? { before } : undefined,
        signal,
      }),
    reply: (clientId: string, input: SendMessage) =>
      client.post(`/admin/messages/${clientId}`, input, staffMessagePageSchema),
    read: (clientId: string) =>
      client.post(`/admin/messages/${clientId}/read`, {}, staffMessagePageSchema),
  };
}
