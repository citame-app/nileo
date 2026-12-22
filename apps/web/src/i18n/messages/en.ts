import { accessEn } from "./access";
import { accountSecurityEn } from "./account-security";
import { accountingEn } from "./accounting";
import { acquisitionEn } from "./acquisition";
import { adminEn } from "./admin";
import { appearanceEn } from "./appearance";
import { bookingPromotionsEn } from "./booking-promotions";
import { bookingProtectionEn } from "./booking-protection";
import { chainEn } from "./chain";
import { clientCareEn } from "./client-care";
import { clientControlsEn } from "./client-controls";
import { clientExtrasEn } from "./client-extras";
import { clientMergeEn } from "./client-merge";
import { clientPhotosEn } from "./client-photos";
import { clientTransferEn } from "./client-transfer";
import { combinationsEn } from "./combinations";
import { commerceEn } from "./commerce";
import { dateShiftsEn } from "./date-shifts";
import { emailDeliveryEn } from "./email-delivery";
import { externalCalendarsEn } from "./external-calendars";
import { familyEn } from "./family";
import { fiscalEn } from "./fiscal";
import { giftCardsEn } from "./gift-cards";
import { homeVisitsEn } from "./home-visits";
import { intakeEn } from "./intake";
import { integrationsEn } from "./integrations";
import { inventoryEn } from "./inventory";
import { loyaltyEn } from "./loyalty";
import { marketingEn } from "./marketing";
import { messagesEn } from "./messages";
import { notificationsEn } from "./notifications";
import { operationsEn } from "./operations";
import { paymentHooksEn } from "./payment-hooks";
import { passesEn } from "./passes";
import { portfolioEn } from "./portfolio";
import { posEn } from "./pos";
import { reputationEn } from "./reputation";
import { schedulingEn } from "./scheduling";
import { segmentsEn } from "./segments";
import { serviceOptionsEn } from "./service-options";
import { socialEn } from "./social";
import { stampsEn } from "./stamps";
import { timedPromotionsEn } from "./timed-promotions";
import { timingEn } from "./timing";
import { uxRefreshEn } from "./ux-refresh";
import { waitlistEn } from "./waitlist";
/** English is the source catalog: its keys define what every other catalog must provide. */
export const en = {
  ...appearanceEn,
  ...emailDeliveryEn,
  ...integrationsEn,
  ...chainEn,
  "whatsapp.disconnectTitle": "Disconnect {phone}?",
  "whatsapp.disconnectDescription":
    "This stops pending WhatsApp notifications from Nileo. The delivery history remains available.",
  "whatsapp.disconnectChanged":
    "The connection changed. Review the current number before disconnecting.",
  "whatsapp.connectionUnavailable": "Update Cloud to change this connection safely.",
  "whatsapp.connectChanged":
    "The connection changed while Meta was open. Review the current connection and start again.",
  "whatsapp.rulesChanged":
    "Another session changed these automations. Reload the saved settings before saving.",
  "whatsapp.rulesReload": "Discard draft and reload",
  "whatsapp.rulesUnavailable": "Connect to an up-to-date Nileo server to save automations.",
  ...posEn,
  ...marketingEn,
  ...segmentsEn,
  ...bookingPromotionsEn,
  ...timedPromotionsEn,
  ...combinationsEn,
  ...timingEn,
  ...socialEn,
  ...acquisitionEn,
  ...externalCalendarsEn,
  ...fiscalEn,
  ...homeVisitsEn,
  ...familyEn,
  ...messagesEn,
  ...portfolioEn,
  ...reputationEn,
  ...dateShiftsEn,
  ...intakeEn,
  ...bookingProtectionEn,
  ...clientControlsEn,
  ...clientExtrasEn,
  ...clientMergeEn,
  ...clientCareEn,
  ...clientPhotosEn,
  ...clientTransferEn,
  ...passesEn,
  ...loyaltyEn,
  ...stampsEn,
  ...schedulingEn,
  ...serviceOptionsEn,
  ...waitlistEn,
  "common.greeting": "Hello, {name}",
  "booking.summary.services_one": "{count} service",
  "booking.summary.services_other": "{count} services",
  "common.dismiss": "Dismiss",
  "common.retry": "Try again",
  "field.password.show": "Show password",
  "field.password.hide": "Hide password",
  "error.generic.title": "Something went wrong",
  "error.generic.body": "We could not complete that. Please try again in a moment.",
  "error.offline.title": "You appear to be offline",
  "error.offline.body": "Check your connection and try again.",
  "error.offline.banner": "You are offline. Some actions are unavailable.",
  "error.busy.title": "It is very busy right now",
  "error.busy.body": "Nothing was saved. Try again in a few seconds.",
  "error.rateLimited.title": "Too many attempts",
  "error.rateLimited.body_one": "Please wait {count} second and try again.",
  "error.rateLimited.body_other": "Please wait {count} seconds and try again.",
  "booking.part.morning": "Morning",
  "booking.part.afternoon": "Afternoon",
  "booking.part.evening": "Evening",
  "booking.date.nextAvailable": "Next available",
  "booking.date.nextShort": "Next free",
  "theme.toDark": "Switch to dark mode",
  "theme.toLight": "Switch to light mode",
  "locale.label": "Language",
  "booking.summary.title": "Your booking",
  "booking.summary.empty": "Pick at least one service to continue",
  "booking.summary.details": "Details",
  "booking.summary.remove": "Remove {name}",
  "booking.summary.professional": "Professional",
  "booking.summary.when": "Date and time",
  "status.booked": "Upcoming",
  "status.past": "Past",
  "status.completed": "Completed",
  "status.cancelled": "Cancelled",
  "status.no_show": "Missed",
  "appointment.justBooked": "Just booked",
  "appointment.cancel": "Cancel",
  "appointment.reschedule": "Reschedule",
  "a11y.skip": "Skip to main content",
  "nav.main": "Main",
  "nav.book": "Book an appointment",
  "nav.account": "My appointments",
  "nav.signIn": "Sign in",
  "nav.signUp": "Create account",
  "nav.dashboard": "Dashboard",
  "nav.signOut": "Sign out",
  "footer.tagline": "Hair, nails and brows by appointment.",
  "footer.timezone": "Times shown in {timezone}",
  "notFound.title": "We could not find that page",
  "notFound.body": "The link may be broken or the page may have moved.",
  "notFound.home": "Back to home",
  "seo.home.description":
    "Book hair, nails and brow appointments online at {name}. Choose your services, your professional and a time that suits you.",
  "home.eyebrow": "Hair · Nails · Brows",
  "home.title": "Your beauty salon.",
  "home.lead":
    "Choose your services, pick a professional and book a time that suits you at {name}.",
  "home.cta": "Book an appointment",
  "home.ctaSecondary": "See services",
  "home.window": "Book up to {days} days ahead.",
  "home.services.title": "Beauty treatments",
  "home.services.lead": "Pick one or combine several in a single visit.",
  "home.services.book": "Book",
  "home.how.title": "Your appointment, step by step",
  "home.how.one": "Choose the services you want.",
  "home.how.two": "Pick a professional and a time.",
  "home.how.three": "Confirm and add it to your calendar.",
  "home.team.title": "Meet the team",
  "home.final.title": "Ready for your next visit?",
  "validation.email": "Enter a valid email address",
  "validation.name": "Enter your name",
  "validation.phone": "Enter a valid phone number",
  "validation.password.required": "Enter your password",
  "validation.password.min": "Use at least 8 characters",
  "validation.password.max": "Use at most 128 characters",
  "auth.field.name": "Full name",
  "auth.field.email": "Email",
  "auth.field.password": "Password",
  "auth.field.passwordHint": "At least 8 characters.",
  "auth.signIn.submit": "Sign in",
  "auth.signUp.submit": "Create account",
  "auth.error.invalid": "The email or password is incorrect.",
  "auth.error.emailTaken": "An account with this email already exists.",
  "auth.signIn.title": "Welcome back",
  "auth.signIn.lead": "Sign in to book, reschedule or cancel your appointments.",
  "auth.signIn.switch": "New here?",
  "auth.signIn.switchLink": "Create an account",
  "auth.signUp.title": "Create your account",
  "auth.signUp.lead": "It takes a minute and lets you manage every appointment in one place.",
  "auth.signUp.switch": "Already have an account?",
  "auth.signUp.switchLink": "Sign in",
  "oauth.signIn.title": "Connect an app",
  "oauth.signIn.desktopTitle": "Sign in to Nileo Desktop",
  "oauth.signIn.appTitle": "Sign in to the Nileo app",
  "oauth.signIn.desktopLead":
    "Use your owner or team account at {salon}. You will return to the app when you are done.",
  "oauth.signIn.desktopAccounts":
    "Team accounts are created by whoever runs the salon, from the dashboard.",
  "oauth.signIn.lead": "Sign in to continue connecting an app to your account.",
  "oauth.signUp.lead": "Create your account to continue connecting an app.",
  "oauth.consent.title": "Connect {app}?",
  "oauth.consent.titleUnnamed": "Connect this app?",
  "oauth.consent.lead": "{app} is asking to act for you at {salon}.",
  "oauth.consent.leadUnnamed": "An app is asking to act for you at {salon}.",
  "oauth.consent.signedInAs": "Signed in as",
  "oauth.consent.redirect": "After you choose, you will be sent back to {host}.",
  "oauth.consent.redirectDesktop": "After you choose, you will go back to Nileo Desktop.",
  "oauth.consent.redirectApp": "After you choose, you will go back to the Nileo app.",
  "oauth.consent.unverified":
    "This app registered itself and has not been verified by the salon. Only continue if you just started this connection yourself.",
  "oauth.consent.scopes": "This app will be able to",
  "oauth.consent.alwaysOn": "Always on",
  "oauth.consent.allow": "Allow access",
  "oauth.consent.deny": "Deny",
  "oauth.consent.working": "Sending you back to the app...",
  "oauth.consent.failed":
    "We could not complete this. Go back to the app and start the connection again.",
  "oauth.consent.invalid.title": "This link is not valid",
  "oauth.consent.invalid.body": "Start the connection again from the app you want to connect.",
  "oauth.consent.meta.description": "Review what an app is asking to do for you.",
  "desktop.devices.title": "Linked devices",
  "desktop.devices.lead":
    "Nileo Desktop computers and Nileo app phones stay linked until you disconnect them. Disconnecting a device stops it from using this account.",
  "desktop.devices.empty": "No devices linked.",
  "desktop.devices.kind.desktop": "Nileo Desktop",
  "desktop.devices.kind.app": "Nileo app",
  "desktop.devices.linked": "Linked on",
  "desktop.devices.activity": "Last sync access",
  "desktop.devices.revoke": "Disconnect",
  "desktop.devices.confirm": "Confirm disconnection",
  "desktop.devices.removed": "Device disconnected",
  "desktop.devices.failed": "Could not disconnect the device",
  "oauth.connections.title": "Connected apps",
  "oauth.connections.lead": "Review which apps can access this account through OAuth.",
  "oauth.connections.empty": "No apps are connected.",
  "oauth.connections.unnamed": "Unnamed app",
  "oauth.connections.revoke": "Remove access",
  "oauth.connections.confirm": "Confirm removal",
  "oauth.connections.confirmDesktop":
    "This disconnects every Desktop device linked to your account.",
  "oauth.connections.confirmApp": "This disconnects every Nileo app device linked to your account.",
  "oauth.connections.removed": "Access removed",
  "oauth.connections.failed": "Could not remove access",
  "oauth.scope.mcp:read": "View services, availability and the appointments you can see",
  "oauth.scope.mcp:book": "Book and cancel appointments for you",
  "oauth.scope.desktop:sign-in": "Sign in to Nileo Desktop with your centre account",
  "oauth.scope.app:sign-in": "Sign in to the Nileo app with your centre account",
  "oauth.scope.schedule:read": "Read the staff schedule and look up clients",
  "oauth.scope.operations:read":
    "Read centre operations including sales, stock, reports, loyalty and appointment notices",
  "oauth.scope.schedule:write":
    "Book, move and cancel centre appointments and manage schedules, waiting lists and your appointment inbox",
  "oauth.scope.clients:write": "Create and edit customer profiles",
  "oauth.scope.catalog:write": "Change services, team, resources, benefit plans and promotions",
  "oauth.scope.stock:write": "Change products and record inventory movements",
  "oauth.scope.sales:write": "Prepare or discard unpaid checkout drafts",
  "oauth.scope.billing:write": "Save verified prices and payments for imported appointments",
  "oauth.scope.cash:write": "Open and close cash sessions and record already received payments",
  "oauth.scope.commissions:write": "Change commission rates and record commission payouts",
  "oauth.scope.settings:write": "Change centre settings, loyalty and WhatsApp appointment rules",
  "oauth.scope.offline_access": "Stay connected until you remove access, without asking again",
  "slots.date": "Choose a date",
  "slots.dateLabel": "Dates",
  "slots.time": "Choose a time",
  "slots.loading": "Loading times",
  "slots.moreDates": "Show more dates",
  "slots.none.title": "No times left on this day",
  "slots.none.body": "Try another day or jump to the next one with availability.",
  "slots.jump": "Next available day: {date}",
  "seo.book.title": "Book an appointment",
  "seo.book.description": "Choose your services, a professional and a time to book at {name}.",
  "booking.stepper.label": "Booking progress",
  "booking.step.services": "Services",
  "booking.step.professional": "Professional",
  "booking.step.time": "Date and time",
  "booking.step.review": "Review",
  "booking.services.title": "Choose your services",
  "booking.services.lead": "Select one or more. You can combine them in a single visit.",
  "booking.services.empty.title": "No services are available right now",
  "booking.services.empty.body": "Please check back soon.",
  "booking.cta.continue": "Continue",
  "booking.cta.confirm": "Confirm booking",
  "booking.cta.signInToConfirm": "Confirm",
  "booking.professional.title": "Choose a professional",
  "booking.professional.lead":
    "Pick who you would like, or let us find the earliest time across the team.",
  "booking.professional.any": "Any available professional",
  "booking.professional.anyDesc": "We will show the earliest times from the whole team.",
  "booking.professional.none.title": "No one offers all of these services together",
  "booking.professional.none.body": "Remove a service or book them in separate visits.",
  "booking.professional.none.back": "Back to services",
  "booking.time.title": "Pick a date and time",
  "booking.time.lead": "Pick a day and time. You can change the professional here too.",
  "booking.time.tzDifference":
    "Your device uses another time zone ({zone}). The times below are in {salonZone}, the salon's time.",
  "booking.time.taken":
    "That time was just booked by someone else. We refreshed the available times and kept your other choices.",
  "booking.review.title": "Review and confirm",
  "booking.review.lead":
    "Check the details below. You can cancel or reschedule any time from your account.",
  "booking.review.notes": "Notes for the salon (optional)",
  "booking.review.notesHint": "Allergies, preferences or anything we should know.",
  "booking.review.authTitle": "Sign in to confirm",
  "booking.review.authLead": "Your selection is saved. Sign in or create an account to finish.",
  "booking.review.tab.new": "I'm new here",
  "booking.review.tab.existing": "I have an account",
  "booking.review.staff.title": "Staff accounts book from the dashboard",
  "booking.review.staff.body":
    "This booking page is for clients. Use the dashboard to book on behalf of a client.",
  "booking.review.staff.link": "Go to the dashboard",
  "booking.review.sessionExpired": "Your session expired. Please sign in again to confirm.",
  "booking.paused.title": "Online booking is paused",
  "booking.paused.body":
    "Contact the salon to book. You can still manage existing appointments from your account.",
  "booking.review.catalogChanged":
    "Service prices or duration changed. Review your selection and choose a time again.",
  "booking.review.failed": "We could not confirm your booking",
  "booking.review.where": "Where",
  "booking.review.total": "Total",
  "booking.confirmed.title": "You're booked",
  "booking.confirmed.lead": "Your appointment is confirmed. We look forward to seeing you.",
  "booking.confirmed.calendar": "Add to calendar",
  "booking.confirmed.manage": "Manage appointment",
  "booking.confirmed.another": "Book another visit",
  "booking.ics.summary": "{salon}: {services}",
  "booking.ics.with": "With {name}",
  "account.title": "My appointments",
  "account.lead": "Everything you have booked, in one place.",
  "account.loading": "Loading your appointments",
  "account.upcoming": "Upcoming",
  "account.upcoming.none": "Nothing coming up",
  "account.history": "History",
  "account.empty.title": "No appointments yet",
  "account.empty.body": "Book your first visit in under a minute.",
  "account.staffFallback": "Our team",
  "account.cancel.title": "Cancel this appointment?",
  "account.cancel.body":
    "The time will be released for other clients. You can book again at any time.",
  "account.cancel.confirm": "Yes, cancel it",
  "account.cancel.keep": "Keep appointment",
  "account.cancel.success": "Your appointment was cancelled",
  "account.cancel.failed": "We could not cancel the appointment",
  "account.cancel.conflict":
    "This appointment changed in the meantime. We refreshed it, please try again.",
  "account.nav.label": "Account",
  "account.nav.appointments": "Appointments",
  "account.nav.profile": "Profile",
  "account.reschedule.title": "Reschedule your appointment",
  "account.reschedule.lead": "Pick a new time with {name}. Your services stay the same.",
  "account.reschedule.current": "Current time",
  "account.reschedule.confirm": "Confirm new time",
  "account.reschedule.success": "Your appointment was moved",
  "account.reschedule.failed": "We could not move the appointment",
  "account.reschedule.taken": "That time is no longer available. Please pick another.",
  "account.reschedule.conflict":
    "This appointment changed in the meantime. We refreshed it, please try again.",
  "account.reschedule.back": "Back to appointments",
  "account.reschedule.unavailable": "This appointment can no longer be rescheduled online.",
  "account.profile.title": "Your profile",
  "account.profile.lead": "Keep your details up to date so the salon can reach you.",
  "account.profile.name": "Full name",
  "account.profile.email": "Email",
  "account.profile.emailHint": "Your email is used to sign in and cannot be changed here.",
  "account.profile.phone": "Phone",
  "account.profile.phoneHint": "Optional. Used only to contact you about your appointments.",
  "account.profile.save": "Save changes",
  "account.profile.saved": "Profile saved",
  "account.profile.failed": "We could not save your profile",
  "account.signOut": "Sign out",
  ...adminEn,
  ...giftCardsEn,
  ...accessEn,
  ...accountingEn,
  ...inventoryEn,
  ...commerceEn,
  ...notificationsEn,
  ...operationsEn,
  ...paymentHooksEn,
  ...accountSecurityEn,
  ...uxRefreshEn,
} as const;

export type MessageKey = keyof typeof en;
