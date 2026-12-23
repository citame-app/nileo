# Protocolo de transferencia de Nileo v1

El punto de entrada del Worker es [index.ts](index.ts). Solo depende de las API web y del esquema SQLite generado. Los módulos de operador, PostgreSQL, archivo y ensayo necesitan Bun y quedan fuera del grafo del Worker.

El protocolo de archivo y el esquema de datos tienen versiones independientes. El archivo v1 contiene el número y la huella del esquema, actualmente v2. Los extremos del traslado deben compartir el esquema y el historial de migraciones.

## Integración

El servidor recibe un `POST /_nileo/transfer` con JSON, autentica al operador y resuelve el centro antes de abrir el objeto. Limita la solicitud a 16 MiB. No registres credenciales ni cuerpos de solicitud o respuesta. Devuelve el resultado con estado 200, `Content-Type: application/json` y `Cache-Control: no-store`. En errores, publica únicamente el código de `TransferError` y un estado de error. Devuelve un error genérico para las demás excepciones.

```ts
import { openTransferGuard, transfer } from "./transfer";

const locked = openTransferGuard(ctx.storage.sql);
const result = await transfer(ctx.storage, { salonId, generation }, requestBody);
const inMaintenance = locked();
```

La identidad procede de la configuración de confianza. Los campos opcionales `salonId` y `generation` de la solicitud solo sirven para contrastarla. Los valores que envía el operador deben coincidir con la configuración del extremo.

El almacenamiento expone `sql.exec(query, ...bindings)` y `transactionSync(fn)`. Las filas son objetos y las variables enlazadas admiten texto, números, `ArrayBuffer` y `null`. Instala el esquema antes del primer uso. Los disparadores pueden estar instalados.

El enrutador debe detener y drenar las peticiones normales, alarmas y tareas en curso antes de comenzar. Crea `locked` una vez al inicializar el objeto. Comprueba su valor en cada entrada para leer por clave primaria el estado actual. Mientras `locked()` sea verdadero, bloquea todas las demás entradas, incluidos los trabajos y las escrituras diferidas. La sesión sobrevive a reinicios y no caduca automáticamente. Mantén también un cierre externo durante el cambio de autoridad. El bloqueo interno termina al liberar el objeto.

## Operaciones

Cada solicitud lleva `op`. Las operaciones posteriores al inicio, salvo `status`, requieren el `id` de la instantánea.

| Operación      | Campos adicionales             | Resultado                                                                                                                        |
| -------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `status`       | Ninguno                        | Fase e identificadores de control. Nunca devuelve filas.                                                                         |
| `begin-export` | Ninguno                        | Bloquea el origen. Repetir devuelve el manifiesto activo.                                                                        |
| `read`         | `table`, `after`               | Página ordenada por `rowid`. Empieza con `null` por tabla y usa el último `after` recibido hasta alcanzar el recuento declarado. |
| `begin-import` | `manifest`                     | Bloquea el destino vacío o recupera el progreso del mismo manifiesto.                                                            |
| `write`        | `page`                         | Confirma las filas temporales, la huella y el índice siguiente en una transacción.                                               |
| `finish`       | `seal`                         | Publica el conjunto completo en una transacción y devuelve `ready`. Es repetible.                                                |
| `abort`        | Ninguno                        | En fase `import`, descarta los datos temporales y libera el bloqueo.                                                             |
| `release`      | `digest` si la fase es `ready` | Libera una exportación o una importación publicada.                                                                              |

El [cliente de transporte](stream.ts) calcula y verifica las huellas en los dos sentidos. Valida el índice y la huella del último punto de control al reanudar. [El procedimiento del operador](README.md) describe la recuperación de cada fase.

## Entregas pendientes

El origen comprueba las entregas antes de emitir el manifiesto. En SQLite también comprueba las exportaciones abiertas por una versión anterior. El rechazo conserva los bloqueos previos. Cada destino comprueba las colas públicas antes de confirmar la restauración.

