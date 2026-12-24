# Importar calendarios de Google o Apple

Cada profesional puede importar hasta tres calendarios propios: Google Calendar, iCloud o cualquier otro que publique una dirección iCal. Las horas ocupadas se copian como bloqueos de solo lectura, así que la reserva online, la agenda web, Desktop y la disponibilidad las respetan sin más ajustes.

## Cómo se conecta

Equipo › Personal › la persona › Ausencias › Calendarios importados › Importar calendario.

- **Google Calendar**: Configuración › el calendario › Integrar el calendario › *Dirección secreta en formato iCal*.
- **Calendario de Apple (iCloud)**: compartir el calendario como *calendario público* y copiar su enlace `webcal://`.

Cada persona gestiona sus calendarios; quien puede editar horarios gestiona los de todo el equipo. La dirección es secreta: se guarda cifrada (AES-256-GCM con una clave derivada de `BETTER_AUTH_SECRET`), nunca se devuelve y en pantalla solo aparece su dominio.

## Qué se copia

- Solo el inicio y el fin de cada evento ocupado. Títulos, lugares, descripciones y asistentes no se leen ni se guardan; en la agenda el bloqueo lleva el nombre que se dio al calendario («Personal», por ejemplo).
- Se ignoran los eventos cancelados y los marcados como disponibles («Libre» en Google; los eventos de día completo de Google lo son por defecto).
- Los eventos de día completo bloquean el día entero en la zona horaria del centro. Las horas sin zona se leen en la del centro.
- Se expanden las repeticiones habituales (diaria, semanal, mensual y anual, con intervalo, número de veces, fecha final, días de la semana y del mes), con sus excepciones y las sesiones movidas. Una regla poco habitual (por ejemplo, `BYSETPOS`) solo bloquea su primera fecha.
- Se copia el periodo de reserva del centro (de ayer al máximo de días de antelación, entre 30 y 400 días), con un máximo de 2000 bloqueos por calendario.

## Actualización

Un proceso en segundo plano relee cada calendario unos 15 minutos después de la última lectura. «Actualizar ahora» fuerza la lectura, como mucho una vez por minuto. Si un calendario falla (no responde, ya no es público, no devuelve un calendario o es demasiado grande), se conserva la última copia y la pantalla explica el problema. Solo se cambian los bloqueos que han variado, para que los dispositivos sincronicen lo justo.

Los bloqueos importados no se editan ni se borran en Nileo (la API responde `invalid_state`); se cambian en el calendario de origen. Si un bloqueo coincide con una cita ya reservada, la cita se mantiene y el panel avisa del número de citas afectadas. Al dejar de importar un calendario desaparecen sus próximos bloqueos y los pasados quedan como ausencias normales.

## Seguridad de las descargas

Solo se descargan direcciones `https://` (o `webcal://`, que se trata como https) del puerto 443, sin usuario ni contraseña. Antes de cada petición, y en cada redirección (máximo tres), el nombre se resuelve y se rechaza si alguna dirección es privada, local, de enlace local, de documentación o multidifusión, en IPv4 o IPv6. Cada descarga tiene 10 segundos y 3 MB como máximo, y debe empezar como un `VCALENDAR`.

## API

| Método | Ruta | Uso |
| --- | --- | --- |
| GET | `/api/admin/staff-calendars/:staffId` | Calendarios de una persona y si puede gestionarlos |
| POST | `/api/admin/staff-calendars/:staffId` | Importar (`label`, `url`) |
| POST | `/api/admin/staff-calendars/:staffId/:id/refresh` | Actualizar ahora |
| DELETE | `/api/admin/staff-calendars/:staffId/:id` | Dejar de importar |

Las ausencias importadas llevan `external: true` en la agenda, en la lista de ausencias y en la sincronización de Desktop, que las muestra como de solo lectura. Cada alta y baja queda en la auditoría como `external_calendar.*`.


## Otros centros de la cadena

Una profesional que también trabaja en otro centro vinculado puede copiar aquí sus citas de allí con «También trabaja en otro centro». Se guardan como un calendario importado más, se leen cada dos minutos por la API de la cadena (no por iCal) y no cuentan para el límite de tres calendarios. Detalles en [cadenas](chain.md).
