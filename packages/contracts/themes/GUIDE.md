# Crear un tema

Cada tema es un archivo JSON en esta carpeta. La web, el móvil y el escritorio lo leen del mismo
catálogo, y la elección de cada persona se guarda en su cuenta, así que se sincroniza entre las tres.

## 1. El archivo mínimo

Solo hacen falta un `id`, el nombre en los dos idiomas y tres colores por modo:

```json
{
  "$schema": "./theme.schema.json",
  "id": "menta",
  "name": { "es": "Menta", "en": "Mint" },
  "light": { "bg": "#f4faf7", "fg": "#17261f", "accent": "#1f7a55" }
}
```

- `bg`: el fondo de la página.
- `fg`: el color del texto.
- `accent`: el color de marca (botones, enlaces, selección).

Con `$schema`, el editor avisa de errores y autocompleta los campos.

Un tema puede tener `light`, `dark` o los dos. Con uno solo, la app se queda siempre en ese
modo. Con los dos, cada persona elige claro u oscuro.

## 2. Lo que se calcula solo

A partir de esos tres colores se calculan todos los demás:

- superficies y bordes;
- la barra lateral (`rail…`);
- los estados (`danger…`, `success…` y `warning…`);
- el color de texto sobre el acento, y otros roles parecidos.

Todos se ajustan hasta leerse con contraste WCAG AA (4,5:1 para el texto). Si quieres un color
concreto, escríbelo y se respeta tal cual. Por ejemplo, `"rail": "#0b1d16"`.

También son opcionales:

- `fonts`:
  - `display` y `text`, que pueden ser `nunito-sans`, `lora`, `inter`, `dm-sans`, `playfair-display` o `sora`;
  - `baseSize`, de 14 a 18;
  - `displayWeight`, de 400 a 700.
- `radius`: las esquinas `sm`, `md`, `lg` y `xl` en píxeles, de 0 a 32.

- `effects`, todos desactivados si no los pones:
  - `pill`: botones, campos, pestañas y selectores con las esquinas del todo redondas;
  - `glass`: barras, menús y diálogos translúcidos sobre un desenfoque de lo que hay detrás;
  - `motion`: los botones rebotan al pulsarlos y el contenido nuevo entra subiendo (nunca si la
    persona pide movimiento reducido);
  - `glow`: hasta tres colores que se dibujan detrás de la página como cintas desenfocadas.

Si no los pones, se usan las fuentes y las esquinas de Nileo.

Cada app dibuja los efectos que su plataforma permite:

| Efecto   | Web | Móvil                                 | Escritorio |
| -------- | --- | ------------------------------------- | ---------- |
| `pill`   | Sí  | Sí                                    | Sí         |
| `glass`  | Sí  | Tarjetas                              | No         |
| `motion` | Sí  | Pulsación de los botones              | No         |
| `glow`   | Sí  | Bandas de color, sin desenfoque       | No         |

## 3. Generar el catálogo

```sh
cd apps/web && bun run themes
```

Este comando hace lo siguiente:

- comprueba cada archivo y para con un mensaje que nombra el archivo si algo no es válido;
- completa lo que falta;
- escribe `packages/contracts/src/themes.catalogue.json`, que leen las tres apps;
- escribe la hoja de estilos de la web.

Las pruebas (`bun test` en `packages/contracts`) fallan si te olvidas de este paso. También
fallan si un tema no llega al contraste mínimo.

## 4. Orden en el selector

El selector muestra:

1. Nileo, el tema por defecto.
2. Los temas con modo claro.
3. Los temas solo oscuros.

Dentro de cada grupo van por orden alfabético del nombre en español. No hay que registrar el tema
en ningún otro sitio: el escritorio lo recoge al compilar, y la web y el móvil al construirse.
