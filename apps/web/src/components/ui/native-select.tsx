import type { ComponentPropsWithRef } from "react";
import { cn } from "~/lib/cn";
import { ChevronDownIcon } from "./icons";
import { inputClasses } from "./input";

export interface NativeSelectProps extends ComponentPropsWithRef<"select"> {
  /** Classes for the wrapper that positions the chevron, e.g. margins and width. */
  wrapperClassName?: string;
}

/**
 * shadcn/ui native select: the platform `<select>` (best on phones and with screen readers)
 * with Nileo's control look and chevron. Label it yourself.
 */
export function NativeSelect({ className, wrapperClassName, ...props }: NativeSelectProps) {
  return (
    <div data-slot="native-select-wrapper" className={cn("relative", wrapperClassName)}>
      <select
        data-slot="native-select"
        className={cn(inputClasses, "appearance-none pr-10", className)}
        {...props}
      />
      <ChevronDownIcon
        aria-hidden="true"
        className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-muted"
      />
    </div>
  );
}
