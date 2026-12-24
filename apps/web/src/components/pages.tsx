import { Link, useRouter } from "@tanstack/react-router";
import { useI18n } from "~/i18n/react";
import { useEffect } from "react";
import { buttonClasses } from "./ui/button";
import { SearchIcon } from "./ui/icons";
import { EmptyState, ErrorState } from "./ui/states";

export function PageContainer({
  children,
  width = "max-w-5xl",
}: {
  children: React.ReactNode;
  width?: string;
}) {
  return <div className={`page-container mx-auto w-full ${width} px-4 sm:px-6`}>{children}</div>;
}

export function NotFoundPage() {
  const { t } = useI18n();
  const title = t("notFound.title");
  useEffect(() => {
    document.title = title;
  }, [title]);
  return (
    <PageContainer width="max-w-xl">
      <div className="py-16">
        <EmptyState
          as="h1"
          title={t("notFound.title")}
          description={t("notFound.body")}
          icon={<SearchIcon width={24} height={24} />}
        >
          <Link to="/" className={buttonClasses({ variant: "primary" })}>
            {t("notFound.home")}
          </Link>
        </EmptyState>
      </div>
    </PageContainer>
  );
}

export function ErrorPage({ error, reset }: { error: unknown; reset?: () => void }) {
  const router = useRouter();
  return (
    <PageContainer width="max-w-xl">
      <div className="py-16">
        <ErrorState
          error={error}
          onRetry={() => {
            reset?.();
            void router.invalidate();
          }}
        />
      </div>
    </PageContainer>
  );
}

/** Heading block shared by every page: one h1, optional lead text. */
export function PageHeading({
  title,
  lead,
  eyebrow,
}: {
  title: string;
  lead?: string;
  eyebrow?: string;
}) {
  return (
    <header className="page-heading mb-8">
      <h1 className="text-title">{title}</h1>
      {eyebrow && (
        <p className="page-heading-context mt-2 text-sm font-semibold text-accent-text">
          {eyebrow}
        </p>
      )}
      {lead && <p className="mt-2 max-w-prose text-lg text-muted">{lead}</p>}
    </header>
  );
}
