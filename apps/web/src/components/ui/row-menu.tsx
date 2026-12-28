import { Menu } from "@base-ui/react/menu";
import { cn } from "~/lib/cn";

export interface RowMenuItem {
  label: string;
  onSelect: () => void;
  destructive?: boolean;
}

/**
 * The "⋯" menu at the end of a list row. Rarely used or destructive actions (deactivate, delete)
 * live here instead of a one-click button on every card; they still open their own confirmation.
 */
export function RowMenu({ label, items }: { label: string; items: RowMenuItem[] }) {
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label={label}
        className="inline-flex size-11 items-center justify-center rounded-md text-lg leading-none text-muted hover:bg-sunken hover:text-fg"
      >
        <span aria-hidden="true">⋯</span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className="z-50">
          <Menu.Popup
            data-slot="menu-content"
            className="min-w-44 rounded-lg border border-line bg-surface p-1 shadow-md outline-none"
          >
            {items.map((item) => (
              <Menu.Item
                key={item.label}
                onClick={item.onSelect}
                className={cn(
                  "flex min-h-11 cursor-default items-center rounded-md px-3 text-sm outline-none data-highlighted:bg-sunken",
                  item.destructive && "text-danger-fg",
                )}
              >
                {item.label}
              </Menu.Item>
            ))}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
