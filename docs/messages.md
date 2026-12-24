# Mensajes entre clientela y centro

Cada ficha de cliente tiene una conversación con el centro. Las fichas fusionadas comparten la conversación de su ficha principal (`client_root_id`).

- **Clientela**: Mi cuenta › Mensajes. Escribe y lee las respuestas; la página consulta cada 20 segundos mientras está abierta y marca como leídas las respuestas al verlas.
- **Centro**: Mensajes (web) y Mensajes (Desktop). Las conversaciones con mensajes sin leer salen primero. Leer requiere acceso a la clientela; responder, permiso para editar fichas. Las vistas se actualizan en tiempo real con el tema `messages` de la sincronización (`messageViews=1`).
- **Avisos por correo**: un mensaje del cliente avisa a las cuentas propietarias con correo verificado; una respuesta del centro avisa a la dirección de la cuenta del cliente o, si no tiene cuenta, a la de su ficha. Los avisos usan la cola de correos de cuenta (cifrada), nunca incluyen el texto del mensaje y se envían como mucho uno cada 15 minutos por destinatario.
- **Reintentos**: cada envío lleva una clave; repetirla no duplica el mensaje.
- Los mensajes tienen hasta 2000 caracteres. Se borran con la ficha si esta se elimina definitivamente.

## API

| Método | Ruta | Uso |
| --- | --- | --- |
| GET | `/api/me/messages` | Conversación propia (`before` para mensajes anteriores) |
| POST | `/api/me/messages` | Enviar (`body`, `idempotencyKey`) |
| POST | `/api/me/messages/read` | Marcar como leídas las respuestas |
| GET | `/api/admin/messages` | Conversaciones (`page`, `unread=1`) |
| GET | `/api/admin/messages/:clientId` | Conversación de una ficha |
| POST | `/api/admin/messages/:clientId` | Responder |
| POST | `/api/admin/messages/:clientId/read` | Marcar como leídos los mensajes del cliente |
