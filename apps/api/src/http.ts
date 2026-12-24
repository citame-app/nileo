import { type ErrorResponse, errorStatus } from "@sob/contracts";
import type { Context } from "hono";
import type { ZodType, z } from "zod";
import { DomainError } from "./errors";

export function errorBody(code: ErrorResponse["error"]["code"], message: string): ErrorResponse {
  return { error: { code, message } };
}

export function respondError(c: Context, error: DomainError) {
  return c.json(errorBody(error.code, error.message), errorStatus[error.code]);
}

/** Parses data against a contract schema or throws a `validation_error`. */
export function parseOrThrow<T extends ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const message = result.error.issues
      .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
      .join("; ");
    throw new DomainError("validation_error", message);
  }
  return result.data;
}

const validText = (value: string) => !value.includes("\0") && !/\p{Surrogate}/u.test(value);

/** PostgreSQL text and jsonb cannot represent NUL or unpaired surrogates. */
export function validJsonText(value: unknown): boolean {
  const remaining = [value];
  while (remaining.length) {
    const item = remaining.pop();
    if (typeof item === "string" && !validText(item)) return false;
    if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) {
        if (!validText(key)) return false;
        remaining.push(child);
      }
    }
  }
  return true;
}

export async function readJsonBatch(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new DomainError("validation_error", "Request body must be valid JSON");
  }
}

export async function readJson(c: Context): Promise<unknown> {
  const data = await readJsonBatch(c);
  if (!validJsonText(data))
    throw new DomainError("validation_error", "Request contains unsupported text");
  return data;
}
