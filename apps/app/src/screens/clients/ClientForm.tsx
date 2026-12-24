/**
 * The client's contact details as a bottom sheet: adding a client from the directory and editing
 * one from their page. The sheet only gathers and checks the values; the caller saves them.
 */
import { Scroll, signal, Text, View } from "nsh";
import { Input, Sheet } from "nsh/base";
import { t } from "nsh/i18n";
import { Haptics } from "nsh/mobile";
import { ActionButton, failureText, Segmented } from "../../ui/kit";
import { Toggle } from "../../ui/Toggle";

export interface ClientFormValues {
  name: string;
  phone: string;
  email: string;
  notes: string;
  /** The extra contact details: postal address, tax id and birthday (`dd/mm` or `dd/mm/yyyy`). */
  address: string;
  taxId: string;
  birthday: string;
}

export const EMPTY_CLIENT_FORM: ClientFormValues = {
  name: "",
  phone: "",
  email: "",
  notes: "",
  address: "",
  taxId: "",
  birthday: "",
};

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface Birthday {
  day: number;
  month: number;
  year?: number | null;
}

/**
 * "14/3", "14/03/1990" or "14-3-1990" as a birthday; `null` for an empty text and `undefined`
 * for one that is not a real day.
 */
export function parseBirthday(text: string): Birthday | null | undefined {
  const value = text.trim();
  if (!value) return null;
  const match = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}))?$/.exec(value);
  if (!match) return undefined;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = match[3] ? Number(match[3]) : null;
  if (year !== null && (year < 1900 || year > 2100)) return undefined;
  const date = new Date(Date.UTC(year ?? 2000, month - 1, day));
  if (month < 1 || month > 12 || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    return undefined;
  return year === null ? { day, month } : { day, month, year };
}

/** A birthday as the form writes it: "14/03" or "14/03/1990". */
export function birthdayText(birthday: Birthday | null | undefined): string {
  if (!birthday) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const base = `${pad(birthday.day)}/${pad(birthday.month)}`;
  return birthday.year ? `${base}/${birthday.year}` : base;
}

/** "Añadir e invitar": send the booking link after adding, and whether the client agreed now. */
export interface InviteChoice {
  channel: "email" | "sms" | "optimized";
  /** The client agreed at the counter to commercial messages on the chosen channels. */
  consent: boolean;
}

/** The channels an invitation asks consent for: the chosen one, or every reachable one. */
export function inviteConsentChannels(
  choice: InviteChoice,
  values: Pick<ClientFormValues, "email" | "phone">,
): ("email" | "sms")[] {
  if (!choice.consent) return [];
  const reachable: ("email" | "sms")[] = [];
  if (values.email.trim()) reachable.push("email");
  if (values.phone.trim()) reachable.push("sms");
  return choice.channel === "optimized"
    ? reachable
    : reachable.filter((channel) => channel === choice.channel);
}

/** What is wrong with the values, as the form says it; null when they can be saved. */
export function validateClient(values: ClientFormValues): string | null {
  if (!values.name.trim()) return t("clients.form.nameRequired");
  const phone = values.phone.trim();
  if (phone && phone.length < 3) return t("clients.form.phoneInvalid");
  const email = values.email.trim();
  if (email && !EMAIL.test(email)) return t("clients.form.emailInvalid");
  if (parseBirthday(values.birthday) === undefined) return t("clients.form.birthdayInvalid");
  return null;
}

