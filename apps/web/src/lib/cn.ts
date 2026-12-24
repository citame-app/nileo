import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * Nileo's own type scale (`text-display`, `text-title`, `text-heading`) is a font size, not a
 * colour: without this, merging `text-heading text-muted` would drop the size.
 */
const merge = extendTailwindMerge({
  extend: {
    theme: { text: ["display", "title", "heading"] },
  },
});

/** Joins class names, skipping falsy values; a later Tailwind class wins over an earlier one. */
export function cn(...inputs: ClassValue[]): string {
  return merge(clsx(inputs));
}
