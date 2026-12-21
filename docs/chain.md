# Cadenas: varios centros, cada uno con su instalación

Citame gestiona un centro por instalación. Una cadena con varios centros, por ejemplo «Citame 1» y «Citame 2», monta una instalación por centro. Así, cada centro mantiene por separado:

- su facturación: emisor, NIF, series y cadena VeriFactu;
- su catálogo y sus precios;
- su equipo y sus horarios;
- su stock;
- su página de reservas.

Los dueños vinculan los centros entre sí para ver sus cifras juntas.

## Vincular un centro

1. En el centro que va a compartir sus cifras, ve a **Ajustes → Integraciones** y crea una clave con el permiso «Compartir las cifras de este centro con otro centro de la cadena» (`chain:read`). Esa clave no puede reservar ni ver datos de clientes.
2. En el centro desde el que quieres ver la cadena, ve a **Informes → Cadena → Vincular un centro**. Escribe un nombre, la dirección https del otro centro y la clave.
3. Citame comprueba la dirección y la clave haciendo una lectura real antes de guardarlas.

Para ver la cadena desde los dos centros, vincúlalos en los dos sentidos, cada uno con su propia clave. Se pueden vincular hasta 10 centros.

Cada centro vinculado muestra qué permite su clave. Para dar más permisos, cámbialos en una clave nueva del otro centro y vuelve a vincularlo. Citame vuelve a comprobar los centros cada hora, y también al pulsar «Comprobar ahora».

## Página de reservas

La página de reservas de un centro ofrece los otros centros vinculados: «Estás reservando en Centro 1 · Elegir otro centro» lleva a la página de reservas del centro elegido, con su dirección. Cualquier clave con permisos de cadena basta para esto. Para que un centro no aparezca, desmarca «Ofrecerlo en la página de reservas» en Informes → Cadena.

## Qué se ve

Para las fechas elegidas, cada centro aparece en una fila con:

- citas totales y citas realizadas;
- ventas de servicios y cobrado neto;
- clientes atendidos;
- ocupación y no presentados;
- productos con stock bajo;
- sus servicios más reservados.

Debajo aparece el total de los centros que han respondido. Cada centro lee las fechas en su propia zona horaria, y los importes están en euros.

Un centro que no responde, que ha rechazado la clave o que tiene una versión incompatible aparece con el motivo, y no se suma al total. Sin el permiso de entrada, el enlace «Abrir» lleva a los informes de ese centro, donde hay que iniciar sesión con la cuenta de ese centro.

## Entrar en otro centro sin volver a iniciar sesión

Si la clave del otro centro incluye el permiso «Dejar que la propiedad del otro centro entre aquí con el mismo correo» (`chain:sign-in`), en Informes → Cadena aparece «Entrar» junto a ese centro.

- Al pulsarlo, este centro pide al otro un pase de un solo uso para tu correo. El navegador lo envía al otro centro, que abre tu sesión allí y te lleva a su panel.
- El pase caduca en 60 segundos, se guarda en Valkey solo como huella y deja constancia en el registro de auditoría de los dos centros.
- Solo funciona para cuentas de propietario con el correo verificado y con el mismo correo en los dos centros. Las profesionales y la clientela no pueden usarlo.
- Quien tenga esa clave puede entrar como propietario en el otro centro, así que dale este permiso solo a centros de los mismos dueños.

## Cambiar de centro

- **Web.** La propiedad tiene «Cambiar de centro» al final del menú lateral, y en el móvil dentro de «Más». Lista los centros vinculados: «Entrar» usa el pase de un solo uso descrito arriba y «Abrir» abre el panel del otro centro en otra pestaña.
- **Escritorio.** Al pulsar el logotipo del centro, arriba del menú lateral, se abre «Centros». Lista los centros abiertos en ese equipo y, para la propiedad, los vinculados. Cada centro conserva en el equipo su sesión, su copia local y sus cambios pendientes: con una sesión guardada, «Abrir» entra directamente; si no, «Iniciar sesión» lleva al inicio de sesión de ese centro. Los cambios pendientes se sincronizan al volver al centro donde se hicieron. Si la dirección del servidor está fijada por configuración (`SOB_API_URL`), el selector no aparece.

## Profesionales que trabajan en varios centros

