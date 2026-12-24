import { forwardRef, useState } from "react";
import { AuthForm } from "~/features/auth/auth-form";
import { CodeSignIn } from "~/features/auth/code-sign-in";
import { useAuth } from "~/features/auth/use-auth";
import { useI18n } from "~/i18n/react";
import { cn } from "~/lib/cn";

/** Back to this very step (selection lives in the URL) once the address is confirmed. */
const returnTo = () => `${window.location.pathname}${window.location.search}`;

type Mode = "code" | "sign-in" | "sign-up";

/**
 * Identification inside the review step. The default is an emailed 6-digit code: no password, no
 * leaving the page, and the booking selection (in the URL) is untouched. Password sign-in and
 * classic sign-up remain available.
 */
export const InlineAuth = forwardRef<HTMLElement, { onSignedIn?: () => void }>(function InlineAuth(
  { onSignedIn },
  ref,
) {
  const { t } = useI18n();
  const auth = useAuth();
  const [mode, setMode] = useState<Mode>("code");
  const label: Record<Mode, string> = {
    code: t("bookingUx.auth.tab.code"),
    "sign-in": t("booking.review.tab.existing"),
    "sign-up": t("bookingUx.auth.tab.signUp"),
  };

  return (
    <section
      ref={ref}
      tabIndex={-1}
      aria-labelledby="inline-auth-title"
      className="rounded-xl border border-line bg-surface p-5 shadow-sm outline-none sm:p-6"
    >
      <h2 id="inline-auth-title" className="text-heading">
        {t("booking.review.authTitle")}
      </h2>
      <p className="mt-1 text-muted">{t("booking.review.authLead")}</p>
      <div
        role="tablist"
        aria-label={t("booking.review.authTitle")}
        className="mt-5 flex gap-1 rounded-lg bg-sunken p-1"
      >
        {(["code", "sign-in", "sign-up"] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            id={`auth-tab-${value}`}
            aria-selected={mode === value}
            aria-controls="auth-tabpanel"
            onClick={() => setMode(value)}
            className={cn(
              "min-h-11 flex-1 rounded-md px-2 text-sm font-medium transition-colors",
              mode === value ? "bg-surface text-fg shadow-sm" : "text-muted hover:text-fg",
            )}
          >
            {label[value]}
          </button>
        ))}
      </div>
      <div id="auth-tabpanel" role="tabpanel" aria-labelledby={`auth-tab-${mode}`} className="mt-5">
        {mode === "code" ? (
          <CodeSignIn
            onSignedIn={async () => {
              await auth.refreshSession();
              onSignedIn?.();
            }}
          />
        ) : (
          <AuthForm
            key={mode}
            mode={mode}
            onResendVerification={(email) => auth.resendVerification(email, returnTo())}
            onSubmit={async (values) => {
              if (mode === "sign-in") {
                await auth.signIn(values, { stay: true });
                onSignedIn?.();
                return;
              }
              const outcome = await auth.signUp(
                { ...values, name: "name" in values ? values.name : "" },
                { stay: true, afterVerification: returnTo() },
              );
              if (!outcome) onSignedIn?.();
              return outcome;
            }}
          />
        )}
      </div>
    </section>
  );
});
