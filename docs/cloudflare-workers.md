# Nileo en Cloudflare Workers

Cada salón tiene un dominio y un Durable Object de la clase `Salon`. El objeto guarda en su SQLite la agenda, las sesiones, los adjuntos, el estado temporal, los cambios de sincronización, la caja y los trabajos pendientes. El Worker sirve la web y la API desde el mismo origen. Los ficheros estáticos se distribuyen con Workers Assets y las fotos se procesan con Images. Este despliegue funciona sin PostgreSQL, Valkey, D1, R2 ni un proceso de tareas separado.

[Docker con Bun, PostgreSQL y Valkey](self-hosting.md) sigue siendo el despliegue de referencia. Sus comandos, puertos y copias siguen disponibles. La integración con [Nileo Cloud](cloud.md) es opcional en ambos entornos.

**Antes de abrir un salón existente**, empieza en `maintenance` y sigue el [procedimiento de traslado y retorno](../apps/worker/src/transfer/README.md). Abrir un objeto vacío en `active` puede crear al propietario y ocupar el destino. Un traslado requiere un destino vacío. Mantén una única instalación con capacidad de escribir y enviar trabajos.

## Probar en local

Desde la raíz, con Bun 1.5.0 y Node 26, ejecuta las órdenes siguientes. Wrangler viene fijado en el proyecto. El desarrollo local funciona sin cuenta de Cloudflare.

```sh
bun install --frozen-lockfile
bun run cloudflare:check
bun run --cwd apps/worker local:init
bun run --cwd apps/worker local:serve
```

Abre `http://127.0.0.1:8787`. El origen tiene que coincidir exactamente. `local:init` crea `apps/worker/.dev.vars` con permisos privados y se niega a sobrescribirlo. Abre ese archivo localmente para consultar la contraseña aleatoria de `owner@example.test`. Esta configuración de pruebas desactiva la verificación por correo. El estado persiste en el directorio de Wrangler. Conserva las credenciales mientras uses esa base.

`cloudflare:check` compila la web con WebSocket, empaqueta la API, ejecuta las pruebas de integración en workerd y pide a Wrangler una simulación sin publicar. Repite la compilación después de cambiar la aplicación. `bun run worker` en la raíz sigue ejecutando el proceso de tareas de la instalación Bun.

## Configurar una instalación

### Identidad y aislamiento

El [manifiesto de ejemplo](../apps/worker/examples/centres.json) tiene una lista `NILEO_CENTRES` y un objeto `CENTRE_MADRID`. Haz la copia fuera del repositorio en una máquina de confianza. En los ejemplos se mantiene el mismo directorio privado durante toda la preparación.

```sh
umask 077
private="$(mktemp -d)"
install -m 600 apps/worker/examples/centres.json "$private/centres.json"
```

Completa la copia con tu gestor de secretos. Las cadenas vacías del ejemplo deben sustituirse antes de empaquetar. Para varios salones, añade una entrada por salón y su correspondiente objeto `CENTRE_<ID_EN_MAYÚSCULAS>`. Todos los valores dentro de ese objeto son cadenas, incluidos números y booleanos.

| Campo del manifiesto | Regla |
| --- | --- |
| `id` | Identificador estable de 1 a 48 caracteres. Empieza por una letra minúscula y admite letras minúsculas ASCII, dígitos y guion bajo. Cambiarlo selecciona otra base. |
| `origin` | Origen HTTPS exacto, sin barra final, rutas ni alias. HTTP se admite en la interfaz local de pruebas. |
| `mode` | `active` sirve la aplicación y ejecuta tareas. `maintenance` devuelve 503 en la aplicación, incluidos los recursos web, y admite al operador de traslado. |
| `generation` | `initial` para un salón nuevo. En cada restauración usa un valor nuevo de 1 a 100 letras ASCII, números, guiones o guiones bajos. Mantén el mismo valor en sucesivos despliegues del código. |

El [enrutador](../apps/worker/src/edge.ts) rechaza un origen desconocido antes de abrir un objeto. Conserva el nombre del Worker, la cuenta, el espacio de nombres y el identificador de salón a lo largo de las actualizaciones. Los centros de un mismo Worker comparten código y administración de secretos. Si necesitan administradores de infraestructura independientes, sepáralos en despliegues independientes.

### Credenciales del salón

