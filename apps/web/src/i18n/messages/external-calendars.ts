export const externalCalendarsEn = {
  "extcal.title": "Imported calendars",
  "extcal.lead":
    "Busy times from your own Google or Apple calendar block online booking. Only the times are copied, never titles or places.",
  "extcal.empty": "No calendar imported.",
  "extcal.add": "Import calendar",
  "extcal.label": "Name",
  "extcal.labelHint": "Shown on the calendar instead of the event title, for example “Personal”.",
  "extcal.url": "Calendar address (iCal)",
  "extcal.urlHint": "Starts with https:// or webcal://. Treat it like a password.",
  "extcal.howGoogle":
    "Google Calendar: Settings › your calendar › Integrate calendar › Secret address in iCal format.",
  "extcal.howApple":
    "Apple Calendar (iCloud): share the calendar as a public calendar and copy its webcal:// link.",
  "extcal.connect": "Import",
  "extcal.cancel": "Cancel",
  "extcal.connectFailed":
    "Nileo could not read that calendar. Check that it is the secret iCal address (Google) or the public calendar link (iCloud) and try again.",
  "extcal.refresh": "Update now",
  "extcal.remove": "Stop importing",
  "extcal.removed": "Calendar removed. Its upcoming busy times no longer block bookings.",
  "extcal.synced": "Updated {when} · {count} busy times",
  "extcal.never": "Not read yet",
  "extcal.conflicts": "{count} booked appointments overlap busy times from this calendar.",
  "extcal.limit": "Up to {count} calendars per person.",
  "extcal.badge": "Imported",
  "extcal.readOnly": "Change it in the imported calendar.",
  "extcal.error.unreachable": "The last update failed: the address did not answer.",
  "extcal.error.not_public": "The last update failed: the address is not public.",
  "extcal.error.not_calendar": "The last update failed: the address no longer returns a calendar.",
  "extcal.error.too_large": "The last update failed: the calendar is too large.",
  "extcal.error.rejected":
    "The last update failed: the address was refused. Copy it again from your calendar.",
  "extcal.error.not_found":
    "The last update failed: that centre no longer has a professional with this email.",
  "extcal.chain.add": "Also works in another centre",
  "extcal.chain.lead":
    "Their appointments in the other centre of the chain block these times here, updated every two minutes. Only the times are copied.",
  "extcal.chain.centre": "Centre",
  "extcal.chain.email": "Their email in that centre",
  "extcal.chain.emailHint": "The email of their account in the other centre.",
  "extcal.chain.connect": "Link appointments",
  "extcal.chain.failed":
    "That centre has no professional with this email, or its key does not share appointments.",
  "extcal.chain.row": "Appointments at {name}",
};

export const externalCalendarsEsES: Record<keyof typeof externalCalendarsEn, string> = {
  "extcal.title": "Calendarios importados",
  "extcal.lead":
    "Las horas ocupadas de tu calendario de Google o Apple bloquean las reservas online. Solo se copian las horas, nunca títulos ni lugares.",
  "extcal.empty": "No hay ningún calendario importado.",
  "extcal.add": "Importar calendario",
  "extcal.label": "Nombre",
  "extcal.labelHint":
    "Se muestra en la agenda en lugar del título del evento; por ejemplo, «Personal».",
  "extcal.url": "Dirección del calendario (iCal)",
  "extcal.urlHint": "Empieza por https:// o webcal://. Trátala como una contraseña.",
  "extcal.howGoogle":
    "Google Calendar: Configuración › tu calendario › Integrar el calendario › Dirección secreta en formato iCal.",
  "extcal.howApple":
    "Calendario de Apple (iCloud): comparte el calendario como calendario público y copia su enlace webcal://.",
  "extcal.connect": "Importar",
  "extcal.cancel": "Cancelar",
  "extcal.connectFailed":
    "Nileo no ha podido leer ese calendario. Comprueba que es la dirección secreta en formato iCal (Google) o el enlace de calendario público (iCloud) e inténtalo de nuevo.",
  "extcal.refresh": "Actualizar ahora",
  "extcal.remove": "Dejar de importar",
  "extcal.removed": "Calendario quitado. Sus próximas horas ocupadas ya no bloquean reservas.",
  "extcal.synced": "Actualizado {when} · {count} horas ocupadas",
  "extcal.never": "Aún no se ha leído",
  "extcal.conflicts": "{count} citas reservadas coinciden con horas ocupadas de este calendario.",
  "extcal.limit": "Hasta {count} calendarios por persona.",
  "extcal.badge": "Importada",
  "extcal.readOnly": "Cámbiala en el calendario importado.",
  "extcal.error.unreachable": "La última actualización falló: la dirección no respondió.",
  "extcal.error.not_public": "La última actualización falló: la dirección no es pública.",
  "extcal.error.not_calendar":
    "La última actualización falló: la dirección ya no devuelve un calendario.",
  "extcal.error.too_large": "La última actualización falló: el calendario es demasiado grande.",
  "extcal.error.rejected":
    "La última actualización falló: se rechazó la dirección. Cópiala de nuevo desde tu calendario.",
  "extcal.error.not_found":
    "La última actualización falló: ese centro ya no tiene ninguna profesional con este correo.",
  "extcal.chain.add": "También trabaja en otro centro",
  "extcal.chain.lead":
    "Sus citas en el otro centro de la cadena bloquean esas horas aquí y se actualizan cada dos minutos. Solo se copian las horas.",
  "extcal.chain.centre": "Centro",
  "extcal.chain.email": "Su correo en ese centro",
  "extcal.chain.emailHint": "El correo de su cuenta en el otro centro.",
  "extcal.chain.connect": "Vincular citas",
  "extcal.chain.failed":
    "Ese centro no tiene ninguna profesional con este correo, o su clave no comparte las citas.",
  "extcal.chain.row": "Citas en {name}",
};
