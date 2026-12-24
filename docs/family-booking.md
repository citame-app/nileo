# Reservas para familiares y amistades

Una persona con cuenta puede pedir cita para sus hijos, su pareja, sus padres o sus amistades. La cita sigue a su nombre: ella paga, recibe los avisos, gasta sus bonos y puede cambiarla o cancelarla. La persona que acude queda anotada en la cita como «asistente».

- **Clientela**: Mi cuenta › Perfil › Personas para las que reservas. Se guardan nombre y relación (hijo o hija, pareja, padre o madre, otro familiar, amistad u otra), hasta 20 personas. Al confirmar una reserva, «¿Para quién es la cita?» ofrece «Para mí», las personas guardadas y «Para otra persona», que permite añadir a alguien sin salir del paso.
- **Centro (web)**: la ficha del cliente muestra la misma lista. El equipo con acceso a la clientela la consulta y quien puede editar fichas la modifica. Al crear una cita desde la agenda para una ficha existente se elige también para quién es. Las citas recurrentes y las visitas con varias citas se reservan para la persona titular.
- **Agenda**: la tarjeta muestra el nombre de quien acude; el detalle indica «Para Marta · reserva de Lucía». Desktop recibe el dato por la sincronización y lo muestra igual; la lista se gestiona en la web.
- **Correos**: confirmaciones, recordatorios y cambios añaden la línea «Para: Marta».
- **Historial**: quitar a una persona la oculta para nuevas reservas, pero sus citas anteriores conservan el nombre con el que se reservaron. Las fichas fusionadas comparten la lista de su ficha principal (`client_root_id`).
- Las personas guardadas no tienen cuenta ni ficha propia. Si el centro necesita su historial clínico o sus consentimientos, debe crearles una ficha de cliente.

## API

| Método | Ruta | Uso |
| --- | --- | --- |
| GET | `/api/me/family` | Personas propias |
| POST | `/api/me/family` | Añadir (`name`, `relationship`) |
| PUT | `/api/me/family/:id` | Cambiar nombre o relación |
| DELETE | `/api/me/family/:id` | Quitar (archiva) |
| GET/POST | `/api/admin/client-family/:clientId` | Lista de una ficha y alta (alta con permiso para editar fichas) |
| PUT/DELETE | `/api/admin/client-family/:clientId/:id` | Cambiar o quitar |

`POST /api/appointments` acepta `attendeeId`. Debe ser una persona activa de la ficha que reserva; si no lo es, la respuesta es `not_found`. Las citas devuelven `attendee: { id, name }`. Cada alta, cambio o baja queda en la auditoría como `client_family.*`.