- Para servir solo el panel del equipo, define `NILEO_ADMIN_ONLY=true` en la configuración del salón. La API sigue disponible. Usa `NILEO_DISABLE_PUBLIC_SIGNUP=true` para cerrar también el registro público.
- Para un alta, establece `OWNER_EMAIL`, `OWNER_PASSWORD` de 8 a 128 caracteres y, opcionalmente, `OWNER_NAME`, `SALON_NAME` y `SALON_TIMEZONE`. La zona inicial predeterminada es `Europe/Madrid`. El arranque crea el primer propietario únicamente si la tabla de usuarios está vacía. Tras confirmar el acceso, retira las variables de alta de la configuración y vuelve a empaquetarla. Cambiar la contraseña de alta en el archivo no cambia una cuenta existente.
- Usa un `BETTER_AUTH_SECRET` aleatorio de al menos 32 caracteres. Conserva los secretos de autenticación y cifrado durante un traslado. El origen del manifiesto determina las URL públicas, OAuth, MCP y los orígenes de confianza. Configura los dominios permitidos del widget con `BOOKING_WIDGET_ORIGINS`.
- La verificación de correo está activa por defecto. Configura `NOTIFY_EMAIL_PROVIDER=resend`, `RESEND_API_KEY` y `NOTIFY_EMAIL_FROM` con un remitente verificado. Docker admite este adaptador y SMTP. En Workers, los ajustes de correo permiten heredar el remitente, elegir Resend o desactivar el correo de citas. Los clientes actualizados solicitan `?capabilities=1` al leer y guardar para ocultar SMTP y Gmail. Los clientes anteriores conservan el formato de respuesta y pueden mostrar ambas opciones. El Worker rechaza esos dos ajustes sin guardarlos. El transporte de correo existente requiere opciones de [STARTTLS](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/) que faltan en Workers. Antes del traslado revisa los remitentes SMTP o Gmail con el propietario y ejecuta `verify-worker`. `AUTH_REQUIRE_EMAIL_VERIFICATION=false` requiere una decisión explícita del operador.
- `TRANSFER_TOKEN` es obligatorio en mantenimiento. Usa una clave aleatoria de al menos 32 caracteres sin espacios. Para activar las métricas privadas, configura `METRICS_TOKEN` con al menos 16 caracteres sin espacios. Usa valores aleatorios distintos por función y por salón.
- Revisa las [variables admitidas](../apps/worker/src/centres.ts) y la [referencia de configuración](env-reference.md). Omite puertos, rutas a ficheros, variables `*_FILE`, PostgreSQL, Valkey y SMTP. Proporciona `FCM_SERVICE_ACCOUNT` como texto JSON y `APNS_KEY` como texto PEM. Los webhooks de pago a redes privadas están desactivados.

### Preparar y comprobar los archivos

Copia [wrangler.jsonc](../apps/worker/wrangler.jsonc) en su misma carpeta para que las rutas de compilación sigan apuntando al paquete correcto. El validador lee JSON estricto. Asigna un `name` único para el entorno y configura sus dominios autorizados. El archivo de referencia trae `workers_dev` y `preview_urls` desactivados y carece de rutas públicas. El manifiesto de salones por sí solo no configura DNS. Antes de asociar un [dominio personalizado](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/), comprueba que se puede usar y que el cambio de tráfico está autorizado.

```sh
config="$PWD/apps/worker/wrangler.local.jsonc"
cp -n apps/worker/wrangler.jsonc "$config"
```

