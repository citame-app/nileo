# Facturas fiscales y VeriFactu

Nileo emite facturas con numeración fiscal correlativa a partir de los cobros. Cada factura queda guardada como un registro VeriFactu: lleva su huella SHA-256 encadenada con la anterior y el QR de verificación de la AEAT. El envío a la AEAT está preparado pero apagado hasta que el salón instale su certificado (ver *Qué falta para cumplir del todo*).

## Activación

Ajustes › Facturas. Quien gestiona los ajustes indica:

- razón social o nombre, NIF (DNI, NIE o CIF, con su letra de control) y domicilio fiscal;
- las series: simplificadas (`T`), completas (`F`) y rectificativas (`R`), de 1 a 6 letras o cifras;
- el entorno del QR: pruebas (preproducción de la AEAT) o producción.

Se facturan los cobros cerrados **desde el momento en que se activa**; los anteriores no. Cuando ya hay facturas, el NIF del emisor no puede cambiar: otro titular necesita otra instalación. Quien tiene acceso a ventas ve los ajustes; solo quien gestiona ajustes los cambia.

## Qué factura se emite

| Caso | Tipo AEAT | Serie |
| --- | --- | --- |
| Cobro cerrado de hasta 3.000 € (sin propina) | F2, factura simplificada | `T` |
| El cliente pide factura con sus datos y el cobro aún no tiene factura (o supera 3.000 €) | F1, factura completa | `F` |
| El cliente pide factura con sus datos y ya tenía simplificada | F3, factura en sustitución de la simplificada | `F` |
| Devolución de un cobro con factura simplificada | R5, rectificativa simplificada | `R` |
| Devolución de un cobro con factura completa (F1 o F3) | R1, rectificativa (art. 80.1, 80.2 y 80.6 LIVA) | `R` |

- Las líneas son las del cobro, con el IVA incluido en el precio; la propina no forma parte de la venta y no se factura. El desglose agrupa base y cuota por tipo de IVA.
- El tipo de cada línea se fija al crear el cobro y no cambia después. Un servicio lleva su propio IVA o, si no tiene, el IVA por defecto de los servicios (Ajustes, 21 % de entrada). Una variante sin tipo propio usa el de su servicio. El desplazamiento a domicilio lleva el IVA por defecto de los servicios. Un producto lleva su tipo; al crearlo sin tipo, toma el IVA por defecto de los productos (21 % de entrada). Las tarjetas regalo se venden sin IVA: su IVA se devenga al canjearlas. Bonos y suscripciones llevan el tipo de su plan.
- El límite de 3.000 € es el de las facturas simplificadas en peluquería y estética (art. 4.1 del RD 1619/2012). Por encima, el recibo avisa y hay que emitir una factura completa.
- Las rectificativas son **por diferencias**: importe negativo igual a lo devuelto, repartido entre los tipos de IVA de la factura en proporción a su importe. Nunca superan lo facturado (una devolución de la propina no rectifica nada). Una R1 copia el destinatario de la factura que corrige.
- Un cobro con alguna devolución ya no admite factura completa en sustitución: se pide antes de devolver.

El número es `{serie}{año}-{000001}`, correlativo y sin huecos por serie y año natural (fecha en Europa/Madrid). La numeración y la cadena se toman bajo un único bloqueo de base de datos, así que dos cajas a la vez no pueden repetir ni saltar números.

## Cuándo se emite

- Al abrir el cobro en Web (personal o cliente), si aún no tiene factura.
- Un proceso en segundo plano revisa cada 30 segundos los cobros cerrados y las devoluciones completadas que no tienen factura, para que se emitan aunque nadie abra el recibo.

Las dos vías son idempotentes: índices únicos impiden una segunda factura del mismo cobro o de la misma devolución.

## Dónde se ve

- **Recibo** (Ventas, cita, ficha del cliente): lista de facturas con su QR, «Imprimir factura» y, para el personal con acceso a ventas, «Factura completa» con nombre, NIF y domicilio del cliente.
- **Área del cliente**: el cliente ve e imprime las facturas de sus propios cobros (también los de fichas fusionadas). No puede emitir factura completa; la pide en el salón.
- **Ajustes › Facturas › Registro de facturas**: todas las facturas, de la más reciente a la más antigua, 50 por página, con la comprobación de la cadena. Requiere acceso a informes financieros.

La factura impresa lleva arriba el QR con la leyenda «VERI*FACTU», emisor, tipo y número, fecha, destinatario (si lo hay), líneas, desglose de IVA, total y la huella del registro. El QR se dibuja en el navegador: los datos no se envían a ningún servicio externo.

## Registro VeriFactu

