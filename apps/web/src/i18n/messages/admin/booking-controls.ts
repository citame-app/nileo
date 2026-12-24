/** Group bookings, manual confirmation of online bookings, overbooking and online-booking rules. */
export const bookingControlsEn = {
  "bookingControls.group.title": "Group booking",
  "bookingControls.group.help":
    "Book several people together at the same time, for example friends who come together. Each person gets their own appointment.",
  "bookingControls.group.toggle": "Book for several people",
  "bookingControls.group.add": "Add person",
  "bookingControls.group.remove": "Remove person {number}",
  "bookingControls.group.person": "Person {number}",
  "bookingControls.group.first": "Person 1 is the client above.",
  "bookingControls.group.max": "Up to {count} people per group.",
  "bookingControls.group.incomplete":
    "Complete the client, team member and services of every person.",
  "bookingControls.group.unavailable":
    "Group bookings are for a single visit without a fixed combination or repetition.",
  "bookingControls.group.created": "Group booking created ({count} people)",
  "bookingControls.group.submit": "Create group booking",
  "bookingControls.group.badge": "Group · {count}",
  "bookingControls.group.members": "Booked together",
  "bookingControls.overbook.title": "Booking conflict",
  "bookingControls.overbook.body":
    "The team member already has an appointment at this time. Do you want to book anyway? Both appointments will overlap and the overbooking is recorded.",
  "bookingControls.overbook.confirm": "Book anyway",
  "bookingControls.overbook.badge": "Overbooked",
  "bookingControls.approval.pending": "Pending confirmation",
  "bookingControls.approval.rejected": "Rejected",
  "bookingControls.approval.inbox": "Bookings to confirm",
  "bookingControls.approval.inboxCount": "Bookings to confirm: {count}",
  "bookingControls.approval.lead":
    "Online bookings wait here until someone accepts or rejects them. The time stays reserved meanwhile.",
  "bookingControls.approval.empty": "No bookings are waiting for confirmation.",
  "bookingControls.approval.accept": "Accept",
  "bookingControls.approval.reject": "Reject",
  "bookingControls.approval.message": "Message to the client (optional)",
  "bookingControls.approval.messageHint": "Sent with the confirmation or the rejection.",
  "bookingControls.approval.expires": "Rejected automatically on {date} at {time}",
  "bookingControls.approval.comment": "Client comment: {comment}",
  "bookingControls.approval.accepted": "Booking accepted",
  "bookingControls.approval.rejectedToast": "Booking rejected",
  "bookingControls.approval.open": "Open in calendar",
  "bookingControls.settings.title": "Online booking rules",
  "bookingControls.settings.lead": "How clients book and change their appointments online.",
  "bookingControls.settings.approval": "Confirm online bookings manually",
  "bookingControls.settings.approvalHint":
    "New online bookings stay pending confirmation and hold the time until someone accepts or rejects them. The client is notified either way.",
  "bookingControls.settings.expiry": "Reject automatically after (hours, optional)",
  "bookingControls.settings.expiryHint":
    "From 1 to 168 hours. Leave it empty to wait until someone decides.",
  "bookingControls.settings.gaps": "Avoid gaps between appointments",
  "bookingControls.settings.gapsHint":
    "Online, only offer times next to other appointments or to the start or end of shifts and breaks.",
  "bookingControls.settings.reschedule": "Minimum notice to reschedule online (hours, optional)",
  "bookingControls.settings.rescheduleHint":
    "From 1 to 720 hours. Clients cannot move an appointment online closer to its start. Empty: until it starts.",
  "bookingControls.settings.invalidHours": "Enter a whole number in the allowed range",
  "bookingControls.settings.saved": "Online booking rules saved",
  "bookingControls.client.pending":
    "Your booking is pending confirmation. The salon will confirm or reject it and we will let you know.",
  "bookingControls.client.pendingBadge": "Pending confirmation",
  "bookingControls.client.rescheduleClosed":
    "This appointment can only be changed online up to {hours} h before it starts. Contact the salon to change it.",
} as const;

