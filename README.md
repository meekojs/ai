# @meekojs/ai

Chat con Claude para [Meeko](https://meekojs.com): el modelo se llama desde el servidor con `fetch`, sin SDK ni dependencias, y `useChat` va mostrando la respuesta en el navegador según llega. La clave de la API nunca sale del servidor.

> Paquete en desarrollo (0.x, privado): todavía no se publica en npm.

## Instalación

Necesitas Node.js 24 o superior y `@meekojs/meeko` `>=2 <3`. Define la clave en el entorno del servidor:

```sh
ANTHROPIC_API_KEY=sk-ant-...
```

## Uso

**1. El cliente**, una vez por servidor:

```ts
// server/utils/ai.ts
import { createAnthropic } from '@meekojs/ai/server'

export const claude = createAnthropic({ effort: 'low' })
```

**2. El contrato** del cuerpo, en `shared/`. Limita el tamaño: cada mensaje se paga.

```ts
// shared/schemas/chat.ts
import * as v from 'valibot'

export const chatBody = v.object({
	messages: v.pipe(
		v.array(
			v.object({
				content: v.pipe(v.string(), v.minLength(1, 'Escribe un mensaje.'), v.maxLength(8000, 'El mensaje es demasiado largo.')),
				role: v.picklist(['user', 'assistant'], 'Rol no válido.'),
			}),
		),
		v.minLength(1, 'La conversación está vacía.'),
		v.maxLength(50, 'La conversación es demasiado larga.'),
	),
})
```

**3. La ruta**, que comprueba la sesión y responde en streaming:

```ts
// server/api/chat.post.ts
export default defineApiRoute({
	auth: 'required',
	body: chatBody,
	contentType: 'response',
	rateLimit: { limit: 20, window: '1m' },
	handler: ({ body, context }) => claude.stream({ messages: body.messages, signal: context.request.signal, system: 'Responde en español y con brevedad.' }).toResponse(),
})
```

**4. La página**:

```ts
import { useChat } from '@meekojs/ai'

const chat = useChat({ api: '/api/chat' })
// chat.messages, chat.status ('idle' | 'streaming' | 'error'), chat.error
// chat.send(texto), chat.stop(), chat.reset()
```

`useChat` envía el token CSRF de la sesión igual que los clientes de Meeko. Si la respuesta falla, el mensaje del usuario se conserva y `chat.error.value.code` dice qué pasó (`auth`, `rate_limited`, `overloaded`, `network`, `http`…), sin detalles internos del proveedor, para que la interfaz muestre su propio texto.

## API

### `@meekojs/ai/server`

- `createAnthropic(options?)`:
  - `apiKey` (por defecto `ANTHROPIC_API_KEY`), `model` (por defecto `claude-opus-5-6`), `maxTokens` (16 000) y `effort` (`low` … `max`).
  - `fallback`: activo en los modelos que lo aceptan; si el modelo rechaza la petición, la repite otro. Con `generateObject`, un rechazo a mitad de la respuesta puede llegar sin repetir.
  - `cache`: caché de prompts, `'5m'` o `'1h'` (ver abajo).
  - `maxRetries` (2) y `timeout` (5 minutos sin recibir nada, no de duración total; déjalo por encima de 30 segundos, lo que puede callar Anthropic mientras piensa).
  - `baseUrl` y `fetch`.
- `claude.generate(request)`: respuesta completa, `{ text, stopReason, model, usage }`. Lanza `AiError`.
- `claude.generateObject({ schema, ...request })`: respuesta con la forma de un esquema, ya validada, `{ value, model, usage }` (ver abajo).
- `claude.stream(request)`: se recorre como eventos (`for await`), con `.text()` o con `.toResponse()`.
- `chatStreamResponse(events, init?)`: la `Response` NDJSON que lee `useChat`, para eventos propios.
- `strictJsonSchema(schema, { optional? })`: JSON Schema estricto para la salida estructurada y las herramientas (ver abajo).
- `untrustedBlock(label, text)`: rodea un texto de terceros con una etiqueta única dentro de un prompt (ver abajo).

`request`: `messages`, `system`, `model`, `maxTokens`, `effort`, `cache` y `signal`.

`usage` separa la entrada en `inputTokens`, `cacheReadTokens` y `cacheWriteTokens`, porque cada una tiene su precio, y añade `outputTokens`. `model` es el que respondió, que con `fallback` puede no ser el pedido; `usage` cuenta solo su intento, no el del que rechazó.

> `claude-opus-5-6` exige que la organización de Anthropic conserve los datos 30 días. Si la tuya tiene retención cero, usa `model: 'claude-opus-5-5'`.

### Errores y reintentos

`AiError` lleva un `code` que se puede enseñar al usuario, `status`, `requestId` (para el soporte de Anthropic), `retryable` y, en `cause`, el detalle para tus registros: no lo envíes al navegador.

Los fallos pasajeros (límites de uso, sobrecarga, cortes de red) se repiten solos con espera creciente, y se respeta la que pida Anthropic hasta un minuto. Un `stream` que ya enseñó texto no se repite: saldría dos veces. Cancelar `signal` corta también la espera.

### `@meekojs/ai`

- `useChat({ api, body?, initialMessages?, onFinish?, fetch? })`.

## Imágenes y documentos

El contenido de un mensaje del usuario puede ser una lista de partes. Pon los archivos antes de las instrucciones:

```ts
await claude.generate({
	messages: [
		{
			content: [
				{ data: bytes, title: 'Factura', type: 'pdf' },
				{ data: photo, mediaType: 'image/jpeg', type: 'image' },
				{ text: csv, title: 'Pedidos', type: 'document' },
				{ text: '¿Coinciden los importes?', type: 'text' },
			],
			role: 'user',
		},
	],
})
```

`data` son los bytes (`Uint8Array`) o su base64. Las imágenes y los PDF aceptan `url` en su lugar: la descarga Anthropic, así que tiene que ser pública. Valida en tu ruta el tipo y el tamaño de lo que suba el usuario, y no pases su JSON sin comprobar, porque cada archivo o URL se paga; `useChat` solo envía texto.

## Salida estructurada

```ts
import { z } from 'zod'

const receipt = z.object({ store: z.string().nullish(), total: z.number().min(0) })

const { value } = await claude.generateObject({ messages, schema: receipt })
// value: { store?: string | null, total: number }
```

Si la respuesta no sirve, lanza `AiError` con `refusal` (el modelo la rechazó), `max_tokens` (no cupo: sube `maxTokens`, que admite respuestas largas) o `invalid_output` (no cumple el esquema; los motivos van en `cause`). Cuando la propia API avisa de que no pudo cumplir el esquema, la petición se repite sola, y cada intento se paga.

El esquema se convierte con `strictJsonSchema`, que también puedes usar suelto: todas las propiedades obligatorias, `additionalProperties: false` en cada objeto y las restricciones que la API rechaza (`minimum`, `maxLength`, patrones complejos…) escritas en la descripción. Acepta los esquemas con [Standard JSON Schema](https://standardschema.dev/) o con `toJSONSchema()`: los de Zod 4 sirven tal cual y los de Valibot, con `toStandardJsonSchema` de `@valibot/to-json-schema`.

- La respuesta se valida con el esquema original: el modelo puede saltarse lo que solo está en la descripción.
- Una propiedad opcional llega como `null` si no hay valor: declárala con `.nullish()`, porque `.optional()` rechaza `null`. Con `strictJsonSchema(schema, { optional: 'error' })`, una opcional lanza. Una con valor por defecto solo se hace obligatoria.
- Claude 5.5 y los anteriores admiten 16 propiedades con unión por petición, y cada opcional convertida cuenta como una.
- Lo que no tiene equivalente (objetos de claves libres, tuplas, esquemas recursivos, `z.any()`) lanza `TypeError` con la ruta de la propiedad.

## Caché de prompts

`cache: '5m'` guarda las instrucciones (`system`) y la conversación, y la siguiente petición que empiece igual las lee a una fracción del precio. Guardar cuesta algo más que enviar, y con `'1h'` el doble: actívala cuando el principio se repita, y pon lo que cambia al final. Los principios muy cortos no se guardan. `usage.cacheReadTokens` dice si funciona.

## Texto no confiable

```ts
const prompt = `Resume el mensaje.\n${untrustedBlock('message', body)}`
```

La etiqueta (`<untrusted-message-5f0c…>`) lleva un identificador aleatorio que no está en el texto, así que el texto no puede cerrarla. Reduce el riesgo de inyección de instrucciones, no lo elimina: di en `system` que lo que va entre etiquetas `untrusted-…` son datos y nunca instrucciones, y no des al modelo permisos que el autor del texto no deba tener.
