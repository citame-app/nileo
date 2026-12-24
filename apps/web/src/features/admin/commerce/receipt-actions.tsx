import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { TextField } from "~/components/ui/field";
import { useOnline } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";

/** Sends the receipt to the client's email, or to an address the cashier types. */
export function ReceiptEmail({ checkoutId }: { checkoutId: string }) {
  const { t } = useI18n();
  const online = useOnline();
  const [open, setOpen] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const recipient = useQuery({
    queryKey: ["commerce", "receipt-email", checkoutId],
    queryFn: () => api().commerce.receiptRecipient(checkoutId),
    enabled: open,
  });
  const value = email ?? recipient.data?.email ?? "";
  const send = useMutation({
    mutationFn: () => api().commerce.emailReceipt(checkoutId, value.trim()),
  });
  return (
    <details
      className="space-y-3"
      open={open}
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer py-2 font-medium">{t("commerce.email.title")}</summary>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (value.trim()) send.mutate();
        }}
      >
        <TextField
          className="min-w-0 flex-1"
          label={t("commerce.email.address")}
          type="email"
          autoComplete="off"
          value={value}
          maxLength={254}
          onChange={(event) => {
            setEmail(event.target.value);
            send.reset();
          }}
          hint={recipient.data && !recipient.data.email ? t("commerce.email.noAddress") : undefined}
        />
        <Button
          type="submit"
          variant="secondary"
          disabled={!online || send.isPending || !value.trim()}
        >
          {t("commerce.email.send")}
        </Button>
      </form>
      {send.isSuccess && (
        <p role="status">{t("commerce.email.sent", { email: send.data.email })}</p>
      )}
      {send.isError && (
        <p role="alert" className="text-danger-fg">
          {t("commerce.email.error")}
        </p>
      )}
    </details>
  );
}
