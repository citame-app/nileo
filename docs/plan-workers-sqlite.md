# Adopción de Workers y SQLite en Nileo

La segunda opción de alojamiento ya está implementada en [apps/worker](../apps/worker). La [guía de operación](cloudflare-workers.md) describe la configuración, los costes y la reversión. Un operador de [Docker](self-hosting.md) puede seguir instalando y actualizando Nileo sin una cuenta de Cloudflare.

## Decisiones de arquitectura

Una instalación de Workers sirve varios dominios registrados. El origen determina el salón. Un Durable Object con un identificador estable controla todas las escrituras y conserva los datos de ese salón en SQLite. El identificador de una petición, una cabecera de proxy o el contenido de un token no pueden seleccionar otro objeto.

| Responsabilidad | Bun y Docker | Cloudflare Workers |
| --- | --- | --- |
| Entrada | [API Hono](../apps/api/src/app.ts) y servidor web | [Worker](../apps/worker/src/edge.ts), misma web con SSR, recursos estáticos y API dentro de [Salon](../apps/worker/src/index.ts) |
| Persistencia | PostgreSQL, Drizzle y migraciones de [packages/db](../packages/db) | [Adaptador Drizzle](../apps/worker/src/database/README.md), [esquema versionado](../apps/worker/src/schema/index.ts) e [invariantes](../apps/worker/src/invariants/index.ts) |
| Estado temporal | Valkey | [Contadores, autorizaciones y caducidad en SQLite](../apps/worker/src/state.ts) |
| Sincronización | Registro de cambios, Valkey y SSE | [Mismo protocolo](sync-protocol.md), SSE y [WebSocket hibernable](../apps/worker/src/hub.ts) |
| Trabajos | Proceso integrado o independiente | [Vencimientos persistentes y alarma del salón](../apps/worker/src/jobs/index.ts) |
| Archivos y proveedores | Herramientas nativas, SMTP o HTTP, certificados del servidor | Imágenes en SQLite, conversión con Images, proveedores HTTPS, certificados mTLS y firma PEM |
| Cadenas | [Permisos y contratos por centro](chain.md) | Misma autorización, transporte directo para centros del mismo Worker |

El diseño conserva los servicios compartidos de negocio. La [capa de datos](../apps/worker/src/database/index.ts) ejecuta las transacciones asíncronas de Drizzle con `storage.transaction` y comprueba las restricciones diferidas antes de confirmar. El esquema y la publicación de una transferencia usan `transactionSync`. El tratamiento de imágenes y las llamadas a proveedores se separan de la escritura que debe ser atómica. Las consultas SQL son locales al objeto. Las operaciones entre centros conservan el modelo de permisos de cadena y no constituyen una transacción distribuida.

La base del salón contiene también el registro de sincronización, los recibos de mutaciones, los datos fiscales y las colas de negocio. Los envíos externos pueden requerir conciliación si el proveedor procesó la petición y se perdió la respuesta. Los límites de una fila, una transacción de publicación y un objeto determinan qué salones se pueden alojar.

## Comprobaciones de implementación

