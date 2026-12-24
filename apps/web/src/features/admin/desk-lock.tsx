import { ApiError, deskSettingsKey } from "@sob/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { useAuth } from "~/features/auth/use-auth";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { deskOperator } from "~/lib/desk-operator";

const ACTIVITY = ["pointerdown", "keydown", "wheel", "touchstart", "mousemove"] as const;

/**
 * Front-desk mode on the web: after the idle minutes the page asks for a PIN and from then on
 * acts as whoever entered it. Without the mode on, nothing changes.
 */
export function DeskLock({ children }: { children: ReactNode }) {
  const settings = useQuery({
    queryKey: deskSettingsKey,
    queryFn: ({ signal }) => api().desk.settings(signal),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
  const state = useSyncExternalStore(deskOperator.subscribe, deskOperator.get, deskOperator.get);
  const enabled = settings.data?.enabled === true;
  const minutes = settings.data?.idleMinutes ?? 2;
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    const touch = () => deskOperator.touch();
    for (const name of ACTIVITY) window.addEventListener(name, touch, { passive: true });
    const timer = window.setInterval(() => {
      if (deskOperator.get().operator && deskOperator.idleFor(minutes)) deskOperator.lock();
      setTick((n) => n + 1);
    }, 5000);
    return () => {
      for (const name of ACTIVITY) window.removeEventListener(name, touch);
      window.clearInterval(timer);
    };
  }, [enabled, minutes]);

  const locked = enabled && (!state.operator || deskOperator.idleFor(minutes));
  return (
    <>
      <div className="contents" inert={locked || undefined} aria-hidden={locked || undefined}>
        {children}
      </div>
      {enabled && state.operator && !locked && <ActingAs name={state.operator.displayName} />}
      {locked && <LockScreen minutes={minutes} />}
    </>
  );
}

function ActingAs({ name }: { name: string }) {
  const { t } = useI18n();
  return (
    <div className="fixed top-2 right-2 z-40 flex items-center gap-2 rounded-full border border-line bg-surface py-1 pr-1 pl-3 text-sm shadow-sm">
      <span>{t("desk.acting", { name })}</span>
      <Button variant="ghost" onClick={() => deskOperator.lock()}>
        {t("desk.lockNow")}
      </Button>
    </div>
  );
}

function LockScreen({ minutes }: { minutes: number }) {
  const { t } = useI18n();
  const queries = useQueryClient();
  const auth = useAuth();
  const input = useRef<HTMLInputElement>(null);
  const [pin, setPin] = useState("");
  const unlock = useMutation({
    mutationFn: (value: string) => api().desk.unlock(value),
    onSuccess: async (operator) => {
      setPin("");
      deskOperator.unlock(operator);
      // What was loaded belonged to whoever was here before.
      await queries.invalidateQueries();
    },
    onError: () => {
      setPin("");
      input.current?.focus();
    },
  });
  useEffect(() => input.current?.focus(), []);

  function type(next: string) {
    const digits = next.replace(/\D/g, "").slice(0, 4);
    setPin(digits);
    if (digits.length === 4 && !unlock.isPending) unlock.mutate(digits);
  }
  const error = unlock.error;
  const message =
    error instanceof ApiError && error.status === 429
      ? t("desk.tooMany")
      : error
        ? t("desk.wrongPin")
        : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="desk-lock-title"
      className="fixed inset-0 z-50 grid place-items-center bg-bg p-4"
    >
      <form
        className="w-full max-w-xs space-y-5 text-center"
        onSubmit={(event) => {
          event.preventDefault();
          if (pin.length === 4) unlock.mutate(pin);
        }}
      >
        <h1 id="desk-lock-title" className="font-display text-2xl font-semibold">
          {t("desk.lockTitle")}
        </h1>
        <p className="text-sm text-muted">{t("desk.lockLead", { minutes })}</p>
        <Input
          ref={input}
          aria-label={t("desk.lockTitle")}
          className="rounded-lg py-3 text-center font-mono text-3xl tracking-[0.6em]"
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={4}
          value={pin}
          disabled={unlock.isPending}
          onChange={(event) => type(event.target.value)}
        />
        <p role="alert" className="min-h-5 text-sm text-danger-fg">
          {message}
        </p>
        <div className="grid grid-cols-3 gap-2">
          {["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "erase"].map((key) =>
            key === "" ? (
              <span key="blank" />
            ) : (
              <Button
                key={key}
                variant="secondary"
                className="h-14 text-xl"
                disabled={unlock.isPending}
                aria-label={key === "erase" ? t("desk.erase") : t("desk.digit", { digit: key })}
                onClick={() => {
                  type(key === "erase" ? pin.slice(0, -1) : pin + key);
                  input.current?.focus();
                }}
              >
                {key === "erase" ? "⌫" : key}
              </Button>
            ),
          )}
        </div>
        <Button variant="ghost" onClick={() => void auth.signOut()}>
          {t("account.signOut")}
        </Button>
      </form>
    </div>
  );
}
