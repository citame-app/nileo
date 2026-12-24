import type { Logger } from "../observability/logger";

/**
 * Local development without an email provider cannot receive the 6-digit sign-in code, so it is
 * printed to the API console instead. Never in production, and never when email can be sent.
 */
export function shouldLogDevSignInCode(
  emailProvider: unknown,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  return !emailProvider && nodeEnv !== "production";
}

export function logDevSignInCode(log: Logger, code: string): void {
  log.info("Development sign-in code (no email provider configured; never logged in production)", {
    devSignInCode: code,
  });
}
