import { accessEsES } from "./access";
import { accountSecurityEsES } from "./account-security";
import { accountingEsES } from "./accounting";
import { acquisitionEsES } from "./acquisition";
import { adminEsES } from "./admin";
import { appearanceEs } from "./appearance";
import { bookingPromotionsEs } from "./booking-promotions";
import { bookingProtectionEsES } from "./booking-protection";
import { chainEsES } from "./chain";
import { clientCareEsES } from "./client-care";
import { clientControlsEsES } from "./client-controls";
import { clientExtrasEsES } from "./client-extras";
import { clientMergeEs } from "./client-merge";
import { clientPhotosEsES } from "./client-photos";
import { clientTransferEsES } from "./client-transfer";
import { combinationsEs } from "./combinations";
import { commerceEsES } from "./commerce";
import { dateShiftsEsES } from "./date-shifts";
import { emailDeliveryEs } from "./email-delivery";
import type { MessageKey } from "./en";
import { externalCalendarsEsES } from "./external-calendars";
import { familyEsES } from "./family";
import { fiscalEsES } from "./fiscal";
import { giftCardsEsES } from "./gift-cards";
import { homeVisitsEsES } from "./home-visits";
import { intakeEsES } from "./intake";
import { integrationsEs } from "./integrations";
import { inventoryEsES } from "./inventory";
import { loyaltyEsES } from "./loyalty";
import { marketingEs } from "./marketing";
import { messagesEsES } from "./messages";
import { notificationsEsES } from "./notifications";
import { operationsEsES } from "./operations";
import { paymentHooksEsES } from "./payment-hooks";
import { passesEsES } from "./passes";
import { portfolioEsES } from "./portfolio";
import { posEs } from "./pos";
import { reputationEsES } from "./reputation";
import { schedulingEsES } from "./scheduling";
import { segmentsEs } from "./segments";
import { serviceOptionsEsES } from "./service-options";
import { socialEsES } from "./social";
import { stampsEsES } from "./stamps";
import { timedPromotionsEs } from "./timed-promotions";
import { timingEs } from "./timing";
import { uxRefreshEsES } from "./ux-refresh";
import { waitlistEsES } from "./waitlist";

