import { DEFAULT_THEME_ID, THEMES, type ThemeDefinition, type ThemePalette } from "@sob/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { type KeyboardEvent, useRef, useState } from "react";
import { useI18n } from "~/i18n/react";
import { api } from "~/lib/api/instance";
import { FONT_STACKS } from "~/lib/skin";
import { bootstrapQuery } from "~/server/request";

/**
 * A miniature of the app in one palette: the side rail, a card with a title, a line of text and
 * a button. Painted with the theme's own values whatever theme is active.
 */
function Miniature({ theme, palette }: { theme: ThemeDefinition; palette: ThemePalette }) {
  const corner = `${Math.min(theme.radius.md, 10)}px`;
  return (
    <span className="flex h-24 flex-1 overflow-hidden" style={{ background: palette.bg }}>
      <span
        className="flex w-5 shrink-0 flex-col items-center gap-1.5 pt-2"
        style={{ background: palette.rail }}
      >
        <span className="size-2 rounded-full" style={{ background: palette.railFg }} />
        <span className="h-1.5 w-3 rounded-full" style={{ background: palette.railActive }} />
        <span className="h-1.5 w-3 rounded-full" style={{ background: palette.railMuted }} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1.5 p-2">
        <span
          className="truncate leading-none"
          style={{
            color: palette.fg,
            fontFamily: FONT_STACKS[theme.fonts.display],
            fontWeight: theme.fonts.displayWeight,
            fontSize: "1.05rem",
          }}
        >
          Aa
        </span>
        <span
          className="flex flex-1 flex-col justify-between gap-1 border p-1.5"
          style={{ background: palette.surface, borderColor: palette.border, borderRadius: corner }}
        >
          <span className="h-1.5 w-4/5 rounded-full" style={{ background: palette.fg }} />
          <span className="h-1.5 w-3/5 rounded-full" style={{ background: palette.fgMuted }} />
          <span className="flex gap-1">
            <span
              className="h-3 w-8"
              style={{ background: palette.accent, borderRadius: corner }}
            />
            <span
              className="h-3 w-6"
              style={{ background: palette.accentSoft, borderRadius: corner }}
            />
          </span>
        </span>
      </span>
    </span>
  );
}

function Tile({ theme }: { theme: ThemeDefinition }) {
  const palettes = [theme.light, theme.dark].filter((palette) => palette !== undefined);
  return (
    <span
      aria-hidden="true"
      className="flex w-full gap-px overflow-hidden rounded-md border border-line"
    >
      {palettes.map((palette) => (
        <Miniature key={palette.bg} theme={theme} palette={palette} />
      ))}
    </span>
  );
}

/** Columns the grid lays out now, so up and down move a row. */
function columns(grid: HTMLElement | null): number {
  if (!grid || typeof getComputedStyle !== "function") return 1;
  const template = getComputedStyle(grid).gridTemplateColumns;
  return Math.max(1, template ? template.split(" ").filter(Boolean).length : 1);
}

export function AccountThemePicker({
  themeId,
  inSheet = false,
}: {
  themeId?: string | null;
  inSheet?: boolean;
}) {
  const queryClient = useQueryClient();
  const router = useRouter();
  return (
    <ThemePicker
      themeId={themeId ?? DEFAULT_THEME_ID}
      inSheet={inSheet}
      onChange={(next) => {
        queryClient.setQueryData(bootstrapQuery.queryKey, (previous) =>
          previous?.session
            ? { ...previous, session: { ...previous.session, themeId: next } }
            : previous,
        );
        void router.invalidate();
      }}
    />
  );
}

export function ThemePicker({
  themeId,
  onChange,
  inSheet = false,
}: {
  inSheet?: boolean;
  themeId: string;
  onChange: (themeId: string) => void;
}) {
  const { t, locale } = useI18n();
  // The tile picked is selected at once, and stays selected while the page's session catches up
  // (it reloads after onChange). A failed save goes back to the account's theme.
  const [picked, setPicked] = useState<{ id: string; over: string } | null>(null);
  const save = useMutation({
    mutationFn: (next: string) => api().saveAppearance({ themeId: next }),
    onSuccess: ({ themeId: id }) => onChange(id),
    onError: () => setPicked(null),
  });
  const shown = picked && picked.over === themeId ? picked.id : themeId;
  const language = locale === "en" ? "en" : "es";
  const grid = useRef<HTMLDivElement>(null);
  const [cursor, setCursor] = useState(() =>
    Math.max(
      0,
      THEMES.findIndex((theme) => theme.id === themeId),
    ),
  );

  function apply(theme: ThemeDefinition) {
    if (save.isPending || theme.id === shown) return;
    setPicked({ id: theme.id, over: themeId });
    save.mutate(theme.id);
  }

  function move(event: KeyboardEvent<HTMLDivElement>) {
    const step = {
      ArrowRight: 1,
      ArrowLeft: -1,
      ArrowDown: columns(grid.current),
      ArrowUp: -columns(grid.current),
      Home: -THEMES.length,
      End: THEMES.length,
    }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    const next = Math.min(THEMES.length - 1, Math.max(0, cursor + step));
    setCursor(next);
    grid.current?.querySelectorAll<HTMLElement>("[role=radio]")[next]?.focus();
  }

  return (
    <section className="space-y-3" aria-labelledby="theme-picker-title">
      <h2 id="theme-picker-title" className={inSheet ? "sr-only" : "text-heading"}>
        {t("appearance.title")}
      </h2>
      <p className="text-sm text-muted">{t("appearance.lead")}</p>
      <div
        ref={grid}
        role="radiogroup"
        aria-labelledby="theme-picker-title"
        aria-describedby="theme-picker-keys"
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
        onKeyDown={move}
      >
        {THEMES.map((theme, index) => {
          const checked = shown === theme.id;
          return (
            // a native radio selects on every arrow press, which would save each theme passed over.
            <div
              key={theme.id}
              role="radio"
              aria-checked={checked}
              aria-disabled={save.isPending || undefined}
              tabIndex={index === cursor ? 0 : -1}
              onFocus={() => setCursor(index)}
              onClick={() => apply(theme)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  apply(theme);
                }
              }}
              className="flex cursor-pointer flex-col gap-2 rounded-lg border border-line bg-surface p-2 transition-colors hover:border-line-strong focus-visible:outline-3 focus-visible:outline-ring aria-checked:border-accent aria-checked:outline-2 aria-checked:outline-accent"
            >
              <Tile theme={theme} />
              <span className="flex min-h-9 items-center justify-between gap-2 px-1 font-medium">
                {theme.name[language]}
                {checked && (
                  <span aria-hidden="true" className="text-accent-text">
                    ✓
                  </span>
                )}
              </span>
            </div>
          );
        })}
      </div>
      <p id="theme-picker-keys" className="text-xs text-muted">
        {t("appearance.keys")}
      </p>
      {save.isError && (
        <p role="alert" className="text-sm text-danger-fg">
          {t("appearance.failed")}
        </p>
      )}
    </section>
  );
}
