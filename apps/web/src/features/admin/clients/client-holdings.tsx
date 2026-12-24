import {
  giftCardRelation,
  productPurchases,
  type StaffAccessPreset,
  sortClientGiftCards,
  type UserRole,
} from "@sob/contracts";
import { useQuery } from "@tanstack/react-query";
import { ErrorState, Skeleton } from "~/components/ui/states";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { formatDateLong, formatMoney, localDateOf } from "~/lib/format";
import { PassesView } from "../commerce/passes-view";

/** "Tarjetas regalo": cards the client bought, was sent or spent, with what is left on them. */
export function ClientGiftCards({ clientId }: { clientId: string }) {
  const { t, locale, timeZone } = useI18n();
  const cards = useQuery({
    queryKey: ["gift-cards", "client", clientId],
    queryFn: () => api().giftCards.forClient(clientId),
  });
  if (cards.isPending) return <Skeleton className="h-32" />;
  if (cards.isError) return <ErrorState error={cards.error} onRetry={() => void cards.refetch()} />;
  const list = sortClientGiftCards(cards.data.cards);
  if (!list.length) return <p className="text-muted">{t("clientHoldings.noGiftCards")}</p>;
  return (
    <ul className="divide-y divide-line" aria-label={t("clientHoldings.giftCards")}>
      {list.map((card) => (
        <li key={card.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
          <div className="min-w-0">
            <p className="font-medium">
              {card.label || t("clientHoldings.giftCard")} ·{card.codeLast4}
            </p>
            <p className="text-sm text-muted">
              {[
                t(
                  giftCardRelation(card, clientId) === "bought"
                    ? "clientHoldings.bought"
                    : "clientHoldings.received",
                ),
                t("clientHoldings.of", { amount: formatMoney(card.amountCents, "EUR", locale) }),
                t(`gift.status.${card.status}`),
                card.expiresAt
                  ? t("clientHoldings.until", {
                      date: formatDateLong(localDateOf(card.expiresAt, timeZone), locale),
                    })
                  : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
          <p className="font-semibold tabular-nums">
            <span className="sr-only">{t("clientHoldings.available")}: </span>
            {formatMoney(card.availableCents, "EUR", locale)}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** "Bonos y productos": packages and memberships with their uses left, and products bought. */
export function ClientPassesAndProducts({
  clientId,
  role,
  accessPreset,
}: {
  clientId: string;
  role: UserRole;
  accessPreset?: StaffAccessPreset | null;
}) {
  const { t, locale, timeZone } = useI18n();
  const receipts = useQuery({
    queryKey: ["commerce", "client-products", clientId],
    queryFn: () => api().commerce.list({ clientId, page: 1, pageSize: 100 }),
  });
  const products = receipts.data ? productPurchases(receipts.data.checkouts) : [];
  return (
    <div className="space-y-8">
      <section className="space-y-3">
        <h3 className="text-heading">{t("pos.packages")}</h3>
        <PassesView
          mode="admin"
          role={role}
          accessPreset={accessPreset}
          clientId={clientId}
          kind="package"
          embedded
        />
      </section>
      <section className="space-y-3">
        <h3 className="text-heading">{t("pos.memberships")}</h3>
        <PassesView
          mode="admin"
          role={role}
          accessPreset={accessPreset}
          clientId={clientId}
          kind="membership"
          embedded
        />
      </section>
      <section className="space-y-3" aria-labelledby="client-products">
        <h3 id="client-products" className="text-heading">
          {t("clientHoldings.products")}
        </h3>
        {receipts.isPending ? (
          <Skeleton className="h-24" />
        ) : receipts.isError ? (
          <ErrorState error={receipts.error} onRetry={() => void receipts.refetch()} />
        ) : products.length === 0 ? (
          <p className="text-muted">{t("clientHoldings.noProducts")}</p>
        ) : (
          <ul className="divide-y divide-line">
            {products.map((product) => (
              <li key={product.key} className="flex flex-wrap justify-between gap-3 py-3">
                <div className="min-w-0">
                  <p className="font-medium">{product.name}</p>
                  <p className="text-sm text-muted">
                    {t("clientHoldings.productLine", {
                      count: product.quantity,
                      date: formatDateLong(localDateOf(product.lastBoughtAt, timeZone), locale),
                    })}
                  </p>
                </div>
                <p className="font-semibold tabular-nums">
                  {formatMoney(product.totalCents, "EUR", locale)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
