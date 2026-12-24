import { LOCALES, type Locale } from "./templates";

/**
 * Account emails: address verification, password reset, staff invitation and the notice sent
 * when someone signs up with an address that already has an account. They are transactional
 * (no opt-out) and carry exactly one link. Kept apart from the appointment templates because
 * they have no appointment, and must keep working when none exists.
 */
export type AuthEmailKind =
  | "verify_email"
  | "sign_in_code"
  | "reset_password"
  | "staff_invite"
  | "account_exists"
  | "new_message"
  | "low_stock"
  | "gift_card"
  | "expiring_stock"
  | "receipt";

export interface AuthEmailData {
  kind: AuthEmailKind;
  locale: Locale;
  salonName: string;
  /** The single action link. For `account_exists` it points at the password reset page. */
  url: string;
  expiresInMinutes: number;
  /** Plain lines listed under the body, such as the products of a low-stock alert. */
  details?: string[];
  /** One-time code shown large above the link (`sign_in_code`). */
  code?: string;
}

export interface RenderedAuthEmail {
  subject: string;
  text: string;
  html: string;
}

interface Copy {
  subject: Record<AuthEmailKind, (salon: string) => string>;
  heading: Record<AuthEmailKind, string>;
  body: Record<AuthEmailKind, string>;
  action: Record<AuthEmailKind, string>;
  expires: (when: string) => string;
  codeExpires: (when: string) => string;
  ignore: Record<AuthEmailKind, string>;
  minutes: (n: number) => string;
  hours: (n: number) => string;
  days: (n: number) => string;
  linkFallback: string;
}

