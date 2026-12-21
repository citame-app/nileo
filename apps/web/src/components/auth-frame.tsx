import type { ReactNode } from "react";
import { useI18n } from "~/i18n/react";

/** The image is anonymous generated editorial art; never a customer or salon portrait. */
export function AuthFrame({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  return (
    <div className="auth-frame page-container mx-auto grid w-full">
      <div className="auth-editorial" aria-hidden="true">
        <img
          src="/images/editorial/care-v1-800.webp"
          width="800"
          height="1000"
          alt=""
          decoding="async"
        />
      </div>
      <div className="auth-content min-w-0">
        {children}
        <p className="auth-signature">
          {locale === "en" ? "Your space at Nileo" : "Tu espacio en Nileo"}
        </p>
      </div>
    </div>
  );
}