Cada factura guarda:

- la **huella**: SHA-256 en hexadecimal mayúscula de `IDEmisorFactura`, `NumSerieFactura`, `FechaExpedicionFactura`, `TipoFactura`, `CuotaTotal`, `ImporteTotal`, la huella anterior y `FechaHoraHusoGenRegistro`, en el formato de la especificación de la AEAT (comprobado con su ejemplo oficial);
- la huella anterior y su posición en la cadena;
- la URL del QR (`ValidarQR` con NIF, número, fecha e importe);
- el XML `RegistroAlta` preparado para el envío, con el sistema informático declarado;
- el estado de envío (`not_sent` mientras el envío esté apagado).

La base de datos impide modificar o borrar una factura (disparador `fiscal_invoice_immutable`); solo puede cambiar su estado de envío y la respuesta de la AEAT. El registro comprueba la cadena entera y avisa si algún registro ya no coincide con su huella.

## Régimen fiscal y exenciones

En **Ajustes → Impuestos** se elige el impuesto indirecto del centro: **IVA** (península y Baleares), **IGIC** (Canarias) o **IPSI** (Ceuta y Melilla). Los tipos que ofrecen los editores de servicios y productos cambian con el régimen (IGIC 7 %, 3 %, 0 %…; IPSI 4 %, 10 %…), y los tipos por defecto pasan al general del régimen elegido. Cada factura guarda el régimen con el que se emitió; las rectificativas y las sustitutivas conservan el de la original.

En el XML `RegistroAlta`, cada `DetalleDesglose` lleva `Impuesto` 01 (IVA), 02 (IPSI) o 03 (IGIC) y `ClaveRegimen` 01 (régimen general) salvo en IPSI, que no la usa. Las bases gravadas son `S1`. Un servicio o producto al 0 % puede indicar su causa de exención (E1–E6, art. 20 LIVA, exportaciones…): esas líneas van con `OperacionExenta` y el resto de bases al 0 % como no sujetas (`N1`). La factura impresa nombra el impuesto («IGIC 7 %») y la causa de exención.

## Qué falta para cumplir del todo

Esto deja preparada la facturación, pero **no es todavía un sistema VeriFactu completo**:

1. **Envío a la AEAT.** Un sistema VeriFactu debe remitir cada registro. Falta conectar el servicio web de la AEAT con el certificado electrónico del titular y validar el XML contra los esquemas (XSD) oficiales en el entorno de pruebas antes de activarlo. Sin envío, el modo alternativo (no VeriFactu) exige además firmar cada registro y llevar un registro de eventos, que tampoco está hecho.
2. **Declaración responsable** del sistema informático. Hoy el registro declara al propio salón como productor del software; hay que revisarlo con la gestoría antes de producción.
3. **IVA de bonos, tarjetas regalo y suscripciones.** Se facturan con el tipo de cada línea del cobro. Si una tarjeta regalo o un bono es un bono polivalente, su IVA se devenga al usarlo y no al venderlo; la gestoría debe confirmar el tratamiento.
4. **Tipo 0 %.** Una línea sin IVA se declara como no sujeta (`N1`). Si se trata de una operación exenta, falta su causa de exención. Los servicios ya no salen a 0 %: llevan el IVA del servicio o el de los servicios por defecto. Los cobros anteriores a este cambio conservan el tipo con el que se crearon.
## Desktop

Con conexión, Ajustes › Facturas edita los datos fiscales, las series y el entorno con la misma validación del NIF que la API, y muestra el registro de facturas con la comprobación de la cadena. Quien no gestiona la facturación ve los datos sin poder cambiarlos. Un recibo cobrado muestra sus facturas, las imprime con el QR de la AEAT dibujado en local y emite la factura completa con los datos del cliente. Sin conexión no se consulta ni se emite nada.

## API

| Método | Ruta | Permiso |
| --- | --- | --- |
| GET | `/admin/fiscal/settings` | ventas o ajustes |
| PUT | `/admin/fiscal/settings` | ajustes |
| GET | `/admin/fiscal/invoices?page=&from=&to=` | informes financieros |
| GET | `/admin/fiscal/checkouts/:id` | ventas (emite lo pendiente) |
| POST | `/admin/fiscal/checkouts/:id/full` | ventas: `{ name, taxId, address }` |
| GET | `/me/fiscal/checkouts/:id` | cliente, solo sus cobros |

Errores: `invalid_state` (409) si el cobro ya tiene factura completa, fue devuelto o no está cerrado, o si se intenta cambiar el NIF con facturas emitidas; `validation_error` (400) para un NIF incorrecto o datos que faltan al activar.