const COPY: Record<Locale, Copy> = {
  en: {
    subject: {
      verify_email: (s) => `Confirm your email address for ${s}`,
      sign_in_code: (s) => `Your ${s} sign-in code`,
      reset_password: (s) => `Reset your ${s} password`,
      staff_invite: (s) => `You have been invited to ${s}`,
      account_exists: (s) => `You already have an account at ${s}`,
      new_message: (s) => `New message from ${s}`,
      low_stock: (s) => `Low stock at ${s}`,
      expiring_stock: (s) => `Products about to expire at ${s}`,
      gift_card: (s) => `You have a gift from ${s}`,
      receipt: (s) => `Your receipt from ${s}`,
    },
    heading: {
      verify_email: "Confirm your email address",
      sign_in_code: "Your sign-in code",
      reset_password: "Reset your password",
      staff_invite: "Set up your account",
      account_exists: "You already have an account",
      new_message: "You have a new message",
      low_stock: "Some products are running low",
      expiring_stock: "Some lots are about to expire",
      gift_card: "You have a gift",
      receipt: "Thank you for your visit",
    },
    body: {
      verify_email: "Thanks for signing up. Confirm this address to finish creating your account.",
      sign_in_code:
        "Type this code on the booking page to confirm your email and finish your booking. Do not share it with anyone.",
      reset_password:
        "We received a request to reset your password. Choose a new one with the link below.",
      staff_invite:
        "You have been invited to join the team. Choose a password to activate your account.",
      account_exists:
        "Someone tried to create an account with this email address, but you already have one. If it was you, you can reset your password below.",
      new_message:
        "There is a new message in your conversation. Sign in to read it and reply; for your privacy, emails never include its text.",
      low_stock:
        "These products have reached their minimum stock. Available units exclude those held by open sales.",
      expiring_stock:
        "These lots expire within 30 days or have already expired. Use them first or write them off from Inventory → Expiry dates.",
      gift_card:
        "Someone has given you this gift. Show the code at the centre to use it, and keep this email: whoever has the code can spend it.",
      receipt: "This is the summary of your payment.",
    },
    action: {
      verify_email: "Confirm email address",
      sign_in_code: "Back to the booking page",
      reset_password: "Choose a new password",
      staff_invite: "Set my password",
      account_exists: "Reset my password",
      new_message: "Read the message",
      low_stock: "Review stock",
      expiring_stock: "Review expiry dates",
      gift_card: "Book an appointment",
      receipt: "Open my account",
    },
    expires: (when) => `This link works for ${when}.`,
    codeExpires: (when) => `The code works for ${when} and only once.`,
    ignore: {
      verify_email: "If you did not create this account, you can ignore this message.",
      sign_in_code: "If you did not ask for this code, you can ignore this message.",
      reset_password:
        "If you did not ask for this, you can ignore this message: your password stays the same.",
      staff_invite: "If you were not expecting this invitation, you can ignore this message.",
      account_exists: "If it was not you, you can ignore this message: nothing has changed.",
      new_message: "You get at most one of these notices every 15 minutes.",
      low_stock:
        "Each product is announced once until it is restocked above its minimum. These emails can be turned off in Settings → Stock alerts.",
      expiring_stock:
        "Each lot is announced once. These emails can be turned off in Settings → Stock alerts.",
      gift_card: "Do not forward this email: it contains your gift code.",
      receipt: "If you do not recognise this payment, please contact the centre.",
    },
    minutes: (n) => `${n} ${n === 1 ? "minute" : "minutes"}`,
    hours: (n) => `${n} ${n === 1 ? "hour" : "hours"}`,
    days: (n) => `${n} ${n === 1 ? "day" : "days"}`,
    linkFallback: "If the button does not work, copy this address into your browser:",
  },
  "es-ES": {
    subject: {
      verify_email: (s) => `Confirma tu correo en ${s}`,
      sign_in_code: (s) => `Tu código de acceso a ${s}`,
      reset_password: (s) => `Restablece tu contraseña de ${s}`,
      staff_invite: (s) => `Te han invitado a ${s}`,
      account_exists: (s) => `Ya tienes una cuenta en ${s}`,
      new_message: (s) => `Mensaje nuevo de ${s}`,
      low_stock: (s) => `Stock bajo en ${s}`,
      expiring_stock: (s) => `Productos a punto de caducar en ${s}`,
      gift_card: (s) => `Tienes un regalo de ${s}`,
      receipt: (s) => `Tu recibo de ${s}`,
    },
    heading: {
      verify_email: "Confirma tu correo",
      sign_in_code: "Tu código de acceso",
      reset_password: "Restablece tu contraseña",
      staff_invite: "Configura tu cuenta",
      account_exists: "Ya tienes una cuenta",
      new_message: "Tienes un mensaje nuevo",
      low_stock: "Hay productos con poco stock",
      expiring_stock: "Hay lotes a punto de caducar",
      gift_card: "Tienes un regalo",
      receipt: "Gracias por tu visita",
    },
    body: {
      verify_email:
        "Gracias por registrarte. Confirma esta dirección para terminar de crear tu cuenta.",
      sign_in_code:
        "Escribe este código en la página de reserva para confirmar tu correo y terminar tu reserva. No se lo des a nadie.",
      reset_password:
        "Hemos recibido una solicitud para restablecer tu contraseña. Elige una nueva con el enlace de abajo.",
      staff_invite:
        "Te han invitado a unirte al equipo. Elige una contraseña para activar tu cuenta.",
      account_exists:
        "Alguien ha intentado crear una cuenta con este correo, pero ya tienes una. Si has sido tú, puedes restablecer tu contraseña más abajo.",
      new_message:
        "Hay un mensaje nuevo en tu conversación. Inicia sesión para leerlo y responder; por privacidad, los correos nunca incluyen su texto.",
      low_stock:
        "Estos productos han llegado a su stock mínimo. Las unidades disponibles no incluyen las reservadas en ventas abiertas.",
      expiring_stock:
        "Estos lotes caducan en los próximos 30 días o ya han caducado. Úsalos primero o dalos de baja en Inventario → Caducidades.",
      gift_card:
        "Te han hecho este regalo. Enseña el código en el centro para usarlo y guarda este correo: quien tenga el código puede gastarlo.",
      receipt: "Este es el resumen de tu pago.",
    },
    action: {
      verify_email: "Confirmar correo",
      sign_in_code: "Volver a la reserva",
      reset_password: "Elegir una contraseña nueva",
      staff_invite: "Elegir mi contraseña",
      account_exists: "Restablecer mi contraseña",
      new_message: "Leer el mensaje",
      low_stock: "Revisar el stock",
      expiring_stock: "Revisar las caducidades",
      gift_card: "Pedir cita",
      receipt: "Abrir mi cuenta",
    },
    expires: (when) => `Este enlace es válido durante ${when}.`,
    codeExpires: (when) => `El código es válido durante ${when} y solo una vez.`,
    ignore: {
      verify_email: "Si no has creado esta cuenta, ignora este mensaje.",
      sign_in_code: "Si no has pedido este código, ignora este mensaje.",
      reset_password: "Si no lo has pedido, ignora este mensaje: tu contraseña no cambiará.",
      staff_invite: "Si no esperabas esta invitación, ignora este mensaje.",
      account_exists: "Si no has sido tú, ignora este mensaje: no ha cambiado nada.",
      new_message: "Recibirás como mucho uno de estos avisos cada 15 minutos.",
      low_stock:
        "Cada producto se avisa una vez hasta que se repone por encima del mínimo. Estos correos se pueden desactivar en Ajustes → Avisos de stock.",
      expiring_stock:
        "Cada lote se avisa una vez. Estos correos se pueden desactivar en Ajustes → Avisos de stock.",
      gift_card: "No reenvíes este correo: contiene el código de tu regalo.",
      receipt: "Si no reconoces este pago, ponte en contacto con el centro.",
    },
    minutes: (n) => `${n} ${n === 1 ? "minuto" : "minutos"}`,
    hours: (n) => `${n} ${n === 1 ? "hora" : "horas"}`,
    days: (n) => `${n} ${n === 1 ? "día" : "días"}`,
    linkFallback: "Si el botón no funciona, copia esta dirección en tu navegador:",
  },
};

