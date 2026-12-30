# @meekojs/ai

Chat con Claude para Meeko: cliente de servidor y `useChat` en el navegador. Privado y en desarrollo (0.x); el uso está en [README.md](README.md). Repositorio de un solo paquete, sin workspace; antes vivía en el [monorepo de Meeko](https://github.com/meekojs/meeko).

No hay `publish.yml`: el paquete sigue `private: true` y publicarlo lo decide Diego.

## Comandos

Requiere Bun 1.5.0 y Node.js 24+: Bun instala, construye, comprueba los tipos y ejecuta las pruebas unitarias; ESLint y Prettier usan Node.js.

- `bun install`, `bun run build` (`meeko build-module`, a `dist/`), `bun run check`, `bun run lint`, `bun run format:check`. Con `run`: `bun build` y `bun test` son órdenes propias de Bun, no los scripts.
- `bun run check:api` prueba el paquete contra la API real. Gasta dinero: solo con permiso de Diego, nunca en la CI. `bun run check:api tools cache` hace solo esas comprobaciones.
- `bun run test`; una sola prueba: `bun test tests/<archivo>.test.ts`. También pasan con `node --import tsx --test`, que es como las ejecuta `core-main.yml`. Sin red: simulan `fetch`. Auxiliares en `tests/helpers.ts`.

## Reglas

- Dos entradas separadas: `@meekojs/ai` (navegador: `use-chat.ts`) y `@meekojs/ai/server` (lo que exporta `server.ts`). La entrada del navegador nunca importa la del servidor: la clave de la API no puede llegar al bundle.
- `fetch` nativo, sin SDK ni dependencias. Sólo Anthropic.
- Los identificadores de modelo y los parámetros de la API se comprueban en la documentación de Anthropic, no de memoria.
- Lo que responde el modelo vuelve sin cambios en la vuelta siguiente (`replayable` en `turn.ts`): la API rechaza una conversación cuyo principio cambió.
- Propaga la señal de cancelación hasta la petición al modelo: una respuesta abandonada también se paga.
- TypeScript, identificadores en inglés y JSDoc público en español. Los imports relativos en `src/` no llevan `.js`. No edites `dist/`.
- Los avisos de Dependabot no leen `bun.lock`: `audit.yml` ejecuta cada día `bun audit` y falla con una vulnerabilidad alta o crítica.
- `@meekojs/meeko` es peer y devDependency: si usas algo nuevo del núcleo, sube el mínimo del peer. `core-main.yml` prueba cada día contra su `main`.

## Git

Conventional Commits en español e imperativo. Cada tarea termina con su PR en verde hacia `main`; no crees etiquetas ni publiques en npm sin autorización de Diego. Las incidencias de este paquete viven [aquí](https://github.com/meekojs/ai/issues) y las del núcleo, en [meekojs/meeko](https://github.com/meekojs/meeko/issues); todas se planifican en el tablero «MeekoJS» con el skill `meeko-feedback`.
