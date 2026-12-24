import { useRouterState } from "@tanstack/react-router";

/**
 * The path of the page on screen. `location` changes as soon as a navigation starts, so layout
 * keyed on it re-arranges the previous page for a moment before the next one replaces it.
 */
export function useRenderedPathname(): string {
  return useRouterState({
    select: (state) => {
      const match = state.matches.length > 1 ? state.matches.at(-1) : undefined;
      // A path that matched no route has only the root match.
      return (match?.pathname ?? state.location.pathname).replace(/(?<=.)\/$/, "");
    },
  });
}
