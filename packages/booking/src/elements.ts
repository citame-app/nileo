import { challenge } from "./turnstile.js";
import { LitElement, html, nothing, type PropertyValues } from "lit";
import { BookingClient, BookingError, openPayment } from "./client.js";
import { messages } from "./messages.js";
import { styles } from "./styles.js";
import type { NileoChoice } from "./choices.js";
import type {
  BookingAvailability,
  BookingCatalog,
  BookingCodeRequest,
  BookingMethod,
  BookingQuote,
  BookingResult,
  BookingSelection,
  BookingSubmission,
} from "./types.js";

type Service = BookingCatalog["services"][number];
type Slot = BookingAvailability["slots"][number];
type Intent = {
  service: Service;
  selection: BookingSelection;
  quote: BookingQuote;
  submission?: BookingSubmission;
  pending?: BookingResult;
};
type Step =
  | { kind: "service" }
  | { kind: "time"; service: Service }
  | { kind: "details"; intent: Intent }
  | { kind: "verify"; intent: Intent; challengeId: string; email: string }
  | { kind: "review"; intent: Intent; method: BookingMethod }
  | { kind: "result"; intent: Intent; result: BookingResult };
type Task = "catalog" | "slots" | "quote" | "send" | "verify" | "book" | "status";
type ChoiceEvent = CustomEvent<{ value: string }>;

const steps = ["service", "time", "details", "verify", "review", "result"];
const arrow = html`<svg
  width="20"
  height="20"
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d="M4 12h16m-7-7 7 7-7 7" />
</svg>`;
const dateAfter = (date: string, days: number) => {
  const next = new Date(date + "T00:00:00Z");
  next.setUTCDate(next.getUTCDate() + days);
  return next.toISOString().slice(0, 10);
};

export class NileoBooking extends LitElement {
  static override styles = styles;
  static override properties = {
    baseUrl: { attribute: "base-url" },
    locale: {},
    serviceId: { attribute: "service-id" },
    staffId: { attribute: "staff-id" },
    step: { state: true },
    busy: { state: true },
    error: { state: true },
    date: { state: true },
    slots: { state: true },
  };
  declare baseUrl: string;
  declare locale: string;
  declare serviceId: string;
  declare staffId: string;
  declare private step: Step;
  declare private busy: Task | null;
  declare private error: string;
  declare private date: string;
  declare private slots: Slot[];

  constructor() {
    super();
    this.baseUrl = "";
    this.locale = "es";
    this.serviceId = "";
    this.staffId = "";
    this.step = { kind: "service" };
    this.busy = null;
    this.error = "";
    this.date = "";
    this.slots = [];
  }
  private professional = "";
  private firstDay = "";
  private catalog?: BookingCatalog;
  private client?: BookingClient;
  private controller?: AbortController;
  private contact?: BookingCodeRequest;

  private get language() {
    return this.locale === "en" ? "en" : "es";
  }
  private get t() {
    return messages[this.language];
  }
  private get zone() {
    return this.catalog?.timezone ?? "UTC";
  }
  private get zoneLabel() {
    return (
      new Intl.DateTimeFormat(this.language, {
        timeZone: this.zone,
        timeZoneName: "longGeneric",
      })
        .formatToParts(new Date())
        .find((part) => part.type === "timeZoneName")?.value ?? this.zone
    );
  }
  private get today() {
    return new Intl.DateTimeFormat("sv-SE", { timeZone: this.zone }).format(new Date());
  }
  private formatDate(value: string, options: Intl.DateTimeFormatOptions) {
    return new Intl.DateTimeFormat(this.language, { timeZone: this.zone, ...options }).format(
      new Date(value),
    );
  }
  private money(amount: number, currency: string) {
    return new Intl.NumberFormat(this.language === "es" ? "es-ES" : "en-GB", {
      style: "currency",
      currency,
    }).format(amount / 100);
  }
  private emit(type: string, detail: object) {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }
  private go(step: Step, focus = true) {
    this.step = step;
    this.error = "";
    this.emit("nileo-step", { step: step.kind });
    if (focus)
      void this.updateComplete.then(() => {
        const title = this.renderRoot.querySelector<HTMLElement>("h2");
        title?.focus({ preventScroll: true });
        title?.scrollIntoView({ block: "nearest" });
      });
  }

