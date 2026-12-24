import { CLIENT_IMPORT_MAX_ROWS } from "./client-transfer";

/** A contact read from a vCard (`.vcf`) file, as the client import takes it. */
export interface VcardContact {
  name: string;
  email: string | null;
  phone: string | null;
}

/** Joins folded lines (a line starting with a space or a tab continues the previous one). */
function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.replace(/^﻿/, "").split(/\r\n|\r|\n/)) {
    if ((raw.startsWith(" ") || raw.startsWith("\t")) && lines.length)
      lines[lines.length - 1] += raw.slice(1);
    else lines.push(raw);
  }
  // vCard 2.1 quoted-printable soft breaks end a line with "=".
  const joined: string[] = [];
  for (const line of lines) {
    const previous = joined[joined.length - 1];
    if (previous?.endsWith("=") && /QUOTED-PRINTABLE/i.test(previous.split(":")[0] ?? ""))
      joined[joined.length - 1] = previous.slice(0, -1) + line;
    else joined.push(line);
  }
  return joined;
}

function decodeQuotedPrintable(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const hex = value.slice(i + 1, i + 3);
    if (value[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else bytes.push(...new TextEncoder().encode(value[i] ?? ""));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** `\n`, `\,`, `\;` and `\\` as the text they stand for. */
function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_, char: string) =>
    char === "n" || char === "N" ? " " : char,
  );
}

/** One property line: its name without group, its parameters and its decoded value. */
function property(line: string) {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const [head = "", ...params] = line.slice(0, colon).split(";");
  const name = head.replace(/^[^.]*\./, "").toUpperCase();
  let value = line.slice(colon + 1);
  if (params.some((param) => /^(ENCODING=)?QUOTED-PRINTABLE$/i.test(param)))
    value = decodeQuotedPrintable(value);
  const preferred = params.some((param) => /PREF/i.test(param));
  return { name, value, preferred };
}

/** Every contact of a vCard file with a name and an email or a phone; the rest are skipped. */
export function parseVcards(text: string): { contacts: VcardContact[]; skipped: number } {
  const contacts: VcardContact[] = [];
  let skipped = 0;
  let card: { fn?: string; n?: string; emails: string[]; phones: string[] } | null = null;
  for (const line of unfold(text)) {
    const prop = property(line.trim());
    if (!prop) continue;
    if (prop.name === "BEGIN" && prop.value.trim().toUpperCase() === "VCARD") {
      card = { emails: [], phones: [] };
      continue;
    }
    if (!card) continue;
    if (prop.name === "END" && prop.value.trim().toUpperCase() === "VCARD") {
      const name = (card.fn || card.n || "").replace(/\s+/g, " ").trim();
      const email = card.emails[0] ?? null;
      const phone = card.phones[0] ?? null;
      if (name && (email || phone)) contacts.push({ name, email, phone });
      else skipped++;
      card = null;
      continue;
    }
    const value = unescapeText(prop.value).trim();
    if (!value) continue;
    switch (prop.name) {
      case "FN":
        card.fn = value;
        break;
      case "N": {
        // Family;Given;Additional;Prefix;Suffix → "Given Additional Family".
        const [family = "", given = "", additional = ""] = prop.value
          .split(/(?<!\\);/)
          .map((part) => unescapeText(part).trim());
        card.n = [given, additional, family].filter(Boolean).join(" ");
        break;
      }
      case "EMAIL":
        if (prop.preferred) card.emails.unshift(value);
        else card.emails.push(value);
        break;
      case "TEL": {
        const phone = value.replace(/^tel:/i, "");
        if (prop.preferred) card.phones.unshift(phone);
        else card.phones.push(phone);
        break;
      }
    }
  }
  return { contacts, skipped };
}

const csvField = (value: string | null) => `"${(value ?? "").replace(/"/g, '""')}"`;

/**
 * The contacts as the client import's CSV (`name,email,phone`), at most one import's worth;
 * `left` counts the ones that did not fit.
 */
export function vcardsToCsv(contacts: readonly VcardContact[]): { csv: string; left: number } {
  const taken = contacts.slice(0, CLIENT_IMPORT_MAX_ROWS);
  const rows = taken.map((contact) =>
    [contact.name, contact.email, contact.phone].map(csvField).join(","),
  );
  return {
    csv: ["name,email,phone", ...rows].join("\n"),
    left: contacts.length - taken.length,
  };
}