export const bookingControlsEsES: Record<keyof typeof bookingControlsEn, string> = {
  "bookingControls.group.title": "Reserva de grupo",
  "bookingControls.group.help":
    "Reserva a varias personas juntas a la misma hora, por ejemplo amistades que vienen a la vez. Cada persona tiene su propia cita.",
  "bookingControls.group.toggle": "Reservar para varias personas",
  "bookingControls.group.add": "Añadir persona",
  "bookingControls.group.remove": "Quitar la persona {number}",
  "bookingControls.group.person": "Persona {number}",
  "bookingControls.group.first": "La persona 1 es quien aparece arriba como cliente.",
  "bookingControls.group.max": "Hasta {count} personas por grupo.",
  "bookingControls.group.incomplete":
    "Indica quién viene, el integrante del equipo y los servicios de cada persona.",
  "bookingControls.group.unavailable":
    "Las reservas de grupo son para una sola visita, sin combinación fija ni repetición.",
  "bookingControls.group.created": "Reserva de grupo creada ({count} personas)",
  "bookingControls.group.submit": "Crear reserva de grupo",
  "bookingControls.group.badge": "Grupo · {count}",
  "bookingControls.group.members": "Reservado en grupo",
  "bookingControls.overbook.title": "Conflicto de reserva",
  "bookingControls.overbook.body":
    "El integrante del equipo ya tiene una cita a esta hora. ¿Quieres reservar igualmente? Las dos citas se solaparán y la sobrerreserva quedará registrada.",
  "bookingControls.overbook.confirm": "Reservar igualmente",
  "bookingControls.overbook.badge": "Sobrerreserva",
  "bookingControls.approval.pending": "Pendiente de confirmar",
  "bookingControls.approval.rejected": "Rechazada",
  "bookingControls.approval.inbox": "Reservas por confirmar",
  "bookingControls.approval.inboxCount": "Reservas por confirmar: {count}",
  "bookingControls.approval.lead":
    "Las reservas online esperan aquí hasta que alguien las acepte o las rechace. Mientras tanto, la hora queda reservada.",
  "bookingControls.approval.empty": "No hay reservas pendientes de confirmar.",
  "bookingControls.approval.accept": "Aceptar",
  "bookingControls.approval.reject": "Rechazar",
  "bookingControls.approval.message": "Mensaje para quien reserva (opcional)",
  "bookingControls.approval.messageHint": "Se envía con la confirmación o con el rechazo.",
  "bookingControls.approval.expires": "Se rechaza automáticamente el {date} a las {time}",
  "bookingControls.approval.comment": "Comentario de la reserva: {comment}",
  "bookingControls.approval.accepted": "Reserva aceptada",
  "bookingControls.approval.rejectedToast": "Reserva rechazada",
  "bookingControls.approval.open": "Abrir en la agenda",
  "bookingControls.settings.title": "Normas de la reserva online",
  "bookingControls.settings.lead": "Cómo se reservan y se cambian las citas online.",
  "bookingControls.settings.approval": "Confirmar manualmente las reservas online",
  "bookingControls.settings.approvalHint":
    "Las nuevas reservas online quedan pendientes de confirmar y guardan la hora hasta que alguien las acepte o las rechace. En ambos casos se avisa a quien reservó.",
  "bookingControls.settings.expiry": "Rechazar automáticamente tras (horas, opcional)",
  "bookingControls.settings.expiryHint":
    "De 1 a 168 horas. Déjalo vacío para esperar hasta que alguien decida.",
  "bookingControls.settings.gaps": "Evitar huecos entre citas",
  "bookingControls.settings.gapsHint":
    "Online solo se ofrecen horas junto a otras citas o al inicio o al final de los turnos y las pausas.",
  "bookingControls.settings.reschedule":
    "Antelación mínima para reprogramar online (horas, opcional)",
  "bookingControls.settings.rescheduleHint":
    "De 1 a 720 horas. Con menos antelación ya no se puede mover la cita online. Vacío: hasta que empiece.",
  "bookingControls.settings.invalidHours": "Introduce un número entero dentro del rango permitido",
  "bookingControls.settings.saved": "Normas de la reserva online guardadas",
  "bookingControls.client.pending":
    "Tu reserva está pendiente de confirmar. El centro la confirmará o la rechazará y te avisaremos.",
  "bookingControls.client.pendingBadge": "Pendiente de confirmar",
  "bookingControls.client.rescheduleClosed":
    "Esta cita solo se puede cambiar online hasta {hours} h antes de que empiece. Contacta con el centro para cambiarla.",
};
