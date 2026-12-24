# Trasladar un centro entre PostgreSQL y un Durable Object

Usa la misma versión de Nileo en los dos extremos. La herramienta mueve un centro completo, incluidos sus recibos, trabajos pendientes, adjuntos guardados en la base de datos y registros fiscales. Mantén un solo origen de escritura. Después del primer cambio en el destino, la vuelta exige una exportación nueva.

## Ensayar sin datos reales

Desde la raíz del repositorio, con las dependencias instaladas, ejecuta las pruebas y el ensayo.

```sh
bun test --no-env-file apps/worker/src/transfer/transfer.test.ts
bun --no-env-file apps/worker/src/transfer/rehearse.ts
```

El ensayo necesita Docker local en `/var/run/docker.sock` y la imagen `postgres:18-alpine` en la caché. Inicia un contenedor temporal en un puerto aleatorio de `127.0.0.1`, usa bases sintéticas y lo elimina al terminar. No usa `DATABASE_URL`. Comprueba la lectura bajo bloqueo, el rechazo de un cursor incorrecto, la restauración de las restricciones y la igualdad de las filas. Crea una reserva y un cobro en SQLite antes de volver a PostgreSQL. Espera `"result":"PASS"`.

## Preparar el cambio

1. Confirma la copia restaurable del origen y prepara un destino aislado. Aplica las migraciones de la misma versión. En PostgreSQL usa una base nueva y el propietario de sus tablas y secuencias. El destino admite las dos formas de pago originales de la migración 0160 si siguen intactas.
2. Ensaya con el tamaño real previsto. Reserva espacio para las tablas temporales y definitivas, sus índices y el diario. La publicación SQLite usa una sola transacción. Si el centro supera los [límites de almacenamiento, CPU o tamaño de fila de Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/), detén el traslado.
3. Reúne por separado las claves de cifrado y firma, los certificados, las credenciales de proveedores, la configuración de autenticación y los archivos externos a la base. Conserva el origen público y las claves de sesión si procede. Si cambian las claves o las cookies, planifica que los usuarios vuelvan a iniciar sesión.
4. Sincroniza los escritorios disponibles y anota los cambios pendientes. Cierra las escrituras del origen. Detén tareas, alarmas y envíos en ambos extremos. Drena las peticiones en curso y garantiza que los webhooks entrantes se puedan repetir.
5. Registra el último cursor, las últimas facturas y sus huellas, la numeración de documentos, las citas, el inventario, los cobros y los trabajos pendientes. Si el resultado de un envío es incierto, [concilia los envíos](#conciliar-envíos-antes-de-repetir-el-traslado) con el responsable del centro.

## Configurar la sesión del operador

Usa una máquina de confianza, un directorio privado y un gestor de secretos. Desactiva el registro de órdenes con sus argumentos y el volcado de variables. Ejecuta las órdenes desde la raíz. El operador omite los archivos `.env` al arrancar con `--no-env-file`.

```sh
umask 077
operator=apps/worker/src/transfer/operator.ts
```

Carga únicamente las variables que necesite cada operación.

| Variable                      | Valor                                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NILEO_TRANSFER_KEY`          | Clave de archivo de 32 bytes aleatorios en Base64 estándar. Genera una por traslado y guárdala por separado. Sin ella no se puede recuperar el archivo. |
| `NILEO_TRANSFER_SALON_ID`     | Identificador interno del centro. Al exportar PostgreSQL, confirma manualmente la correspondencia entre la base y el centro.                            |
| `NILEO_TRANSFER_GENERATION`   | Generación activa de la réplica en el extremo de la operación. Para importar, asigna una generación nueva y única al destino.                           |
| `NILEO_TRANSFER_POSTGRES_URL` | URL PostgreSQL con usuario, servidor y base explícitos. Fuera de la máquina local exige `sslmode=verify-full`.                                          |
| `NILEO_TRANSFER_URL`          | URL HTTPS exacta de `/_nileo/transfer` en el centro autorizado. HTTP solo se admite en la máquina local.                                                |
| `NILEO_TRANSFER_TOKEN`        | Credencial Bearer exclusiva del operador. Usa una distinta de la clave del archivo.                                                                     |
| `NILEO_TRANSFER_SQLITE`       | Ruta local para el ensayo opcional con SQLite.                                                                                                          |

El archivo contiene datos privados, sesiones, hashes de contraseñas y secretos almacenados en filas. La herramienta cifra el archivo con AES-256-GCM. Mantén también las copias temporales y las bases SQLite locales en un volumen protegido. El servidor recibe filas en claro dentro del canal TLS. Desactiva los registros de cuerpos, cabeceras de autorización y parámetros SQL.

## Pasar de PostgreSQL a Workers

1. Selecciona la URL, el centro y la generación del PostgreSQL de origen. Exporta a una ruta nueva.

   ```sh
   bun --no-env-file "$operator" export-postgres ida.nileo
   bun --no-env-file "$operator" verify-worker ida.nileo
   ```

   Compara el centro, el cursor, los recuentos y las secuencias. Conserva el `id` y el `digest`. El origen debe seguir en mantenimiento cuando la exportación suelte los bloqueos.

   `verify-worker` comprueba el archivo y la compatibilidad del remitente de correo sin contactar al destino. Ante `unsupported_email_provider` o `invalid_email_settings`, revisa el origen. Con la autorización del propietario, configura Resend, hereda el remitente del despliegue o desactiva el correo de citas. Comprueba el remitente del servidor para el correo de cuenta. Vuelve a exportar y verificar. `import-worker` e `import-sqlite` también hacen esta comprobación antes de cargar las filas. `verify` e `import-postgres` conservan la compatibilidad con SMTP y Gmail.

2. Configura la generación nueva en el Worker y en `NILEO_TRANSFER_GENERATION`. Carga la URL y el token del operador para ese centro. Conserva la clave del archivo.

   ```sh
   bun --no-env-file "$operator" import-worker ida.nileo
   bun --no-env-file "$operator" status-worker
   ```

   Espera `ready`. Compara el identificador, la huella y el cursor con la salida anterior. En este estado los datos ya están publicados y la aplicación sigue bloqueada.

3. Mantén el acceso público y los envíos cerrados durante la conciliación. Con las variables `id` y `digest` de la exportación, libera el bloqueo interno.

   ```sh
   bun --no-env-file "$operator" release-worker "$id" "$digest"
   ```

4. Confirma la conciliación y que el origen sigue cerrado. Configura `mode=active` en el destino conservando la generación de importación. Los trabajos pueden volver a ejecutarse. Mantén restringido el acceso externo hasta que se propague la configuración. Envía `GET /api/ready` para iniciar el objeto y programar las alarmas. Exige HTTP 200 con `status` igual a `ready`, comprueba el acceso del propietario y verifica que el operador ya recibe 404. Abre el centro únicamente si se cumplen las comprobaciones. Los escritorios reconstruyen su réplica y pasan los cambios pendientes a revisión según el [ADR 0021](../../../../docs/adr/0021-desktop-replica-recovery.md).

## Volver a PostgreSQL

Si el destino sigue cerrado y no ha generado cambios ni efectos externos, puedes reabrir el origen intacto. Si Workers ya recibió cambios o ejecutó envíos, sigue estos pasos.

1. Vuelve a cerrar escrituras, alarmas y envíos. Drena operaciones. Con la identidad y generación activas del Worker, exporta el estado actualizado y conserva el bloqueo de origen.

   ```sh
   bun --no-env-file "$operator" export-worker vuelta.nileo
   bun --no-env-file "$operator" verify vuelta.nileo
   ```

2. Selecciona una base PostgreSQL nueva y migrada. Configura una generación inédita en `NILEO_TRANSFER_GENERATION` y en `SYNC_REPLICA_GENERATION` de todas las réplicas de la API de destino.

   ```sh
   bun --no-env-file "$operator" import-postgres vuelta.nileo
   ```

3. Compara los resultados y concilia los cobros, documentos fiscales, cambios y trabajos pendientes. Abre solo PostgreSQL. Mantén el Worker de origen cerrado para evitar escrituras simultáneas. Configura la retención del archivo, de la clave y del origen retirado.

## Recuperar una operación interrumpida

Ejecuta `status-worker` con las variables del Worker afectado. Usa el identificador que corresponda a esa operación.

| Estado   | Acción                                                                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `export` | Repite `export-worker` con otra ruta. El mismo bloqueo conserva la instantánea. Si cancelas el cambio antes de escribir en otro destino, usa `release-worker "$id"` para reabrir el origen. |
| `import` | Repite `import-worker` con el mismo archivo. El operador comprueba la última página confirmada. Para descartar únicamente las tablas temporales usa `abort-worker "$id"`.                   |
| `ready`  | Repite `import-worker` para comprobar una respuesta perdida. Libera con el identificador y la huella verificados. No se puede abortar una importación publicada.                            |
| `idle`   | No hay un bloqueo activo. Comprueba qué extremo acepta escrituras antes de cambiar el enrutamiento.                                                                                         |

Si el operador devuelve `database_busy`, conserva el mantenimiento. PostgreSQL espera hasta cinco segundos por cada bloqueo antes de interrumpir la transacción. Revisa las escrituras y las tareas de mantenimiento en curso. Cuando hayan terminado, repite la exportación en una ruta nueva o confirma que el destino sigue vacío antes de repetir la importación.

Si falla una importación PostgreSQL, la transacción revierte también las secuencias, las restricciones y los disparadores. Si se perdió la conexión durante la confirmación, comprueba los datos antes de repetir. La herramienta rechaza un destino ocupado. Si no puedes demostrar la conciliación, conserva el mantenimiento y restaura en otra base vacía.

## Corregir datos incompatibles

Si aparece `invalid_text`, el texto contiene UTF-8 inválido, un carácter nulo o un sustituto Unicode aislado. Revisa también las claves y los valores del JSON y los elementos de las matrices. El texto literal `\u0000` y los bytes cero de los adjuntos son válidos.

1. Mantén cerrado el destino y conserva una copia protegida del origen antes de corregir nada. Si falla `verify`, no edites el archivo ni lo importes.
2. Si el origen es un Worker, consulta `status-worker`. Si sigue en `export` y el destino no ha recibido escrituras, limita el acceso al personal que hará la corrección y cancela el traslado con `release-worker "$id"`.
3. En una copia aislada, identifica la tabla, la fila y el campo afectados. Para localizar nombres con un carácter nulo en SQLite, usa `SELECT id FROM client_profile WHERE instr(name, char(0)) > 0`. Examina el JSON decodificado en privado. No vuelques contenido ni credenciales en registros.
4. Contrasta cada valor con el registro original. Ante `invalid_decimal`, `invalid_float` o `unsafe_integer`, comprueba la cifra exacta. Confirma la corrección con el responsable del centro y corrige el campo en la aplicación. No redondees cifras, sustituyas caracteres en bloque ni omitas filas.
5. Si el dato es inmutable o no puedes reconstruirlo, conserva el origen y aplaza el traslado. En otro caso, vuelve a cerrar las escrituras, drena las tareas y genera un archivo nuevo. Ejecuta `verify` y concilia los recuentos antes de importar.

## Conciliar envíos antes de repetir el traslado

Mantén cerrado el destino. Conserva el origen, su generación y sus marcas de envío. No borres las tablas `_nileo_*` ni restablezcas los intentos.

En Workers, ejecuta `status-worker`. Si el rechazo ocurre al iniciar una exportación, el origen sigue en `idle`. Si retomas una exportación anterior, el bloqueo `export` sigue vigente. Usa `release-worker "$id"` solo si cancelas ese cambio y el destino sigue sin escrituras. Si falla la publicación en fase `import`, descarta las tablas temporales con `abort-worker "$id"`. En PostgreSQL la transacción se revierte.

Restringe el acceso al origen al personal autorizado. Comprueba el resultado con el proveedor antes de reanudar los procesos. Usa los identificadores de entrega en un canal privado. No registres credenciales, direcciones ni contenido de mensajes.

### `cloud_delivery_unresolved`

El Worker carece de confirmación para la versión actual de una visita. Contrasta el identificador de visita y la versión con el receptor. Si admite repeticiones de ese par sin duplicar efectos, deja que el Worker original use solo los intentos restantes.

Tras cinco intentos, esa versión queda detenida. Si el centro mantiene el vínculo, aplaza el traslado hasta que se confirme la entrega o un cambio real sustituya esa versión. No modifiques una cita para forzar el traslado.

Si el centro decide retirar el vínculo, concilia primero las reservas con Cloud. El propietario puede revocar la clave correspondiente en **Integraciones**. La revocación es permanente y afecta a todo el vínculo.

### `account_delivery_unresolved`

El proveedor pudo aceptar un correo antes de que el Worker guardara la respuesta. Comprueba el envío con el identificador `account-email-<id>`. Conserva la marca de despacho. Deja que el Worker original, con su configuración de correo, termine la reserva o recupere el trabajo al vencer el plazo. La marca impide volver a enviarlo. Espera un estado terminal antes de continuar. El estado local `failed` también puede significar que falta la confirmación.

### `delivery_in_progress`

Espera a que termine el proceso de origen que reservó el trabajo. Comprueba las alarmas, el correo, los recordatorios, las campañas, las notificaciones push y los envíos de existencias. Un plazo vencido no acredita el resultado. Si se perdió la respuesta, confirma con el proveedor si aceptó el envío antes de permitir otro intento. Si no puedes determinarlo, conserva el origen y aplaza el cambio.

### Repetir la exportación

Vuelve a detener y drenar los procesos del origen. Repite la exportación en una ruta nueva. Antes de importar ejecuta `verify-worker` si el destino es un Durable Object o SQLite local y `verify` si es PostgreSQL. Un archivo anterior a estas comprobaciones no contiene las marcas privadas de Cloud y correo. Si no puedes acreditar su estado al tomar la copia, vuelve a exportar desde el origen conservado.

## Ensayar con un archivo SQLite local

Para importar usa una ruta nueva en `NILEO_TRANSFER_SQLITE` y una generación de destino distinta. La base local contiene datos descifrados y el esquema de transferencia. Para exportar usa la misma generación del archivo SQLite y una ruta de salida nueva.

```sh
bun --no-env-file "$operator" import-sqlite ida.nileo
bun --no-env-file "$operator" export-sqlite copia.nileo
```

Consulta el [protocolo interno](PROTOCOL.md) para integrar el transporte con un Durable Object.
