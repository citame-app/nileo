/**
 * The themes as tiles, like the web's: each a miniature of the app in its own colours (light and
 * dark side by side when it has both). A tap applies it here and saves it to the account, so the
 * web and the desktop follow.
 */
import { THEMES, type ThemeDefinition, type ThemePalette } from "@sob/contracts";
import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { Haptics } from "nsh/mobile";
import { api } from "../data/api";
import { families } from "../theme/tokens";
import { chooseTheme, language, themeId } from "../data/preferences";

function Miniature(props: { palette: ThemePalette; corner: number }) {
  const p = props.palette;
  return (
    <View class="h-20 flex-1 flex-row overflow-hidden" style={{ backgroundColor: p.bg }}>
      <View class="w-4 items-center gap-1 pt-2" style={{ backgroundColor: p.rail }}>
        <View class="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.railFg }} />
        <View class="h-1 w-2.5 rounded-full" style={{ backgroundColor: p.railActive }} />
        <View class="h-1 w-2.5 rounded-full" style={{ backgroundColor: p.railMuted }} />
      </View>
      <View class="flex-1 p-1.5">
        <View
          class="flex-1 justify-between border p-1.5"
          style={{ backgroundColor: p.surface, borderColor: p.border, borderRadius: props.corner }}
        >
          <View class="h-1.5 w-4/5 rounded-full" style={{ backgroundColor: p.fg }} />
          <View class="h-1.5 w-3/5 rounded-full" style={{ backgroundColor: p.fgMuted }} />
          <View class="flex-row gap-1">
            <View
              class="h-2.5 w-6"
              style={{ backgroundColor: p.accent, borderRadius: props.corner }}
            />
            <View
              class="h-2.5 w-4"
              style={{ backgroundColor: p.accentSoft, borderRadius: props.corner }}
            />
          </View>
        </View>
      </View>
    </View>
  );
}

const nameOf = (theme: ThemeDefinition) => (language() === "en" ? theme.name.en : theme.name.es);

export function pickTheme(id: string) {
  Haptics.selection();
  chooseTheme(id);
  // The web and the desktop follow the same choice; a failure leaves it chosen on this device.
  void api()
    ?.saveAppearance({ themeId: id })
    .catch(() => undefined);
}

export function ThemePicker() {
  return (
    <View class="flex-row flex-wrap gap-3" role="radiogroup">
      <Each of={THEMES}>
        {(theme) => {
          const selected = () => themeId() === theme().id;
          const corner = Math.min(theme().radius.md, 8);
          return (
            <Button
              testID={`theme-${theme().id}`}
              accessibilityLabel={nameOf(theme())}
              role="radio"
              selected={selected()}
              onPress={() => pickTheme(theme().id)}
              class={`w-[47%] gap-2 rounded-(--radius-xl) border-2 bg-card p-2 ${selected() ? "border-primary" : "border-border"}`}
            >
              <View class="flex-row gap-px overflow-hidden rounded-(--radius-lg) border border-border">
                <Each of={[theme().light, theme().dark].filter((p) => p !== undefined)}>
                  {(palette) => <Miniature palette={palette()} corner={corner} />}
                </Each>
              </View>
              <View class="flex-row items-center justify-between px-1">
                <Text
                  class="flex-1 text-sm font-semibold text-foreground"
                  style={{ fontFamily: families[theme().fonts.display] }}
                >
                  {nameOf(theme())}
                </Text>
                <If when={selected()}>
                  <Text class="text-sm font-semibold text-accent-text">✓</Text>
                </If>
              </View>
            </Button>
          );
        }}
      </Each>
    </View>
  );
}
