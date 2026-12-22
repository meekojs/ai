# @meekojs/ai

Chat con Claude para Meeko: cliente de servidor y `useChat` en el navegador. Privado y en desarrollo (0.x); el uso está en [README.md](README.md). Repositorio de un solo paquete, sin workspace; antes vivía en el [monorepo de Meeko](https://github.com/meekojs/meeko).

No hay `publish.yml`: el paquete sigue `private: true` y publicarlo lo decide Diego.

## Comandos

Requiere Node.js 24+ y pnpm 12.14.0.

- `pnpm install`, `pnpm build` (`dist/`), `pnpm check`, `pnpm lint`, `pnpm format:check`.
- `pnpm test`; una sola prueba: `node --import tsx --test tests/<archivo>.test.ts`. Sin red: simulan `fetch`. Auxiliares en `tests/helpers.ts`.

## Reglas

- Dos entradas separadas: `@meekojs/ai` (navegador: `use-chat.ts`) y `@meekojs/ai/server` (`anthropic.ts`, `json-schema.ts` y `untrusted.ts`). La entrada del navegador nunca importa la del servidor: la clave de la API no puede llegar al bundle.
- `fetch` nativo, sin SDK ni dependencias. Sólo Anthropic.
- Los identificadores de modelo y los parámetros de la API se comprueban en la documentación de Anthropic, no de memoria.
- Propaga la señal de cancelación hasta la petición al modelo: una respuesta abandonada también se paga.
- TypeScript, identificadores en inglés y JSDoc público en español. Los imports relativos en `src/` no llevan `.js`. No edites `dist/`.
- `@meekojs/meeko` es peer y devDependency: si usas algo nuevo del núcleo, sube el mínimo del peer. `core-main.yml` prueba cada día contra su `main`.

## Git

Conventional Commits en español e imperativo. Cada tarea termina con su PR en verde hacia `main`; no crees etiquetas ni publiques en npm sin autorización de Diego. Las incidencias viven en [meekojs/meeko](https://github.com/meekojs/meeko/issues).
