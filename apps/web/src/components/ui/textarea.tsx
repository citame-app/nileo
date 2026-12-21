import type { ComponentPropsWithRef } from "react";
import { cn } from "~/lib/cn";
import { inputClasses } from "./input";

/** shadcn/ui textarea: a native `<textarea>` with Nileo's control look. Label it yourself. */
export function Textarea({ className, ...props }: ComponentPropsWithRef<"textarea">) {
  return (
    <textarea data-slot="textarea" className={cn(inputClasses, "resize-y", className)} {...props} />
  );
}