1. **Compatibilidad con el servidor actual**. La [CI](../.github/workflows/ci.yml) conserva las pruebas de PostgreSQL, actualización, copias, web, cliente nativo y compilación. El trabajo de Workers se ejecuta por separado. [Los casos compartidos](../apps/worker/scripts/test-api.ts) ejercitan las rutas sobre SQLite. Las pruebas específicas de PostgreSQL continúan en la batería original.
2. **Agenda y aislamiento**. Las pruebas de [workerd](../apps/worker/test/workerd.mjs) cubren dos centros, sesiones, cambios simultáneos de agenda, capacidad uno con 100 solicitudes, cancelación, sincronización y reconexión. [Las pruebas de recursos](../apps/worker/test/reservations.mjs) comprueban lotes grandes y reversión. La regla de capacidad sigue [ADR 0016](adr/0016-professional-work-capacity.md).
3. **Datos y trabajos**. La generación del esquema se contrasta con una base PostgreSQL 18 migrada. La [actualización desde el esquema piloto](../apps/worker/src/schema/upgrade.test.ts) verifica la huella y conserva datos y secuencias. Las [pruebas de alarmas](../apps/worker/src/jobs/index.test.ts) ejercitan reintentos, cancelaciones, campañas y recuperación tras cambios en el salón.
4. **Clientes e integraciones**. El [ensayo de clientes](../apps/worker/test/clients.ts) usa PostgreSQL como origen, el paquete real de Workers como destino y PostgreSQL nuevo para verificar el retorno. Incluye la suite nativa de escritorio y los recorridos financieros de Chromium en móvil y escritorio. La [prueba del protocolo de la aplicación](../apps/web/e2e/app-authorization.spec.ts) usa una clave simulada y comprueba el consentimiento, los permisos y la revocación en ambos despliegues. Los ensayos de [integración](../apps/worker/test/integrations.mjs) y [facturación](../apps/worker/test/fiscal.mjs) usan datos sintéticos.
5. **Traslado**. El [operador](../apps/worker/src/transfer/README.md) verifica las 161 tablas de negocio de esta versión, las secuencias y la integridad del archivo. Los ensayos comprueban reanudación, rechazo de destinos ocupados y movimientos posteriores al cambio. Cambia la generación en cada restauración y aplica [ADR 0021](adr/0021-desktop-replica-recovery.md).
6. **Prueba en Cloudflare**. El piloto temporal con esquema 1 incluyó dos centros aislados, autenticación, permisos cruzados, 16 reservas concurrentes para una plaza, venta y reintento, fotos, MCP, mantenimiento selectivo y exportación con retorno a PostgreSQL. Se retiraron el Worker y su espacio de nombres. Los esquemas 2 y 3 y los cambios posteriores se han probado localmente en workerd. Antes del primer centro real, repite el ensayo autorizado con el artefacto exacto que se vaya a publicar.
7. **Historial grande**. El [ensayo local](../apps/worker/test/history.sql) partió de 128.064 filas, con 4.000 clientes, 20.000 citas y un remitente guardado por la API en PostgreSQL. Pasaron 206 casos en Chromium. Dos casos exclusivos de escritorio se omitieron en móvil. Al volver a PostgreSQL se verificaron las 160 tablas, las 20.038 citas finales y las secuencias. Cada ensayo compara el cursor restaurado con el de su propia exportación. Estos datos permiten repetir la prueba con un historial conocido. El límite operativo de cada salón depende también de sus adjuntos y de los recursos de su cuenta.

## Plan de activación por centro

| Etapa | Responsable | Evidencia necesaria para avanzar |
| --- | --- | --- |
| Seleccionar | Operación y propietario | Inventario de integraciones, ficheros, versiones de clientes, picos y uso previsto. Confirmar que el salón cabe y que se pueden recuperar sus secretos. |
| Ensayar | Operación | Copia autorizada y restaurable, tiempos y espacio medidos en los dos sentidos, disponibilidad, caja, facturas, inventario, cursor y recibos reconciliados. |
| Validar proveedores | Responsable de cada integración | Entornos de prueba, credenciales, correos, webhooks y certificados verificados. Aprobación del responsable fiscal para las modalidades que vaya a utilizar. |
| Cortar | Operación | Único origen, peticiones drenadas, sin envíos dudosos, archivo cifrado comprobado y destino cerrado hasta completar [el procedimiento](../apps/worker/src/transfer/README.md). |
| Abrir | Operación y propietario | Una sola autoridad de escritura. Cada salón responde en `/api/ready` y tiene sus tareas activas. La web y los escritorios se sincronizan. Las operaciones pendientes se revisan. |
| Ampliar | Operación | Medir errores, retraso de alarmas, CPU, duración, filas, crecimiento y coste por cuenta durante un ciclo de actividad representativo. Comparar con el objetivo inicial de 1 USD mensual por salón a escala y repetir la restauración antes de ampliar. |

Si falla una comprobación previa, mantén el salón en su instalación actual. Si falla después de abrir, detén las escrituras, concilia los efectos externos y transfiere el estado nuevo en sentido inverso. No reabras una copia anterior sobre movimientos posteriores al cambio.
