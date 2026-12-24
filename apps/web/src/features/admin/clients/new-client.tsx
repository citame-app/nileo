import {
  type AdminClient,
  type ClientBookingInvite,
  type ClientBookingInviteResult,
  createClientRequestSchema,
} from "@sob/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ConfirmDialog } from "~/components/ui/dialog";
import { TextField } from "~/components/ui/field";
import { PlusIcon } from "~/components/ui/icons";
import { SelectField, TextAreaField } from "~/components/ui/select-field";
import { Sheet } from "~/components/ui/sheet";
import { ErrorState, useOnline } from "~/components/ui/states";
import { useToast } from "~/components/ui/toast";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { UnsavedGuard } from "../unsaved-guard";
import { ContactDetailFields, contactDetailsInput, contactDraft } from "./contact-details";

type MarketingChannel = ClientBookingInvite["channel"];

/** Channels the client agreed to, given the chosen delivery channel and the contact typed in. */
export function inviteConsent(
  channel: MarketingChannel,
  contact: { email: string; phone: string },
): ("email" | "sms")[] {
  const wanted: ("email" | "sms")[] = channel === "optimized" ? ["email", "sms"] : [channel];
  return wanted.filter((item) =>
    item === "email" ? Boolean(contact.email.trim()) : Boolean(contact.phone.trim()),
  );
}

export function inviteOutcomeKey(result: ClientBookingInviteResult) {
  if (result.status === "queued") return "clientInvite.queued" as const;
  if (result.reason === "no_contact") return "clientInvite.noContact" as const;
  if (result.reason === "not_configured") return "clientInvite.notConfigured" as const;
  return "clientInvite.noConsent" as const;
}

/** Country prefixes offered beside the phone; a number typed with "+" keeps its own. */
export const PHONE_PREFIXES = [
  "+34",
  "+351",
  "+33",
  "+44",
  "+49",
  "+39",
  "+41",
  "+1",
  "+52",
  "+54",
  "+57",
  "+56",
  "+58",
  "+51",
] as const;

/** The phone as stored: the chosen prefix and the national number, or the number as typed. */
export function phoneWithPrefix(prefix: string, phone: string): string | null {
  const typed = phone.trim();
  if (!typed) return null;
  if (typed.startsWith("+") || typed.startsWith("00")) return typed;
  return `${prefix} ${typed}`;
}

