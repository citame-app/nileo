/**
 * A professional chosen from the team as chips, with a first chip for "none" (or the default the
 * caller names). The active team loads once per screen; without access to it the choice hides.
 */
import { resource, Scroll, Text, View } from "nsh";
import { requireApi } from "../data/api";
import { Chip } from "./booking/parts";

export type StaffOption = { id: string; displayName: string };

/** The whole team while `enabled`, people who left included, or null without access to it. */
export function team(enabled: () => boolean = () => true) {
  return resource(
    () => (enabled() ? true : null),
    async (): Promise<(StaffOption & { active: boolean })[] | null> => {
      try {
        const { staff } = await requireApi().admin.staff.list();
        return staff.map(({ id, displayName, active }) => ({ id, displayName, active }));
      } catch {
        return null;
      }
    },
  );
}

/** The active members of the team while `enabled`, or null when the account cannot list them. */
export function activeStaff(enabled: () => boolean = () => true) {
  const members = team(enabled);
  return (): StaffOption[] | null | undefined => members()?.filter((member) => member.active);
}

export function StaffChoice(props: {
  label: string;
  staff: readonly StaffOption[];
  value: string | null;
  /** The first chip, chosen when `value` is null ("Nadie", "La de la venta"); left out, no chip. */
  noneLabel?: string;
  onChange: (id: string | null) => void;
  disabled?: boolean;
  testID?: string;
}) {
  const prefix = () => props.testID ?? "staff-choice";
  const text = (selected: boolean) =>
    `text-sm font-semibold ${selected ? "text-primary-foreground" : "text-foreground"}`;
  return (
    <View class="gap-1.5">
      <Text class="text-sm font-medium text-foreground">{props.label}</Text>
      <Scroll
        horizontal
        scrollbar={false}
        contentClass="flex-row gap-2"
        keyboardShouldPersistTaps="handled"
      >
        <If when={props.noneLabel}>
          <Chip
            testID={`${prefix()}-none`}
            selected={props.value === null}
            disabled={props.disabled}
            onPress={() => props.onChange(null)}
          >
            <Text class={text(props.value === null)}>{props.noneLabel}</Text>
          </Chip>
        </If>
        <Each of={props.staff}>
          {(member) => (
            <Chip
              testID={`${prefix()}-${member().id}`}
              selected={props.value === member().id}
              disabled={props.disabled}
              onPress={() => props.onChange(member().id)}
            >
              <Text class={text(props.value === member().id)}>{member().displayName}</Text>
            </Chip>
          )}
        </Each>
      </Scroll>
    </View>
  );
}