  override connectedCallback() {
    super.connectedCallback();
    this.ownerDocument.defaultView?.addEventListener("focus", this.refreshPayment);
    this.ownerDocument.addEventListener("visibilitychange", this.refreshPayment);
    if (this.hasUpdated) {
      if (!this.catalog) this.start();
      else if (this.step.kind === "time") this.loadTimes(this.step.service);
      else this.refreshPayment();
    }
  }
  override disconnectedCallback() {
    super.disconnectedCallback();
    this.controller?.abort();
    this.busy = null;
    this.ownerDocument.defaultView?.removeEventListener("focus", this.refreshPayment);
    this.ownerDocument.removeEventListener("visibilitychange", this.refreshPayment);
  }
  protected override updated(changes: PropertyValues<this>) {
    if (changes.has("baseUrl") || changes.has("serviceId") || changes.has("staffId")) this.start();
  }
  private start() {
    this.controller?.abort();
    this.client?.clear();
    this.client = undefined;
    this.catalog = undefined;
    this.contact = undefined;
    this.slots = [];
    this.professional = this.staffId || "";
    this.go({ kind: "service" }, false);
    this.run(
      "catalog",
      async (signal) => {
        if (!this.ownerDocument.defaultView?.isSecureContext)
          throw new BookingError("invalid_origin");
        this.client = new BookingClient(this.baseUrl);
        return this.client.catalog(signal);
      },
      (catalog) => {
        this.catalog = catalog;
        const services = this.services();
        if (this.serviceId && services[0]) this.pickService(services[0], false);
      },
    );
  }
  private run<T>(
    task: Task,
    load: (signal: AbortSignal) => Promise<T>,
    commit: (value: T) => void,
  ) {
    this.controller?.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.busy = task;
    this.error = "";
    void load(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        this.busy = null;
        commit(result);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        this.busy = null;
        const code = err instanceof BookingError ? err.code : "network";
        const step = this.step;
        const expired =
          (code === "unauthorized" && (step.kind === "review" || step.kind === "result")) ||
          (task === "status" && step.kind === "verify");
        // Only a definitive rejection lets the customer edit a submitted request.
        if (
          step.kind === "review" &&
          [
            "slot_taken",
            "slot_unavailable",
            "version_conflict",
            "peak_price_changed",
            "booking_promotion_changed",
            "intake_required",
            "online_booking_paused",
            "validation_error",
          ].includes(code)
        ) {
          this.step = { ...step, intent: { ...step.intent, submission: undefined } };
        }
        if (expired) {
          this.client?.clear();
          const intent =
            step.kind === "result" ? { ...step.intent, pending: step.result } : step.intent;
          this.go({ kind: "details", intent });
        }
        this.error = expired && code === "unauthorized" ? this.t.expired : this.explain(code, task);
        this.emit("nileo-error", { code });
      });
  }

  private explain(code: string, task: Task) {
    const t = this.t;
    if (code === "challenge_failed" || (task === "send" && code === "forbidden"))
      return t.challenge;
    switch (code) {
      case "invalid_origin":
        return t.setup;
      case "online_booking_paused":
        return t.paused;
      case "rate_limited":
      case "busy":
        return t.busy;
      case "slot_taken":
      case "slot_unavailable":
        return t.slotError;
      case "email_unavailable":
        return t.emailDown;
      case "payment_unavailable":
        return t.paymentDown;
      case "version_conflict":
      case "peak_price_changed":
      case "booking_promotion_changed":
        return t.changed;
      case "invalid_state":
      case "unauthorized":
      case "validation_error":
      case "forbidden":
        return task === "verify" ? t.badCode : task === "catalog" ? t.setup : t.cannotBook;
      case "not_found":
      case "intake_required":
      case "booking_intent_conflict":
        return t.cannotBook;
      default:
        return task === "book" ? t.uncertain : t.network;
    }
  }
  private services() {
    return (
      this.catalog?.services.filter(
        (service) =>
          (!this.serviceId || service.id === this.serviceId) &&
          this.professionals(service).length > 0,
      ) ?? []
    );
  }
  private professionals(service: Service) {
    return (
      this.catalog?.staff.filter(
        (member) =>
          (!this.staffId || member.id === this.staffId) && member.serviceIds.includes(service.id),
      ) ?? []
    );
  }
  private pickService(service: Service, focus = true) {
    this.firstDay = this.date = this.today;
    this.professional = this.staffId || "";
    this.go({ kind: "time", service }, focus);
    this.loadTimes(service);
  }
  private loadTimes(service: Service, date = this.date) {
    if (!date || date < this.today || date.length !== 10 || date > "9999-12-27") return;
    if (date < this.firstDay || date > dateAfter(this.firstDay, 4)) this.firstDay = date;
    this.date = date;
    this.slots = [];
    this.run(
      "slots",
      (signal) =>
        this.client!.slots(
          {
            serviceId: service.id,
            date,
            ...(this.professional ? { staffId: this.professional } : {}),
          },
          signal,
        ),
      ({ slots }) => {
        this.slots = slots;
      },
    );
  }
  private pickTime(service: Service, slot: Slot) {
    const selection = { serviceId: service.id, staffId: slot.staffId, startsAt: slot.startsAt };
    this.run(
      "quote",
      (signal) => this.client!.quote(selection, signal),
      (quote) => {
        if (!quote.methods.length) {
          this.error = this.t.paymentDown;
          return;
        }
        this.go({ kind: "details", intent: { service, selection, quote } });
      },
    );
  }
  private sendCode(intent: Intent, contact: BookingCodeRequest) {
    this.contact = contact;
    this.run(
      "send",
      async (signal) => {
        const key = this.catalog?.turnstileSiteKey;
        const turnstileToken = key ? await challenge(this, key, this.language, signal) : undefined;
        signal.throwIfAborted();
        return this.client!.requestCode({ ...contact, turnstileToken }, signal);
      },
      ({ challengeId }) => {
        this.go({ kind: "verify", intent, email: contact.email, challengeId });
      },
    );
  }
  private verify(step: Extract<Step, { kind: "verify" }>, code: string) {
    this.run(
      "verify",
      (signal) => this.client!.verifyCode({ challengeId: step.challengeId, code }, signal),
      () => {
        // An existing payment only needs a status read after reauthentication.
        const { pending, ...intent } = step.intent;
        if (pending) {
          this.contact = undefined;
          this.run(
            "status",
            (signal) => this.client!.status(pending.id, signal),
            (status) => {
              this.showResult(
                intent,
                status.state === "payment" && !status.form ? pending : status,
              );
            },
          );
          return;
        }
        this.go({
          kind: "review",
          intent: step.intent,
          method: step.intent.submission?.method ?? step.intent.quote.methods[0]!,
        });
      },
    );
  }
  private book(step: Extract<Step, { kind: "review" }>) {
    const { intent, method } = step;
    const submission = intent.submission ?? {
      ...intent.selection,
      requestId: crypto.randomUUID(),
      method,
      review: intent.quote.review,
      accepted: true,
    };
    const submitted = { ...intent, submission };
    this.step = { ...step, intent: submitted };
    this.run(
      "book",
      (signal) => this.client!.book(submission, signal),
      (result) => {
        this.contact = undefined;
        this.showResult(submitted, result);
      },
    );
  }
  private showResult(intent: Intent, result: BookingResult) {
    const previous = this.step.kind === "result" ? this.step.result : undefined;
    if (previous?.state === result.state && !result.form) return;
    if (result.state !== "payment") this.client?.clear();
    this.go({ kind: "result", intent, result });
    this.emit("nileo-booking", { id: result.id, state: result.state, startsAt: result.startsAt });
  }
  private refreshPayment = () => {
    const step = this.step;
    if (
      this.busy ||
      step.kind !== "result" ||
      step.result.state !== "payment" ||
      this.ownerDocument.hidden
    )
      return;
    this.run(
      "status",
      (signal) => this.client!.status(step.result.id, signal),
      (result) => this.showResult(step.intent, result),
    );
  };
  private back() {
    const step = this.step;
    this.controller?.abort();
    this.busy = null;
    if (step.kind === "time") this.go({ kind: "service" });
    if (step.kind === "verify") this.go({ kind: "details", intent: step.intent });
    if (step.kind === "details" || step.kind === "review") {
      this.go({ kind: "time", service: step.intent.service });
      this.loadTimes(step.intent.service);
    }
  }

  private choices(
    label: string,
    value: string,
    options: NileoChoice[],
    change: (next: string) => void,
    part: string,
    disabled = false,
  ) {
    return html`<nileo-choices
      part=${part}
      exportparts="group,choice"
      .label=${label}
      .options=${options}
      .value=${value}
      ?disabled=${disabled}
      @nileo-change=${(event: ChoiceEvent) => change(event.detail.value)}
    ></nileo-choices>`;
  }
  private catalogView() {
    if (this.busy) return html`<p role="status">${this.t.loading}</p>`;
    if (this.error)
      return html`<button part="primary" class="primary" @click=${this.start}>
        ${this.t.retry}
      </button>`;
    const services = this.services();
    if (!services.length) return html`<p role="status">${this.t.unavailable}</p>`;
    return html`<slot name="intro"></slot>
      <div class="stack" part="services">
        ${services.map(
          (service) =>
            html` <button part="service" class="service" @click=${() => this.pickService(service)}>
              <span
                ><strong>${service.name}</strong>
                <span class="duration">${service.durationMinutes} ${this.t.minutes}</span>
                ${service.description ? html`<span class="description">${service.description}</span>` : nothing}</span
              >
              <b part="price">${this.money(service.priceCents, service.currency)}</b>
              <span class="arrow">${arrow}</span>
            </button>`,
        )}
      </div>`;
  }
  private timesView(service: Service) {
    const t = this.t;
    const date = this.date;
    const today = this.today;
    const shift = (days: number) => {
      const next = dateAfter(this.firstDay, days);
      this.loadTimes(service, next < today ? today : next);
    };
    const days = Array.from({ length: 5 }, (_, i) => {
      const value = dateAfter(this.firstDay, i);
      return {
        value,
        detail:
          value === today ? t.today : this.formatDate(value, { weekday: "short", timeZone: "UTC" }),
        label: value.slice(-2),
      };
    });
    return html`
      <div class="row">
        <strong>${service.name}</strong><span>${service.durationMinutes} ${t.minutes}</span>
      </div>
      ${
        !this.staffId
          ? html`<h3>${t.professional}</h3>
              ${this.choices(
                t.professional,
                this.professional || "any",
                [
                  { value: "any", label: t.any },
                  ...this.professionals(service).map((member) => ({
                    value: member.id,
                    label: member.displayName,
                  })),
                ],
                (next) => {
                  this.professional = next === "any" ? "" : next;
                  this.loadTimes(service);
                },
                "professionals",
              )}`
          : nothing
      }
      <div class="row date">
        <button
          class="icon flip"
          aria-label=${t.previous}
          ?disabled=${this.firstDay <= today}
          @click=${() => shift(-5)}
        >
          ${arrow}
        </button>
        <input
          part="input date"
          type="date"
          aria-label=${t.date}
          .value=${date}
          min=${today}
          max="9999-12-27"
          @change=${(e: Event) => {
            const input = e.target as HTMLInputElement;
            if (input.validity.valid && input.value) this.loadTimes(service, input.value);
            else input.value = date;
          }}
        />
        <button class="icon" aria-label=${t.next} @click=${() => shift(5)}>${arrow}</button>
      </div>
      ${this.choices(t.days, date, days, (next) => this.loadTimes(service, next), "days")}
      <h3 class="row">${t.times}<small>${this.zoneLabel}</small></h3>
      ${
        this.busy === "slots"
          ? html`<p role="status">${t.loading}</p>`
          : this.slots.length
            ? html`<div class="slots" part="slots">
                ${this.slots.map(
                  (slot) =>
                    html` <button
                      part="time"
                      ?disabled=${this.busy === "quote"}
                      @click=${() => this.pickTime(service, slot)}
                    >
                      ${this.formatDate(slot.startsAt, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}
                    </button>`,
                )}
              </div>`
            : this.error
              ? html`<button class="primary" part="primary" @click=${() => this.loadTimes(service)}>
                  ${t.retry}
                </button>`
              : html`<p role="status">${t.noTimes}</p>`
      }
    `;
  }
  private summary({ service, selection, quote }: Intent) {
    const staff = this.catalog?.staff.find((member) => member.id === selection.staffId);
    return html`<section class="summary" part="summary" aria-label=${this.t.summary}>
      <div class="row">
        <strong>${service.name}</strong><b>${this.money(quote.totalCents, quote.currency)}</b>
      </div>
      <div>${staff?.displayName} · ${service.durationMinutes} ${this.t.minutes}</div>
      <div>
        ${this.formatDate(selection.startsAt, { dateStyle: "full", timeStyle: "short" })} ·
        ${this.zoneLabel}
      </div>
    </section>`;
  }
  private submit(label: string) {
    return html`<button type="submit" class="primary" part="primary" ?disabled=${!!this.busy}>
      ${this.busy ? this.t.working : label} ${arrow}
    </button>`;
  }
  private detailsView(intent: Intent) {
    const t = this.t;
    return html`<form
      @submit=${(e: SubmitEvent) => {
        e.preventDefault();
        if (this.busy) return;
        const data = new FormData(e.currentTarget as HTMLFormElement);
        this.sendCode(intent, {
          name: String(data.get("name")).trim(),
          email: String(data.get("email")).trim(),
          locale: this.language,
        });
      }}
    >
      <label
        >${t.name}<input
          part="input"
          name="name"
          .value=${this.contact?.name ?? ""}
          autocomplete="name"
          maxlength="200"
          required
          pattern=".*\\S.*"
      /></label>
      <label
        >${t.email}<input
          part="input"
          name="email"
          type="email"
          .value=${this.contact?.email ?? ""}
          autocomplete="email"
          maxlength="254"
          required
      /></label>
      ${!intent.submission ? html`<p>${t.contact}</p>` : nothing} ${this.submit(t.send)}
    </form>`;
  }
  private codeView(step: Extract<Step, { kind: "verify" }>) {
    const t = this.t;
    return html`<form
      @submit=${(e: SubmitEvent) => {
        e.preventDefault();
        if (this.busy) return;
        this.verify(step, String(new FormData(e.currentTarget as HTMLFormElement).get("code")));
      }}
    >
      <p>${t.inbox} <b>${step.email}</b>.</p>
      <label
        >${t.code}<input
          part="input code"
          name="code"
          inputmode="numeric"
          pattern="[0-9]{6}"
          maxlength="6"
          autocomplete="one-time-code"
          required
      /></label>
      ${this.submit(t.verifyCode)}
      <button
        class="text"
        type="button"
        ?disabled=${!!this.busy}
        @click=${(event: Event) => {
          (event.currentTarget as HTMLButtonElement).form?.reset();
          this.sendCode(step.intent, this.contact!);
        }}
      >
        ${t.resend}
      </button>
    </form>`;
  }
  private reviewView(step: Extract<Step, { kind: "review" }>) {
    const {
      intent: { quote },
      method,
    } = step;
    const t = this.t;
    const { policy, currency } = quote;
    const due = method === "cash" ? 0 : quote.dueNowCents;
    const percent = (bp: number) =>
      new Intl.NumberFormat(this.language, { style: "percent", maximumFractionDigits: 2 }).format(
        bp / 10000,
      );
    const window = policy?.cancellationWindowMinutes ?? 0;
    return html`<form
      @submit=${(e: SubmitEvent) => {
        e.preventDefault();
        if (!this.busy) this.book(step);
      }}
    >
      <h3>${t.payment}</h3>
      ${this.choices(
        t.payment,
        method,
        quote.methods.map((value) => ({ value, label: t[value] })),
        (next) => {
          const value = quote.methods.find((item) => item === next);
          if (value && !step.intent.submission) this.step = { ...step, method: value };
        },
        "methods",
        !!this.busy || !!step.intent.submission,
      )}
      <div class="row">${t.due}<b>${this.money(due, currency)}</b></div>
      ${quote.totalCents > due ? html`<div class="row">${t.balance}<b>${this.money(quote.totalCents - due, currency)}</b></div>` : nothing}
      ${policy ? html`<p>${t.terms(policy.holdMinutes, window % 60 ? window + " " + t.minutes : window / 60 + " " + t.hours, percent(policy.lateCancellationBasisPoints), percent(policy.noShowBasisPoints))}</p>` : nothing}
      ${quote.approvalRequired ? html`<p>${t.approvalNotice}</p>` : nothing}
      <slot name="terms"></slot>
      <label class="accept"><input required type="checkbox" />${t.accept}</label>
      ${this.submit(step.intent.submission ? t.retry : t.confirm)}
    </form>`;
  }
  private resultView({ state, form }: BookingResult) {
    const t = this.t;
    if (state === "payment")
      return html` <p>${form ? t.paymentHelp : t.reconciling}</p>
        ${
          form
            ? html`<button
                part="primary"
                class="primary"
                @click=${() => {
                  try {
                    openPayment(form);
                  } catch {
                    this.error = t.popup;
                  }
                }}
              >
                ${t.pay} ${arrow}
              </button>`
            : nothing
        }
        <button class="text" ?disabled=${!!this.busy} @click=${this.refreshPayment}>
          ${this.busy ? t.working : t.check}
        </button>`;
    const help = {
      approval: t.approvalHelp,
      confirmed: t.cashHelp,
      paid: t.paidHelp,
      failed: t.failedHelp,
      cancelled: t.failedHelp,
    };
    return html`<p>${help[state]}</p>
      <button class="text" @click=${this.start}>${t.restart}</button>`;
  }
  private view(step: Step) {
    switch (step.kind) {
      case "service":
        return this.catalogView();
      case "time":
        return this.timesView(step.service);
      case "details":
        return this.detailsView(step.intent);
      case "verify":
        return this.codeView(step);
      case "review":
        return this.reviewView(step);
      case "result":
        return this.resultView(step.result);
    }
  }
  protected override render() {
    const step = this.step;
    const t = this.t;
    const title =
      step.kind === "service"
        ? t.chooseService
        : step.kind === "time"
          ? t.chooseTime
          : step.kind === "result"
            ? t[step.result.state === "payment" ? "paymentTitle" : step.result.state]
            : t[step.kind];
    const canBack =
      step.kind !== "service" &&
      step.kind !== "result" &&
      !(step.kind === "time" && this.serviceId) &&
      this.busy !== "book" &&
      (!("intent" in step) || !step.intent.submission || step.kind === "verify");
    return html`<section lang=${this.language} part="panel" aria-busy=${!!this.busy}>
      <header part="header">
        <div class="row">
          <slot name="brand"><strong>${this.catalog?.name}</strong></slot>
          <small>${t.step} ${steps.indexOf(step.kind) + 1} / ${steps.length}</small>
        </div>
        <div class="progress" part="progress" aria-hidden="true">
          ${steps.map((key, i) => html`<span class=${i <= steps.indexOf(step.kind) ? "filled" : ""}></span>`)}
        </div>
        <div class="title">
          ${canBack ? html`<button class="icon flip" aria-label=${t.back} @click=${this.back}>${arrow}</button>` : nothing}
          <h2 tabindex="-1" part="heading">${title}</h2>
        </div>
      </header>
      ${"intent" in step ? this.summary(step.intent) : nothing}
      ${this.error ? html`<p part="error" class="error" role="alert">${this.error}</p>` : nothing}
      ${this.view(step)}
      <slot name="challenge"></slot>
      <slot name="footer"></slot>
    </section>`;
  }
}
