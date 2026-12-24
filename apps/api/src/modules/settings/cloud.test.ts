import { expect, test } from "bun:test";
import { checkCloudProof, cloudProof } from "./cloud";

test("cloud ownership is short-lived and scoped to one installation", () => {
  const proof = cloudProof("secret", "https://salon.es", 100, "owner");
  expect(checkCloudProof("secret", "https://salon.es", proof, 101)).toBe(true);
  expect(checkCloudProof("secret", "https://salon.es", proof, 300100)).toBe(false);
  expect(checkCloudProof("secret", "https://other.es", proof, 101)).toBe(false);
  expect(checkCloudProof("other", "https://salon.es", proof, 101)).toBe(false);
  expect(checkCloudProof("secret", "https://salon.es", proof + "x", 101)).toBe(false);
});
