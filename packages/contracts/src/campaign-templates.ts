import { z } from "zod";
import type { ClientFilter } from "./client-segments";
import {
  type CampaignAnnualRule,
  type CampaignSendWindow,
  campaignAnnualRuleSchema,
  campaignSendWindowSchema,
  marketingTriggerSchema,
} from "./marketing";

/**
 * Ready-made campaigns. Each one prefills a draft: trigger, yearly date, delivery slot, audience
 * and the Spanish and English copy. Texts use only {{first_name}}, {{salon_name}} and
 * {{booking_url}}, and the Spanish copy avoids gendered forms.
 */
export const campaignTemplateCategorySchema = z.enum([
  "first_impression",
  "reactivation",
  "occasions",
  "announcements",
]);
export type CampaignTemplateCategory = z.infer<typeof campaignTemplateCategorySchema>;

const copySchema = z.object({
  name: z.string(),
  subject: z.string(),
  emailBody: z.string(),
  smsBody: z.string().max(304),
});
export const campaignTemplateSchema = z.object({
  id: z.string(),
  category: campaignTemplateCategorySchema,
  trigger: marketingTriggerSchema,
  delayMinutes: z.number().int().min(0),
  birthdayLeadDays: z.number().int().min(0).max(30),
  annualRule: campaignAnnualRuleSchema.nullable(),
  sendWindow: campaignSendWindowSchema.nullable(),
  inactiveDays: z.number().int().positive().nullable(),
  noFutureAppointments: z.boolean(),
  copy: z.object({ es: copySchema, en: copySchema }),
});
export type CampaignTemplate = z.infer<typeof campaignTemplateSchema>;
export const campaignTemplatesSchema = z.object({ templates: z.array(campaignTemplateSchema) });

type Copy = CampaignTemplate["copy"]["es"];
const template = (
  id: string,
  category: CampaignTemplateCategory,
  settings: {
    trigger?: CampaignTemplate["trigger"];
    delayMinutes?: number;
    birthdayLeadDays?: number;
    annualRule?: CampaignAnnualRule;
    sendWindow?: CampaignSendWindow;
    inactiveDays?: number;
    noFutureAppointments?: boolean;
  },
  es: Copy,
  en: Copy,
): CampaignTemplate => ({
  id,
  category,
  trigger: settings.trigger ?? "manual",
  delayMinutes: settings.delayMinutes ?? 0,
  birthdayLeadDays: settings.birthdayLeadDays ?? 0,
  annualRule: settings.annualRule ?? null,
  sendWindow: settings.sendWindow ?? null,
  inactiveDays: settings.inactiveDays ?? null,
  noFutureAppointments: settings.noFutureAppointments ?? false,
  copy: { es, en },
});

