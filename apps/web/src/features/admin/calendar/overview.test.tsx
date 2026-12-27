import { expect, test } from "bun:test";
import { renderApp } from "../../../../test/render";
import { CalendarOverview } from "./overview";
import { indexCalendar } from "./presentation";

test("week rows tell professionals apart by their initials", () => {
  const member = (id: string, displayName: string) => ({ id, displayName });
  const { container } = renderApp(
    <CalendarOverview
      view="week"
      dates={["2026-03-09"]}
      date="2026-03-09"
      today="2026-03-09"
      staff={[member("a", "Profesional A"), member("b", "Profesional B")] as never}
      index={indexCalendar([], "Europe/Madrid")}
      timeZone="Europe/Madrid"
      onDay={() => {}}
      onOpen={() => {}}
    />,
  );
  const avatars = [...container.querySelectorAll<HTMLElement>(".calendar-avatar")];
  expect(avatars.map((avatar) => avatar.textContent)).toEqual(["A", "B"]);
  // The day view colours each person the same way.
  expect(avatars[0]?.style.getPropertyValue("--person-hue")).not.toBe("");
});
