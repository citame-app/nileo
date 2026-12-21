import type { ComponentPropsWithRef } from "react";
import { cn } from "~/lib/cn";

/** Nileo's text control look, shared by `Input`, `TextField` and the other fields. */
export const inputClasses =
  "block min-h-11 w-full rounded-md border bg-surface px-3.5 py-2.5 text-base text-fg " +
  "placeholder:text-muted/70 transition-colors disabled:opacity-60 " +
  "border-line-strong hover:border-fg/60 focus:border-ring read-only:bg-sunken read-only:text-muted " +
  "aria-invalid:border-danger-fg";

/** shadcn/ui input: a native `<input>` with Nileo's 44px control look. Label it yourself. */
export function Input({ className, type = "text", ...props }: ComponentPropsWithRef<"input">) {
  return <input type={type} data-slot="input" className={cn(inputClasses, className)} {...props} />;
}
