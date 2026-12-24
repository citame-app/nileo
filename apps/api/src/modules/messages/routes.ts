import {
  idSchema,
  messagePageQuerySchema,
  messageThreadsQuerySchema,
  sendMessageSchema,
} from "@sob/contracts";
import { Hono } from "hono";
import type { AppDeps } from "../../app";
import type { AppEnv } from "../../auth/principal";
import { parseOrThrow, readJson } from "../../http";
import {
  clientMessages,
  clientReadMessages,
  clientSendMessage,
  type MessageDeps,
  messageThreads,
  staffMessages,
  staffReadMessages,
  staffSendMessage,
} from "./service";

const router = () =>
  new Hono<AppEnv>().use("*", async (c, next) => {
    c.header("cache-control", "private, no-store");
    await next();
  });

function messageDeps({ db, config, now = () => new Date() }: AppDeps, notifyQueued?: () => void) {
  return { db, config, now, notifyQueued } satisfies MessageDeps;
}

/** Mounted at `/me/messages`. */
export function clientMessageRoutes(app: AppDeps, notifyQueued?: () => void) {
  const deps = messageDeps(app, notifyQueued);
  return router()
    .get("/", async (c) =>
      c.json(
        await clientMessages(
          deps,
          c.get("principal"),
          parseOrThrow(messagePageQuerySchema, c.req.query()).before,
        ),
      ),
    )
    .post("/", async (c) =>
      c.json(
        await clientSendMessage(
          deps,
          c.get("principal"),
          parseOrThrow(sendMessageSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .post("/read", async (c) => c.json(await clientReadMessages(deps, c.get("principal"))));
}

/** Mounted at `/admin/messages`. */
export function staffMessageRoutes(app: AppDeps, notifyQueued?: () => void) {
  const deps = messageDeps(app, notifyQueued);
  return router()
    .get("/", async (c) =>
      c.json(
        await messageThreads(
          deps,
          c.get("principal"),
          parseOrThrow(messageThreadsQuerySchema, c.req.query()),
        ),
      ),
    )
    .get("/:clientId", async (c) =>
      c.json(
        await staffMessages(
          deps,
          c.get("principal"),
          parseOrThrow(idSchema, c.req.param("clientId")),
          parseOrThrow(messagePageQuerySchema, c.req.query()).before,
        ),
      ),
    )
    .post("/:clientId", async (c) =>
      c.json(
        await staffSendMessage(
          deps,
          c.get("principal"),
          parseOrThrow(idSchema, c.req.param("clientId")),
          parseOrThrow(sendMessageSchema, await readJson(c)),
        ),
        201,
      ),
    )
    .post("/:clientId/read", async (c) =>
      c.json(
        await staffReadMessages(
          deps,
          c.get("principal"),
          parseOrThrow(idSchema, c.req.param("clientId")),
        ),
      ),
    );
}
