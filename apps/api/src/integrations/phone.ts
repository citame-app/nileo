import { DomainError } from "../errors";

/** E.164 from what people say or type. Nine digits starting 6-9 are Spanish. */
export function normalizePhone(raw: string): string {
  const compact = raw.replace(/[\s().-]/g, "").replace(/^00/, "+");
  if (/^[6-9]\d{8}$/.test(compact)) return `+34${compact}`;
  if (/^\+[1-9]\d{7,14}$/.test(compact)) return compact;
  throw new DomainError(
    "validation_error",
    "Give the phone number with its country code, for example +34600112233",
  );
}

/** The ways the same number may be stored, as bare digits. */
export function phoneDigits(e164: string): string[] {
  const digits = e164.slice(1);
  return [
    digits,
    `00${digits}`,
    ...(digits.startsWith("34") && digits.length === 11 ? [digits.slice(2)] : []),
  ];
}
