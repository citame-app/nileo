import { DEFAULT_THEME_ID } from "@sob/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { ThemePicker } from "~/features/account/appearance";
import { ProfileForm } from "~/features/account/profile-form";
import { UnsavedGuard } from "~/features/admin/unsaved-guard";
import { FamilyManager } from "~/features/family/family";
import { IntakeRecord } from "~/features/intake/record";
import { OAuthConnections } from "~/features/oauth/connections";
import { DesktopDevices } from "~/features/oauth/desktop-devices";
import { useI18n } from "~/i18n/react";
import { bootstrapQuery } from "~/server/request";
import { accountHead } from "~/features/account/route-head";

export const Route = createFileRoute("/account/profile")({
  head: accountHead("account.profile.title"),
  component: ProfilePage,
});

function ProfilePage() {
  const { t } = useI18n();
  const { session } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const router = useRouter();
  const [intakeDirty, setIntakeDirty] = useState(false);
  if (!session) return null;
  return (
    <section aria-label={t("account.profile.title")} className="account-profile">
      <UnsavedGuard dirty={intakeDirty} />
      <p className="mb-6 text-muted">{t("account.profile.lead")}</p>
      <ProfileForm
        initial={{ name: session.user.name, email: session.user.email, phone: session.phone }}
        onSaved={(me) => {
          queryClient.setQueryData(bootstrapQuery.queryKey, (previous) =>
            previous ? { ...previous, session: me } : previous,
          );
          void router.invalidate();
        }}
      />
      <div id="appearance" className="account-profile-block">
        <ThemePicker
          themeId={session.themeId ?? DEFAULT_THEME_ID}
          onChange={(themeId) => {
            queryClient.setQueryData(bootstrapQuery.queryKey, (previous) =>
              previous?.session
                ? { ...previous, session: { ...previous.session, themeId } }
                : previous,
            );
            void router.invalidate();
          }}
        />
      </div>
      {session.user.role !== "client" && (
        <DesktopDevices key={session.user.id} userId={session.user.id} />
      )}
      <div className="account-profile-block" id="connected-apps">
        <OAuthConnections key={session.user.id} userId={session.user.id} />
      </div>
      {session.user.role === "client" && session.clientId && (
        <div className="account-profile-block" id="family">
          <FamilyManager scope="own" />
        </div>
      )}
      {session.user.role === "client" && session.clientId && (
        <div className="account-profile-block">
          <IntakeRecord onDirtyChange={setIntakeDirty} />
        </div>
      )}
    </section>
  );
}
