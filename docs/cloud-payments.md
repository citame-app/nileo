# Cobrar una señal en Cítame Cloud

La cuenta del centro recibe la señal. La suscripción de visibilidad en Cloud tiene su propia facturación. Configura la URL HTTPS pública del centro para servir la API y las notificaciones de la pasarela en el dominio vinculado.

En la política de reservas, activa la señal y elige una cantidad fija o un porcentaje. La opción de efectivo en el centro exime del pago anticipado a las reservas de Cloud. Para probar una señal, desactiva esa exención y utiliza un cliente sin exenciones de confianza.

| Pasarela del centro | Configuración | Experiencia |
| --- | --- | --- |
| Stripe | `PAYMENT_PROVIDER=stripe`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_SECRET_KEY` y `STRIPE_WEBHOOK_SECRET` | Checkout integrado en la cita. Configura el webhook del centro en `/api/payments/stripe/notify`. |
| Redsys | `PAYMENT_PROVIDER=redsys`, `REDSYS_ENVIRONMENT=test`, `REDSYS_MERCHANT_CODE`, `REDSYS_TERMINAL` y `REDSYS_SECRET_KEY` | El cliente abre el TPV en otra pestaña. El banco notifica a `/api/payments/redsys/notify`. |
| Addon Payments | `PAYMENT_PROVIDER=addon`, `ADDON_ENVIRONMENT=test`, `ADDON_MERCHANT_ID`, `ADDON_ACCOUNT` y `ADDON_SHARED_SECRET` | La página de pago se abre en otra pestaña. Envía el resultado a `/api/payments/addon/notify`. |

## Reutilizar tarjetas con Link

En cada cuenta Stripe participante habilita Link y configura el dominio de pago de Cloud según los requisitos de Stripe. Activa `STRIPE_LINK_ENABLED=true` en la instalación del centro. [Link en Checkout](https://docs.stripe.com/payments/link/checkout-link) ofrece guardar y recuperar los datos de pago del cliente en comercios compatibles según su elegibilidad y consentimiento. La cuenta Link del cliente gestiona el acceso. Cítame no almacena la tarjeta ni comparte tokens de un comercio con otro. Redsys y Addon Payments utilizan sus propias páginas de pago.

## Validación antes de aceptar dinero

1. Comprueba en pruebas que el importe y el comercio coinciden con la reserva. Valida una autorización con autenticación reforzada y otra denegada.
2. Vuelve a Mis citas y pulsa **Comprobar estado**. El centro debe acreditar la señal una sola vez tras verificar la firma. Un retorno del navegador por sí solo conserva la señal pendiente.
3. Reabre un pago pendiente y confirma que se conserva la misma orden. Tras una denegación definitiva, comprueba que puedes reintentar dentro del plazo con otra orden.
4. Prueba un pago recibido tras caducar la señal y revisa la conciliación en caja. Comprueba también la devolución con las credenciales de pruebas de cada pasarela.
5. Con dos centros Stripe que admitan Link, prueba guardar una tarjeta en el primero y autorizar su recuperación en el segundo. Confirma la liquidación en cada cuenta por separado.
