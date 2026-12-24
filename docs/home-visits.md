# Citas a domicilio

El centro puede desplazarse a casa de la clientela dentro de unas zonas definidas por código postal. Cada zona tiene su precio de desplazamiento y su tiempo de trayecto. El precio se suma al cobro y el trayecto bloquea la agenda de la profesional antes y después de la cita, mientras la cita conserva la hora a la que llega.

## Configuración

1. **Ajustes › Servicio a domicilio**: crear las zonas.
   - Nombre, por ejemplo «Centro» o «Área metropolitana».
   - Códigos postales: completos (`28013`) o por su inicio (`28` es toda la provincia de Madrid, `280` parte de la ciudad). Si un código encaja en varias zonas, gana el más concreto.
   - Precio del desplazamiento (de 0 a 1.000 €) y tiempo de trayecto en cada sentido (de 0 a 180 minutos).
   - Una zona en pausa deja de ofrecerse sin borrarla. Se admiten hasta 50 zonas.
2. **Servicios › el servicio › «Se puede hacer a domicilio»**: solo los servicios marcados se pueden reservar en casa. Si en una reserva hay alguno sin marcar, la cita es en el salón.

Quien gestiona los ajustes crea y cambia las zonas; el resto del equipo las ve para informar por teléfono. Borrar o cambiar una zona no cambia las citas ya reservadas: cada cita guarda la dirección, la zona y el precio con los que se reservó.

## Reserva

- **Online**: en el paso de la hora, si el centro tiene zonas activas y todos los servicios elegidos se pueden hacer a domicilio, aparece «Dónde: En el salón / A domicilio». Al escribir un código postal cubierto se muestran la zona y el precio, y las horas disponibles ya dejan sitio para el trayecto. En la revisión se pide la dirección completa (calle, número, piso y puerta) y el desplazamiento aparece en el total. La dirección no se guarda en la dirección web, solo en el navegador mientras dura la reserva.
- **Desde la agenda** (nueva cita): el mismo selector y la dirección, para reservas por teléfono.
- Las promociones online y las combinaciones con precio cerrado se reservan solo en el salón; las citas recurrentes y las visitas con varias profesionales, también.

## Agenda

Una cita a domicilio de 10:00 a 11:00 con 30 minutos de trayecto ocupa a la profesional de 9:30 a 11:30:

- Las horas libres para otras citas, la lista de espera, las reservas desde Desktop y los movimientos de citas respetan el trayecto. La base de datos lo garantiza: el bloqueo de la agenda se amplía con el trayecto y la restricción de solapes lo incluye.
- El trayecto tiene que caber en el horario de la profesional y no puede coincidir con una ausencia: no se ofrece una cita a domicilio a las 9:00 si la profesional empieza a las 9:00.
- La antelación mínima se cuenta desde la salida.
- Al mover la cita, el trayecto se mueve con ella.

La tarjeta de la agenda indica «A domicilio · 30 min de trayecto en cada sentido» y el detalle de la cita muestra la dirección y la zona. Desktop muestra la dirección y el trayecto en el detalle, y tiene en cuenta el trayecto al comprobar reservas sin conexión.

## Cobro y avisos

- El cobro de la cita añade la línea «Desplazamiento a domicilio (zona)» con el precio guardado en la cita. Si la reserva lleva señal, la señal se calcula sobre los servicios y el desplazamiento se paga con el resto.
- Las confirmaciones y recordatorios cambian «En: salón» por «A domicilio: dirección». La hora que se indica es la de llegada.

## API

| Método | Ruta | Permiso |
| --- | --- | --- |
| GET | `/home-visits` | público: `{ available }` |
| GET | `/home-visits/quote?postcode=` | público: zona, precio y trayecto, o 400 si no se cubre |
| GET | `/admin/home-visits/zones` | equipo |
| POST, PUT, DELETE | `/admin/home-visits/zones[/:id]` | ajustes |
| GET | `/availability?…&postcode=` | horas para una cita a domicilio |
| POST | `/appointments` con `homeVisit: { address, postcode, zoneName, feeCents, travelMinutes }` | En línea se exige la cotización revisada. Si cambia, hay que volver a consultarla. El personal puede omitir los tres últimos campos. |

La cita devuelve `homeVisit: { address, postcode, zoneName, feeCents, travelMinutes }`; `startsAt` y `endsAt` son la llegada y el final del servicio.

## Límites

- No se calculan distancias ni rutas: el trayecto es el fijado para la zona, sea cual sea la cita anterior o la siguiente.
- La agenda web no dibuja el trayecto como bloque; lo indica en la tarjeta. Los huecos que ocupa sí quedan bloqueados.
- Si un servicio a domicilio usa un recurso del salón (cabina o aparato), el recurso se reserva igualmente durante el servicio.
