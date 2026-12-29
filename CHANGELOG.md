# Cambios de Meeko AI

## 0.1.0 (sin publicar)

- Chat con Claude: `createAnthropic` en el servidor y `useChat` en el navegador, con `strictJsonSchema` para salidas estructuradas y `untrustedBlock` para texto de terceros.
- `claude.generateObject` devuelve la respuesta con la forma de un esquema, ya validada.
- Los fallos pasajeros se repiten solos (`maxRetries`) y una conexión callada se corta (`timeout`).
- Los mensajes del usuario admiten imágenes, PDF y documentos de texto, y `cache` activa la caché de prompts.
- `usage` incluye los tokens de caché, y `model`, el modelo que respondió.
- `AiError` añade `requestId`, `retryable`, `retryAfter` y el detalle de Anthropic en `cause`.
- El modelo por defecto es `claude-opus-5-6`.
- Herramientas con `defineTool`, en `generate`, `generateObject` y `stream`, con límite de vueltas (`maxRounds`) y corte por coste (`onRound`).
- Búsqueda y lectura de páginas web con `webSearch` y `webFetch`, y las páginas usadas en `sources`.
- `useChat` guarda en cada mensaje sus fuentes (`sources`) y muestra los datos de tus herramientas (`emit`, `announce`) en `activity` y `onData`.
- Si `onFinish` falla, `useChat` ya no da la respuesta por perdida, y `reset()` descarta lo que aún estaba llegando.
- `onSpend` informa de lo gastado en cada petición, también si la respuesta se cancela, falla o el visitante se va.
- Con herramientas, el modelo ya no niega haberlas usado en sus respuestas anteriores.
- `useChat` da un error si la respuesta llega sin texto, en vez de quedarse callado.
