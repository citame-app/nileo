# Modo recepción

En una recepción compartida, la app de escritorio y la web de gestión se bloquean tras unos minutos sin uso. Quien introduce su PIN de 4 cifras trabaja a su nombre. Así queda registrado quién crea cada cita, quién cobra o quién baja el stock de un producto.

## Configuración

- La persona propietaria activa el modo y elige los minutos sin uso: de 1 a 60, por defecto 2. Se hace en la web, en Equipo › Recepción. La gerencia (permiso para editar horarios) ve la sección y gestiona los PIN, pero no cambia la configuración.
- Cada profesional activo recibe un PIN aleatorio sin que nadie lo pida. Se crea en cuanto alguien abre la sección o un escritorio en recepción actualiza el equipo (cada 5 minutos), así que está listo antes de que nadie lo necesite. Nunca se generan PIN obvios, como `1234`, `0000` o cuatro cifras iguales.
- La propietaria y la gerencia pueden ver, cambiar o regenerar el PIN de cada profesional. Solo la propietaria puede ver o cambiar el suyo. Cada vez que se ve o se cambia un PIN queda en `audit_log` (`desk.pin_reveal`, `desk.pin_set`).
- Los PIN son únicos en el centro, así que el PIN solo ya identifica a la persona. Si se intenta usar uno que ya tiene otra persona, se rechaza.

## Quién puede desbloquear

Solo pueden desbloquear las personas que tienen su propia cuenta en Nileo (una ficha de equipo con usuario y un rol que no sea cliente). Además, sus permisos deben estar dentro de los de la cuenta con la que se inició sesión en el dispositivo. Una cuenta de recepción no puede convertirse en propietaria tecleando un PIN.

## Cómo funciona

- **Web:** tras los minutos sin uso aparece la pantalla del PIN. El PIN se comprueba en el servidor (`POST /api/admin/desk/unlock`), con límite de intentos. Después, cada petición lleva la cabecera `x-sob-operator` y el servidor actúa como esa persona. Arriba a la derecha se ve quién atiende y un botón para bloquear.
- **Escritorio:** la app descarga los verificadores PBKDF2 de los PIN (`GET /api/admin/desk/operators`) y los guarda en la réplica local. Así se puede desbloquear sin conexión. Tras cinco PIN incorrectos seguidos, el teclado espera 30 segundos. La cabecera muestra quién atiende y el botón Bloquear.
- **Cambios sin conexión:** cada cambio que se encola en el escritorio guarda quién lo hizo. Al sincronizar, el servidor vuelve a comprobar a esa persona. Si ya no puede actuar (baja, PIN retirado, modo desactivado), el cambio se aplica con la cuenta del dispositivo.
- El servidor comprueba los permisos de la persona que atiende. Los menús de la app siguen mostrándose según la cuenta del dispositivo, pero si alguien intenta algo para lo que no tiene permiso, recibe un error.

## Limitaciones

- Un PIN de 4 cifras es cómodo, no una contraseña. Quien tenga acceso a los archivos del dispositivo podría probar las 10.000 combinaciones contra los verificadores guardados. No podría conseguir más permisos que los de la cuenta del dispositivo, pero sí hacerse pasar por otra persona del centro.
- La huella dactilar no está incluida. Los lectores tipo Windows Hello solo confirman a quien inició sesión en el ordenador, no identifican a cada persona.