export const CAMPAIGN_TEMPLATES: readonly CampaignTemplate[] = [
  template(
    "welcome",
    "first_impression",
    { trigger: "first_visit", delayMinutes: 120, sendWindow: "afternoon" },
    {
      name: "Bienvenida tras la primera visita",
      subject: "Gracias por elegir {{salon_name}}, {{first_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nTe damos la bienvenida a {{salon_name}}. Ha sido un placer atenderte y esperamos que disfrutes del resultado.\n\nCuando quieras volver, puedes reservar aquí: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Gracias por tu primera visita a {{salon_name}}. Reserva la próxima: {{booking_url}}",
    },
    {
      name: "Welcome after the first visit",
      subject: "Thank you for choosing {{salon_name}}, {{first_name}}",
      emailBody:
        "Hello {{first_name}},\n\nWelcome to {{salon_name}}. It was a pleasure to see you and we hope you enjoy the result.\n\nWhenever you want to come back, book here: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, thank you for your first visit to {{salon_name}}. Book the next one: {{booking_url}}",
    },
  ),
  template(
    "thank_you",
    "first_impression",
    { trigger: "inactive", delayMinutes: 24 * 60, sendWindow: "morning" },
    {
      name: "Gracias por tu visita",
      subject: "Gracias por tu visita, {{first_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nGracias por pasar por {{salon_name}}. Si quieres repetir o probar algo nuevo, tienes la agenda abierta: {{booking_url}}",
      smsBody:
        "Gracias por tu visita, {{first_name}}. Te esperamos de nuevo en {{salon_name}}: {{booking_url}}",
    },
    {
      name: "Thank you for your visit",
      subject: "Thank you for your visit, {{first_name}}",
      emailBody:
        "Hello {{first_name}},\n\nThank you for coming to {{salon_name}}. To book again or try something new, our calendar is open: {{booking_url}}",
      smsBody:
        "Thank you for your visit, {{first_name}}. See you again at {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "review",
    "first_impression",
    { trigger: "inactive", delayMinutes: 2 * 24 * 60, sendWindow: "afternoon" },
    {
      name: "Pedir una reseña",
      subject: "¿Qué tal tu experiencia en {{salon_name}}?",
      emailBody:
        "Hola, {{first_name}}:\n\nTu opinión nos ayuda a mejorar y a que otras personas nos conozcan. ¿Nos cuentas qué tal fue tu visita?\n\nY si quieres volver, reserva aquí: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. ¿Qué tal tu visita a {{salon_name}}? Nos encantará leer tu opinión. Reserva: {{booking_url}}",
    },
    {
      name: "Ask for a review",
      subject: "How was your visit to {{salon_name}}?",
      emailBody:
        "Hello {{first_name}},\n\nYour feedback helps us improve and helps others find us. Would you tell us how your visit went?\n\nTo come back, book here: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, how was your visit to {{salon_name}}? We would love your feedback. Book: {{booking_url}}",
    },
  ),
  template(
    "reactivation",
    "reactivation",
    {
      trigger: "inactive",
      delayMinutes: 60 * 24 * 60,
      sendWindow: "morning",
      noFutureAppointments: true,
    },
    {
      name: "Reactivación: hace tiempo que no te vemos",
      subject: "Te echamos de menos, {{first_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nHace tiempo que no pasas por {{salon_name}} y nos encantaría volver a verte. Elige el día y la hora que mejor te vengan: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Hace tiempo que no te vemos en {{salon_name}}. Reserva cuando quieras: {{booking_url}}",
    },
    {
      name: "Reactivation: we miss you",
      subject: "We miss you, {{first_name}}",
      emailBody:
        "Hello {{first_name}},\n\nIt has been a while since your last visit to {{salon_name}} and we would love to see you again. Pick the day and time that suit you: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, we have not seen you at {{salon_name}} for a while. Book anytime: {{booking_url}}",
    },
  ),
  template(
    "birthday",
    "occasions",
    { trigger: "birthday", birthdayLeadDays: 7, sendWindow: "morning" },
    {
      name: "Cumpleaños",
      subject: "¡Feliz cumpleaños, {{first_name}}!",
      emailBody:
        "¡Feliz cumpleaños, {{first_name}}!\n\nTodo el equipo de {{salon_name}} te desea un día estupendo. Date un capricho: {{booking_url}}",
      smsBody:
        "¡Feliz cumpleaños, {{first_name}}! Un abrazo de {{salon_name}}. Date un capricho: {{booking_url}}",
    },
    {
      name: "Birthday",
      subject: "Happy birthday, {{first_name}}!",
      emailBody:
        "Happy birthday, {{first_name}}!\n\nEveryone at {{salon_name}} wishes you a wonderful day. Treat yourself: {{booking_url}}",
      smsBody:
        "Happy birthday, {{first_name}}! Best wishes from {{salon_name}}. Treat yourself: {{booking_url}}",
    },
  ),
  template(
    "christmas",
    "occasions",
    { trigger: "annual", annualRule: { kind: "date", month: 12, day: 1 }, sendWindow: "morning" },
    {
      name: "Navidad",
      subject: "Llega la Navidad a {{salon_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nLas fiestas están a la vuelta de la esquina. Reserva con tiempo para llegar a punto a cada celebración: {{booking_url}}\n\n¡Felices fiestas!",
      smsBody:
        "Hola, {{first_name}}. Reserva con tiempo para las fiestas en {{salon_name}}: {{booking_url}}",
    },
    {
      name: "Christmas",
      subject: "Christmas is coming to {{salon_name}}",
      emailBody:
        "Hello {{first_name}},\n\nThe holidays are around the corner. Book early to be ready for every celebration: {{booking_url}}\n\nHappy holidays!",
      smsBody:
        "Hello {{first_name}}, book early for the holidays at {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "new_year",
    "occasions",
    { trigger: "annual", annualRule: { kind: "date", month: 1, day: 2 }, sendWindow: "morning" },
    {
      name: "Año Nuevo",
      subject: "Feliz Año Nuevo, {{first_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nGracias por confiar en {{salon_name}} durante este año. Empieza el nuevo con energía y reserva tu próxima cita: {{booking_url}}",
      smsBody:
        "¡Feliz Año Nuevo, {{first_name}}! Empieza el año con {{salon_name}}: {{booking_url}}",
    },
    {
      name: "New Year",
      subject: "Happy New Year, {{first_name}}",
      emailBody:
        "Hello {{first_name}},\n\nThank you for trusting {{salon_name}} this year. Start the new one with energy and book your next appointment: {{booking_url}}",
      smsBody:
        "Happy New Year, {{first_name}}! Start the year with {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "valentines",
    "occasions",
    { trigger: "annual", annualRule: { kind: "date", month: 2, day: 7 }, sendWindow: "afternoon" },
    {
      name: "San Valentín",
      subject: "Un San Valentín para cuidarte",
      emailBody:
        "Hola, {{first_name}}:\n\nSan Valentín también es una ocasión para cuidarte o regalar un momento especial. Reserva en {{salon_name}}: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Para San Valentín, cuídate o regala un momento especial en {{salon_name}}: {{booking_url}}",
    },
    {
      name: "Valentine's Day",
      subject: "A Valentine's Day to treat yourself",
      emailBody:
        "Hello {{first_name}},\n\nValentine's Day is also a moment to treat yourself or give someone a special experience. Book at {{salon_name}}: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, this Valentine's Day treat yourself or someone special at {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "mothers_day",
    "occasions",
    {
      trigger: "annual",
      // Spain celebrates it on the first Sunday of May; the message goes out a week before.
      annualRule: { kind: "weekday", month: 4, weekday: 7, nth: -1 },
      sendWindow: "morning",
    },
    {
      name: "Día de la Madre",
      subject: "Un regalo para el Día de la Madre",
      emailBody:
        "Hola, {{first_name}}:\n\nSe acerca el Día de la Madre. Regala una cita en {{salon_name}} o reserva para celebrarlo juntos: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Celebra el Día de la Madre con una cita en {{salon_name}}: {{booking_url}}",
    },
    {
      name: "Mother's Day",
      subject: "A Mother's Day gift",
      emailBody:
        "Hello {{first_name}},\n\nMother's Day is coming. Give an appointment at {{salon_name}} or book one to celebrate together: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, celebrate Mother's Day with an appointment at {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "fathers_day",
    "occasions",
    { trigger: "annual", annualRule: { kind: "date", month: 3, day: 12 }, sendWindow: "morning" },
    {
      name: "Día del Padre",
      subject: "Un detalle para el Día del Padre",
      emailBody:
        "Hola, {{first_name}}:\n\nEl Día del Padre (19 de marzo) está cerca. Regala un momento de cuidado en {{salon_name}}: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Para el Día del Padre, regala un momento en {{salon_name}}: {{booking_url}}",
    },
    {
      name: "Father's Day",
      subject: "A Father's Day treat",
      emailBody:
        "Hello {{first_name}},\n\nFather's Day is near. Give a moment of care at {{salon_name}}: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, for Father's Day give a treat at {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "black_friday",
    "occasions",
    {
      trigger: "annual",
      annualRule: { kind: "weekday", month: 11, weekday: 5, nth: -1 },
      sendWindow: "morning",
    },
    {
      name: "Black Friday",
      subject: "Black Friday en {{salon_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nEste Black Friday tenemos una sorpresa para ti: [AÑADE TU OFERTA]. Plazas limitadas, reserva aquí: {{booking_url}}",
      smsBody: "Black Friday en {{salon_name}}: [AÑADE TU OFERTA]. Reserva: {{booking_url}}",
    },
    {
      name: "Black Friday",
      subject: "Black Friday at {{salon_name}}",
      emailBody:
        "Hello {{first_name}},\n\nThis Black Friday we have a surprise for you: [ADD YOUR OFFER]. Limited spots, book here: {{booking_url}}",
      smsBody: "Black Friday at {{salon_name}}: [ADD YOUR OFFER]. Book: {{booking_url}}",
    },
  ),
  template(
    "summer",
    "occasions",
    { trigger: "annual", annualRule: { kind: "date", month: 6, day: 15 }, sendWindow: "afternoon" },
    {
      name: "Verano y vacaciones",
      subject: "Prepárate para el verano",
      emailBody:
        "Hola, {{first_name}}:\n\nLlegan las vacaciones. Reserva antes de irte para disfrutar del verano sin preocupaciones: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Antes de las vacaciones, pasa por {{salon_name}}: {{booking_url}}",
    },
    {
      name: "Summer and holidays",
      subject: "Get ready for summer",
      emailBody:
        "Hello {{first_name}},\n\nThe holidays are coming. Book before you leave and enjoy the summer worry-free: {{booking_url}}",
      smsBody: "Hello {{first_name}}, before your holidays, visit {{salon_name}}: {{booking_url}}",
    },
  ),
  template(
    "new_season",
    "occasions",
    { trigger: "annual", annualRule: { kind: "date", month: 9, day: 15 }, sendWindow: "morning" },
    {
      name: "Nueva temporada",
      subject: "Nueva temporada en {{salon_name}}",
      emailBody:
        "Hola, {{first_name}}:\n\nEmpieza una nueva temporada y es un buen momento para renovarse. Descubre nuestras propuestas y reserva: {{booking_url}}",
      smsBody:
        "Hola, {{first_name}}. Nueva temporada en {{salon_name}}. Reserva tu cita: {{booking_url}}",
    },
    {
      name: "New season",
      subject: "A new season at {{salon_name}}",
      emailBody:
        "Hello {{first_name}},\n\nA new season is starting and it is a great time for a change. Discover what we offer and book: {{booking_url}}",
      smsBody:
        "Hello {{first_name}}, a new season at {{salon_name}}. Book your appointment: {{booking_url}}",
    },
  ),
  template(
    "holiday_closure",
    "announcements",
    { sendWindow: "morning" },
    {
      name: "Aviso de cierre por vacaciones",
      subject: "{{salon_name}} cierra por vacaciones",
      emailBody:
        "Hola, {{first_name}}:\n\n{{salon_name}} permanecerá cerrado del [FECHA DE INICIO] al [FECHA DE FIN]. Si necesitas cita antes o después, resérvala aquí: {{booking_url}}\n\n¡Gracias por tu comprensión!",
      smsBody:
        "{{salon_name}} cierra del [INICIO] al [FIN]. Reserva antes o después aquí: {{booking_url}}",
    },
    {
      name: "Holiday closure notice",
      subject: "{{salon_name}} is closing for the holidays",
      emailBody:
        "Hello {{first_name}},\n\n{{salon_name}} will be closed from [START DATE] to [END DATE]. If you need an appointment before or after, book here: {{booking_url}}\n\nThank you for your understanding!",
      smsBody:
        "{{salon_name}} is closed from [START] to [END]. Book before or after here: {{booking_url}}",
    },
  ),
  template(
    "new_service",
    "announcements",
    { sendWindow: "afternoon" },
    {
      name: "Nuevo servicio",
      subject: "Novedad en {{salon_name}}: [NOMBRE DEL SERVICIO]",
      emailBody:
        "Hola, {{first_name}}:\n\nTenemos un servicio nuevo: [NOMBRE DEL SERVICIO]. [DESCRÍBELO EN UNA FRASE]. Sé de las primeras personas en probarlo: {{booking_url}}",
      smsBody: "Novedad en {{salon_name}}: [SERVICIO]. Pruébalo: {{booking_url}}",
    },
    {
      name: "New service",
      subject: "New at {{salon_name}}: [SERVICE NAME]",
      emailBody:
        "Hello {{first_name}},\n\nWe have a new service: [SERVICE NAME]. [DESCRIBE IT IN ONE SENTENCE]. Be among the first to try it: {{booking_url}}",
      smsBody: "New at {{salon_name}}: [SERVICE]. Try it: {{booking_url}}",
    },
  ),
];

/** Draft fields of a template in one language; the caller adds an id and the channel. */
export function campaignTemplateDraft(
  template: CampaignTemplate,
  locale: "es" | "en",
  filter?: ClientFilter,
) {
  const copy = template.copy[locale];
  return {
    name: copy.name,
    subject: copy.subject,
    emailBody: copy.emailBody,
    smsBody: copy.smsBody,
    trigger: template.trigger,
    delayMinutes: template.delayMinutes,
    birthdayLeadDays: template.birthdayLeadDays,
    annualRule: template.annualRule,
    sendWindow: template.sendWindow,
    audience: {
      tags: [] as string[],
      inactiveDays: template.inactiveDays,
      noFutureAppointments: template.noFutureAppointments,
      ...(filter ? { filter } : {}),
    },
  };
}