/** Professional Spanish for Spain (es-ES). */
export const esES: Record<MessageKey, string> = {
  ...appearanceEs,
  ...emailDeliveryEs,
  ...integrationsEs,
  ...chainEsES,
  "whatsapp.disconnectTitle": "¿Desconectar {phone}?",
  "whatsapp.disconnectDescription":
    "Esto detiene los avisos pendientes de WhatsApp en Nileo. El historial de entregas seguirá disponible.",
  "whatsapp.disconnectChanged":
    "La conexión ha cambiado. Revisa el número actual antes de desconectarlo.",
  "whatsapp.connectionUnavailable": "Actualiza Cloud para cambiar esta conexión de forma segura.",
  "whatsapp.connectChanged":
    "La conexión ha cambiado mientras Meta estaba abierto. Revisa la conexión actual y vuelve a empezar.",
  "whatsapp.rulesChanged":
    "Otra sesión ha cambiado estas automatizaciones. Recarga los ajustes guardados antes de guardar.",
  "whatsapp.rulesReload": "Descartar borrador y recargar",
  "whatsapp.rulesUnavailable":
    "Conéctate a un servidor de Nileo actualizado para guardar las automatizaciones.",
  ...posEs,
  ...marketingEs,
  ...segmentsEs,
  ...combinationsEs,
  ...bookingPromotionsEs,
  ...timedPromotionsEs,
  ...timingEs,
  ...socialEsES,
  ...acquisitionEsES,
  ...externalCalendarsEsES,
  ...fiscalEsES,
  ...homeVisitsEsES,
  ...familyEsES,
  ...messagesEsES,
  ...portfolioEsES,
  ...reputationEsES,
  ...dateShiftsEsES,
  ...intakeEsES,
  ...bookingProtectionEsES,
  ...clientControlsEsES,
  ...clientExtrasEsES,
  ...clientMergeEs,
  ...clientCareEsES,
  ...clientPhotosEsES,
  ...clientTransferEsES,
  ...passesEsES,
  ...loyaltyEsES,
  ...stampsEsES,
  ...schedulingEsES,
  ...serviceOptionsEsES,
  ...waitlistEsES,
  "common.greeting": "Hola, {name}",
  "booking.summary.services_one": "{count} servicio",
  "booking.summary.services_other": "{count} servicios",
  "common.dismiss": "Cerrar",
  "common.retry": "Reintentar",
  "field.password.show": "Mostrar contraseña",
  "field.password.hide": "Ocultar contraseña",
  "error.generic.title": "Algo ha fallado",
  "error.generic.body":
    "No hemos podido completar la acción. Inténtalo de nuevo dentro de unos instantes.",
  "error.offline.title": "Parece que no tienes conexión",
  "error.offline.body": "Revisa tu conexión e inténtalo de nuevo.",
  "error.offline.banner": "Estás sin conexión. Algunas acciones no están disponibles.",
  "error.busy.title": "Hay mucha actividad",
  "error.busy.body": "No se ha guardado nada. Inténtalo de nuevo en unos segundos.",
  "error.rateLimited.title": "Demasiados intentos",
  "error.rateLimited.body_one": "Espera {count} segundo e inténtalo de nuevo.",
  "error.rateLimited.body_other": "Espera {count} segundos e inténtalo de nuevo.",
  "booking.part.morning": "Mañana",
  "booking.part.afternoon": "Tarde",
  "booking.part.evening": "Noche",
  "booking.date.nextAvailable": "Próximo disponible",
  "booking.date.nextShort": "Próximo",
  "theme.toDark": "Cambiar a modo oscuro",
  "theme.toLight": "Cambiar a modo claro",
  "locale.label": "Idioma",
  "booking.summary.title": "Tu reserva",
  "booking.summary.empty": "Elige al menos un servicio para continuar",
  "booking.summary.details": "Detalle",
  "booking.summary.remove": "Quitar {name}",
  "booking.summary.professional": "Profesional",
  "booking.summary.when": "Fecha y hora",
  "status.booked": "Próxima cita",
  "status.past": "Pasado",
  "status.completed": "Completado",
  "status.cancelled": "Cancelado",
  "status.no_show": "No asistió",
  "appointment.justBooked": "Recién reservado",
  "appointment.cancel": "Cancelar",
  "appointment.reschedule": "Cambiar cita",
  "a11y.skip": "Saltar al contenido principal",
  "nav.main": "Principal",
  "nav.book": "Reservar cita",
  "nav.account": "Mis citas",
  "nav.signIn": "Iniciar sesión",
  "nav.signUp": "Crear cuenta",
  "nav.dashboard": "Panel",
  "nav.signOut": "Cerrar sesión",
  "footer.tagline": "Peluquería, uñas y cejas con cita previa.",
  "footer.timezone": "Horarios en {timezone}",
  "notFound.title": "No hemos encontrado esta página",
  "notFound.body": "Es posible que el enlace esté roto o que la página se haya movido.",
  "notFound.home": "Volver al inicio",
  "seo.home.description":
    "Reserva online tu cita de peluquería, uñas y cejas en {name}. Elige tus servicios, tu profesional y el horario que mejor te venga.",
  "home.eyebrow": "Cabello · Uñas · Cejas",
  "home.title": "Tu salón de belleza.",
  "home.lead": "Elige tus servicios, tu profesional y el horario que mejor te quede en {name}.",
  "home.cta": "Reservar cita",
  "home.ctaSecondary": "Ver servicios",
  "home.window": "Puedes reservar con hasta {days} días de antelación.",
  "home.services.title": "Tratamientos de belleza",
  "home.services.lead": "Elige uno o combina varios en una sola visita.",
  "home.services.book": "Reservar",
  "home.how.title": "Tu cita, paso a paso",
  "home.how.one": "Elige los servicios que quieres.",
  "home.how.two": "Selecciona profesional y horario.",
  "home.how.three": "Confirma y añádelo a tu calendario.",
  "home.team.title": "Conoce al equipo",
  "home.final.title": "¿Todo listo para tu próxima visita?",
  "validation.email": "Introduce un correo electrónico válido",
  "validation.name": "Introduce tu nombre",
  "validation.phone": "Introduce un teléfono válido",
  "validation.password.required": "Introduce tu contraseña",
  "validation.password.min": "Usa al menos 8 caracteres",
  "validation.password.max": "Usa como máximo 128 caracteres",
  "auth.field.name": "Nombre y apellido",
  "auth.field.email": "Correo electrónico",
  "auth.field.password": "Contraseña",
  "auth.field.passwordHint": "Al menos 8 caracteres.",
  "auth.signIn.submit": "Iniciar sesión",
  "auth.signUp.submit": "Crear cuenta",
  "auth.error.invalid": "El correo o la contraseña no son correctos.",
  "auth.error.emailTaken": "Ya existe una cuenta con este correo.",
  "auth.signIn.title": "Te damos la bienvenida",
  "auth.signIn.lead": "Inicia sesión para reservar, cambiar o cancelar tus citas.",
  "auth.signIn.switch": "¿Primera vez aquí?",
  "auth.signIn.switchLink": "Crea tu cuenta",
  "auth.signUp.title": "Crea tu cuenta",
  "auth.signUp.lead":
    "Solo lleva un minuto y te permite gestionar todas tus citas en un solo lugar.",
  "auth.signUp.switch": "¿Ya tienes una cuenta?",
  "auth.signUp.switchLink": "Inicia sesión",
  "oauth.signIn.title": "Conecta una aplicación",
  "oauth.signIn.desktopTitle": "Entra en Nileo Escritorio",
  "oauth.signIn.appTitle": "Entra en la app de Nileo",
  "oauth.signIn.desktopLead":
    "Usa tu cuenta de titular o del equipo de {salon}. Al terminar volverás a la aplicación.",
  "oauth.signIn.desktopAccounts":
    "Las cuentas del equipo las crea quien gestiona el centro, desde el panel.",
  "oauth.signIn.lead": "Inicia sesión para seguir conectando una aplicación a tu cuenta.",
  "oauth.signUp.lead": "Crea tu cuenta para continuar conectando una aplicación.",
  "oauth.consent.title": "¿Conectar {app}?",
  "oauth.consent.titleUnnamed": "¿Conectar esta aplicación?",
  "oauth.consent.lead": "{app} solicita actuar en tu nombre en {salon}.",
  "oauth.consent.leadUnnamed": "Una aplicación solicita actuar en tu nombre en {salon}.",
  "oauth.consent.signedInAs": "Sesión iniciada como",
  "oauth.consent.redirect": "Después de elegir, volverás a {host}.",
  "oauth.consent.redirectDesktop": "Después de elegir, volverás a Nileo Escritorio.",
  "oauth.consent.redirectApp": "Después de elegir, volverás a la app de Nileo.",
  "oauth.consent.unverified":
    "Esta aplicación se ha registrado sola y el centro no la ha verificado. Continúa solo si acabas de iniciar tú esta conexión.",
  "oauth.consent.scopes": "Esta aplicación podrá",
  "oauth.consent.alwaysOn": "Siempre activo",
  "oauth.consent.allow": "Permitir acceso",
  "oauth.consent.deny": "Rechazar",
  "oauth.consent.working": "Te estamos devolviendo a la aplicación...",
  "oauth.consent.failed":
    "No hemos podido completarlo. Vuelve a la aplicación e inicia la conexión de nuevo.",
  "oauth.consent.invalid.title": "Este enlace no es válido",
  "oauth.consent.invalid.body":
    "Inicia la conexión de nuevo desde la aplicación que quieres conectar.",
  "oauth.consent.meta.description": "Revisa lo que una aplicación solicita hacer por ti.",
  "desktop.devices.title": "Dispositivos vinculados",
  "desktop.devices.lead":
    "Los ordenadores con Nileo Escritorio y los móviles con la app de Nileo siguen vinculados hasta que los desconectes. Al desconectar un dispositivo, deja de usar esta cuenta.",
  "desktop.devices.empty": "No hay dispositivos vinculados.",
  "desktop.devices.kind.desktop": "Nileo Escritorio",
  "desktop.devices.kind.app": "App de Nileo",
  "desktop.devices.linked": "Vinculado el",
  "desktop.devices.activity": "Último acceso de sincronización",
  "desktop.devices.revoke": "Desconectar",
  "desktop.devices.confirm": "Confirmar desconexión",
  "desktop.devices.removed": "Dispositivo desconectado",
  "desktop.devices.failed": "No se ha podido desconectar el dispositivo",
  "oauth.connections.title": "Aplicaciones conectadas",
  "oauth.connections.lead": "Revisa qué aplicaciones tienen acceso a esta cuenta mediante OAuth.",
  "oauth.connections.empty": "No hay aplicaciones conectadas.",
  "oauth.connections.unnamed": "Aplicación sin nombre",
  "oauth.connections.revoke": "Revocar acceso",
  "oauth.connections.confirm": "Confirmar revocación",
  "oauth.connections.confirmDesktop":
    "Esto desconecta todos los dispositivos de escritorio vinculados a tu cuenta.",
  "oauth.connections.confirmApp":
    "Esto desconecta todos los dispositivos con la app de Nileo vinculados a tu cuenta.",
  "oauth.connections.removed": "Acceso revocado",
  "oauth.connections.failed": "No se ha podido revocar el acceso",
  "oauth.scope.mcp:read": "Ver servicios, disponibilidad y las citas a las que tienes acceso",
  "oauth.scope.mcp:book": "Reservar y cancelar citas en tu nombre",
  "oauth.scope.desktop:sign-in": "Iniciar sesión en Nileo Escritorio con tu cuenta del centro",
  "oauth.scope.app:sign-in": "Iniciar sesión en la app de Nileo con tu cuenta del centro",
  "oauth.scope.schedule:read": "Leer la agenda del equipo y buscar clientes",
  "oauth.scope.operations:read":
    "Consultar las operaciones del centro, incluidas ventas, inventario, informes, fidelización y avisos de citas",
  "oauth.scope.schedule:write":
    "Reservar, mover y cancelar citas del centro y gestionar horarios, bloqueos, listas de espera y tu bandeja de avisos",
  "oauth.scope.clients:write": "Crear y editar fichas de clientes",
  "oauth.scope.catalog:write": "Cambiar servicios, equipo, recursos, bonos y promociones",
  "oauth.scope.stock:write": "Cambiar productos y registrar movimientos de inventario",
  "oauth.scope.sales:write": "Preparar o descartar borradores de venta sin cobrar",
  "oauth.scope.billing:write": "Guardar precios y pagos verificados de citas importadas",
  "oauth.scope.cash:write": "Abrir y cerrar caja y registrar pagos ya recibidos",
  "oauth.scope.commissions:write": "Cambiar porcentajes de comisión y registrar liquidaciones",
  "oauth.scope.settings:write":
    "Cambiar los ajustes del centro y las reglas de fidelización y WhatsApp para citas",
  "oauth.scope.offline_access":
    "Mantener la conexión hasta que quites el acceso, sin volver a preguntar",
  "slots.date": "Elige una fecha",
  "slots.dateLabel": "Fechas",
  "slots.time": "Elige un horario",
  "slots.loading": "Cargando horarios",
  "slots.moreDates": "Mostrar más fechas",
  "slots.none.title": "No quedan horarios este día",
  "slots.none.body": "Prueba con otro día o salta al próximo con disponibilidad.",
  "slots.jump": "Próximo día disponible: {date}",
  "seo.book.title": "Reservar una cita",
  "seo.book.description":
    "Elige tus servicios, tu profesional y un horario para reservar en {name}.",
  "booking.stepper.label": "Progreso de la reserva",
  "booking.step.services": "Servicios",
  "booking.step.professional": "Profesional",
  "booking.step.time": "Fecha y hora",
  "booking.step.review": "Confirmación",
  "booking.services.title": "Elige tus servicios",
  "booking.services.lead": "Selecciona uno o más. Puedes combinarlos en una sola visita.",
  "booking.services.empty.title": "No hay servicios disponibles por el momento",
  "booking.services.empty.body": "Vuelve a intentarlo en unos minutos.",
  "booking.cta.continue": "Continuar",
  "booking.cta.confirm": "Confirmar",
  "booking.cta.signInToConfirm": "Confirmar",
  "booking.professional.title": "Elige profesional",
  "booking.professional.lead":
    "Elige quién quieres que te atienda, o deja que busquemos el primer horario libre de todo el equipo.",
  "booking.professional.any": "Cualquier profesional disponible",
  "booking.professional.anyDesc": "Te mostramos los primeros horarios de todo el equipo.",
  "booking.professional.none.title": "Nadie ofrece todos estos servicios juntos",
  "booking.professional.none.body": "Quita un servicio o resérvalos en visitas separadas.",
  "booking.professional.none.back": "Volver a servicios",
  "booking.time.title": "Elige fecha y horario",
  "booking.time.lead": "Elige el día y la hora. Si quieres, cambia también de profesional.",
  "booking.time.tzDifference":
    "Tu dispositivo usa otra zona horaria ({zone}). Los horarios de abajo están en {salonZone}, la hora del salón.",
  "booking.time.taken":
    "Alguien más acaba de reservar ese horario. Actualizamos los horarios disponibles y conservamos tus otras elecciones.",
  "booking.review.title": "Revisa y confirma",
  "booking.review.lead":
    "Comprueba los datos. Puedes cancelar o cambiar la cita cuando quieras desde tu cuenta.",
  "booking.review.notes": "Notas para el salón (opcional)",
  "booking.review.notesHint": "Alergias, preferencias o cualquier cosa que debamos saber.",
  "booking.review.authTitle": "Inicia sesión para confirmar",
  "booking.review.authLead":
    "Tu selección está guardada. Inicia sesión o crea una cuenta para terminar.",
  "booking.review.tab.new": "Es mi primera vez",
  "booking.review.tab.existing": "Ya tengo cuenta",
  "booking.review.staff.title": "Las cuentas del equipo reservan desde el panel",
  "booking.review.staff.body":
    "Esta página de reservas es para clientes. Usa el panel para reservar en nombre de un cliente.",
  "booking.review.staff.link": "Ir al panel",
  "booking.review.sessionExpired": "Tu sesión ha caducado. Vuelve a iniciar sesión para confirmar.",
  "booking.paused.title": "Las reservas en línea están pausadas",
  "booking.paused.body":
    "Contacta con el centro para reservar. Puedes seguir gestionando tus citas existentes desde tu cuenta.",
  "booking.review.catalogChanged":
    "Ha cambiado el precio o la duración de un servicio. Revisa tu selección y vuelve a elegir un horario.",
  "booking.review.failed": "No hemos podido confirmar tu reserva",
  "booking.review.where": "Dónde",
  "booking.review.total": "Total",
  "booking.confirmed.title": "Cita reservada",
  "booking.confirmed.lead": "Tu cita está confirmada. Te esperamos.",
  "booking.confirmed.calendar": "Añadir al calendario",
  "booking.confirmed.manage": "Gestionar cita",
  "booking.confirmed.another": "Reservar otra visita",
  "booking.ics.summary": "{salon}: {services}",
  "booking.ics.with": "Con {name}",
  "account.title": "Mis citas",
  "account.lead": "Todo lo que has reservado, en un solo lugar.",
  "account.loading": "Cargando tus citas",
  "account.upcoming": "Próximas",
  "account.upcoming.none": "No tienes citas próximas",
  "account.history": "Historial",
  "account.empty.title": "Todavía no tienes citas",
  "account.empty.body": "Reserva tu primera visita en menos de un minuto.",
  "account.staffFallback": "Nuestro equipo",
  "account.cancel.title": "¿Cancelar esta cita?",
  "account.cancel.body":
    "El horario quedará disponible para otras personas. Puedes volver a reservar cuando quieras.",
  "account.cancel.confirm": "Sí, cancelar",
  "account.cancel.keep": "Mantener la cita",
  "account.cancel.success": "Tu cita se ha cancelado",
  "account.cancel.failed": "No hemos podido cancelar la cita",
  "account.cancel.conflict":
    "La cita ha cambiado mientras tanto. La hemos actualizado; inténtalo de nuevo.",
  "account.nav.label": "Cuenta",
  "account.nav.appointments": "Citas",
  "account.nav.profile": "Perfil",
  "account.reschedule.title": "Cambia tu cita",
  "account.reschedule.lead": "Elige un nuevo horario con {name}. Tus servicios se mantienen.",
  "account.reschedule.current": "Horario actual",
  "account.reschedule.confirm": "Confirmar nuevo horario",
  "account.reschedule.success": "Tu cita se ha cambiado",
  "account.reschedule.failed": "No hemos podido cambiar la cita",
  "account.reschedule.taken": "Ese horario ya no está disponible. Elige otro.",
  "account.reschedule.conflict":
    "La cita ha cambiado mientras tanto. La hemos actualizado; inténtalo de nuevo.",
  "account.reschedule.back": "Volver a mis citas",
  "account.reschedule.unavailable": "Esta cita ya no se puede cambiar online.",
  "account.profile.title": "Tu perfil",
  "account.profile.lead": "Mantén tus datos al día para que el salón pueda contactarte.",
  "account.profile.name": "Nombre y apellido",
  "account.profile.email": "Correo electrónico",
  "account.profile.emailHint":
    "Tu correo se usa para iniciar sesión y no se puede cambiar desde aquí.",
  "account.profile.phone": "Teléfono",
  "account.profile.phoneHint": "Opcional. Solo se usa para contactarte sobre tus citas.",
  "account.profile.save": "Guardar cambios",
  "account.profile.saved": "Perfil guardado",
  "account.profile.failed": "No hemos podido guardar tu perfil",
  "account.signOut": "Cerrar sesión",
  ...adminEsES,
  ...giftCardsEsES,
  ...accessEsES,
  ...accountingEsES,
  ...inventoryEsES,
  ...commerceEsES,
  ...notificationsEsES,
  ...operationsEsES,
  ...paymentHooksEsES,
  ...accountSecurityEsES,
  ...uxRefreshEsES,
};
