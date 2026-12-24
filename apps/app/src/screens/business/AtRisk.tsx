/**
 * Clients at risk, read only: regulars whose time since the last visit is well past their own
 * usual interval, and people on the waiting list without an appointment. Each opens the client's
 * profile, where they can be booked or messaged.
 */
import type { ReportClientsAtRisk } from "@sob/contracts";
import { Clipboard, resource, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { requireApi } from "../../data/api";
import { displayLocale } from "../../data/preferences";
import { permissions } from "../../data/workspace";
import { formatDay } from "../../format";
import { useNav } from "../../nav";
import {
  Card,
  Divider,
  EmptyState,
  HeaderActions,
  ErrorState,
  failureText,
  Loading,
  Row,
  SectionTitle,
} from "../../ui/kit";
import { atRiskCsv } from "./finance-csv";
import { formatCount, HeaderButton, Notice, Page } from "./parts";

/** How a client at risk reads in the list. */
export function atRiskDetail(
  client: ReportClientsAtRisk["clients"][number],
  locale: string,
): string {
  return t("business.atRisk.detail", {
    date: formatDay(client.lastVisit, locale),
    interval: formatCount(Math.round(client.averageIntervalDays), locale),
    overdue: formatCount(client.overdueDays, locale),
  });
}

export function AtRisk() {
  const nav = useNav();
  const canSee = () => permissions()?.financialReports === true && permissions()?.clients === true;
  const data = resource(
    () => (canSee() ? 1 : null),
    () => requireApi().admin.clientsAtRisk(),
  );
  const copied = signal<{ text: string; tone: "success" | "danger" } | null>(null);

  async function copy() {
    const report = data();
    if (!report) return;
    try {
      const result = await Clipboard.writeText(atRiskCsv(report));
      if (result === "failed") throw new Error("Clipboard");
      Haptics.notification("success");
      copied.set({ text: t("business.finance.copied"), tone: "success" });
    } catch (error) {
      copied.set({ text: failureText(error), tone: "danger" });
    }
  }

  return (
    <Page
      testID="business-at-risk"
      title={t("business.atRisk.title")}
      headerRight={
        <HeaderActions when={data()}>
          <HeaderButton
            testID="at-risk-copy-csv"
            label={t("business.finance.copyCsv")}
            onPress={() => void copy()}
          />
        </HeaderActions>
      }
    >
      <If
        when={canSee()}
        else={
          <If when={permissions()} else={<Loading />}>
            <EmptyState
              title={t("business.noAccessTitle")}
              message={t("business.reports.noAccess")}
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
          {(report) => (
            <Scroll class="flex-1" contentClass="p-4 pb-12">
              <Text class="px-1 text-sm text-muted-foreground">
                {t("business.atRisk.lead", {
                  factor: formatCount(report().factor, displayLocale()),
                  visits: formatCount(report().minVisits, displayLocale()),
                })}
              </Text>
              <If when={copied()}>
                {(message) => (
                  <View class="pt-3">
                    <Notice tone={message().tone} text={message().text} />
                  </View>
                )}
              </If>
              <SectionTitle>
                {t("business.atRisk.clients", {
                  count: formatCount(report().clientsTotal, displayLocale()),
                })}
              </SectionTitle>
              <If
                when={report().clients.length > 0}
                else={<EmptyState title={t("business.atRisk.empty")} />}
              >
                <Card>
                  <Each of={report().clients}>
                    {(client, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <Row
                          testID={`at-risk-${client().clientId}`}
                          title={client().name}
                          subtitle={atRiskDetail(client(), displayLocale())}
                          onPress={() => nav.push({ kind: "client", id: client().clientId })}
                        />
                      </View>
                    )}
                  </Each>
                </Card>
              </If>
              <If when={report().waitlist.length > 0}>
                <SectionTitle>
                  {t("business.atRisk.waitlist", {
                    count: formatCount(report().waitlistTotal, displayLocale()),
                  })}
                </SectionTitle>
                <Card>
                  <Each of={report().waitlist}>
                    {(lead, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Divider />
                        </If>
                        <Row
                          testID={`at-risk-waitlist-${lead().entryId}`}
                          title={lead().name}
                          subtitle={[
                            lead().serviceNames.join(", "),
                            t("business.atRisk.waitlistDates", {
                              from: formatDay(lead().fromDate, displayLocale()),
                              to: formatDay(lead().toDate, displayLocale()),
                            }),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          onPress={() => nav.push({ kind: "client", id: lead().clientId })}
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
