import type { ReactNode } from "react";
import { GlobeIcon, MonitorIcon } from "~/components/ui/icons";

/**
 * Sign-in when an app is asking for access: no editorial photograph and no customer voice, just
 * the two ends of the handoff (the salon and the app) above the form.
 */
export function ConnectFrame({
  salonName,
  desktop,
  children,
}: {
  salonName: string;
  desktop: boolean;
  children: ReactNode;
}) {
  return (
    <div className="connect-frame page-container mx-auto w-full">
      <div className="connect-content min-w-0">
        <div className="connect-handoff" aria-hidden="true">
          <span className="connect-mark connect-mark-salon">{salonName.trim().charAt(0)}</span>
          <span className="connect-link" />
          <span className="connect-mark connect-mark-app">
            {desktop ? (
              <MonitorIcon width={22} height={22} />
            ) : (
              <GlobeIcon width={22} height={22} />
            )}
          </span>
        </div>
        {children}
      </div>
    </div>
  );
}
