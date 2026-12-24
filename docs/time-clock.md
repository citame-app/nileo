# Registro de jornada

Nileo guarda el inicio y el fin de cada jornada de cada profesional, como exige el artículo 34.9 del Estatuto de los Trabajadores (Real Decreto-ley 8/2019).

## Fichar

- Cada profesional con ficha ficha la entrada y la salida desde la web (Equipo › Registro de jornada) o desde Desktop (Registro de jornada). Puede añadir una nota.
- Solo puede haber una jornada abierta por profesional y las jornadas de una misma persona no se solapan. La base de datos lo garantiza con un índice único parcial y una restricción de exclusión (`staff_time_entry_no_overlap`).
- Una jornada dura como máximo 24 horas. Si alguien olvida fichar la salida durante más de un día, la gerencia corrige la entrada.
- La hora del fichaje es la del servidor. El dispositivo solo indica el origen (`web` o `desktop`).

## Consultar y exportar

- Cada profesional ve su propio registro. Propietarios y perfiles con permiso para editar horarios (gerencia) ven el de todo el equipo.
- El registro muestra las jornadas que empiezan en las fechas elegidas, en la zona horaria del centro, y los totales por profesional: minutos de jornadas cerradas, días con fichajes y jornadas abiertas.
- El CSV (`/api/admin/time-clock/entries/export`) incluye profesional, entrada, salida, minutos, origen, nota, motivo de corrección e identificador. Sirve para entregar el registro a la plantilla, a su representación o a la Inspección de Trabajo.

## Correcciones

- Solo la gerencia añade fichajes olvidados (origen `manual`) o corrige horas, siempre con un motivo. Los fichajes no se borran, para conservarlos los cuatro años que exige la ley.
- Cada corrección guarda el motivo en la jornada y deja en `audit_log` (`time_clock.corrected`) las horas anteriores, las nuevas y quién lo hizo. Fichar entrada, salida y añadir fichajes manuales también queda auditado.
- Las correcciones usan la versión de la jornada: si otra persona la cambió antes, hay que recargar.
- Desktop ficha y consulta; las correcciones se hacen en la web.

## API

| Método | Ruta | Uso |
| --- | --- | --- |
| GET | `/api/admin/time-clock` | Estado propio: jornada abierta, minutos de hoy y si se gestiona el equipo |
| POST | `/api/admin/time-clock/clock-in` | Fichar entrada (`source`, `note` opcional) |
| POST | `/api/admin/time-clock/clock-out` | Fichar salida |
| GET | `/api/admin/time-clock/entries` | Jornadas y totales (`from`, `to`, `staffId`, `page`) |
| GET, HEAD | `/api/admin/time-clock/entries/export` | CSV con los mismos filtros |
| POST | `/api/admin/time-clock/entries` | Fichaje olvidado (gerencia) |
| PUT | `/api/admin/time-clock/entries/:id` | Corrección con motivo y versión (gerencia) |
