# Conectar un centro con Cítame Cloud

La publicación en el buscador de citame.app es opcional. Las reservas directas y la instalación de Cítame funcionan de forma independiente.

1. Configura la dirección HTTPS pública del centro en NOTIFY_PUBLIC_URL o BETTER_AUTH_URL. El dominio debe resolver a una IPv4 pública y servir /api en el puerto 443.
2. Publica la ficha con dirección y categoría. Activa las reservas y asigna profesionales a los servicios en euros. Una cita admite hasta 24 servicios compatibles con el mismo profesional. Los servicios con formularios obligatorios quedan fuera del catálogo.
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
| POST /api/integrations/v1/quote | Clave Bearer | Precio y revisión de suplementos |
| POST /api/integrations/v1/cloud/visits | Clave Cloud | Crear, consultar, pagar la señal, cambiar de hora o cancelar una cita |

La prueba viaja en el fragmento del enlace de vinculación. Cloud la elimina del navegador al leerla y verifica su origen directamente con el centro. El servidor vincula el identificador de canje a la clave para impedir su reutilización. La instalación conserva el hash de la clave. Cloud cifra la credencial por centro. La revocación o la pérdida del rol de propietario invalidan el acceso.

El cliente selecciona la hora en la zona del centro. Cloud confirma el precio y envía el nombre y teléfono al crear la cita. Un reintento de la misma operación conserva requestId. El centro decide si el hueco sigue libre y si la cita requiere aprobación.

## Cobro por el centro

La suscripción y las señales se facturan por separado. El centro recibe la señal en su propia cuenta Stripe. Para activar el pago integrado, selecciona Stripe en el centro y configura STRIPE_PUBLISHABLE_KEY, STRIPE_SECRET_KEY y STRIPE_WEBHOOK_SECRET del mismo entorno. El webhook del centro es /api/payments/stripe/notify. La notificación firmada y el estado del recibo del centro determinan si se ha pagado. Los servicios de precio oculto o variable no se ofrecen con señal obligatoria en Cloud.

Como propietario puedes activar **Aceptar efectivo en el centro para reservas de Cítame Cloud** en la política de reservas. Ese ajuste exime de señal a las reservas de Cloud y mantiene el cobro pendiente en caja. Si exiges señal y usas una pasarela sin pago integrado, el centro solo se publica con esta opción activa.

## Identidad y sincronización

Cada centro recibe un identificador de cliente distinto. Solo si el cliente lo solicita, un correo verificado en ambos sistemas permite vincular su ficha local al crear su primera cita. El teléfono por sí solo no enlaza fichas. Para cambiar o cancelar se comprueba la versión además del identificador de la cita y del cliente. El centro envía avisos firmados de cambios a https://citame.app/api/events sin nombres ni teléfonos. Cloud vuelve a consultar el estado al centro. La baja de la suscripción retira la ficha, mientras que revocar la clave también interrumpe la sincronización de citas anteriores.

Aplica la migración 0167 antes de actualizar la API.
