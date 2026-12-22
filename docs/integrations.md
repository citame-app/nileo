# Integraciones: API con clave y centralita por MCP

Una **API key** deja que otro sistema (una centralita de voz, tu web, una automatización) consulte
precios y huecos y gestione citas sin iniciar sesión como una persona. Se crea y se revoca en
**Ajustes → Integraciones** (solo el propietario). La clave se muestra una única vez; Nileo guarda
solo su huella (SHA-256).

## Permisos

| Permiso | Permite |
| --- | --- |
| `catalog:read` | Servicios, precios, profesionales, huecos libres y precio final de una hora |
| `bookings:read` | Ver las próximas citas de un teléfono |
| `bookings:write` | Reservar y cancelar |
| `chain:read` | Cifras totales del centro para otro centro de la misma cadena ([cadenas](chain.md)) |
| `chain:sign-in` | Pases de un solo uso para que la propiedad del otro centro entre aquí con el mismo correo |
| `chain:staff` | Horas ocupadas de una profesional (por correo), sin clienta ni servicio |
| `chain:stock` | Recibir stock enviado por otro centro de la cadena |
| `chain:redeem` | Que otro centro de la cadena canjee tarjetas regalo, bonos y puntos de este centro |
| `chain:clients` | Buscar clientes por teléfono o email (contacto, visitas, próximas citas, bonos y puntos) y copiar sus datos de contacto |

## API REST

Base: `https://tu-centro.example/api/integrations/v1` · cabecera `Authorization: Bearer ctm_…`

| Método y ruta | Permiso | Uso |
| --- | --- | --- |
| `GET /services` | `catalog:read` | Nombre del centro, zona horaria, servicios con precio (céntimos) y profesionales |
| `GET /availability?date=2026-12-14&serviceIds=a,b&staffId=` | `catalog:read` | Huecos de un día |
| `POST /quote` `{serviceIds, startsAt}` | `catalog:read` | Precio final, con suplemento de hora punta |
| `GET /appointments?phone=%2B34600112233` | `bookings:read` | Próximas citas |
| `POST /appointments` | `bookings:write` | Reservar |
| `POST /appointments/{id}/cancel` `{phone}` | `bookings:write` | Cancelar |
| `GET /chain/hello` | cualquier permiso `chain:*` | Nombre y dirección del centro y permisos de cadena de la clave |
| `POST /chain/sign-in` `{email}` | `chain:sign-in` | Pase de un solo uso (60 s) que el navegador envía a `/api/chain/enter` |
| `GET /chain/staff-busy?email=&from=&to=` | `chain:staff` | Horas ocupadas por las citas propias de esa profesional |
| `POST /chain/stock-arrivals` · `GET /chain/stock-arrivals/{shipmentId}` | `chain:stock` | Entrada de un envío (todo o nada, idempotente por envío) y su comprobación |
| `POST /chain/clients/lookup` `{phone?, email?}` · `GET /chain/clients/{ref}` | `chain:redeem` | Que otro centro de la cadena canjee tarjetas regalo, bonos y puntos de este centro |
| `chain:clients` | Hasta cinco clientes con ese teléfono o email, o uno por su referencia; sin notas ni datos de salud |
| `POST /chain/redemptions` `{id, kind, code \| clientRef + passRef \| clientRef, amountCents, from}` · `POST /chain/redemptions/{id}/reverse` `{from}` | `chain:redeem` | Descontar un saldo para un cobro en el otro centro (idempotente por `id`, nunca más de lo pedido) y devolverlo; devolver un `id` desconocido lo bloquea |
| `GET /chain/summary?from=2026-12-01&to=2026-12-31` | `chain:read` | Totales del centro en esas fechas, sin datos de personas |

```bash
curl -s https://tu-centro.example/api/integrations/v1/appointments \
  -H "Authorization: Bearer $CITAME_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Marta","phone":"+34600112233","serviceIds":["<id>"],
       "startsAt":"2026-12-14T09:00:00.000Z","requestId":"<uuid nuevo>"}'
```

Repite la misma petición con el mismo `requestId` para recuperar la cita (`200`). Si cambias la hora,
los servicios o la preferencia de profesional, usa un `requestId` nuevo. Reutilizarlo con una reserva
distinta devuelve `409 booking_intent_conflict`. Los errores llegan como `{"error":{"code","message"}}`: `401` clave inválida, `403` sin
permiso, `404` cita que no es de ese teléfono, `409` hueco ocupado o regla de reserva, `429` límite
de peticiones (el mismo que MCP, `RATE_LIMIT_MCP_MAX`, por dirección IP).

