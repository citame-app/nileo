# Nileo · Landing

Página estática de presentación, independiente del buscador y de la instalación de cada centro. Los ejemplos usan datos ficticios y no crean reservas.

Con Node 24 actualizado y Bun, ejecuta desde la raíz del repositorio:

```sh
bun install --frozen-lockfile
bun run --cwd apps/landing dev
bun run --cwd apps/landing e2e
bun run --cwd apps/landing build
```

Las pruebas necesitan Chromium de Playwright. Publica el contenido de `apps/landing/dist` en la raíz de un sitio estático. No necesita servidor de aplicaciones ni base de datos.

Cuando el buscador esté publicado, define `PUBLIC_CLOUD_URL` con su URL HTTPS al compilar. Sin esa variable, la página dirige a la guía de vinculación. Los enlaces al software apuntan al repositorio público actual en GitHub.