export function ClientFormSheet(props: {
  open: boolean;
  title: string;
  submitLabel: string;
  initial: ClientFormValues;
  /** False when the client's own account owns the email: shown, not editable. */
  emailEditable?: boolean;
  /** Shows the extra contact details (address, tax id, birthday). */
  details?: boolean;
  /**
   * Offers "Añadir e invitar" (a new client): `consent` lets the person record the client's
   * agreement to commercial messages, which the invitation needs.
   */
  invite?: { consent: boolean; label: string };
  onClose: () => void;
  /** Saves the values; a throw keeps the sheet open and shows why. */
  onSave: (values: ClientFormValues, invite: InviteChoice | null) => Promise<void>;
}) {
  return (
    <Sheet
      open={props.open}
      onOpenChange={(event) => {
        if (!event.open) props.onClose();
      }}
      closeOnSwipe
      accessibilityLabel={props.title}
      popupClass="max-h-[90%] rounded-t-(--radius-xl) bg-card"
      backdropClass="bg-black/40"
    >
      <ClientFormBody {...props} />
    </Sheet>
  );
}

function ClientFormBody(props: {
  title: string;
  submitLabel: string;
  initial: ClientFormValues;
  emailEditable?: boolean;
  details?: boolean;
  invite?: { consent: boolean; label: string };
  onClose: () => void;
  onSave: (values: ClientFormValues, invite: InviteChoice | null) => Promise<void>;
}) {
  // Made on each opening of the sheet: it starts from what the caller shows now.
  const inviting = signal(false);
  const channel = signal<InviteChoice["channel"]>("optimized");
  const consent = signal(false);
  const name = signal(props.initial.name);
  const phone = signal(props.initial.phone);
  const email = signal(props.initial.email);
  const notes = signal(props.initial.notes);
  const address = signal(props.initial.address);
  const taxId = signal(props.initial.taxId);
  const birthday = signal(props.initial.birthday);
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const emailEditable = () => props.emailEditable !== false;

  async function save() {
    const values = {
      name: name(),
      phone: phone(),
      email: email(),
      notes: notes(),
      address: address(),
      taxId: taxId(),
      birthday: birthday(),
    };
    const invalid = validateClient(values);
    if (invalid) {
      failure.set(invalid);
      Haptics.notification("error");
      return;
    }
    const invite = props.invite && inviting() ? { channel: channel(), consent: consent() } : null;
    if (invite && !values.email.trim() && !values.phone.trim()) {
      failure.set(t("clients.invite.needsContact"));
      Haptics.notification("error");
      return;
    }
    busy.set(true);
    failure.set(null);
    try {
      await props.onSave(values, invite);
    } catch (error) {
      Haptics.notification("error");
      failure.set(error instanceof FormMessage ? error.message : failureText(error));
    } finally {
      busy.set(false);
    }
  }

  const field =
    "min-h-12 rounded-(--radius-lg) border border-input bg-background px-3 text-base text-foreground placeholder:text-muted-foreground";

  return (
    <Scroll contentClass="gap-4 p-5 pb-8" keyboardShouldPersistTaps="handled">
      <View class="mx-auto h-1.5 w-10 rounded-full bg-muted" />
      <Text class="text-xl font-display font-semibold text-foreground">{props.title}</Text>

      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.form.name")}</Text>
        <Input
          testID="client-form-name"
          accessibilityLabel={t("clients.form.name")}
          value={name()}
          onChange={(event) => name.set(event.value)}
          autoCapitalize="words"
          autoCorrect={false}
          autoComplete="name"
          returnKeyType="next"
          maxLength={200}
          class={field}
        />
      </View>

      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.form.phone")}</Text>
        <Input
          testID="client-form-phone"
          accessibilityLabel={t("clients.form.phone")}
          value={phone()}
          onChange={(event) => phone.set(event.value)}
          placeholder={t("clients.form.optional")}
          keyboardType="phone-pad"
          autoComplete="tel"
          maxLength={40}
          class={field}
        />
      </View>

      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.form.email")}</Text>
        <Input
          testID="client-form-email"
          accessibilityLabel={t("clients.form.email")}
          value={email()}
          onChange={(event) => email.set(event.value)}
          placeholder={t("clients.form.optional")}
          readonly={!emailEditable()}
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          maxLength={254}
          class={`${field} ${emailEditable() ? "" : "opacity-60"}`}
        />
        <If when={!emailEditable()}>
          <Text class="text-xs text-muted-foreground">{t("clients.form.emailLocked")}</Text>
        </If>
      </View>

      <View class="gap-1.5">
        <Text class="text-sm font-medium text-foreground">{t("clients.form.notes")}</Text>
        <Input
          testID="client-form-notes"
          accessibilityLabel={t("clients.form.notes")}
          value={notes()}
          onChange={(event) => notes.set(event.value)}
          placeholder={t("clients.form.notesPlaceholder")}
          multiline
          maxLength={2000}
          class={`${field} min-h-24 py-3`}
        />
      </View>

      <If when={props.details}>
        <View class="gap-1.5">
          <Text class="text-sm font-medium text-foreground">{t("clients.form.birthday")}</Text>
          <Input
            testID="client-form-birthday"
            accessibilityLabel={t("clients.form.birthday")}
            value={birthday()}
            onChange={(event) => birthday.set(event.value)}
            placeholder={t("clients.form.birthdayPlaceholder")}
            keyboardType="numbers-and-punctuation"
            maxLength={10}
            class={field}
          />
        </View>
        <View class="gap-1.5">
          <Text class="text-sm font-medium text-foreground">{t("clients.form.address")}</Text>
          <Input
            testID="client-form-address"
            accessibilityLabel={t("clients.form.address")}
            value={address()}
            onChange={(event) => address.set(event.value)}
            placeholder={t("clients.form.optional")}
            autoComplete="street-address"
            multiline
            maxLength={500}
            class={`${field} min-h-16 py-3`}
          />
        </View>
        <View class="gap-1.5">
          <Text class="text-sm font-medium text-foreground">{t("clients.form.taxId")}</Text>
          <Input
            testID="client-form-tax-id"
            accessibilityLabel={t("clients.form.taxId")}
            value={taxId()}
            onChange={(event) => taxId.set(event.value)}
            placeholder={t("clients.form.optional")}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={50}
            class={field}
          />
        </View>
      </If>

      <If when={props.invite}>
        {(invite) => (
          <View class="gap-3 rounded-(--radius-lg) border border-border">
            <Toggle
              testID="client-form-invite"
              label={t("clients.invite.toggle")}
              hint={t("clients.invite.hint")}
              checked={inviting()}
              onChange={inviting.set}
            />
            <If when={inviting()}>
              <View class="gap-3 px-4 pb-4">
                <Segmented<InviteChoice["channel"]>
                  options={[
                    { value: "optimized", label: t("clients.invite.best") },
                    { value: "email", label: t("clients.invite.email") },
                    { value: "sms", label: t("clients.invite.sms") },
                  ]}
                  value={channel()}
                  onChange={channel.set}
                />
                <If
                  when={invite().consent}
                  else={
                    <Text class="text-xs text-muted-foreground">
                      {t("clients.invite.consentElsewhere")}
                    </Text>
                  }
                >
                  <View class="-mx-4">
                    <Toggle
                      testID="client-form-invite-consent"
                      label={t("clients.invite.consent")}
                      hint={t("clients.invite.consentHint")}
                      checked={consent()}
                      onChange={consent.set}
                    />
                  </View>
                </If>
              </View>
            </If>
          </View>
        )}
      </If>

      <If when={failure()}>
        <View class="rounded-(--radius-lg) bg-danger-soft p-3" accessibilityLiveRegion="assertive">
          <Text class="text-sm text-danger-fg">{failure()}</Text>
        </View>
      </If>

      <View class="gap-3 pt-1">
        <ActionButton
          testID="client-form-save"
          label={props.invite && inviting() ? props.invite.label : props.submitLabel}
          busy={busy()}
          onPress={() => void save()}
        />
        <ActionButton
          tone="ghost"
          label={t("common.cancel")}
          disabled={busy()}
          onPress={props.onClose}
        />
      </View>
    </Scroll>
  );
}

/** A reason to keep the sheet open that is the form's to say, not a request's failure. */
export class FormMessage extends Error {}
