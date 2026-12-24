# Facturas fiscales y VeriFactu

Nileo emite facturas con numeración fiscal correlativa a partir de los cobros. Cada factura queda guardada como un registro VeriFactu: lleva su huella SHA-256 encadenada con la anterior y el QR de verificación de la AEAT. La remisión de altas a la AEAT es opcional y está desactivada por defecto (ver *Qué falta para cumplir del todo*).

## Remisión opcional de altas

Sin configuración adicional, `NILEO_VERIFACTU=off`. El proceso mantiene la numeración local sin conectar a Hacienda. Esto no constituye la [modalidad NO VERI*FACTU](https://sede.agenciatributaria.gob.es/Sede/iva/sistemas-informaticos-facturacion-verifactu/cuestiones-generales/modalidades-cumplimiento-obligaciones.html).

Para ensayar en una instalación aislada con datos ficticios:

1. Aplicar las migraciones hasta `0174_spfe` inclusive. Configurar el NIF y el entorno de QR de pruebas en Ajustes. No mezclar pruebas y producción en una misma cadena.
2. En la API configurar `NILEO_VERIFACTU=test`, `NILEO_FISCAL_ISSUER` con el NIF del emisor, `NILEO_VENDOR_NIF`, `NILEO_VENDOR_NAME`, `NILEO_INSTALLATION` y `NILEO_FISCAL_VERSION` con los datos del sistema. El NIF y entorno deben coincidir con Ajustes. Mantener la misma configuración en todas las réplicas.
3. Definir `NILEO_AEAT_CERT` y `NILEO_AEAT_KEY` como rutas a ficheros PEM de certificado y clave privada, protegidos y legibles por el usuario de la API. Docker Compose admite la superposición `-f compose.prod.yaml -f compose.verifactu.yaml` con esas rutas en el host. Nunca guardar la clave en Git.
4. Verificar los cinco tipos de alta con `scripts/validate-fiscal-xsd.sh` (Bun, curl y Python con lxml). El script descarga los esquemas oficiales y valida ejemplos sintéticos sin transmitir facturas.
5. Probar con el certificado en preproducción y contrastar el CSV de respuesta. El modo `production` transmite datos reales. No activarlo antes de cerrar las verificaciones pendientes y confirmar las obligaciones de permanencia.

Cada nueva factura en modo de remisión crea su entrada de cola dentro de la misma transacción. Las anteriores quedan fuera. Desactivar la remisión pausa los trabajos pendientes, que se reanudan al restaurar la configuración original. La API procesa una entrada por ciclo de 30 segundos y respeta la espera de la AEAT. Una respuesta no reconocida o un fallo de transporte dejan la cabecera de la cola pendiente para reintentar tras dos minutos. Revisar la cola si deja de avanzar. No borrar registros ni cambiar el entorno para desbloquearla.

El registro web indica el estado de cada factura. `review` exige revisar el acuse por errores o posible duplicado. `rejected` exige tratar el rechazo. Las acciones posteriores requieren una solicitud expresa y conservan la respuesta inicial. Con permiso de informes financieros, `GET /admin/fiscal/invoices/:id/record` descarga un JSON con el sobre de alta reconstruido, la huella, la secuencia y la última respuesta registrada. Tratar el archivo como información fiscal confidencial.

## Activación

Ajustes › Facturas. Quien gestiona los ajustes indica:

- razón social o nombre, NIF (DNI, NIE o CIF, con su letra de control) y domicilio fiscal;
- las series: simplificadas (`T`), completas (`F`) y rectificativas (`R`), de 1 a 6 letras o cifras;
- el entorno del QR: pruebas (preproducción de la AEAT) o producción.

Se facturan los cobros cerrados **desde el momento en que se activa**; los anteriores no. Cuando ya hay facturas, el NIF del emisor no puede cambiar: otro titular necesita otra instalación. Quien tiene acceso a ventas ve los ajustes; solo quien gestiona ajustes los cambia.

## Qué factura se emite

| Caso | Tipo AEAT | Serie |
| --- | --- | --- |
| Cobro cerrado hasta el límite configurado (sin propina) | F2, factura simplificada | `T` |
| El cliente pide factura con sus datos y el cobro aún no tiene factura (o supera el límite) | F1, factura completa | `F` |
| El cliente pide factura con sus datos y ya tenía simplificada | F3, factura en sustitución de la simplificada | `F` |
| Devolución de un cobro con factura simplificada | R5, rectificativa simplificada | `R` |
| Devolución de un cobro con factura completa (F1 o F3) | R1, rectificativa (art. 80.1, 80.2 y 80.6 LIVA) | `R` |

- Las líneas son las del cobro, con el IVA incluido en el precio; la propina no forma parte de la venta y no se factura. El desglose agrupa base y cuota por tipo de IVA.
- El tipo de cada línea se fija al crear el cobro y no cambia después. Un servicio lleva su propio IVA o, si no tiene, el IVA por defecto de los servicios (Ajustes, 21 % de entrada). Una variante sin tipo propio usa el de su servicio. El desplazamiento a domicilio lleva el IVA por defecto de los servicios. Un producto lleva su tipo; al crearlo sin tipo, toma el IVA por defecto de los productos (21 % de entrada). Las tarjetas regalo se venden sin IVA: su IVA se devenga al canjearlas. Bonos y suscripciones llevan el tipo de su plan.
- El límite por defecto es 400 €. Configurar `NILEO_SIMPLIFIED_LIMIT_EUR=3000` solo si todas las operaciones admiten ese límite (art. 4.2 del RD 1619/2012). Por encima, el recibo avisa y hay que emitir una factura completa.
- Las rectificativas son **por diferencias**: importe negativo igual a lo devuelto, repartido entre los tipos de IVA de la factura en proporción a su importe. Nunca superan lo facturado (una devolución de la propina no rectifica nada). Una R1 copia el destinatario de la factura que corrige.
- Un cobro con alguna devolución ya no admite factura completa en sustitución: se pide antes de devolver.

El número es `{serie}{año}-{000001}`, correlativo y sin huecos por serie y año natural (Atlantic/Canary para IGIC y Europe/Madrid para el resto). La numeración y la cadena se toman bajo un único bloqueo de base de datos, así que dos cajas a la vez no pueden repetir ni saltar números.

## Cuándo se emite

- Al abrir el cobro en Web (personal o cliente), si aún no tiene factura.
- Un proceso en segundo plano revisa cada 30 segundos los cobros cerrados y las devoluciones completadas que no tienen factura, para que se emitan aunque nadie abra el recibo.

Las dos vías son idempotentes: índices únicos impiden una segunda factura del mismo cobro o de la misma devolución.

## Dónde se ve

- **Recibo** (Ventas, cita, ficha del cliente): lista de facturas con su QR, «Imprimir factura» y, para el personal con acceso a ventas, «Factura completa» con nombre, NIF y domicilio del cliente.
- **Área del cliente**: el cliente ve e imprime las facturas de sus propios cobros (también los de fichas fusionadas). No puede emitir factura completa; la pide en el salón.
- **Ajustes › Facturas › Registro de facturas**: todas las facturas, de la más reciente a la más antigua, 50 por página, con la comprobación de la cadena. Requiere acceso a informes financieros.

La factura impresa lleva arriba el QR (solo con la leyenda «VERI*FACTU» si el registro de producción consta como aceptado), emisor, tipo y número, fecha, destinatario (si lo hay), líneas, desglose de IVA, total y la huella del registro. El QR se dibuja en el navegador: los datos no se envían a ningún servicio externo.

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

1. **Envío a la AEAT.** Un sistema VeriFactu debe remitir cada registro. El conector de altas debe ensayarse con el certificado del titular en preproducción antes de activarlo. La firma local y el diario de Nileo necesitan validación contra el formato de eventos y los controles de conservación exigidos para la modalidad sin remisión.
2. **Declaración responsable** del sistema informático. La remisión requiere identificar al productor y su versión. Falta la declaración responsable del productor.
3. **IVA de bonos, tarjetas regalo y suscripciones.** Se facturan con el tipo de cada línea del cobro. Si una tarjeta regalo o un bono es un bono polivalente, su IVA se devenga al usarlo y no al venderlo; la gestoría debe confirmar el tratamiento.
4. **Tipo 0 %.** Revisar las líneas al 0 % sin causa de exención, que se tratan como no sujetas (`N1`). Los servicios ya no salen a 0 %: llevan el IVA del servicio o el de los servicios por defecto. Los cobros anteriores a este cambio conservan el tipo con el que se crearon.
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

## Comprobaciones antes de lanzar en España en 2027

**Estado: bloqueado para anunciar conformidad fiscal.** La generación local de XML y QR no acredita la remisión. El ajuste de producción solo selecciona la URL de consulta. No usar una instalación con datos reales para ensayar facturas. El entorno de pruebas comparte las series y la cadena de esa instalación.

El [Real Decreto-ley 15/2025](https://www.boe.es/eli/es/rdl/2025/12/02/15) establece la adaptación antes del 1 de enero de 2027 para los obligados del artículo 3.1.a y antes del 1 de julio para el resto del artículo 3.1. Confirmar el ámbito del emisor y las exclusiones antes del alta. Revisar por separado la facturación electrónica entre empresas.

| Control pendiente | Evidencia para cerrarlo |
| --- | --- |
| Productor y versión | Identificar al productor real. Sin firma local ni remisión el XML usa el NIF del centro, la versión 1.0 y la instalación 1. Validar estos datos y la declaración responsable por versión. |
| Remisión | Validación XSD oficial y pruebas con certificado en preproducción de altas, sustituciones, rectificaciones, anulaciones, reintentos, duplicados y respuestas parciales. Conservar respuesta y reconciliarla con la factura. |
| Modalidad sin remisión | La firma local es opcional. El diario interno no cubre todos los tipos de evento ni los resúmenes reglamentarios. No ofrecerlo como modalidad conforme. |
| Importes y series | Verificar el supuesto de cada actividad conforme al [artículo 4](https://www.boe.es/buscar/act.php?id=BOE-A-2012-14696#a4). La opción de 3.000 € afecta a toda la instalación. Revisar el límite general de 400 €, operaciones mixtas y solicitudes de factura completa. |
| Devengo | Validar anticipos, señales, cancelaciones, bonos, devoluciones, exenciones y fecha de operación distinta de expedición. Probar el cambio de año en la instalación con el régimen configurado. |
| Operación | Restaurar una copia en entorno aislado y verificar numeración, huellas y trazabilidad. Probar en dispositivos reales las impresiones y el acceso del cliente. |

## Procedimientos de operación

### Firma y diario local

Configurar `NILEO_VERIFACTU=off` y `NILEO_LOCAL_SIGNING=true` con los datos de identificación y los dos ficheros PEM de la superposición de firma. La clave RSA debe coincidir con el certificado y tener al menos 2048 bits. Una firma fallida revierte la emisión. Comprobar la cola de cobros pendientes después de corregir las credenciales. Nunca guardar las claves en el repositorio. La comprobación de vigencia y correspondencia no acredita por sí sola la cualificación ni la revocación del certificado.

La API conserva el XML firmado de cada alta junto con un evento firmado y encadenado. El diario EventosSIF incluye arranque, parada ordenada, cambios de ajustes, emisión, descarga del registro o UBL y exportación del diario. Cada 5 h 55 min de funcionamiento y al cerrar ordenadamente, se firma un resumen con los recuentos desde el anterior. El proceso comprueba el plazo en cada ciclo de facturación. Una caída abrupta impide el resumen de cierre. Los permisos de ajustes y de informes financieros permiten leer `GET /admin/fiscal/journal?after=0`. Usar el cursor `next` hasta que sea nulo. Guardar también `signedRecord` de la descarga de cada registro. Las pruebas de esquema no certifican el cumplimiento de todas las reglas fiscales.

### Subsanar o anular un registro remitido

`POST /admin/fiscal/invoices/:id/actions` exige permisos de ajustes e informes financieros. La petición requiere `number` idéntico al número de factura, `reason`, `requestId` UUID estable por operación y uno de estos valores de `operation`.

- `correct` exige `description`. Solo corrige la descripción de un registro rechazado o con errores. Los cambios de importes o destinatario requieren su propio tratamiento fiscal.
- `cancel` se utiliza para anular un registro aceptado o reintentar una anulación rechazada. No revierte el cobro ni sustituye una factura rectificativa.

La respuesta 202 indica encolado. Comprobar la respuesta definitiva en `deliveries` del registro. Un duplicado exige conciliación previa. No reintentar cambiando el UUID. La cadena incorpora las nuevas operaciones sin sobrescribir los documentos anteriores.

### Facturación electrónica y declaración

En Ajustes → Facturas, el registro permite descargar las facturas completas y sustitutivas como UBL 2.1 y los abonos R1 como CreditNote. La ruta es `GET /admin/fiscal/invoices/:id/ubl`. Las ventas se exportan como ya cobradas. Revisar la aplicabilidad fiscal de cada documento antes de intercambiarlo. La validación XSD no valida el perfil semántico nacional, la entrega, la recepción ni la comunicación de estados del [sistema B2B](https://www.boe.es/buscar/act.php?id=BOE-A-2026-7295).

El productor debe emitir su propia declaración conforme al [artículo 15 de la Orden HAC/1177/2024](https://www.boe.es/buscar/act.php?id=BOE-A-2024-22138#a15). Identificar sistema, código CT, versión, componentes, modalidades, capacidad para varios obligados, firma utilizada, identidad fiscal y dirección del productor, manifestación de cumplimiento, lugar y fecha. No firmar mientras haya requisitos pendientes. Conservar cada versión y entregar la que corresponda a cada instalación.

Para publicar el PDF usar `compose.declaration.yaml` con `NILEO_DECLARATION_PDF`, `NILEO_DECLARATION_SHA256` en hexadecimal minúsculo y `NILEO_FISCAL_VERSION`. El resumen debe proceder del documento aprobado por el productor. El servidor comprueba formato inicial, tamaño máximo de 10 MiB y coincidencia con el resumen configurado. No verifica el contenido jurídico ni la firma del productor.

### Ensayos sin credenciales de producción

- `scripts/validate-fiscal-xsd.sh` valida altas, subsanación y anulación frente a los esquemas de la AEAT.
- `scripts/validate-ubl.sh` valida ejemplos F1, F3 y R1 con OASIS UBL 2.1. Ambos scripts admiten `PYTHON` con lxml instalado.
- `scripts/validate-fiscal-signature.sh` usa OpenSSL y uv para crear un certificado efímero y comprobar la firma XAdES con SignXML, incluida la detección de alteraciones.

### Operación del diario EventosSIF

Tras recuperar una copia, registrar la restauración con POST `/admin/fiscal/journal/restored` y ejecutar POST `/admin/fiscal/journal/audit`. El segundo comprueba las huellas y enlaces de facturación y la continuidad de posiciones y enlaces del diario. No verifica todas las firmas históricas. Ambos requieren firma local, permisos de ajustes e informes financieros. Antes del primer arranque configurar la razón social en Ajustes o definir `NILEO_FISCAL_ISSUER_NAME`. No mezclar documentos internos de versiones experimentales con una cadena nueva.

Para reproducir la validación, definir `FISCAL_TEST_OUT` con un directorio absoluto vacío al ejecutar las pruebas fiscales en una base desechable. Mantener la variable al ejecutar `scripts/validate-journal.sh`. El script valida el esquema, las firmas y las huellas de los ejemplos con el certificado efímero.

### Contrato del conector B2B

Usar `compose.b2b.yaml` solo con un intermediario compatible y autorizado para el NIF del centro. Sin configuración los mensajes quedan en cola. El intermediario debe autenticar a cada contraparte, verificar la firma y el perfil semántico nacional, gestionar el intercambio con otras plataformas y entregar las copias y estados a la solución pública cuando corresponda. El contrato propio de Nileo no presupone compatibilidad directa con esas plataformas.

- POST `/admin/fiscal/b2b/send/:id` con `requestId` UUID estable encola el UBL. GET `/admin/fiscal/b2b/messages?after=0` devuelve hasta 20 mensajes. Continuar desde el último `seq`. El acuse acredita recepción del intermediario. La aceptación comercial se registra aparte.
- POST `/admin/fiscal/b2b/status` comunica estados de compras. POST `/admin/fiscal/b2b/incoming` importa manualmente un mensaje de origen verificado. Ambas rutas exigen permisos de ajustes e informes financieros.
- Cada mensaje contiene `id` UUID, `date` en formato AAAA-MM-DD y `body`. Una factura lleva `state=invoice` y `xml`. Un estado lleva `reference` devuelta al registrar la factura y `state` con valor `accepted`, `rejected`, `partial` o `paid`. Incluir `reason` para rechazos y `amount` en céntimos del pago individual para pagos. Se admite UBL en euros con NIF español en PartyLegalEntity.
- La API envía por HTTPS a `NILEO_B2B_URL` con Bearer `NILEO_B2B_TOKEN` e Idempotency-Key igual al UUID. El proveedor debe deduplicar y responder con el mismo `id` y un `receipt` de texto. GET a `NILEO_B2B_INBOX` devuelve hasta diez mensajes ordenados. Tras guardar cada uno, Nileo confirma con POST al mismo buzón y un objeto con `received` igual al UUID. Los mensajes sin acuse se reintentan. Revisar los errores de sincronización antes de reenviar.

### Conexión directa a la AEAT para B2B en preproducción

El paquete [WSDL de la SPFE](https://www.agenciatributaria.es/static_files/AEAT_Desarrolladores/EEDD/Facturacion-electronica/wsdl_xsd.zip) consultado el 21 de diciembre de 2026 contiene únicamente PRE. El [catálogo](https://www.agenciatributaria.es/static_files/AEAT_Desarrolladores/EEDD/Facturacion-electronica/CatalogoServicios.pdf) especifica SOAP 1.2 y ebMS. El validador de facturas es exclusivo de PRE. Antes de habilitar producción hay que revisar los contratos definitivos, separar el validador y probar el flujo con autorización del emisor.

1. Preparar una instalación de pruebas con base independiente. No reutilizar esa base para entregas comerciales. Activar facturación en entorno de prueba y aplicar la migración 0174. Usar datos ficticios admitidos por PRE.
2. Añadir `-f compose.spfe.yaml` después de `-f compose.prod.yaml` en la instalación aislada. Configurar `NILEO_SPFE_NIF` con el NIF del emisor y `NILEO_SPFE_CERT` y `NILEO_SPFE_KEY` con las rutas de los PEM accesibles para el proceso. El valor predeterminado usa prewww1. Para sello seleccionar `NILEO_SPFE_CERT_TYPE=seal` (prewww10). El conector se activa únicamente con `NILEO_SPFE=pre`. No combinar con el intermediario ni con VERI*FACTU en producción.
3. Desde una sesión con permisos de ajustes e informes financieros, crear el mensaje con POST `/admin/fiscal/b2b/send/:id`. Usar el UUID del mensaje devuelto para las siguientes operaciones. El envío a PRE requiere una acción explícita. Los campos de domicilio español deben seguir el formato «Calle Mayor 1, 28013 Madrid». Comprobar el tipo fiscal y las exenciones antes del ensayo.

Todas las rutas siguientes parten de `/admin/fiscal/b2b/spfe`.

| Método y ruta | Operación |
|---|---|
| POST `/:id/validate` | Validar una factura por SOAP y devolver todos los errores. |
| POST `/:id/submit` | Validar y emitir la factura si pasa, o comunicar un rechazo o pago completo registrado por el comprador. Rechazo con motivo 01 o 02. El pago requiere vencimiento en la factura recibida. |
| POST `/:id/supplier` | Solo para altas aceptadas. Indicar `code` y `effective` (fecha). Para `SETTLEMENT` añadir vencimiento `due`. Para `DEFAULT` la fecha efectiva es el vencimiento. Para `CANCELINVOICE` añadir motivo `reason`. |
| GET `/:id` | Consultar el intento y la respuesta XML. Un intento pendiente o incierto exige conciliación con la AEAT. El bloqueo impide un segundo envío del mismo mensaje incluso tras rechazo. |
| POST `/query` | Consultar por fecha de registro con `role` (AccountingCustomerParty o AccountingSupplierParty), `start` y `end` en UTC con segundos y `sequence` opcional para paginar. |
| POST `/download` | Importar una factura recibida por identificador con `seller` (NIF), `name` (razón social), `number`, `date` y `requestId` UUID. Se comprueba también el comprador. |

El acuse de PRE se almacena separado de los comerciales. La consulta y descarga son manuales por API. La anulación SPFE es independiente de la anulación de registros VERI*FACTU y del reembolso de un cobro.

Ejecutar `scripts/validate-spfe.sh` para comprobar los ejemplos públicos de alta, pago, consulta y errores de validación. Solo descarga ejemplos. No usa certificados ni transmite facturas.

### Importar opcionalmente un certificado .p12 o .pfx

En el servidor, con Bun, OpenSSL y las dependencias instaladas, ejecutar `scripts/import-fiscal-certificate.sh /ruta/certificado.p12` con el usuario y el almacenamiento de la API. El script pide la contraseña por terminal y usa el mismo almacén cifrado que la interfaz. Solo permite la primera importación. Para sustituir un certificado usar Ajustes → Facturas. La importación no activa envíos.

### Importación desde la interfaz web

Como propietario, abre Ajustes → Facturas → Certificado digital. Usa HTTPS. Selecciona un .p12 o .pfx de hasta 256 KiB con un certificado RSA de al menos 2048 bits y su clave. Introduce la contraseña y pulsa Importar certificado. Si ya hay uno, confirma la sustitución. Comprueba la fecha de caducidad y los últimos caracteres de la huella.

La API pasa el archivo y la contraseña a OpenSSL por tuberías independientes. Verifica la vigencia y la correspondencia de la clave. No comprueba revocación ni representación ante Hacienda. La contraseña no se conserva. El archivo original del dispositivo sigue siendo responsabilidad de su propietario.

#### Custodia y recuperación

El almacén administrado cifra el certificado y la clave privada en `active.enc`. Usa ML-KEM-1024, HKDF-SHA-512 y AES-256-GCM. Cada escritura genera una encapsulación y un nonce nuevos. El formato del contenedor es propio de Nileo. Las firmas fiscales y la autenticación TLS siguen usando la credencial RSA exigida por el servicio.

| Elemento | Docker | Instalación sin Docker |
|---|---|---|
| Archivo cifrado | Volumen `fiscal-certificates` | `NILEO_CERTIFICATE_DIR` o `~/.config/nileo/certificates` |
| Secreto de 32 bytes | Volumen `fiscal-key` | `NILEO_CERTIFICATE_KEY_DIR` o `~/.local/share/nileo/fiscal` |

La primera importación crea `master.key` con permisos 0600. Para administrarlo externamente, configurar desde el principio `NILEO_CERTIFICATE_KEY_FILE` con la ruta absoluta de un fichero de 32 bytes aleatorios binarios, solo legible por el usuario de la API. Mantener el secreto fuera del directorio del certificado. No cambiarlo al reiniciar. En instalaciones replicadas todas las API necesitan el mismo secreto y almacenamiento compartido con operaciones atómicas.

Guardar copias cifradas y separadas del archivo y del secreto, con controles de acceso independientes. El volcado PostgreSQL no incluye ninguno. Ensayar la restauración de ambos en un entorno aislado. Si se pierde el secreto, recuperar su copia o volver a importar desde el original en un almacén nuevo. No borrar el volumen de claves para solucionar errores.

Al iniciar la API, Nileo migra el antiguo `active.pem` después de comprobar el par, descifrar el nuevo archivo y comparar los bytes. Solo entonces elimina el antiguo. Una discrepancia detiene la migración. La eliminación no borra instantáneas ni copias históricas. Revisar también los PEM generados con el antiguo script y los ficheros de secretos externos, que quedan fuera de esta migración. Si pudo haber exposición, revocar y sustituir el certificado.

El cifrado protege una copia aislada del volumen de certificados. Un administrador del host o un proceso comprometido con acceso a ambas piezas puede usar la clave. Para exigir claves no exportables hace falta un proveedor de firma y TLS respaldado por hardware. Evitar volcados de memoria y registros de cuerpos HTTP en proxies y monitorización.

Para usar el certificado importado en Docker, añade `-f compose.fiscal-managed.yaml` tras `-f compose.prod.yaml` con los datos fiscales del centro y del productor. Los modos de firma y envío siguen desactivados por defecto. SPFE requiere una instalación aislada con `NILEO_SPFE=pre` y `NILEO_SPFE_NIF`. Las rutas PEM configuradas explícitamente en las otras superposiciones tienen prioridad. No reutilices el volumen de pruebas en producción.

En las aplicaciones móvil y de escritorio, abre Ajustes → Facturas con la cuenta propietaria. En escritorio, pulsa **Importar archivo .p12 o .pfx** para abrir el campo de contraseña. Introduce la contraseña y elige el archivo en el selector del dispositivo. La importación requiere conexión con el servidor del centro. Todas las interfaces usan el mismo certificado y solo reciben la huella y caducidad. La web vuelve a consultar esos datos cada 30 segundos mientras la pantalla está activa. En las aplicaciones vuelve a abrir Facturas para ver cambios de otro dispositivo. Si otra persona ha cambiado el certificado desde que se abrió la pantalla, vuelve a cargar los datos antes de sustituirlo.

### Continuar en otro dispositivo

En la web elige **Continuar en otro dispositivo**. En móvil o escritorio, **Crear QR en el navegador** abre la web del centro. Si se solicita, inicia sesión con la cuenta propietaria. Escanea el QR con la cámara del otro dispositivo, inicia sesión con la misma cuenta en ese navegador y pulsa **Continuar importación**. Selecciona allí el archivo y su contraseña. En iOS puedes elegirlo desde Archivos, incluido iCloud Drive. El navegador necesita almacenamiento de sesión.

El QR se genera en el navegador y contiene una referencia aleatoria de un solo uso, válida cinco minutos. No contiene archivos, contraseñas ni credenciales de sesión. El servidor comprueba la cuenta, el centro y la huella vigente antes de aceptar la continuación. El enlace por sí solo no autoriza la importación. Cerrar el QR lo oculta hasta que caduque. La importación se confirma en el dispositivo donde está el archivo.

En Android, **Probar firma local** permite elegir una identidad del sistema para firmar y verificar un reto aleatorio en el dispositivo. Esta prueba no firma facturas, no envía la clave al centro y no habilita los envíos automáticos.

### Abrir la aplicación de escritorio

En un navegador de escritorio, **Abrir Nileo Desktop** usa `nileo://certificate`. Requiere la versión instalada con el protocolo registrado. Windows lo registra para el usuario al abrir la aplicación si el esquema está libre. En Linux y macOS hay que instalar la versión actualizada. Comprueba el centro activo en la aplicación antes de continuar. Si tienes otro diálogo abierto, ciérralo y entra en **Ajustes → Facturas**. El enlace no transporta datos del centro ni del certificado.

La aplicación de escritorio solo ofrece el almacén del sistema que está ejecutando. Requiere HTTPS y una identidad candidata. Si el servidor ya tiene credenciales externas configuradas, las opciones de importación se ocultan. La comprobación inicial consulta los datos públicos. Solo al confirmar la copia se solicita la exportación de la clave privada. El proveedor puede denegarla incluso si el certificado aparece en el selector.

En Windows se consulta el almacén **Personal** del usuario actual (`CurrentUser\My`). Elige la identidad en el selector de Windows y comprueba la dirección del centro antes de confirmar. Las claves protegidas contra exportación no se pueden transferir.

En Linux se consultan las bases NSS de usuario en `~/.pki/nssdb` y `~/.local/share/pki/nssdb`. Se necesitan Zenity, OpenSSL, certutil y pk12util en `/usr/bin` (en Debian y Ubuntu, paquetes `zenity`, `openssl` y `libnss3-tools`). La exportación directa requiere una base sin contraseña y acceso a `/proc`. Si el certificado está en un perfil privado de Firefox o la base requiere contraseña, utiliza la importación por archivo sin desactivar las protecciones de tu almacén.

En macOS, la cuenta propietaria también puede elegir **Importar desde el Llavero de macOS** en Ajustes → Facturas. No hace falta introducir la contraseña de un archivo. Identifica el certificado por el titular y los últimos 12 dígitos de su huella SHA-256. Verifica la dirección HTTPS del centro antes de pulsar **Copiar al servidor**. macOS puede pedir autorización adicional. Si cancelas, Nileo no envía el certificado.

Esta opción necesita una clave privada RSA exportable de al menos 2048 bits. El certificado original sigue en el Llavero. Nileo genera un PKCS#12 en memoria con una contraseña aleatoria y transmite ambos al servidor del centro por HTTPS. El servidor guarda la clave cifrada y puede utilizarla con el Mac apagado. Si el Llavero protege la clave contra exportación, no es posible usarla con este flujo. Las rutas PEM externas configuradas en el servidor siguen teniendo prioridad.