Si la clave del otro centro incluye «Compartir cuándo están ocupadas aquí las profesionales que también trabajan en otro centro» (`chain:staff`), en la ficha de la profesional, en Calendarios importados, aparece «También trabaja en otro centro». Se elige el centro y el correo de su cuenta allí.

- Desde ese momento, sus citas en el otro centro bloquean esas horas aquí, como un calendario importado. Son bloqueos de solo lectura: no se pueden editar aquí, la reserva online no ofrece esas horas y la agenda las muestra.
- Se actualizan cada dos minutos y con «Actualizar». Solo viajan las horas, sin clienta ni servicio.
- Cada centro comparte solo sus propias citas, no las horas que ha copiado de otros, así que dos centros vinculados en los dos sentidos no se devuelven las horas uno a otro.
- Entre una reserva en un centro y la siguiente actualización pasan como mucho dos minutos. En ese tiempo, el otro centro todavía podría dar esa hora.
- Al quitar el centro de la cadena, se borran los bloqueos futuros y se conservan los pasados.

## Enviar stock a otro centro

Si la clave del otro centro incluye «Recibir stock enviado por otro centro de la cadena» (`chain:stock`), en Inventario aparece la pestaña **Envíos**. Para enviar stock, se elige el centro, se buscan los productos y se indican las cantidades.

- Las unidades salen de este centro al enviarlas, con un movimiento «Sent to …». Solo se pueden enviar unidades libres: ni reservadas para ventas ni repartidas en otros almacenes. Si el producto tiene lotes, salen primero los que caducan antes.
- El otro centro empareja cada producto por SKU y, si no lo encuentra, por código de barras. Lo recibe todo o nada, con un movimiento «Received from …» y el coste del centro que envía. Las unidades entran en su almacén principal, sin lote.
- Si el otro centro no responde, se reintenta cada minuto durante una hora. Recibir el mismo envío dos veces no duplica el stock.
- Si el otro centro no tiene algún producto, el envío queda como «No entregado» con la lista de productos que faltan. Se pueden crear allí y enviar de nuevo, o cancelar el envío. El destino registra la cancelación de forma permanente y rechaza entregas tardías. El origen solo repone las unidades cuando el destino confirma la cancelación. Si ya las recibió, la cancelación se rechaza.

Antes de cancelar envíos, aplica la migración 0167 y actualiza la API en todos los centros receptores. Si el destino sigue en una versión anterior, el origen conserva el envío sin reponer unidades. Si el vínculo ya se eliminó, hay que conciliar el envío manualmente.

## Clientes en otros centros

Si la clave del otro centro incluye «Buscar clientes por teléfono o email» (`chain:clients`), cualquiera con acceso a clientes puede consultar ese centro:

- En la ficha de un cliente, **En otros centros de la cadena** busca, al pulsar el botón, por su teléfono y su email en cada centro. De cada coincidencia muestra el nombre, el contacto, las visitas completadas y la última, las próximas citas, los bonos activos con los usos que quedan, los puntos y las diez últimas visitas con servicios y profesional.
- En Clientes, la pestaña **De la cadena** busca por teléfono o email y, con permiso para editar clientes, **Copiar a este centro** crea la ficha aquí con el nombre, el teléfono, el email y el cumpleaños. Si una búsqueda de la lista no encuentra a nadie, ofrece buscar en los otros centros.
- Cada centro conserva su propia ficha. Las notas, las notas de cuidado, las alertas de salud, las fotos, los documentos y los consentimientos no salen nunca del centro.
- Cada consulta queda en el registro de actividad de los dos centros: `chain.client_search` en el que pregunta, y `chain.client_lookup` o `chain.client_read` en el que responde.
- Compartir datos de clientes entre centros con facturación distinta es una cesión de datos. La propiedad debe tener una base legal (por ejemplo, el mismo responsable del tratamiento o el consentimiento del cliente) e informar de ello en su política de privacidad antes de dar este permiso.

## Canjear saldos de otro centro

Si la clave del otro centro incluye «Canjear tarjetas regalo, bonos y puntos» (`chain:redeem`), el cobro de un ticket muestra **Saldo de otro centro**:

