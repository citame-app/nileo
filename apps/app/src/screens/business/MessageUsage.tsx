/**
 * Messages sent in a month, read only: by channel (email, SMS, WhatsApp) against the month before,
 * and by source (appointment notices, account emails, each campaign and automation).
 */
import type { MessageUsageChannel, MessageUsage as Usage } from "@sob/contracts";
import { resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions, timeZone } from "../../data/workspace";
import { dateIn } from "../../format";
import {
  ActionButton,
  Card,
  Divider,
  EmptyState,
  ErrorState,
  Loading,
  Row,
  SectionTitle,
} from "../../ui/kit";
import { formatCount, Kpi, KpiGrid, Page } from "./parts";

const CHANNELS: Record<MessageUsageChannel, () => string> = {
  email: () => t("business.usage.channel.email"),
  sms: () => t("business.usage.channel.sms"),
  whatsapp: () => t("business.usage.channel.whatsapp"),
};

const KINDS = [
  "confirmation",
  "reminder_24h",
  "reminder_2h",
  "cancellation",
  "rescheduled",
] as const;

/** `YYYY-MM` moved by whole months. */
export function shiftMonth(month: string, by: number): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const index = year * 12 + (number - 1) + by;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** A month as the header reads it: "diciembre de 2026". */
export function monthLabel(month: string, locale: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(year, number - 1, 1)));
}

/** What a source of messages is called in the list. */
export function sourceLabel(source: Usage["sources"][number]): string {
  switch (source.kind) {
    case "account":
      return t("business.usage.source.account");
    case "appointment": {
      const known = KINDS.find((kind) => kind === source.name);
      return known ? t(`business.usage.kind.${known}`) : t("business.usage.source.appointment");
    }
    case "campaign":
      return source.name ?? t("business.usage.source.campaign");
    case "automation":
      return source.name ?? t("business.usage.source.automation");
  }
}

export function MessageUsage() {
  const canSee = () => permissions()?.editCatalog === true;
  const month = signal<string | undefined>(undefined);
  const data = resource(
    () => (canSee() ? { month: month() } : null),
    (query) => requireApi().marketing.usage(query.month),
  );
  const count = (value: number) => formatCount(value, displayLocale());
  const thisMonth = () => dateIn(new Date(), timeZone()).slice(0, 7);

  return (
    <Page testID="business-usage" title={t("business.usage.title")}>
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.marketing.noAccess")}
            />
          </If>
        }
      >
        <If
          when={data()}
          else={
            <If when={data.error()} else={<Loading />}>
              <ErrorState error={data.error()} onRetry={data.refetch} />
            </If>
          }
        >
          {(usage) => (
            <Scroll class="flex-1" contentClass="gap-3 p-4 pb-12">
              <View class="flex-row items-center gap-2">
                <ActionButton
                  testID="usage-previous-month"
                  tone="secondary"
                  label="‹"
                  onPress={() => month.set(shiftMonth(usage().month, -1))}
                />
                <Text class="flex-1 text-center text-base font-semibold text-foreground">
                  {monthLabel(usage().month, displayLocale())}
                </Text>
                <ActionButton
                  testID="usage-next-month"
                  tone="secondary"
                  label="›"
                  disabled={shiftMonth(usage().month, 1) > thisMonth()}
                  onPress={() => month.set(shiftMonth(usage().month, 1))}
                />
              </View>
              <Text class="px-1 text-sm text-muted-foreground">
                {t("business.usage.lead", { month: monthLabel(usage().month, displayLocale()) })}
              </Text>
              <KpiGrid>
                <Each of={usage().channels}>
                  {(channel) => (
                    <Kpi
                      testID={`usage-${channel().channel}`}
                      label={CHANNELS[channel().channel]()}
                      value={count(channel().current)}
                      now={channel().current}
                      before={channel().previous}
                      hint={t("business.usage.previous", {
                        count: count(channel().previous),
                        month: monthLabel(usage().previousMonth, displayLocale()),
                      })}
                    />
                  )}
                </Each>
              </KpiGrid>
              <SectionTitle>{t("business.usage.bySource")}</SectionTitle>
              <If
                when={usage().sources.length > 0}
                else={<EmptyState title={t("business.usage.empty")} />}
              >
                <Card>
                  <Each of={usage().sources}>
                    {(source, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <Row
                          title={sourceLabel(source())}
                          subtitle={CHANNELS[source().channel]()}
                          trailing={
                            <Text class="text-base font-semibold text-foreground">
                              {count(source().count)}
                            </Text>
                          }
                        />
                      </View>
                    )}
                  </Each>
                </Card>
              </If>
            </Scroll>
          )}
        </If>
      </If>
    </Page>
  );
}
