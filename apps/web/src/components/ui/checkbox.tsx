import type { ComponentPropsWithRef } from "react";
import { cn } from "~/lib/cn";

type ChoiceProps = Omit<ComponentPropsWithRef<"input">, "type">;

/**
 * shadcn/ui checkbox kept native: forms, `onChange` and the browser's keyboard and
 * screen-reader behaviour stay as they are, in Nileo's accent colour.
 */
export function Checkbox({ className, ...props }: ChoiceProps) {
  return (
    <input
      type="checkbox"
      data-slot="checkbox"
      className={cn("shrink-0 accent-accent", className)}
      {...props}
    />
  );
}

/** One option of a radio group; native, like `Checkbox`. Group them with the same `name`. */
export function Radio({ className, ...props }: ChoiceProps) {
  return (
    <input
      type="radio"
      data-slot="radio-group-item"
      className={cn("shrink-0 accent-accent", className)}
      {...props}
    />
  );
}
