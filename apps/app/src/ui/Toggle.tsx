import { Text, View } from "nsh";
import { Switch } from "nsh/base";

/** A setting that is on or off, with its label and an optional line below it. */
export function Toggle(props: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  testID?: string;
}) {
  return (
    <Switch
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.checked)}
      class="min-h-14 flex-row-reverse items-center gap-3 px-4 py-3 disabled:opacity-50"
      trackClass="h-7 w-12 rounded-full bg-input p-0.5 checked:bg-primary transition-colors"
      thumbClass="h-6 w-6 rounded-full bg-card shadow-sm checked:translate-x-5 transition-transform"
    >
      <View class="flex-1 gap-0.5">
        <Text class="text-base text-foreground">{props.label}</Text>
        <If when={props.hint}>
          <Text class="text-sm text-muted-foreground">{props.hint}</Text>
        </If>
      </View>
    </Switch>
  );
}