El Worker devuelve HTTP 409 con `cloud_delivery_unresolved`, `account_delivery_unresolved` o `delivery_in_progress`. Los dos primeros protegen las marcas privadas que omite el archivo. El tercero identifica una reserva en curso o un recordatorio pendiente cuyo envío ya empezó. Los trabajos pendientes sin reserva ni marca siguen siendo transferibles. Consulta el [procedimiento de conciliación](README.md#conciliar-envíos-antes-de-repetir-el-traslado).

## Estructura del archivo

Los enteros binarios usan el orden de bytes de red. La cabecera consta de los siete bytes ASCII de `NILEO1\n` y 16 bytes aleatorios. Cada registro lleva un tamaño de 32 bits seguido de un IV aleatorio de 12 bytes, el texto cifrado y una etiqueta de 16 bytes. El tamaño excluye sus propios cuatro bytes. AES-256-GCM autentica como datos adicionales la cabecera y el índice del registro de 64 bits, empezando en cero.

El contenido descifrado de cada registro es un objeto JSON en UTF-8. El [formato](format.ts) define el orden canónico de los campos.

1. `manifest` identifica la versión, el resumen del esquema SQLite, la huella del historial de migraciones PostgreSQL, la instantánea, el motor, el centro, la generación, la fecha UTC, los recuentos por tabla, las secuencias y el último cursor confirmado.
2. Cada `page` incluye el índice global desde cero, la tabla, una matriz de filas y la huella acumulada. Las tablas y columnas siguen el orden léxico de los nombres SQL del catálogo generado. Las tablas vacías figuran en el manifiesto. Se omiten las tablas y columnas internas `_nileo_*`. Los contadores se transfieren por su valor semántico. Una página admite hasta 256 filas y 8 MiB de JSON de filas. Las tablas con adjuntos se leen de una en una.
3. `seal` cierra la secuencia con el total de páginas y la última huella. No se admiten registros posteriores.

La huella inicial es SHA-256 del JSON del manifiesto canónico. Cada página calcula SHA-256 del JSON de `[huellaAnterior, indice, tabla, filas]`. Los resúmenes se representan en hexadecimal minúsculo. La autenticación del archivo corresponde a AES-GCM. La API confía en el operador autenticado para enviar el manifiesto y las páginas.

## Tipos y consistencia

El archivo v1 admite instantes UTC con sufijo `Z` y hasta seis decimales. Ambos motores exportan `.123000Z` como `.123Z` y conservan `.123001Z` sin redondear. Tras verificar la huella de cada página, SQLite completa los instantes con ceros hasta seis decimales en las tablas temporales. Al publicar también completa las páginas guardadas por una versión anterior. Las fechas usan `YYYY-MM-DD` y las horas `HH:mm:ss`, incluido el cierre a las `24:00:00`. Se rechazan las fracciones de segundo en una hora local.

Los UUID se exportan en minúsculas, también dentro de matrices de UUID. La conversión respeta el orden, los valores nulos y el contenido de las columnas de texto y JSON. Los decimales se conservan como texto, los booleanos como 0 o 1 y las matrices y JSON como texto JSON. Los binarios usan Base64 en tránsito y `ArrayBuffer` en el objeto. Se distingue `null` SQL del texto JSON `"null"`. Un entero que no pueda representarse exactamente en JavaScript detiene el traslado.

Bun puede haber guardado un documento JSONB directamente o como cadena con el documento codificado. El traslado conserva la representación del origen. Al leer una columna tipada, el adaptador SQLite entrega a Drizzle el mismo valor que Bun. Las comprobaciones de remitente admiten esas dos representaciones y rechazan capas adicionales. Las consultas SQL que examinan un campo interno de JSONB deben contemplar ambas formas cuando el esquema las admite.

La verificación rechaza el texto con UTF-8 inválido, `U+0000` o sustitutos Unicode aislados, incluso en claves y valores JSON anidados. En JSON, `"\\u0000"` representa seis caracteres válidos. Los adjuntos pueden contener cualquier byte.

Los números JSON deben caber en `numeric` de PostgreSQL. Las matrices de enteros requieren escala cero tras aplicar el exponente. Un valor de `real` que desborde o se convierta en cero por falta de precisión detiene la transferencia. Consulta [cómo corregir datos incompatibles](README.md#corregir-datos-incompatibles).

PostgreSQL adquiere los bloqueos `SHARE` para exportar y `ACCESS EXCLUSIVE` para importar antes de establecer la instantánea repetible. Se aplica el `lock_timeout` de la conexión a cada espera. Una operación breve de mantenimiento puede terminar antes de la lectura. Si se agota el plazo, PostgreSQL cancela la transacción. Al restaurar, suspende los disparadores de usuario, difiere las claves foráneas dentro de la transacción y vuelve a comprobarlas antes de restaurar su configuración. Reinicia las secuencias con `ALTER SEQUENCE ... RESTART`. SQLite prepara las filas en tablas privadas. En la publicación, conserva y reinstala los disparadores locales, difiere las relaciones, comprueba `foreign_key_check` y valida recuentos, cursor y contadores antes de confirmar.

El cursor es el máximo de `sync_change.seq`. El último número asignado puede ser mayor por transacciones canceladas o adelantos manuales. La importación conserva ambos valores. El destino necesita una generación nueva, distinta de la original y de `initial`. La aplicación debe servir esa misma generación al reabrir.
