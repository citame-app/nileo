import {
  BankIcon,
  BanknoteIcon,
  CardTerminalIcon,
  CreditCardIcon,
  GiftIcon,
  GlobeIcon,
  SmartphoneIcon,
  TicketIcon,
  WalletIcon,
} from "~/components/ui/icons";

/** One glance per payment method: its kind first, then what its name says. */
export function MethodIcon({
  method,
  label,
  terminal = false,
}: {
  method: string;
  label: string;
  terminal?: boolean;
}) {
  const Icon =
    method === "prepaid"
      ? TicketIcon
      : /bizum|m[oó]vil|mobile/i.test(label)
        ? SmartphoneIcon
        : terminal && method === "external_card"
          ? CardTerminalIcon
          : method === "cash"
            ? BanknoteIcon
            : method === "external_card"
              ? CreditCardIcon
              : method === "gift_card"
                ? GiftIcon
                : method === "online_card"
                  ? GlobeIcon
                  : /transfer|banc|bank/i.test(label)
                    ? BankIcon
                    : WalletIcon;
  return <Icon className="shrink-0 text-muted group-has-[:checked]:text-accent-soft-fg" />;
}
