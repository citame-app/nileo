# Revisión de flujos de la API · bd89ad67

[Inventario de Hono](routes.txt) generado con setupApiTest. Se añadió la cancelación de envíos entre centros al inventario inicial de 588 rutas. Contiene 589 pares distintos de método y ruta tras excluir los comodines ALL que terminan en asterisco. Incluye middleware, omite rutas opcionales desactivadas y no mide cobertura. Los siete modelos manuales se centran en decisiones concurrentes. No ejecutan Hono ni SQL.

## Correcciones

| Modelo | Estados distintos | Resultado |
| --- | ---: | --- |
| approval | 4 | La confirmación exige que el plazo siga abierto al decidir bajo bloqueo. |
| offer | 5 | La aceptación comprueba la hora después de esperar los bloqueos. |
| delivery | 11 | Dos intentos como máximo en el modelo. Un rechazo confirmado admite reintento. Un resultado incierto detiene el reenvío. |

Los siete modelos terminan con código 0. La propiedad de entrega limita las aceptaciones del proveedor por aviso. No garantiza que todos los avisos lleguen. La cola de correos de cuenta queda fuera.

## Hallazgos antes de la corrección

1. **Aprobación tras el vencimiento.** En `apps/api/src/modules/appointments/approval.ts:131-147` el UPDATE comprueba versión, estado y reserva, pero borra la fecha sin comprobarla. El proceso de caducidad recoge hasta 50 citas por ronda y espera 60 segundos entre rondas (231–264). Traza de approval.tla.ts: vence → el salón acepta antes del barrido. Con setupApiTest, una cita futura booked/pending con approvalExpiresAt un segundo antes de NOW y un POST de propietario a /appointments/:id/approval con versión vigente y decision=accept devolvió HTTP 200 y accepted. Si la fecha es vinculante, exigir fecha nula o futura en la escritura y probar el instante exacto y el barrido concurrente.
2. **Oferta aceptada tras esperar un bloqueo.** En `modules/waitlist/routes.ts:58-65` se captura la hora antes de entrar en `modules/waitlist/accept.ts:59-65,108,157` (rutas relativas a apps/api/src). Traza de offer.tla.ts: petición válida → vence → se acepta con la hora original. Reproducción con la primera reserva de matching.test.ts, reloj inyectado y PostgreSQL. Retener la fila de la oferta con FOR UPDATE, iniciar POST /me/waitlist/:id/accept a las 12:29:59 UTC y soltar a las 12:30:01 con vencimiento 12:30:00. Se obtuvo 201. Si rige la hora de decisión, leer el reloj tras adquirir los bloqueos y conservar el retorno previo para repeticiones ya aceptadas. Si rige la hora de llegada, documentar esa garantía.
3. **Posible duplicado de SMS o correo.** En notifications/worker.ts:271-290,368 y notifications/queue.ts:38-64, un proveedor acepta → cae el trabajador antes de guardar sent → vence la concesión → otro trabajador reenvía. delivery.tla.ts permite dos intentos. SMTP y Twilio documentan esta limitación en providers/smtp.ts:47 y providers/twilio.ts:21 dentro de notifications. El doble de pruebas deduplica (worker.test.ts:386). Es un riesgo conocido, sin envío real en esta revisión. Añadir una prueba con proveedor sin deduplicación y decidir si los resultados inciertos requieren conciliación. No extrapolar a WhatsApp ni a proveedores que deduplican.

## Comprobaciones sin contraejemplo

| Modelo | Estados distintos | Alcance y fuente en apps/api/src/modules |
| --- | ---: | --- |
| appointment | 3 | Una cancelación y un cambio con la misma versión. Solo una escritura gana (appointments/service.ts:909-912). |
| checkout | 8 | Un pedido, un pago completo, anulación previa, callbacks positivos repetidos y una solicitud de devolución. Una acreditación y un despacho como máximo (commerce/service.ts:1210-1253,1750-1773). |
| inventory | 6 | Dos unidades sin asignaciones, reservas de una o dos y consumo o liberación por unidad. Conservación y disponibilidad (inventory/reservations.ts:16-70,113-158). |
| redemption | 6 | Saldo inicial tres con uno reservado y una visita disponible. No se gasta la reserva ni se reutiliza la visita (gift-cards/value.ts:103-125 y passes/value.ts:193-207). |

Se supone que las escrituras protegidas por versión o bloqueo se serializan. No se prueban los bloqueos, interbloqueos, progreso, autorizaciones, fallos externos ni todas las combinaciones entre módulos. Quedan fuera del análisis formal, entre otros, identidad, sincronización, importaciones, fiscalidad y marketing.

## Flujos de negocio

Los 23 modelos de [business](business/) amplían los siete originales. Representan escenarios acotados de reservas, cobros, fiscalidad, inventario, sincronización y otros flujos. Por ejemplo, en [unlink](business/assets/unlink.tla.ts) la solicitud de devolución conserva el vínculo hasta que el emisor confirma la reposición. Las pruebas de integración comprueban por separado el comportamiento de la API y las transacciones.

## Repetición desde la raíz

```sh
for model in docs/api-tla/*.tla.ts docs/api-tla/business/*/*.tla.ts; do
  npx -y tla@0.0.24 "$model" -noTE
  echo "$model $?"
done
```

La versión inicial de approval, delivery y offer terminó con código 12 por violación de invariante. Los modelos manuales deben actualizarse cuando cambie la implementación.
