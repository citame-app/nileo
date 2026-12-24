# shadcn/ui en la web

La web usa shadcn/ui en su variante Base UI (estilo `base-nova`), sobre Tailwind 4. Los componentes viven en `apps/web/src/components/ui` y son código propio: se adaptan a Nileo en lugar de cambiar Nileo para parecerse a shadcn.

## Colores

Los nombres de shadcn (`background`, `primary`, `popover`, `muted-foreground`, `destructive`, `input`...) apuntan a los tokens de Nileo en `src/styles/app.css`. Así funcionan todos los temas y el modo oscuro sin variables nuevas.

Dos nombres chocan y se mantienen con el significado de Nileo:

| Clase | En shadcn | En Nileo |
| --- | --- | --- |
| `bg-accent` | fondo suave al pasar el ratón | color de marca |
| `text-muted` / `muted` | fondo apagado | texto secundario |

Para los fondos suaves de shadcn se usa `bg-sunken`.

## Añadir un componente

```sh
cd apps/web
bun run ui:add dropdown-menu
```

`scripts/ui-add.ts` ejecuta el CLI de shadcn y después:

- restaura las hojas de estilo, porque el CLI escribiría sus propios colores encima de los de Nileo;
- no sobrescribe los componentes que ya existen;
- reescribe `bg-muted` y `bg-accent` a `bg-sunken`;
- apunta la importación de `cn` a `~/lib/cn`.

Revisa siempre el componente añadido. Los controles deben medir al menos 44 px (`min-h-11`), los textos deben estar traducidos con `t()` y el resultado debe superar las pruebas de contraste.

## Componentes propios

`Button`, `Badge`, `Tabs`, `Dialog` y `Sheet` siguen la estructura de shadcn (`cva`, `data-slot`, piezas como `DialogContent`), pero conservan su API y su aspecto. `Button` y `Badge` también aceptan los nombres de variante de shadcn (`default`, `outline`, `destructive`, `secondary`).

## Controles de formulario

Para controles sin etiqueta propia se usan `Input`, `Textarea`, `NativeSelect`, `Checkbox` y `Radio`. Para un campo con etiqueta, ayuda y error, `TextField`, `SelectField` y `TextAreaField`. Todos comparten la clase `inputClasses`, con altura mínima de 44 px y borde rojo cuando `aria-invalid`.

`Checkbox`, `Radio` y `NativeSelect` siguen siendo elementos nativos. Así, `onChange`, los formularios y el comportamiento del teclado y del lector de pantalla no cambian, y en el móvil se abre el selector del sistema. Por eso no se usan los componentes Checkbox y Select de shadcn, que cambiarían todos los manejadores.

Quedan como elementos nativos con estilo propio: la búsqueda y los selectores de la barra del calendario (`calendar.css`), los campos de archivo, que están ocultos tras un botón, y los campos ocultos.

`cn` combina clases con `tailwind-merge`, así que una clase posterior sustituye a otra anterior del mismo tipo. Reconoce la escala tipográfica propia (`text-display`, `text-title`, `text-heading`) para no confundirla con colores.

## Qué no usa shadcn, y por qué

Estas piezas siguen con su propio código a propósito. Antes de migrarlas, comprueba que el cambio no rompe lo que se indica.

- **Pantalla de bloqueo del modo recepción** (`features/admin/desk-lock.tsx`). Es opaca para que quien llega no vea los datos de la persona anterior. El `Dialog` de shadcn deja ver la página bajo un velo. El resto de la página ya está inerte, así que no hace falta su trampa de foco. Tiene pruebas en `desk-lock.test.tsx`.
- **Calendario, caja y ficha de clienta.** Sus botones (`calendar-icon-button`, `pos-catalog-item`, `care-chip`...) son piezas con diseño y CSS propios (`calendar.css`...), como celdas, fichas y filas. Cambiarlos a `Button` alteraría el diseño y las pruebas visuales del calendario.
- **Pestañas de sección** (`commerce-section-nav` y similares). Las estiliza el CSS de la navegación a partir de `aria-pressed`.
- **Filas y tarjetas pulsables.** Son enlaces o botones de ancho completo con contenido libre, no botones con etiqueta.
- **Casillas, radios y desplegables nativos**, como se explica arriba.

Los botones con etiqueta o solo con icono, sin diseño propio, usan `Button`.
