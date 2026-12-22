import { createTranslator, type TranslationKey } from "~/i18n";
import { pageMeta } from "~/lib/seo";

/** `head` for a section of the client's account: its own translated title, never indexed. */
export function accountHead(titleKey: TranslationKey) {
  return ({
    match,
  }: {
    match: { context: { locale: Parameters<typeof createTranslator>[0]; salon: { name: string } } };
  }) => {
    const { locale, salon } = match.context;
    const t = createTranslator(locale);
    return {
      meta: pageMeta({
        title: t(titleKey),
        description: t("account.lead"),
        siteName: salon.name,
        locale,
        noindex: true,
      }),
    };
  };
}
