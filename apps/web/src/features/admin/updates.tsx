import { createApiClient } from "@sob/api-client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { DownloadIcon } from "~/components/ui/icons";
import { NativeSelect } from "~/components/ui/native-select";
import { Sheet } from "~/components/ui/sheet";
import { useI18n } from "~/i18n/react";
import { deskHeaders } from "~/lib/desk-operator";

const client = createApiClient({ restBase: "/api", authBase: "", headers: deskHeaders });
const path = "/admin/updates";
const queryKey = ["admin", "updates"];
const schema = z.discriminatedUnion("enabled", [
  z.object({ enabled: z.literal(false) }),
  z.object({
    enabled: z.literal(true),
    provider: z.string(),
    current: z.string(),
    latest: z.string().nullable(),
    phase: z.enum([
      "idle",
      "available",
      "backup",
      "deploying",
      "verifying",
      "rollback",
      "failed",
      "complete",
    ]),
    channel: z.enum(["stable", "main", "manual"]).optional(),
    mainSupported: z.boolean().optional(),
    automatic: z.boolean(),
    hour: z.number(),
    backup: z.boolean(),
    error: z.string().nullable(),
  }),
]);
type Status = Extract<z.infer<typeof schema>, { enabled: true }>;
type Action =
  | { action: "check" }
  | { action: "install"; version: string; backup: boolean }
  | { action: "schedule"; automatic: boolean; hour: number; channel?: string };

function running(status: Status) {
  return ["backup", "deploying", "verifying", "rollback"].includes(status.phase);
}

export function useUpdates(owner: boolean) {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey,
    enabled: owner && typeof window !== "undefined",
    queryFn: ({ signal }) => client.get(path, schema, { signal, cache: "no-store" }),
    retry: false,
    refetchInterval: ({ state }) => {
      if (state.data?.enabled && running(state.data) && !state.error) return 2000;
      if (state.error)
        return state.data?.enabled && running(state.data)
          ? Math.min(30000, 2000 * 2 ** Math.min(4, state.errorUpdateCount - 1))
          : 30000;
      return state.data?.enabled ? 3600000 : false;
    },
  });
  const status = owner && query.data?.enabled ? query.data : null;
  return { status, open, setOpen, offline: query.isError };
}

type Controls = ReturnType<typeof useUpdates>;
export function UpdateButton({ status, open, setOpen, mobile }: Controls & { mobile?: boolean }) {
  const { t } = useI18n();
  if (!status) return null;
  const label = t("updates.label");
  const title = label + " · " + t(`updates.${status.phase}`);
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      aria-expanded={open}
      aria-haspopup="dialog"
      onClick={() => setOpen(true)}
      className={
        mobile
          ? "flex min-h-14 w-full flex-col items-center justify-center gap-0.5 text-[0.7rem] font-medium text-muted"
          : "admin-updates sticky bottom-0 mt-auto flex shrink-0 items-center bg-[var(--rail)] focus-visible:outline-2 focus-visible:-outline-offset-2"
      }
    >
      <span className="relative">
        <DownloadIcon width={22} height={22} />
        {(status.latest || running(status) || status.phase === "failed") && (
          <span className="absolute -top-1 -right-1 size-2.5 rounded-full bg-accent ring-2 ring-surface" />
        )}
      </span>
      <span className="admin-nav-label">{label}</span>
    </button>
  );
}