Conserva `main`, `no_bundle`, los indicadores de compatibilidad, `ASSETS` con `run_worker_first`, `IMAGES`, `SALONS` y el historial de `migrations`. Cada compilación limpia `apps/worker/dist/web/client` y `apps/worker/dist/web/server`. Conserva los originales de las declaraciones fiscales fuera de esos directorios. Comprueba los enlaces mTLS y copia las declaraciones vigentes después de compilar si procede. Solo entonces genera el archivo de [secretos de Wrangler](https://developers.cloudflare.com/workers/configuration/secrets/).

```sh
secrets="$private/worker-secrets.json"
bun run --cwd apps/worker config:pack "$private/centres.json" "$secrets" "$config"
bun run --cwd apps/worker config:check "$secrets" "$config"
(cd apps/worker && bunx wrangler deploy --dry-run --config "$config" --secrets-file "$secrets")
```

`config:pack` valida la entrada, convierte el manifiesto y cada salón en cadenas JSON y crea un archivo privado nuevo. Para una revisión posterior usa otra ruta de salida. `config:check` también admite un archivo ya serializado. Ambos rechazan permisos de grupo o públicos en la entrada. La validación comprueba la estructura y los enlaces declarados. Confirma aparte la titularidad de los dominios, que las credenciales funcionan y que el objeto contiene el propietario esperado. En mantenimiento se puede recuperar un centro con solo el token. Valida también su configuración activa antes de cambiar el tráfico.

**Publicación manual**. Ejecuta la orden siguiente únicamente para un entorno autorizado, con la cuenta de Wrangler y el destino verificados. El flujo de integración continua termina antes de publicar.

```sh
(cd apps/worker && bunx wrangler deploy --config "$config" --secrets-file "$secrets")
```

Wrangler conserva secretos anteriores omitidos del archivo. Para retirar una clave interna de `CENTRE_MADRID`, sustituye ese secreto por el objeto completo actualizado. Gestiona la retirada de un enlace independiente, por ejemplo una clave de firma, de forma explícita. Guarda el material de recuperación en el gestor de secretos y retira las copias temporales cuando termine el cambio. Mantén los secretos fuera de `dist`, del historial de Git y de los registros.

## Abrir, trasladar y recuperar un salón

1. **Ensayo**. Prueba antes una copia autorizada del tamaño esperado, con envíos de prueba. Mide el espacio máximo y el tiempo para restaurarla y volver al origen. Comprueba los dispositivos con cambios sin sincronizar. Guarda aparte los secretos, la configuración, los certificados y los archivos externos.
2. **Cierre**. Restringe el tráfico por fuera de la aplicación. Detén los procesos del origen, cierra las sesiones de sincronización, drena las escrituras y conserva los webhooks para reproducirlos. En Workers, si tienes métricas, espera a que `sob_job_handlers{phase="running"}` y `sob_reminders_due` se mantengan en cero. Comprueba también `sob_next_alarm_timestamp_seconds`. Puede haber una alarma inminente entre dos lotes. La comprobación definitiva de entregas se realiza al exportar. Despliega `mode=maintenance` en el salón afectado. Espera a que se propague. Comprueba 503 en `/` y `/api/ready`, y autentica al operador. Un 503 aislado también puede indicar un error de arranque. Una alarma puede iniciarse mientras se propaga el cambio. Si el operador devuelve `delivery_in_progress`, sigue [la comprobación de entregas](../apps/worker/src/transfer/README.md#delivery_in_progress) antes de repetir la exportación.
3. **Transferencia**. Sigue las [órdenes del operador](../apps/worker/src/transfer/README.md) con la misma versión en ambos extremos. Usa `POST /_nileo/transfer` y un token exclusivo del salón en mantenimiento. Conserva la clave de archivo separada de la copia cifrada. La importación requiere una generación nueva. Compara la huella, las filas, los contadores, el último cambio, las citas, el inventario, el dinero y el diario fiscal. Verifica los envíos pendientes. Resuelve cualquier resultado ambiguo con el proveedor.
4. **Activación**. Libera el bloqueo interno con la huella comprobada. Mantén el cierre externo mientras configuras la autoridad única. Al habilitar `active` pueden ejecutarse trabajos. Para cada salón activo solicita `GET /api/ready` y exige HTTP 200 con el campo `status` igual a `ready`. Esto arranca el objeto y programa los trabajos incluso si ningún cliente ha abierto la web. Asegúrate de que `/_nileo/transfer` ya devuelve 404. Prueba el acceso del propietario y la consulta de disponibilidad. Verifica un segundo centro con sus propias credenciales si comparten el Worker. Solo entonces abre el tráfico.
5. **Escritorios**. Verifica la nueva generación y el cursor del primer `pull`. Sigue [la recuperación de réplicas](adr/0021-desktop-replica-recovery.md) para los cambios pendientes. Revisa cada operación dudosa antes de repetirla.
6. **Vuelta atrás**. Si el destino sigue intacto y no produjo efectos externos, se puede reabrir el origen tras cerrar el destino. Después de cualquier actividad, vuelve a cerrar y drenar, exporta el estado actualizado en sentido contrario, importa en un destino vacío con otra generación y repite la conciliación. Conserva el mantenimiento si hay discrepancias. Cambiar solo el DNS o la versión del código puede perder movimientos o duplicar envíos.

El archivo de traslado incluye las tablas de negocio y sus secuencias. Los contadores temporales, conexiones, autorizaciones efímeras y reservas internas del planificador se reconstruyen o caducan. Algunas sesiones pueden requerir una nueva autenticación. La exportación bloquea las escrituras mientras se toma la copia. Planifica ventanas para obtener copias cifradas fuera de Cloudflare y ensaya su restauración. El [PITR de SQLite](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#point-in-time-recovery) restaura el estado del objeto. Antes de reabrir tras un retroceso, cambia la generación y concilia los cobros, numeraciones, comunicaciones y demás efectos ya producidos fuera del objeto.

## Operación y límites

| Área | Comprobación antes de dar servicio |
| --- | --- |
| Salud | `GET /api/ready` comprueba el arranque y el acceso al estado. Un 503 en modo activo requiere revisar configuración, generación, bloqueo y esquema. Una respuesta 404 en el dominio raíz puede indicar un origen sin registrar. |
| Observabilidad | Con `METRICS_TOKEN`, consulta `GET /_nileo/metrics` con `Authorization: Bearer …` por HTTPS y sin parámetros. El token es propio del salón. `/api/metrics` queda cerrado. Vigila `sob_sqlite_database_bytes`, `sob_alarm_lag_seconds`, `sob_job_handlers{phase="dead"}` y `sob_sync_websockets`. El contador de manejadores indica la última fase de cada uno. `sob_reminders_due` cuenta los recordatorios pendientes o en curso cuya hora ya llegó. `sob_next_alarm_timestamp_seconds` indica la siguiente alarma en segundos Unix, o cero si no hay ninguna programada. Consulta las entregas pendientes en las estadísticas de notificaciones. Cada salón tiene sus propios contadores en memoria, que se reinician al hibernar. |
| Tareas | Las [alarmas](https://developers.cloudflare.com/durable-objects/api/alarms/) procesan hasta seis manejadores por ejecución. El [planificador](../apps/worker/src/jobs/scheduler.ts) persiste las reservas y los reintentos. Investiga el retraso y los fallos repetidos antes de reintentar un envío. Un aviso duplicado o una respuesta perdida no prueban que el proveedor haya actuado dos veces. |
| Tiempo real | La web usa un WebSocket de solo lectura en `/api/sync/stream` con una sesión válida. Los escritorios vinculados reciben SSE. El [Worker](../apps/worker/src/desktop-stream.ts) envía los latidos y se conecta al salón por un WebSocket [hibernable](https://developers.cloudflare.com/durable-objects/best-practices/websockets/). Si el escritorio tarda en leer, el Worker conserva el último cursor pendiente. El cliente recupera todos los cambios con `pull`. Las sesiones SSE antiguas y el modo de respaldo del navegador pueden mantener el objeto activo. En el navegador, el salón comprueba la sesión antes de enviar cada aviso y en cada latido de respaldo. |
| Facturación | Para la [firma local](fiscal-invoices.md) usa un secreto separado `FISCAL_SIGNING_MADRID` con el certificado y su clave RSA en PEM. La remisión VeriFactu requiere un enlace [mTLS](https://developers.cloudflare.com/workers/runtime-apis/bindings/mtls/) `AEAT_MADRID`. Son modos excluyentes. Configura SPFE solo en preproducción aislada con `SPFE_MADRID`. La gestión de ficheros PKCS#12 del servidor sigue correspondiendo a Docker. |
| Declaración | Para `NILEO_DECLARATION_PDF=/_nileo/fiscal/madrid.pdf` coloca el PDF en `apps/worker/dist/web/client/_nileo/fiscal/madrid.pdf` tras cada compilación, hasta 10 MiB. Configura `NILEO_DECLARATION_SHA256`. El enrutador reserva ese prefijo y permite el acceso mediante la API fiscal. |
| Proveedores | Verifica para cada centro las credenciales de pruebas, redirecciones, webhooks y reintentos de pagos, correo, mensajería, push, calendarios y cadenas que utilice. Valida la identidad y el certificado con el servicio fiscal de preproducción antes de activar transmisiones. Una firma sintética no acredita el cumplimiento fiscal. |
| Archivos | El cuerpo HTTP admite 1 MiB por defecto y hasta 16 MiB con `HTTP_MAX_BODY_BYTES`. La transferencia usa su propio límite de 16 MiB y páginas de hasta 8 MiB. Las fotos privadas admiten hasta 512 KiB de entrada y 256 KiB tras conversión. Usa imágenes fijas JPEG, PNG o WebP. Ensaya la carga y comprueba la cuota de Images. |
| Administración | Las herramientas que leen el catálogo PostgreSQL o preparan una importación de Booksy con bases auxiliares se ejecutan en una instalación PostgreSQL aislada. Tras revisar los datos, traslada el salón completo. No se incluye la base auxiliar de consulta en el objeto. |

Los [límites de Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) incluyen 10 GB por objeto SQLite con Workers Paid y 2 MB por fila. El almacenamiento temporal de una importación o actualización puede necesitar otra copia de las tablas además de sus índices. La publicación y el cambio del esquema piloto son atómicos y deben caber dentro de los límites de CPU, memoria y almacenamiento del objeto. Mide el máximo con datos representativos. Si no cabe, conserva ese salón en el despliegue actual.

Consulta también los [límites de Workers](https://developers.cloudflare.com/workers/platform/limits/) de CPU, tamaño comprimido, enlaces y subsolicitudes. El validador admite hasta 5 KiB por valor serializado, incluido el manifiesto completo. Reparte salones entre varios Workers antes de superar esos límites. Trasladar un salón a otro espacio de nombres requiere una transferencia.

## Coste mensual por salón

La [calculadora](../apps/worker/scripts/cost.ts) usa los totales mensuales de una cuenta dedicada con Workers Paid y las tarifas públicas de [Workers](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) e [Images](https://developers.cloudflare.com/images/pricing/). Revisa las tarifas y el plan de Images antes de presupuestar.

```sh
bun run --cwd apps/worker cost:estimate examples/usage.json
bun run --cwd apps/worker usage:measure
```

El [ejemplo](../apps/worker/examples/usage.json) supone diez salones en la cuenta y consumo dentro de las franquicias. La estimación es **5 USD al mes en total, 0,50 USD por salón**. Es una hipótesis de reparto. Para estimar tu cuenta, sustituye el ejemplo por los totales antes de descuentos y especifica `salons`. Si la cuenta aloja otros proyectos, incluye también su uso al calcular cuánto queda de cada franquicia.

El objetivo inicial al compartir la cuenta es **1 USD mensual por salón**. Revisa en especial la duración de los objetos. Como prueba de sensibilidad, cambia solo `durableGbSeconds` de 200.000 a 900.000 en una copia del ejemplo. Tras la franquicia quedan 500.000 GB-s. [Cloudflare redondea el exceso](https://developers.cloudflare.com/durable-objects/platform/pricing/) al siguiente millón. La duración añadiría 12,50 USD a la cuenta. El total sería 17,50 USD mensuales, o 1,75 USD por salón. Mide cuánto tiempo permanece activo cada objeto antes de fijar el presupuesto definitivo.

El coste medio también puede subir al añadir centros. Si multiplicas por cinco todos los valores del ejemplo, incluidos los salones, las escrituras pasan a 125 millones al mes. Con 50 millones incluidos, los 75 millones restantes cuestan 75 USD. La cuenta completa de 50 salones costaría 100,35 USD mensuales, unos 2,01 USD por salón. Esta proyección supone el mismo consumo por centro y transformaciones adicionales de pago. Contrasta las escrituras con el uso real antes de extrapolar.

La estimación incluye solicitudes y CPU del Worker, solicitudes y duración facturables del objeto, lecturas y escrituras de filas, GB-mes almacenados y transformaciones de imágenes. Aplica las franquicias una vez por cuenta y redondea los excesos del objeto por unidad facturable. La estimación presupone que se pueden facturar las transformaciones adicionales. En el plan gratuito de Images, alcanzar la cuota puede impedir nuevas conversiones. Añade aparte impuestos, dominio, retención de registros, copias, proveedores de mensajes, pasarelas de pago y otros servicios contratados.

Al rellenar `workerRequests` cuenta las invocaciones del script, incluidas las que devuelven un archivo estático. En esta configuración, [`run_worker_first`](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) comprueba el dominio y el estado de mantenimiento en cada petición. Para `imageTransformations` usa las transformaciones que registre Images. Consultar metadatos con `.info()` está exento. Una foto puede requerir varios intentos de compresión.

`usage:measure` necesita el paquete compilado. Ejecuta cinco veces un escenario sintético en workerd y registra la ficha, disponibilidad, reserva, sincronización y cancelación. Las lecturas y escrituras corresponden al SQL atendido dentro de cada petición. El programa separa las llamadas a `setAlarm` y excluye las ejecuciones en segundo plano. Los milisegundos locales miden tiempo transcurrido. Para estimar producción usa la CPU, duración, alarmas, conexiones y consumo real de [Cloudflare](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/).

## Actualizar el código y validar cambios

Wrangler usa la migración de clase `v1` para crear `Salon` con SQLite. Dentro de cada objeto, `_nileo_schema` guarda la versión del esquema de Nileo y su huella. La versión actual es 3. Añade la tabla de configuración de pagos a los objetos de la versión 2. El [instalador](../apps/worker/src/schema/index.ts) actualiza el esquema 1 del piloto si reconoce la huella y no hay traslados ni revisiones de integridad pendientes. Otra versión o huella desconocida impide abrir la aplicación. Completa o resuelve las operaciones en curso antes de cambiar de versión. Nunca fuerces el avance modificando las tablas de control.

El [protocolo de archivos](../apps/worker/src/transfer/PROTOCOL.md) tiene su propia versión 1. La herramienta verifica también el esquema y el historial de migraciones. Vuelve a exportar desde el origen actualizado si conservas un archivo del piloto. La generación de sincronización identifica una historia de datos distinta y es independiente de las versiones del código y del esquema.

El [adaptador de consultas](../apps/worker/src/database/README.md) cubre el SQL utilizado por Nileo. Una consulta nueva, una restricción de PostgreSQL o una operación masiva requieren pruebas contra ambos motores. Genera el esquema desde una base PostgreSQL 18 de pruebas con todas las migraciones del mismo código. Revisa las diferencias, programa la actualización de los objetos existentes y ensaya la recuperación antes de publicar.

La [CI](../.github/workflows/ci.yml) mantiene separados los controles de Docker y Workers. Para reproducir las comprobaciones con datos sintéticos, usa bases de prueba desechables. `test:api` ejecuta los servicios compartidos en SQLite local con PostgreSQL y Valkey desconectados. El [script](../apps/worker/scripts/test-api.ts) identifica los casos que dependen de roles, bloqueos, utilidades o estados concretos de PostgreSQL. Esos casos se mantienen en la batería normal de la API. Las pruebas en workerd usan el almacenamiento temporal del objeto.

```sh
# DATABASE_URL debe apuntar a una base PostgreSQL 18 de pruebas aislada.
bun run db:migrate
NILEO_SCHEMA_DATABASE_URL="$DATABASE_URL" bun run --cwd apps/worker schema:check
bun run --cwd apps/worker test
bun run --cwd apps/worker test:api
bun run cloudflare:check
bun run --cwd apps/worker transfer:rehearse
bun run --cwd apps/worker test:desktop
(cd apps/web && bunx playwright install chromium)
bun run --cwd apps/worker test:web
```

Los tres últimos ensayos de datos necesitan Docker local, acceso a `/var/run/docker.sock` y la imagen `postgres:18-alpine` disponible. El escritorio requiere la cadena de herramientas de Rust de `apps/desktop`. La prueba web usa Chromium en vistas móvil y de escritorio. Ambos clientes trabajan sobre un salón trasladado y devuelven sus cambios a otra base PostgreSQL. La prueba contrasta las tablas y secuencias tras el retorno.

Para repetir el ensayo de navegador con más historial, ejecuta `bun run --cwd apps/worker test:history` después de compilar el Worker e instalar Chromium. Genera 4.000 clientes y 20.000 citas sintéticas, prueba la web en ambos tamaños y comprueba la restauración en una base PostgreSQL nueva. Los tiempos locales dependen del equipo. Mide de nuevo en el entorno de destino con el volumen de cada salón.

Para comprobar la concurrencia, ejecuta `bun run --cwd apps/worker test:load`. El [escenario compartido](../k6/chaos.ts) simula 40 procesos concurrentes y 30 clientes durante 60 segundos en workerd. Solo usa el servidor local de prueba y un proveedor de correo simulado. Al terminar comprueba las claves de envío y aplica los [controles de agenda](../k6/chaos-check.ts) a una base PostgreSQL nueva restaurada desde el objeto. Incluyen capacidad, solapamientos, cancelaciones, recordatorios y reutilización de huecos.

Consulta el [plan de adopción](plan-workers-sqlite.md) para decidir qué evidencia falta antes de activar un salón.