## Servidor MCP

URL `https://tu-centro.example/mcp` (Streamable HTTP) con `Authorization: Bearer ctm_…`. Con una
clave, el servidor ofrece solo estas herramientas, según sus permisos: `list_services`,
`find_availability`, `quote_appointment_price`, `find_appointments`, `create_appointment` y
`cancel_appointment`. La conexión OAuth de [mcp.md](mcp.md) sigue igual para personas.

### Vapi

Crea una herramienta de tipo MCP:

```json
{
  "type": "mcp",
  "server": {
    "url": "https://tu-centro.example/mcp",
    "headers": { "Authorization": "Bearer ctm_…" }
  }
}
```

Vapi envía el teléfono de quien llama en `X-Customer-Number`. Cuando llega esa cabecera, Nileo
**solo permite consultar, reservar y cancelar con ese número**, diga lo que diga la conversación, y
el modelo no necesita preguntarlo. [Documentación de Vapi](https://docs.vapi.ai/tools/mcp).

### xAI (Grok, también la API de voz)

```json
{
  "type": "mcp",
  "server_url": "https://tu-centro.example/mcp",
  "server_label": "citame",
  "authorization": "Bearer ctm_…",
  "allowed_tools": ["list_services", "find_availability", "quote_appointment_price",
                    "find_appointments", "create_appointment", "cancel_appointment"]
}
```

xAI no envía el número que llama por sí solo. Si tu integración lo conoce, añádelo en
`"headers": { "X-Customer-Number": "+34…" }` para obtener la misma restricción.
[Documentación de xAI](https://docs.x.ai/docs/guides/tools/remote-mcp-tools).

## Cobros: terminales y avisos

Se configuran en **Ajustes → Mostrador y recibos** de la web y del móvil, o en **Ajustes → Cobros y terminales** del escritorio, con permiso para gestionar ajustes.
Hay dos piezas independientes:

- **Terminal de una forma de pago.** Al cobrar, Nileo envía el importe a tu dirección y espera la
  respuesta. Sirve para un datáfono, una caja de autocobro o una función que los maneje.
- **Avisos de cobro.** Nileo avisa a tu dirección después de cada pago o devolución. Sirve para
  abrir un cajón, avisar a otro programa o enviar datos a contabilidad.

Las direcciones deben ser públicas y usar `https`. Si Nileo está instalado en tu propia red, activa
`PAYMENT_HOOKS_ALLOW_PRIVATE=true` para llamar a un equipo local. Desde Nileo Cloud, un datáfono
que solo responde en la red del salón necesita un puente: una función, un túnel o un equipo que
reciba el aviso y se lo pase.

### Firma

Todos los mensajes son `POST` con JSON y llevan `x-nileo-event`, `x-nileo-delivery` (igual en los
reintentos: úsalo para no repetir la acción) y `x-nileo-signature`:

```
t=<segundos Unix>,v1=<HMAC-SHA256 en hexadecimal de "<t>.<cuerpo>" con el secreto>
```

Compara la firma con el cuerpo tal como llega, sin volver a serializarlo, y rechaza las que tengan
más de cinco minutos. El secreto se muestra una sola vez al conectar la dirección.

### Terminal

Nileo envía `payment.requested`:

```json
{
  "id": "…",
  "type": "payment.requested",
  "createdAt": "2026-12-22T17:05:00.000Z",
  "data": {
    "chargeId": "…",
    "amountCents": 4500,
    "amount": "45.00",
    "currency": "EUR",
    "checkoutId": "…",
    "receiptNumber": "…",
    "method": { "id": "…", "name": "Datáfono", "kind": "card" },
    "expiresAt": "2026-12-22T17:10:00.000Z",
    "callbackUrl": "https://tu-nileo.example/api/payments/terminal/…"
  }
}
```

Si el importe cubre una visita de varias citas, `data` incluye además `checkoutIds` con todos sus
recibos; `checkoutId` es el primero. La respuesta es la misma y Nileo reparte el pago.

Responde con el resultado. Nileo mantiene la petición abierta dos minutos; si tardas más, confirma
en `callbackUrl`:

```json
{ "status": "approved", "amountCents": 4500, "reference": "OP-1234" }
```

- `approved` registra el pago. Incluye `amountCents` si el terminal lo da: cuando no coincide con lo
  pedido, el cobro queda pendiente de revisar en el ticket y no se registra solo.
- `declined` deja el ticket sin pagar y muestra `message`.
- `pending`, o una respuesta vacía, significa que contestarás después. Envía el mismo JSON por `POST`
  a `callbackUrl`, con tu firma en `x-nileo-signature` hecha con el mismo secreto.

Si alguien cancela la espera, recibes `payment.cancelled` con el mismo `chargeId`. Los importes que
no se responden en cinco minutos caducan.

`ping` es el mensaje del botón de prueba. Basta con responder `200`.

Ejemplo para AWS Lambda con URL de función (Node.js 22):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

const secret = process.env.NILEO_SECRET;
const digest = (t, body) => createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");

function signed(header, body) {
  const [, t, v1] = /^t=(\d+),v1=([\da-f]{64})$/.exec(header ?? "") ?? [];
  if (!t || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  return timingSafeEqual(Buffer.from(digest(t, body)), Buffer.from(v1));
}

export const handler = async (event) => {
  const body = event.isBase64Encoded
    ? Buffer.from(event.body, "base64").toString()
    : (event.body ?? "");
  if (!signed(event.headers["x-nileo-signature"], body)) return { statusCode: 401 };

  const { type, data } = JSON.parse(body);
  if (type !== "payment.requested") return { statusCode: 200 };

  // Sustituye cobrar() por la llamada a la API de tu datáfono o caja.
  const result = await cobrar({ reference: data.chargeId, amountCents: data.amountCents });
  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      status: result.ok ? "approved" : "declined",
      amountCents: result.amountCents,
      reference: result.operation,
      message: result.reason,
    }),
  };
};
```

Da a la función un tiempo máximo de dos minutos. Detrás de API Gateway el límite habitual es de unos
30 segundos: responde `{ "status": "pending" }` y confirma después en `callbackUrl`:

```js
const body = JSON.stringify({ status: "approved", amountCents: 4500, reference: "OP-1234" });
const t = Math.floor(Date.now() / 1000);
await fetch(callbackUrl, {
  method: "POST",
  headers: { "content-type": "application/json", "x-nileo-signature": `t=${t},v1=${digest(t, body)}` },
  body,
});
```

### Avisos

`payment.succeeded` y `payment.refunded` llevan en `data` el pago (`payment`), la devolución
(`refund`, solo en el segundo) y el ticket (`receipt`: número, estado, totales, líneas e
identificadores de la cita, la ficha y el perfil profesional). No incluyen nombres ni datos de
contacto. Responde con un código 2xx. En otro caso, Nileo lo reintenta a los 30 segundos, a los 2 y
10 minutos, y a la hora, 6 y 24 horas. Los fallos recientes aparecen en Ajustes, desde donde se
pueden reintentar.

## Reglas que se respetan

Una reserva por integración cumple las mismas reglas que una reserva online: reservas pausadas,
antelación mínima y máxima, horas ofrecidas, servicios disponibles online y clientes bloqueados.

- Si la política del centro exige **depósito**, la reserva se rechaza: por teléfono no se puede
  cobrar. Los clientes marcados como de confianza quedan exentos si la política lo permite.
- Cuando el centro confirma manualmente, REST y MCP devuelven `status: "booked"` y
  `approvalState: "pending"`. La franja queda ocupada. Indica a quien llama que el centro debe
  confirmar la cita. Si hay un plazo, `approvalExpiresAt` indica cuándo caduca la solicitud.
  Una vez aceptada, la cita muestra `approvalState: "accepted"`.
- Si un servicio importado lleva `sourceUnpriced: true`, falta verificar su precio. El cero en
  `priceCents` es provisional. Pide la revisión al centro antes de comunicar un precio o un total.
  Cuando el centro registra el importe, desaparece el indicador y `priceCents` refleja el precio
  revisado, incluso si el servicio era gratuito.
- Pasado el plazo de cancelación gratuita de una cita con depósito, la cancelación se rechaza para
  que la revise el centro.
- Las respuestas no incluyen nombres, notas, datos de contacto ni la ficha clínica.

## Seguridad

- Trata la clave como una contraseña. Si se filtra, revócala: deja de funcionar al momento.
- Sin `X-Customer-Number`, quien tenga una clave con `bookings:read` puede consultar las citas de
  cualquier teléfono. Concede solo los permisos necesarios.
- El teléfono identifica a quien llama, no lo autentica: un número de llamada se puede falsificar.
- Cada reserva y cancelación queda en la auditoría con la clave que la hizo.
