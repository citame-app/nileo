import type { AppointmentStatus } from "@sob/contracts";
import { cva } from "class-variance-authority";
import type { ComponentPropsWithRef } from "react";
import { cn } from "~/lib/cn";

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

/** shadcn/ui badge with Nileo's tones; shadcn's variant names map onto them. */
export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap [&_svg]:pointer-events-none [&_svg]:size-3",
  {
    variants: {
      tone: {
        neutral: "bg-sunken text-muted",
        accent: "bg-accent-soft text-accent-soft-fg",
        success: "bg-success-soft text-success-fg",
        warning: "bg-warning-soft text-warning-fg",
        danger: "bg-danger-soft text-danger-fg",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
);

const shadcnTones = {
  default: "accent",
  secondary: "neutral",
  destructive: "danger",
  outline: "neutral",
} as const satisfies Record<string, BadgeTone>;

export interface BadgeProps extends ComponentPropsWithRef<"span"> {
  tone?: BadgeTone;
  variant?: keyof typeof shadcnTones;
}

export function Badge({ tone, variant, className, ...props }: BadgeProps) {
  return (
    <span
      data-slot="badge"
      className={cn(
        badgeVariants({ tone: tone ?? (variant ? shadcnTones[variant] : "neutral") }),
        variant === "outline" && "border border-line bg-transparent",
        className,
      )}
      {...props}
    />
  );
}

export function statusTone(status: AppointmentStatus): BadgeTone {
  switch (status) {
    case "booked":
      return "accent";
    case "completed":
      return "success";
    case "no_show":
      return "danger";
    case "cancelled":
      return "neutral";
  }
}
