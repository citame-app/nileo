import { describe, expect, test } from "bun:test";
import { createLogger } from "../observability/logger";
import { logDevSignInCode, shouldLogDevSignInCode } from "./dev-sign-in-code";

describe("development sign-in code", () => {
  test("is logged only outside production and without an email provider", () => {
    expect(shouldLogDevSignInCode(null, "development")).toBe(true);
    expect(shouldLogDevSignInCode(undefined, undefined)).toBe(true);
    expect(shouldLogDevSignInCode(null, "production")).toBe(false);
    expect(shouldLogDevSignInCode({ send() {} }, "development")).toBe(false);
  });

  test("prints the code itself to the console", () => {
    const lines: string[] = [];
    logDevSignInCode(createLogger({ write: (line) => lines.push(line) }), "123456");
    expect(lines.join("\n")).toContain("123456");
  });
});