export function NewClient({
  onCreated,
  invite,
  openRequest = 0,
}: {
  onCreated: (client: AdminClient) => void;
  /** Bumped by another control (an empty state) to open the form. */
  openRequest?: number;
  /** "Añadir e invitar": shown to people who can send campaigns; `consent` when they may also record marketing consent. */
  invite?: { consent: boolean };
}) {
  const { t } = useI18n();
  const toast = useToast();
  const [inviting, setInviting] = useState(false);
  const [channel, setChannel] = useState<MarketingChannel>("optimized");
  const [consented, setConsented] = useState(false);
  const online = useOnline();
  const queries = useQueryClient();
  const [open, setOpen] = useState(false);
  const [prefix, setPrefix] = useState<string>("+34");
  useEffect(() => {
    if (openRequest > 0) setOpen(true);
  }, [openRequest]);
  const [created, setCreated] = useState<AdminClient | null>(null);
  useEffect(() => {
    if (created && !open) {
      setCreated(null);
      onCreated(created);
    }
  }, [created, open, onCreated]);
  const [confirm, setConfirm] = useState(false);
  const [form, setForm] = useState({
    name: "",
    phone: "",
    email: "",
    notes: "",
    tags: "",
    lastName: "",
  });
  const [details, setDetails] = useState(() => contactDraft());
  const [id, setId] = useState(() => crypto.randomUUID());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const dirty =
    Object.values(form).some(Boolean) || JSON.stringify(details) !== JSON.stringify(contactDraft());
  const close = () => {
    setOpen(false);
    setForm({ name: "", phone: "", email: "", notes: "", tags: "", lastName: "" });
    setErrors({});
    setPrefix("+34");
    setDetails(contactDraft());
    setId(crypto.randomUUID());
    setInviting(false);
    setChannel("optimized");
    setConsented(false);
    save.reset();
  };
  const sendInvite = async (client: AdminClient, consent: ("email" | "sms")[]) => {
    try {
      const result = await api().marketing.inviteClient(client.id, {
        requestId: crypto.randomUUID(),
        channel,
        name: t("clientInvite.campaignName", { name: client.name }),
        subject: t("marketing.invitationSubject"),
        body: t("marketing.invitationBody"),
        consent,
      });
      const key = inviteOutcomeKey(result);
      if (result.status === "queued") toast.success(t(key));
      else toast.info(t(key));
    } catch {
      toast.error(t("clientInvite.failed"));
    }
  };
  const request = () => ({
    id,
    name: [form.name.trim(), form.lastName.trim()].filter(Boolean).join(" "),
    contactDetails: contactDetailsInput({
      ...details,
      firstName: form.name,
      lastName: form.lastName,
    }),
    phone: phoneWithPrefix(prefix, form.phone),
    email: form.email.trim() || null,
    notes: form.notes.trim() || null,
    tags: [
      ...new Set(
        form.tags
          .split(",")
          .map((tag) => tag.trim())
          .filter(Boolean),
      ),
    ],
  });
  const save = useMutation({
    mutationFn: () => api().admin.clients.create(createClientRequestSchema.parse(request())),
    onSuccess: async (client) => {
      await queries.invalidateQueries({ queryKey: ["admin", "clients"] });
      if (invite && inviting)
        void sendInvite(client, invite.consent && consented ? inviteConsent(channel, form) : []);
      close();
      setCreated(client);
    },
  });
  const submit = () => {
    const parsed = createClientRequestSchema.safeParse(request());
    const found: Record<string, string> = {};
    const message: Record<string, string> = {
      name: t("clients.new.nameRequired"),
      firstName: t("clients.new.nameRequired"),
      phone: t("clients.new.invalidPhone"),
      email: t("clients.new.invalidEmail"),
    };
    if (!parsed.success)
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] === "contactDetails" ? issue.path[1] : issue.path[0]);
        found[field] = message[field] ?? t("pos.invalidField");
      }
    if (invite && inviting && inviteConsent(channel, form).length === 0)
      found.invite = t("clientInvite.needsContact");
    setErrors(found);
    if (parsed.success && !found.invite) save.mutate();
  };
  const set = (key: keyof typeof form, value: string) => {
    setForm({ ...form, [key]: value });
    setErrors({ ...errors, [key]: "" });
    save.reset();
  };
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <PlusIcon />
        {t("pos.newCustomer")}
      </Button>
      {open && <UnsavedGuard dirty={dirty} />}
      <Sheet
        title={t("pos.newCustomer")}
        open={open}
        onOpenChange={(next) => {
          if (save.isPending) return;
          if (!next && dirty) setConfirm(true);
          else setOpen(next);
        }}
        footer={
          <div className="flex justify-end gap-3">
            <Button
              variant="secondary"
              disabled={save.isPending}
              onClick={() => (dirty ? setConfirm(true) : close())}
            >
              {t("admin.cancel")}
            </Button>
            <Button loading={save.isPending} disabled={!online} onClick={submit}>
              {invite && inviting ? t("clientInvite.submit") : t("admin.create")}
            </Button>
          </div>
        }
      >
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <fieldset disabled={save.isPending} className="space-y-4">
            <div className="grid grid-cols-2 gap-3">
              <TextField
                label={t("clients.new.firstName")}
                value={form.name}
                maxLength={100}
                required
                onChange={(e) => set("name", e.target.value)}
                error={errors.name || errors.firstName}
                autoComplete="given-name"
                autoFocus
              />
              <TextField
                label={t("pos.lastName")}
                value={form.lastName}
                maxLength={100}
                onChange={(e) => set("lastName", e.target.value)}
                error={errors.lastName}
                autoComplete="family-name"
              />
            </div>
            <div className="grid grid-cols-[6.5rem_1fr] items-start gap-3">
              <SelectField
                label={t("clients.new.prefix")}
                value={prefix}
                options={PHONE_PREFIXES.map((value) => ({ value, label: value }))}
                onChange={(value) => {
                  setPrefix(value);
                  setErrors({ ...errors, phone: "" });
                }}
              />
              <TextField
                label={t("clients.detail.phone")}
                value={form.phone}
                type="tel"
                inputMode="tel"
                placeholder="600 111 222"
                onChange={(e) => set("phone", e.target.value)}
                error={errors.phone}
                autoComplete="tel-national"
              />
            </div>
            <TextField
              label={t("pos.email")}
              value={form.email}
              type="email"
              inputMode="email"
              onChange={(e) => set("email", e.target.value)}
              error={errors.email}
              autoComplete="email"
            />
            <TextField
              label={t("pos.clientTags")}
              value={form.tags}
              onChange={(e) => set("tags", e.target.value)}
              error={errors.tags}
              hint={t("pos.tagsHelp")}
            />
            <TextAreaField
              label={t("clients.detail.notes")}
              value={form.notes}
              onChange={(e) => set("notes", e.target.value)}
              error={errors.notes}
            />
            <details className="rounded-xl border border-line p-4">
              <summary className="flex min-h-11 cursor-pointer items-center font-semibold">
                {t("pos.additionalInfo")}
              </summary>
              <div className="mt-4 space-y-4">
                <ContactDetailFields
                  includeNames={false}
                  value={details}
                  errors={errors}
                  onChange={(key, value) => {
                    setDetails({ ...details, [key]: value });
                    save.reset();
                    setErrors({ ...errors, [key]: "" });
                  }}
                />
              </div>
            </details>
            {invite && (
              <fieldset className="space-y-3 rounded-xl border border-line p-4">
                <legend className="px-1 font-semibold">{t("clientInvite.title")}</legend>
                <label className="flex min-h-11 items-center gap-3">
                  <Checkbox
                    checked={inviting}
                    onChange={(e) => {
                      setInviting(e.target.checked);
                      setErrors({ ...errors, invite: "" });
                    }}
                  />
                  <span>{t("clientInvite.toggle")}</span>
                </label>
                {inviting && (
                  <>
                    <SelectField
                      label={t("clientInvite.channel")}
                      value={channel}
                      onChange={(value) => {
                        setChannel(value as MarketingChannel);
                        setErrors({ ...errors, invite: "" });
                      }}
                      options={[
                        { value: "optimized", label: t("clientInvite.channel.optimized") },
                        { value: "email", label: t("clientInvite.channel.email") },
                        { value: "sms", label: t("clientInvite.channel.sms") },
                      ]}
                    />
                    {invite.consent ? (
                      <label className="flex min-h-11 items-start gap-3">
                        <Checkbox
                          className="mt-1"
                          checked={consented}
                          onChange={(e) => setConsented(e.target.checked)}
                        />
                        <span className="text-sm">{t("clientInvite.consent")}</span>
                      </label>
                    ) : null}
                    <p className="text-sm text-muted">{t("clientInvite.help")}</p>
                    {errors.invite && (
                      <p className="text-sm text-danger-fg" role="alert">
                        {errors.invite}
                      </p>
                    )}
                  </>
                )}
              </fieldset>
            )}
            {save.isError && <ErrorState error={save.error} />}
          </fieldset>
        </form>
      </Sheet>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        destructive
        title={t("admin.unsaved.title")}
        description={t("admin.unsaved.body")}
        confirmLabel={t("admin.unsaved.leave")}
        cancelLabel={t("admin.unsaved.stay")}
        onConfirm={() => {
          setConfirm(false);
          close();
        }}
      />
    </>
  );
}