- **Tarjeta regalo**: se elige el centro que la vendió y se escribe su código. Ese centro descuenta el importe, o lo que quede si es menos. Solo valen las tarjetas sin servicios concretos, porque los servicios de cada centro son distintos.
- **Bonos y puntos**: si el ticket tiene cliente, **Buscar bonos y puntos** lo busca por teléfono o email en el otro centro (necesita también `chain:clients`). Cada bono permite usar una sesión, que vale lo que costó esa sesión en el otro centro, como máximo lo que quede por pagar. Los puntos se canjean al valor que tienen en el otro centro.
- El cobro queda con el método «Saldo de otro centro». No cuenta como dinero cobrado ni en caja: lo paga el otro centro en la liquidación.
- Si el otro centro no responde, no se cobra nada. Si llegó a descontar el saldo, Citame se lo devuelve, reintentando cada minuto durante una hora y después cada hora. Una petición que llegue tarde se rechaza.
- No se puede desvincular un centro con envíos sin resolver, cobros pendientes, saldos canjeados que todavía puedan devolverse o devoluciones en curso. Una tarjeta regalo no puede financiar otra tarjeta regalo.
- Una devolución de un cobro con saldo de otro centro tiene que ser por el importe completo. La devolución queda pendiente hasta que el emisor confirme la reposición. No admite conciliación bancaria. Tras la confirmación, el saldo vuelve al centro que lo vendió: la tarjeta recupera el importe, el bono recupera la sesión y los puntos vuelven como un lote nuevo.
- En el centro que vendió el saldo, el canje aparece en el historial de la tarjeta («Canje»), en el bono como sesión usada y en los puntos como «Puntos usados en otro centro de la cadena».

## Liquidación entre centros

En Informes → Cadena, **Liquidación entre centros** muestra, para las fechas elegidas y por cada centro:

- **Debe a este centro**: saldos de ese centro canjeados aquí.
- **Este centro le debe**: saldos de este centro canjeados allí.
- **Saldo**: la diferencia. Positivo, ese centro tiene que pagar a este.

Cada centro lo calcula con su propio registro, así que los dos ven las mismas cifras desde su lado. Las devoluciones que todavía esperan a que el otro centro recupere el saldo se avisan debajo. Citame no hace los pagos entre centros ni las facturas entre sociedades: la liquidación es la base para hacerlos.

## Seguridad

- Solo la propiedad puede vincular centros o ver las cifras de la cadena. La búsqueda de clientes sigue el permiso de clientes de cada cuenta.
- La clave del otro centro se guarda cifrada (AES-GCM, con una clave derivada de `BETTER_AUTH_SECRET`). Solo se muestran sus primeros caracteres.
- Citame solo se conecta a direcciones https públicas. Comprueba el DNS en cada lectura, no sigue redirecciones, espera como máximo 8 s y lee como máximo 64 KB.
- Con `chain:read`, lo que un centro comparte son totales, sin nombres, teléfonos ni notas. Solo `chain:clients` comparte datos de clientes, y solo de quien coincide con el teléfono o el email buscado (como máximo cinco). La lectura se hace en `GET /api/integrations/v1/chain/summary?from=&to=` y cuenta para el límite de peticiones de las integraciones.
- Para cortar el acceso a un centro, revoca su clave en ese centro. Quitarlo de la cadena solo deja de mostrar sus cifras.

## Lo que no hace

- Un cliente que va a los dos centros tiene una ficha en cada uno. Copiar la ficha trae solo los datos de contacto, no el historial ni los saldos; los saldos se canjean desde el centro que los vendió.
- Las tarjetas regalo limitadas a algunos servicios solo se canjean en su centro.
- La contabilidad de cada centro no refleja las deudas entre centros: el informe de liquidación es la referencia. El tratamiento fiscal de los canjes entre sociedades distintas (IVA de la tarjeta, facturas entre centros) es responsabilidad de la gestoría.
- Cada centro tiene sus propias cuentas. El inicio de sesión único solo enlaza cuentas de propietario con el mismo correo.
- Los envíos de stock no llevan lote ni caducidad, y no hay un albarán de entrada en el centro que recibe: queda el movimiento en su historial.
- Una profesional que trabaja en los dos centros tiene una agenda en cada uno. Sus citas en el otro centro se copian como bloqueos, con hasta dos minutos de retraso.
- En la aplicación de escritorio, la propiedad ve la cadena y la liquidación debajo del resumen de Informes, y los cobros con saldo de otro centro en Ventas. Vincular centros, enviar stock, buscar clientes y cobrar con saldo de otro centro se hacen en la web.
