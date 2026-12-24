export const notificationsEn = {
  "account.nav.notifications": "Notifications",
  "notify.title": "Notifications",
  "notify.preferencesTitle": "Contact preferences",
  "notify.lead": "Choose how the salon contacts you about your appointments.",
  "notify.language": "Language of messages",
  "notify.language.default": "Salon default",
  "notify.language.en": "English",
  "notify.language.esES": "Español (España)",
  "notify.email.legend": "Email",
  "notify.email.missing": "Your account has no email address.",
  "notify.sms.legend": "Text messages (SMS)",
  "notify.sms.lead":
    "Off unless you turn it on. By switching it on you agree to receive text messages about your appointments. Reply STOP to any message to opt out.",
  "notify.sms.missing": "Add a phone number in your profile to receive text messages.",
  "notify.whatsapp.lead":
    "Allow this salon to send WhatsApp messages about your appointments to the number on your profile. You can turn this off here at any time.",
  "notify.whatsapp.missing": "Add a phone number with its country code to use WhatsApp.",
  "notify.transactional": "Booking confirmations, changes and cancellations",
  "notify.reminder": "Reminders before your appointment",
  "notify.save": "Save preferences",
  "notify.saved": "Preferences saved",
  "notify.failed": "We could not save your preferences",
  "notify.loadFailed": "We could not load your preferences",
  "optout.title": "Stop appointment reminders",
  "optout.meta.description": "Turn off reminder messages from the salon.",
  "optout.lead.email":
    "You will no longer receive reminder emails before your appointments. Booking confirmations and changes are not affected.",
  "optout.lead.whatsapp":
    "Stop reminders on WhatsApp. Your WhatsApp booking confirmations and changes are managed separately in your account.",
  "optout.confirm": "Stop reminders",
  "optout.done.title": "Reminders turned off",
  "optout.done.lead": "You can turn these reminders back on in your account.",
  "optout.already": "Reminders are already turned off.",
  "optout.manage": "Manage notification preferences",
  "optout.invalid.title": "This link is not valid",
  "optout.invalid.lead":
    "The unsubscribe link is incomplete or has been altered. Sign in and use your notification preferences instead.",
  "optout.failed": "We could not update your preferences. Please try again.",
  "settings.section.reminders": "Reminders",
  "settings.reminders.lead":
    "When reminders go out before an appointment. Applies to appointments booked or moved from now on. Leave a field empty to turn that reminder off.",
  "settings.reminderFirst": "First reminder (before the appointment)",
  "settings.reminderFirst.hint":
    "Default 24 hours. A whole number of days keeps the same clock time.",
  "settings.reminderSecond": "Second reminder (before the appointment)",
  "settings.reminderSecond.hint": "Default 2 hours.",
  "settings.error.reminder": "Enter between 5 minutes and 14 days, or leave it empty",
} as const;

export const notificationsEsES: Record<keyof typeof notificationsEn, string> = {
  "account.nav.notifications": "Notificaciones",
  "notify.title": "Notificaciones",
  "notify.preferencesTitle": "Preferencias de contacto",
  "notify.lead": "Elige cómo te avisa el centro sobre tus citas.",
  "notify.language": "Idioma de los mensajes",
  "notify.language.default": "El del salón",
  "notify.language.en": "English",
  "notify.language.esES": "Español (España)",
  "notify.email.legend": "Correo electrónico",
  "notify.email.missing": "Tu cuenta no tiene una dirección de correo.",
  "notify.sms.legend": "Mensajes de texto (SMS)",
  "notify.sms.lead":
    "Está desactivado hasta que lo actives. Al activarlo, aceptas recibir mensajes de texto sobre tus citas. Responde STOP a cualquier mensaje para dejar de recibirlos.",
  "notify.sms.missing": "Añade un teléfono en tu perfil para recibir mensajes de texto.",
  "notify.whatsapp.lead":
    "Autoriza al centro a enviarte mensajes de WhatsApp sobre tus citas al número de tu perfil. Puedes retirar el permiso aquí cuando quieras.",
  "notify.whatsapp.missing": "Añade un teléfono con el prefijo internacional para usar WhatsApp.",
  "notify.transactional": "Confirmaciones, cambios y cancelaciones de citas",
  "notify.reminder": "Recordatorios antes de tu cita",
  "notify.save": "Guardar preferencias",
  "notify.saved": "Preferencias guardadas",
  "notify.failed": "No hemos podido guardar tus preferencias",
  "notify.loadFailed": "No hemos podido cargar tus preferencias",
  "optout.title": "Dejar de recibir recordatorios",
  "optout.meta.description": "Desactiva los recordatorios de citas del centro.",
  "optout.lead.email":
    "Dejarás de recibir recordatorios por correo antes de tus citas. Las confirmaciones y los cambios de cita no se ven afectados.",
  "optout.lead.whatsapp":
    "Deja de recibir recordatorios por WhatsApp. Puedes gestionar las confirmaciones y los cambios de cita por separado desde tu cuenta.",
  "optout.confirm": "Dejar de recibir recordatorios",
  "optout.done.title": "Recordatorios desactivados",
  "optout.done.lead": "Puedes volver a activar estos recordatorios desde tu cuenta.",
  "optout.already": "Los recordatorios ya están desactivados.",
  "optout.manage": "Administrar preferencias de notificación",
  "optout.invalid.title": "Este enlace no es válido",
  "optout.invalid.lead":
    "El enlace para darte de baja está incompleto o se ha modificado. Inicia sesión y usa tus preferencias de notificación.",
  "optout.failed": "No hemos podido actualizar tus preferencias. Inténtalo de nuevo.",
  "settings.section.reminders": "Recordatorios",
  "settings.reminders.lead":
    "Cuándo se envían los recordatorios antes de una cita. Se aplica a las citas que se reserven o muevan a partir de ahora. Deja un campo vacío para desactivar ese recordatorio.",
  "settings.reminderFirst": "Primer recordatorio (antes de la cita)",
  "settings.reminderFirst.hint":
    "Por defecto, 24 horas. Si usas días enteros, se envía a la misma hora del reloj.",
  "settings.reminderSecond": "Segundo recordatorio (antes de la cita)",
  "settings.reminderSecond.hint": "Por defecto, 2 horas.",
  "settings.error.reminder": "Introduce entre 5 minutos y 14 días, o déjalo vacío",
};
