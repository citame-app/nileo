# Conectar un centro con Cítame Cloud

La publicación en el buscador de citame.app es opcional. Las reservas directas y la instalación de Cítame funcionan de forma independiente.

1. Configura la dirección HTTPS pública del centro en NOTIFY_PUBLIC_URL o BETTER_AUTH_URL. El dominio debe resolver a una IPv4 pública y servir /api en el puerto 443.
2. Publica la ficha con dirección y categoría. Activa las reservas y asigna profesionales a los servicios en euros. Una cita admite hasta 24 servicios compatibles con el mismo profesional. Sin señal obligatoria se admiten también hasta ocho tramos consecutivos con profesionales distintos. Los formularios obligatorios se completan en Cloud y sus respuestas quedan en el centro. Para aparecer en el mapa publica las coordenadas del negocio.
3. Como propietario, abre Ajustes → Integraciones → Cítame Cloud. Pulsa **Vincular o gestionar centro** y revisa el dominio. Al continuar autorizas una clave con permisos de catálogo y escritura de reservas. El titular paga 10 € al mes + IVA por centro en Stripe.

Para cancelar la suscripción, abre el mismo apartado y accede al portal de Stripe. Para cortar el acceso de Cloud a la API, revoca la clave Cítame Cloud en Integraciones. Son operaciones independientes.

## Protocolo v1

Las rutas siguientes usan el prefijo /api del servidor web. El servicio HTTP interno omite ese prefijo.

| Método y ruta | Autorización | Resultado |
| --- | --- | --- |
| GET /api/admin/settings/cloud | Sesión del propietario | Origen y prueba firmada válida cinco minutos |
| GET /api/salon/cloud | X-Citame-Proof o clave Bearer del centro | Versión 1, origen y ficha publicable o nula |
| POST /api/salon/cloud/pair | X-Citame-Proof | Clave aleatoria de un solo canje con permisos catalog:read y bookings:write |
| GET /api/integrations/v1/availability | Clave Bearer | Huecos por fecha, servicio y profesional |
| POST /api/integrations/v1/cloud/quote | Clave Cloud | Precio, suplementos, tramos y formularios vigentes |
| POST /api/integrations/v1/cloud/availability | Clave Cloud | Horas compatibles entre profesionales |
| POST /api/integrations/v1/cloud/visits | Clave Cloud | Crear, consultar, pagar la señal, cambiar de hora o cancelar una cita |

La prueba viaja en el fragmento del enlace de vinculación. Cloud la elimina del navegador al leerla y verifica su origen directamente con el centro. El servidor vincula el identificador de canje a la clave para impedir su reutilización. La instalación conserva el hash de la clave. Cloud cifra la credencial por centro. La revocación o la pérdida del rol de propietario invalidan el acceso.

El cliente selecciona la hora en la zona del centro. Cloud confirma el precio y envía el nombre y teléfono al crear la cita. Un reintento de la misma operación conserva requestId. El centro decide si el hueco sigue libre y si la cita requiere aprobación.

## Cobro por el centro

El centro puede cobrar señales con su propia cuenta de Stripe, Redsys o Addon Payments. Stripe ofrece el pago integrado en Cloud y la opción de reutilizar tarjetas mediante Link. Redsys y Addon Payments abren la pasarela en otra pestaña y conservan la cita en Cloud. Los servicios de precio oculto o variable quedan fuera del catálogo con señal obligatoria. Consulta la [configuración y las pruebas de cada pasarela](cloud-payments.md).

Como propietario puedes activar **Aceptar efectivo en el centro para reservas de Cítame Cloud** en la política de reservas. Ese ajuste exime de señal a las reservas de Cloud y mantiene el cobro pendiente en caja.

## Identidad y sincronización

Cada centro recibe un identificador de cliente distinto. Solo si el cliente lo solicita, un correo verificado en ambos sistemas permite vincular su ficha local al crear su primera cita. El teléfono por sí solo no enlaza fichas. Para cambiar o cancelar se comprueba la versión además del identificador de la cita y del cliente. El centro envía avisos firmados de cambios a https://citame.app/api/events sin nombres ni teléfonos. Cloud vuelve a consultar el estado al centro. La baja de la suscripción retira la ficha, mientras que revocar la clave también interrumpe la sincronización de citas anteriores.

Aplica la migración 0167 antes de actualizar la API.