export function UpdateSheet({ status, open, setOpen, offline }: Controls & { status: Status }) {
  const { t } = useI18n();
  const cache = useQueryClient();
  const command = useMutation({
    mutationFn: (body: Action) => client.post(path, body, schema),
    retry: false,
    onSuccess: async (data) => {
      await cache.cancelQueries({ queryKey });
      cache.setQueryData(queryKey, data);
    },
    onError: () => cache.invalidateQueries({ queryKey }),
  });
  const pending = command.isPending ? command.variables.action : null;
  const busy = running(status);
  const disabled = busy || offline || command.isPending;
  const { latest } = status;
  const [selection, setSelection] = useState<string>();
  const channel = selection ?? status.channel;
  const isCommit = latest?.startsWith("sha-");
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next && !command.isPending) {
          command.reset();
          setSelection(undefined);
        }
      }}
      title={t("updates.title")}
      description={
        status.current.startsWith("sha-")
          ? "main · " + status.current.slice(4, 12) + " · " + status.provider
          : t("updates.installed", { version: status.current, provider: status.provider })
      }
    >
      <div className="space-y-5">
        <div role="status" className="rounded-md bg-sunken p-4 font-medium">
          <p>{t(`updates.${status.phase}`)}</p>
          {offline && <p>{t("updates.reconnect")}</p>}
          {command.isSuccess && command.variables.action === "schedule" && (
            <p>{t("updates.saved")}</p>
          )}
        </div>
        {status.error && (
          <p role="alert" className="break-words text-danger-fg">
            {status.error === "rolled_back"
              ? t("updates.restored")
              : status.error === "rollback_failed" ||
                  status.error === "interrupted" ||
                  status.error === "unconfirmed"
                ? t("updates.inspect")
                : status.error === "backup"
                  ? t("updates.backupFailed")
                  : t("updates.error")}
          </p>
        )}
        {command.isError &&
          !busy &&
          !(command.variables.action === "install" && status.phase === "complete") && (
            <p role="alert">{t("updates.error")}</p>
          )}
        {latest && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <strong>{isCommit ? latest.slice(4, 12) : "v" + latest}</strong>
              <a
                className="text-accent-text underline"
                href={
                  isCommit
                    ? "https://github.com/citame-app/nileo/commit/" + latest.slice(4)
                    : `https://github.com/citame-app/nileo/releases/tag/v${latest}`
                }
                target="_blank"
                rel="noopener noreferrer"
              >
                {t("updates.notes")}
              </a>
            </div>
            {!busy && !isCommit && (
              <form
                key={latest}
                onSubmit={(event) => {
                  event.preventDefault();
                  command.mutate({
                    action: "install",
                    version: latest,
                    backup: status.backup && new FormData(event.currentTarget).has("backup"),
                  });
                }}
              >
                {status.backup && (
                  <label className="flex min-h-11 items-center gap-3">
                    <Checkbox name="backup" defaultChecked disabled={disabled} />
                    {t("updates.protect")}
                  </label>
                )}
                <Button type="submit" loading={pending === "install"} fullWidth disabled={disabled}>
                  {t("updates.install", { version: latest })}
                </Button>
              </form>
            )}
          </div>
        )}
        <Button
          variant="secondary"
          fullWidth
          disabled={disabled}
          loading={pending === "check"}
          onClick={() => command.mutate({ action: "check" })}
        >
          {t("updates.check")}
        </Button>
        <form
          className="space-y-3 border-t border-line pt-4"
          onChange={() => {
            if (command.isSuccess) command.reset();
          }}
          key={String(status.automatic) + status.hour + status.channel}
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            command.mutate({
              action: "schedule",
              ...(channel ? { channel } : {}),
              automatic: channel ? channel !== "manual" : form.has("automatic"),
              hour: Number(form.get("hour") ?? status.hour),
            });
          }}
        >
          {channel ? (
            <label className="block space-y-2">
              <span>{t("updates.channel")}</span>
              <NativeSelect
                name="channel"
                value={channel}
                disabled={disabled}
                onChange={(event) => setSelection(event.target.value)}
              >
                <option value="manual">{t("updates.manual")}</option>
                <option value="stable" disabled={!status.backup}>
                  {t("updates.stable")}
                </option>
                {status.mainSupported && (
                  <option value="main" disabled={!status.backup}>
                    {t("updates.main")}
                  </option>
                )}
              </NativeSelect>
            </label>
          ) : (
            <label className="flex min-h-11 items-center gap-3">
              <Checkbox
                name="automatic"
                defaultChecked={status.automatic}
                disabled={disabled || (!status.backup && !status.automatic)}
              />
              {t("updates.automatic")}
            </label>
          )}
          {channel === "main" && <p className="text-sm text-muted">{t("updates.mainHint")}</p>}
          {!status.backup && <p className="text-sm text-muted">{t("updates.needsBackup")}</p>}
          {(!channel || channel === "stable") && (
            <label className="block space-y-2">
              <span>{t("updates.hour")}</span>
              <NativeSelect name="hour" defaultValue={status.hour} disabled={disabled}>
                {Array.from({ length: 24 }, (_, h) => (
                  <option key={h} value={h}>
                    {String(h).padStart(2, "0")}:00
                  </option>
                ))}
              </NativeSelect>
            </label>
          )}
          <Button
            type="submit"
            variant="secondary"
            loading={pending === "schedule"}
            fullWidth
            disabled={disabled}
          >
            {t("admin.save")}
          </Button>
        </form>
      </div>
    </Sheet>
  );
}
