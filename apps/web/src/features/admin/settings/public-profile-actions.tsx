import { useState } from "react";
import { buttonClasses } from "~/components/ui/button";
import { useI18n } from "~/i18n/react";

/** Lets the business check and share the public page it is editing. */
export function PublicProfileActions() {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const url = typeof window === "undefined" ? "/" : `${window.location.origin}/`;
  async function copy() {
    try {
      if (navigator.share) await navigator.share({ url });
      else await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      // Dismissing the share sheet is not an error worth showing.
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <a href="/" target="_blank" rel="noopener" className={buttonClasses({ variant: "outline" })}>
        {t("settingsUx.profile.preview")}
        <span className="sr-only"> {t("settingsUx.newTab")}</span>
      </a>
      <button
        type="button"
        className={buttonClasses({ variant: "ghost" })}
        onClick={() => void copy()}
      >
        {t("settingsUx.profile.share")}
      </button>
      <span role="status" className="text-sm text-muted">
        {copied ? t("settingsUx.profile.copied") : ""}
      </span>
    </div>
  );
}
