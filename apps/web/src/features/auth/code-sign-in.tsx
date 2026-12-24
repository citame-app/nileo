import { ApiError } from "@sob/api-client";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Passwordless sign-in for booking: the client types name and email, receives a 6-digit code and
 * types it here, without leaving the page. The code proves the mailbox (so the account is created
 * already verified). The server limits attempts, expiry and how often codes are sent.
 */
export function CodeSignIn({ onSignedIn }: { onSignedIn: () => Promise<void> | void }) {
  const { t } = useI18n();
  const [stage, setStage] = useState<"email" | "code">("email");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<{ field: "name" | "email" | "code" | "form"; text: string }>();
  const [pending, setPending] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [resent, setResent] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((seconds) => seconds - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);
  useEffect(() => {
    if (stage === "code") codeRef.current?.focus();
  }, [stage]);

  function explain(cause: unknown) {
    if (cause instanceof ApiError && cause.code === "rate_limited") {
      setCooldown(cause.retryAfterSeconds ?? 60);
      setError({ field: "form", text: t("bookingUx.code.limited") });
    } else if (cause instanceof ApiError && cause.code === "invalid_code") {
      setError({ field: "code", text: t("bookingUx.code.invalid") });
    } else if (cause instanceof ApiError && cause.code === "code_expired") {
      setError({ field: "code", text: t("bookingUx.code.expired") });
    } else {
      setError({ field: "form", text: t("error.generic.body") });
    }
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    setError(undefined);
    if (!name.trim()) return setError({ field: "name", text: t("validation.name") });
    if (!EMAIL.test(email.trim())) return setError({ field: "email", text: t("validation.email") });
    setPending(true);
    try {
      await api().auth.requestSignInCode(email.trim());
      if (stage === "code") setResent(true);
      setStage("code");
      setCooldown(60);
    } catch (cause) {
      explain(cause);
    } finally {
      setPending(false);
    }
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    setError(undefined);
    const otp = code.replace(/\D/g, "");
    if (otp.length !== 6) return setError({ field: "code", text: t("bookingUx.code.format") });
    setPending(true);
    try {
      await api().auth.signInWithCode({ email: email.trim(), otp, name: name.trim() });
      await onSignedIn();
    } catch (cause) {
      explain(cause);
    } finally {
      setPending(false);
    }
  }

  const formError =
    error?.field === "form" ? (
      <p role="alert" className="text-sm font-medium text-danger-fg">
        {error.text}
      </p>
    ) : null;

  if (stage === "email") {
    return (
      <form onSubmit={send} noValidate className="space-y-4">
        <p className="text-sm text-muted">{t("bookingUx.code.lead")}</p>
        {formError}
        <TextField
          label={t("auth.field.name")}
          name="name"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={error?.field === "name" ? error.text : undefined}
          required
        />
        <TextField
          label={t("auth.field.email")}
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={error?.field === "email" ? error.text : undefined}
          required
        />
        <Button type="submit" fullWidth loading={pending} disabled={cooldown > 0}>
          {t("bookingUx.code.send")}
        </Button>
      </form>
    );
  }

  return (
    <form onSubmit={verify} noValidate className="space-y-4">
      <p>{t("bookingUx.code.sent", { email: email.trim() })}</p>
      {formError}
      <TextField
        ref={codeRef}
        label={t("bookingUx.code.label")}
        name="otp"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9]*"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
        error={error?.field === "code" ? error.text : undefined}
        hint={t("bookingUx.code.hint")}
        className="[&_input]:font-mono [&_input]:tracking-[0.4em]"
        required
      />
      <Button type="submit" fullWidth loading={pending}>
        {t("bookingUx.code.verify")}
      </Button>
      <div role="status" aria-live="polite" className="text-sm text-muted">
        {resent && cooldown > 0 && <p>{t("auth.verify.resent")}</p>}
        {cooldown > 0 && <p>{t("auth.verify.wait", { count: cooldown })}</p>}
      </div>
      <div className="flex flex-wrap gap-x-4">
        <Button
          type="button"
          variant="ghost"
          disabled={cooldown > 0 || pending}
          onClick={() => void send()}
        >
          {t("bookingUx.code.resend")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          onClick={() => {
            setStage("email");
            setCode("");
            setError(undefined);
          }}
        >
          {t("bookingUx.code.changeEmail")}
        </Button>
      </div>
    </form>
  );
}