const esc = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

function duration(c: Copy, minutes: number): string {
  if (minutes >= 1440 && minutes % 1440 === 0) return c.days(minutes / 1440);
  if (minutes >= 60 && minutes % 60 === 0) return c.hours(minutes / 60);
  return c.minutes(minutes);
}

export function renderAuthEmail(d: AuthEmailData): RenderedAuthEmail {
  const c = COPY[d.locale];
  const subject = c.subject[d.kind](d.salonName);
  const expiry =
    d.kind === "new_message" ||
    d.kind === "low_stock" ||
    d.kind === "expiring_stock" ||
    d.kind === "gift_card" ||
    d.kind === "receipt"
      ? ""
      : d.kind === "sign_in_code"
        ? c.codeExpires(duration(c, d.expiresInMinutes))
        : c.expires(duration(c, d.expiresInMinutes));
  const details = d.details ?? [];
  const text = [
    c.heading[d.kind],
    "",
    c.body[d.kind],
    "",
    ...(d.code ? [d.code, ""] : []),
    ...(details.length ? [...details.map((line) => `- ${line}`), ""] : []),
    `${c.action[d.kind]}: ${d.url}`,
    "",
    ...(expiry ? [expiry] : []),
    c.ignore[d.kind],
    "",
    `-- ${d.salonName}`,
  ].join("\n");
  const html = `<!doctype html>
<html lang="${d.locale}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:24px;background:#faf7f5;color:#1f1a1c;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5">
<main style="max-width:560px;margin:0 auto;background:#ffffff;padding:24px;border-radius:8px">
<p style="margin:0 0 8px;font-size:14px;color:#555">${esc(d.salonName)}</p>
<h1 style="font-size:22px;margin:0 0 12px">${esc(c.heading[d.kind])}</h1>
<p>${esc(c.body[d.kind])}</p>
${d.code ? `<p style="margin:24px 0;font-size:32px;font-weight:700;letter-spacing:8px;font-family:'Courier New',monospace">${esc(d.code)}</p>\n` : ""}${details.length ? `<ul>${details.map((line) => `<li>${esc(line)}</li>`).join("")}</ul>\n` : ""}<p style="margin:24px 0"><a href="${esc(d.url)}" style="display:inline-block;background:#7a2e5a;color:#ffffff;padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:600">${esc(c.action[d.kind])}</a></p>
<p style="font-size:14px;color:#555">${esc(c.linkFallback)}<br><a href="${esc(d.url)}" style="color:#7a2e5a;word-break:break-all">${esc(d.url)}</a></p>
<p style="font-size:14px;color:#555">${expiry ? `${esc(expiry)} ` : ""}${esc(c.ignore[d.kind])}</p>
</main>
</body>
</html>`;
  return { subject, text, html };
}

const COOKIE_NAME = "sob_locale";

/** Language for an email triggered by a web request: cookie, then Accept-Language, then the default. */
export function localeFromRequest(request: Request | undefined, fallback: Locale): Locale {
  if (!request) return fallback;
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === COOKIE_NAME) {
      const value = rest.join("=");
      if (value === "es-AR") return "es-ES";
      if ((LOCALES as readonly string[]).includes(value)) return value as Locale;
    }
  }
  const accept = request.headers.get("accept-language")?.toLowerCase() ?? "";
  for (const entry of accept.split(",")) {
    const tag = entry.split(";")[0]?.trim() ?? "";
    if (tag.startsWith("es")) return "es-ES";
    if (tag.startsWith("en")) return "en";
  }
  return fallback;
}
