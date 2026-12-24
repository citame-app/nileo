/**
 * The signed-in app: Agenda, Clients, Inbox and More. Phones show the system's tab bar with a navigation
 * stack per tab; the desktops a sidebar beside the selected section's stack.
 */
import { findTheme } from "@sob/contracts";
import { effect, signal, Text, untracked, View } from "nsh";
import { Button, createNavStack, NavStack, type NavStackState } from "nsh/base";
import { t } from "nsh/i18n";
import { isAvailable as hasTabBar, Icon, TabBar } from "nsh/mobile";
import { chooseTheme, themeId } from "./data/preferences";
import { me } from "./data/workspace";
import { type Nav, NavContext, type Route, SectionShown } from "./nav";
import { openFromNotification } from "./push/device";
import { renderRoute } from "./routes";
import { openNotices } from "./screens/Inbox";
import { pendingApprovals } from "./screens/PendingApprovals";
import { ICONS } from "./ui/icons";
import { ConnectionBanner, RouteBoundary } from "./ui/Recovery";

type Section = "agenda" | "clients" | "inbox" | "more";

const SECTIONS: readonly Section[] = ["agenda", "clients", "inbox", "more"];
const sectionTitle = (section: Section) => t(`tabs.${section}`);

export function Shell() {
  const selected = signal<Section>("agenda");
  const stacks: Record<Section, NavStackState<Route>> = {
    agenda: createNavStack<Route>([{ kind: "agenda" }]),
    clients: createNavStack<Route>([{ kind: "clients" }]),
    inbox: createNavStack<Route>([{ kind: "inbox" }]),
    more: createNavStack<Route>([{ kind: "more" }]),
  };

  effect(() => {
    const appointmentId = openFromNotification();
    if (!appointmentId) return;
    openFromNotification.set(null);
    selected.set("inbox");
    stacks.inbox.setRoutes([{ kind: "inbox" }, { kind: "appointment", id: appointmentId }]);
  });

  // The theme saved to the account (chosen on the web, the desktop or another phone) wins.
  effect(() => {
    const saved = me()?.themeId;
    if (saved && findTheme(saved) && saved !== untracked(themeId)) chooseTheme(saved);
  });

  function render(section: Section) {
    const stack = stacks[section];
    const nav: Nav = {
      push: (route) => stack.push(route),
      pop: () => stack.pop(),
      replace: (route) => stack.replace(route),
      popToRoot: () => stack.popToRoot(),
    };
    return (
      <NavContext.Provider value={nav}>
        <SectionShown.Provider value={() => selected() === section}>
          <NavStack state={stack} testID={`stack-${section}`} style={{ flex: 1 }}>
            {(route, index) => (
              // A page that throws shows a retry screen instead of taking the app down.
              <RouteBoundary onBack={index() > 0 ? () => stack.remove(route) : undefined}>
                {renderRoute(route)}
              </RouteBoundary>
            )}
          </NavStack>
        </SectionShown.Provider>
      </NavContext.Provider>
    );
  }

  /** Every section stays mounted, keeping its pages and scroll position while another shows. */
  const sections = (
    <Each of={SECTIONS}>
      {(section) => (
        <View class="flex-1" style={{ display: selected() === section() ? "flex" : "none" }}>
          {render(section())}
        </View>
      )}
    </Each>
  );

  const badge = () => {
    const count = (openNotices() ?? 0) + (pendingApprovals() ?? 0);
    return count ? (count > 99 ? "99+" : String(count)) : null;
  };

  return (
    <If
      when={hasTabBar}
      else={
        <View class="flex-1 flex-row bg-background">
          <View class="w-60 gap-1 border-r border-border bg-sidebar px-3 py-5" role="navigation">
            <Text class="px-3 pb-4 text-xl font-display font-semibold text-sidebar-foreground">Nileo</Text>
            <Each of={SECTIONS}>
              {(section) => (
                <Button
                  role="tab"
                  selected={selected() === section()}
                  onPress={() => {
                    if (selected() === section()) stacks[section()].popToRoot();
                    selected.set(section());
                  }}
                  class="flex-row items-center justify-between rounded-(--radius-lg) px-3 py-2.5 hover:bg-sidebar-accent selected:bg-sidebar-accent"
                >
                  <Text class="text-base text-sidebar-foreground">{sectionTitle(section())}</Text>
                  <If when={section() === "inbox" && badge()}>
                    <View class="rounded-full bg-primary px-2 py-0.5">
                      <Text class="text-xs font-semibold text-primary-foreground">{badge()}</Text>
                    </View>
                  </If>
                </Button>
              )}
            </Each>
          </View>
          <View class="flex-1">
            <ConnectionBanner />
            {sections}
          </View>
        </View>
      }
    >
      <View class="flex-1 bg-background">
        {sections}
        <ConnectionBanner />
        <TabBar
          testID="tabs"
          items={SECTIONS.map((section) => ({
            title: sectionTitle(section),
            icon: Icon(ICONS[section]),
            badge: section === "inbox" ? badge() : null,
          }))}
          selectedIndex={SECTIONS.indexOf(selected())}
          onChange={({ index }) => {
            const section = SECTIONS[index] ?? "agenda";
            // Choosing the tab shown goes back to its first page, as system apps do.
            if (section === selected()) stacks[section].popToRoot();
            selected.set(section);
          }}
        />
      </View>
    </If>
  );
}
