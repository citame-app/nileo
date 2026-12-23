import { v7 } from "uuid";

export function uuidv7(): string {
  return typeof Bun === "undefined" ? v7() : Bun.randomUUIDv7();
}
