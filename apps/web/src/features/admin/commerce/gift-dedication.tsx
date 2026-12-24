import { type GiftDedication, giftDedicationSchema } from "@sob/contracts";
import { Checkbox } from "~/components/ui/checkbox";
import { TextField } from "~/components/ui/field";
import { useI18n } from "~/i18n/react";

export type DedicationDraft = {
  on: boolean;
  recipientName: string;
  senderName: string;
  message: string;
  recipientEmail: string;
  sendOn: string;
};
export const emptyDedication: DedicationDraft = {
  on: false,
  recipientName: "",
  senderName: "",
  message: "",
  recipientEmail: "",
  sendOn: "",
};

/** `undefined`: not a gift for someone. `null`: the fields are incomplete or invalid. */
export function readDedication(draft: DedicationDraft): GiftDedication | null | undefined {
  if (!draft.on) return undefined;
  const parsed = giftDedicationSchema.safeParse({
    recipientName: draft.recipientName,
    ...(draft.senderName.trim() ? { senderName: draft.senderName } : {}),
    ...(draft.message.trim() ? { message: draft.message } : {}),
    ...(draft.recipientEmail.trim() ? { recipientEmail: draft.recipientEmail.trim() } : {}),
    ...(draft.sendOn ? { sendOn: draft.sendOn } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function GiftDedicationFields({
  draft,
  disabled,
  invalid,
  onChange,
}: {
  draft: DedicationDraft;
  disabled: boolean;
  invalid: boolean;
  onChange: (draft: DedicationDraft) => void;
}) {
  const { t } = useI18n();
  const set = (patch: Partial<DedicationDraft>) => onChange({ ...draft, ...patch });
  return (
    <fieldset className="space-y-3 sm:col-span-2" disabled={disabled}>
      <label className="flex min-h-11 items-center gap-2 font-medium">
        <Checkbox checked={draft.on} onChange={(event) => set({ on: event.target.checked })} />
        {t("gift.for.toggle")}
      </label>
      {draft.on && (
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label={t("gift.for.recipient")}
            value={draft.recipientName}
            maxLength={80}
            onChange={(event) => set({ recipientName: event.target.value })}
          />
          <TextField
            label={t("gift.for.sender")}
            value={draft.senderName}
            maxLength={80}
            onChange={(event) => set({ senderName: event.target.value })}
          />
          <TextField
            className="sm:col-span-2"
            label={t("gift.for.message")}
            value={draft.message}
            maxLength={300}
            onChange={(event) => set({ message: event.target.value })}
          />
          <TextField
            label={t("gift.for.email")}
            hint={t("gift.for.emailHelp")}
            type="email"
            autoComplete="off"
            value={draft.recipientEmail}
            onChange={(event) => set({ recipientEmail: event.target.value })}
          />
          <TextField
            label={t("gift.for.sendOn")}
            type="date"
            value={draft.sendOn}
            onChange={(event) => set({ sendOn: event.target.value })}
          />
          {invalid && (
            <p role="alert" className="text-sm text-danger-fg sm:col-span-2">
              {t("gift.for.invalid")}
            </p>
          )}
        </div>
      )}
    </fieldset>
  );
}
