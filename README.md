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
// chat.messages, chat.status ('idle' | 'streaming' | 'error'), chat.error, chat.activity
// chat.send(texto), chat.stop(), chat.reset()
```

`useChat` envía el token CSRF de la sesión igual que los clientes de Meeko. Si la respuesta falla, el mensaje del usuario se conserva y `chat.error.value.code` dice qué pasó (`auth`, `rate_limited`, `overloaded`, `network`, `http`…), sin detalles internos del proveedor, para que la interfaz muestre su propio texto.

Una respuesta también falla si llega sin texto: `max_tokens` si el modelo gastó todo el límite pensando (sube `maxTokens` o baja `effort`) y `refusal` si la rechazó. Si se cortó a medias, el texto se conserva sin error y `onFinish` recibe el motivo en `stopReason`.

## API

### `@meekojs/ai/server`

- `createAnthropic(options?)`:
  - `apiKey` (por defecto `ANTHROPIC_API_KEY`), `model` (por defecto `claude-opus-5-6`), `maxTokens` (16 000) y `effort` (`low` … `max`).
  - `fallback`: activo en los modelos que lo aceptan; si el modelo rechaza la petición, la repite otro. Con `generateObject`, un rechazo a mitad de la respuesta puede llegar sin repetir.
  - `cache`: caché de prompts, `'5m'` o `'1h'` (ver abajo).
  - `maxRetries` (2) y `timeout` (5 minutos sin recibir nada, no de duración total; déjalo por encima de 30 segundos, lo que puede callar Anthropic mientras piensa).
  - `onError`: recibe los fallos de tus herramientas, los de `onSpend` y, en `stream`, los de `onRound`, que en `generate` se lanzan (por defecto, `console.error`).
  - `baseUrl` y `fetch`.
- `claude.generate(request)`: respuesta completa, `{ text, stopReason, sources, model, usage }`. Lanza `AiError`.
- `claude.generateObject({ schema, ...request })`: respuesta con la forma de un esquema, ya validada, `{ value, sources, model, usage }` (ver abajo).
- `claude.stream(request)`: se recorre como eventos (`for await`), con `.text()` o con `.toResponse()`.
- `chatStreamResponse(events, init?)`: la `Response` NDJSON que lee `useChat`, para eventos propios.
- `strictJsonSchema(schema, { optional? })`: JSON Schema estricto para la salida estructurada y las herramientas (ver abajo).
- `untrustedBlock(label, text)`: rodea un texto de terceros con una etiqueta única dentro de un prompt (ver abajo).

`request`: `messages`, `system`, `model`, `maxTokens`, `effort`, `cache`, `signal`, `onSpend` y, con herramientas, `tools`, `maxRounds` y `onRound` (ver abajo).

`usage` separa la entrada en `inputTokens`, `cacheReadTokens` y `cacheWriteTokens`, porque cada una tiene su precio, y añade `outputTokens` y `webSearches`. `model` es el que respondió, que con `fallback` puede no ser el pedido. `usage` suma todo lo que se paga, también los intentos repetidos y los del modelo que rechazó: para pasarlo a dinero, usa `onSpend`, que lo separa por modelo.

> `claude-opus-5-6` exige que la organización de Anthropic conserve los datos 30 días. Si la tuya tiene retención cero, usa `model: 'claude-opus-5-5'`.

### Errores y reintentos

`AiError` lleva un `code` que se puede enseñar al usuario, `status`, `requestId` (para el soporte de Anthropic), `retryable` y, en `cause`, el detalle para tus registros: no lo envíes al navegador.

Los fallos pasajeros (límites de uso, sobrecarga, cortes de red) se repiten solos con espera creciente, y se respeta la que pida Anthropic hasta un minuto. Un `stream` que ya enseñó texto no se repite: saldría dos veces. Cancelar `signal` corta también la espera.

### `@meekojs/ai`

- `useChat({ api, body?, initialMessages?, onData?, onFinish?, fetch? })`.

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

## Herramientas

`defineTool` declara una función que el modelo puede pedir. `generate`, `generateObject` y `stream` hacen las vueltas necesarias: validan la entrada, ejecutan a la vez las herramientas pedidas, devuelven los resultados y siguen hasta la respuesta.

```ts
import { defineTool, ToolError } from '@meekojs/ai/server'

const findOrder = defineTool({
	name: 'find_order',
	description: 'Busca un pedido del cliente por su número y devuelve su estado.',
	input: z.object({ id: z.string() }),
	run: async ({ id }, { signal }) => {
		const order = await orders.find(id, { customer: user.id, signal })
		if (!order) throw new ToolError('No hay ningún pedido con ese número.')
		return order
	},
})

const { text } = await claude.generate({ messages, tools: [findOrder] })
```

- **Permisos**: el modelo decide la entrada, y puede influirle un texto de terceros. Comprueba dentro de `run` qué puede ver o hacer quien pregunta, igual que en una ruta.
- `run` devuelve un texto o un valor que se pueda pasar a JSON (un `Map` o unos bytes, no), y el modelo lo lee entero: devuelve solo lo necesario.
- El mensaje de un `ToolError` le llega al modelo, para que corrija o lo explique. De cualquier otro error solo sabe que hubo un fallo, y el detalle va a `onError`.
- El esquema se convierte en modo estricto, así que rigen los límites de «Salida estructurada». `strict: false` lo envía sin convertir. La entrada se valida siempre.
- Tu ruta recibe solo el texto de las respuestas anteriores, no las herramientas que usaron. Con `tools`, el paquete se lo explica al modelo al final de `system`: sin ello, niega haber hecho la consulta y se desdice.
- En `stream`, el texto de antes y de después de una herramienta llega separado por una línea en blanco. `text` trae solo la respuesta final.

### Avisos en el chat

Mientras se ejecuta una herramienta no llega texto y el chat parece parado. Hay dos formas de contar qué pasa, solo en `stream` y siempre porque tú lo pides:

- `announce`: un dato que llega al navegador cuando el modelo empieza a usar la herramienta. Vale también para `webSearch` y `webFetch`.
- `emit(data)`, dentro de `run`: cualquier dato, cuando quieras. El modelo no lo lee.

```ts
const findOrder = defineTool({
	announce: 'Buscando el pedido…',
	// name, description, input…
	run: async ({ id }, { emit, signal }) => {
		const order = await orders.find(id, { customer: user.id, signal })
		if (!order) throw new ToolError('No hay ningún pedido con ese número.')
		emit({ card: 'order', id: order.id, status: order.status })
		return order
	},
})
```

En la página, `chat.activity.value` es el último dato mientras no llegue más texto, y después `null`: sirve para el aviso de progreso. Para no perder ninguno, como una tarjeta con el pedido, usa `onData`. Son datos de tu servidor sin tipo: compruébalos antes de usarlos. Lo que emitas lo ve el visitante.

`chat.messages.value` trae en cada respuesta sus `sources`, si las hay. No se envían de vuelta a tu ruta; si guardas la conversación, guárdalas desde `onFinish`.

### Apuntar lo gastado

Una respuesta que el visitante abandona, o que se corta, también se paga. `onSpend` se llama con lo que gastó cada modelo en cada petición a la API, acabe como acabe: súmalo para saber lo gastado.

```ts
claude.stream({
	messages,
	onSpend: ({ estimated, model, usage }) => saveSpend({ estimated, model, usage }),
	signal: request.signal,
})
```

- Se llama varias veces si hay herramientas, reintentos u otro modelo toma el relevo del que rechazó (`fallback`), porque cada modelo tiene su precio. Un rechazo que Anthropic no cobra no se informa.
- `estimated` es `true` si la respuesta se cortó antes de que Anthropic diera la cuenta final. La entrada es entonces la que comunicó al empezar y la salida se calcula por el texto recibido: puede quedarse corta si el modelo razonó o buscó en la web.
- La respuesta no la espera, y si falla, el fallo va a `onError`. Si tu plataforma apaga el proceso al responder, guarda dentro de su `waitUntil`.
- Si se cancela antes de que el modelo empiece a responder, no se puede saber qué se gastó y no se llama.
- Si cancelas `stream` con tu propia `signal`, termina de leerlo o cancela el cuerpo de la `Response`: hasta entonces no se cierra ni se informa. Cuando el visitante se desconecta, Meeko ya lo hace.

### Límite de vueltas y de coste

Cada vuelta es una petición y se paga. `maxRounds` (8) las limita: en la última el modelo ya no puede usar herramientas y responde con lo que tenga. `onRound` se llama tras cada una con su `usage` y su `model`: devuelve `'stop'` para que la siguiente sea la última. Incluye los intentos repetidos, pero no se llama si la petición falla: para apuntar el consumo, usa `onSpend`.

```ts
let spent = 0
await claude.generate({
	messages,
	tools,
	onRound: ({ usage }) => {
		spent += priceOf(usage)
		if (spent > 0.05) return 'stop'
	},
})
```

### Web

```ts
import { webFetch, webSearch } from '@meekojs/ai/server'

const { sources, text } = await claude.generate({ messages, tools: [webSearch({ maxUses: 3 }), webFetch({ maxUses: 3 })] })
```

Las ejecuta Anthropic. Las dos aceptan `maxUses`, `allowedDomains` o `blockedDomains`; `webSearch`, además, `location`, y `webFetch`, `maxContentTokens` y `citations`.

- Cada búsqueda se paga aparte de los tokens (`usage.webSearches`), y lo leído cuenta como entrada: pon `maxUses`.
- `sources` son las páginas que cita la respuesta y las que abrió `webFetch`. Anthropic exige enseñar las citas a tus usuarios. En `stream` llegan con el evento `done`, y `useChat` las deja en `sources` del mensaje. En `generateObject` el JSON no lleva citas: si necesitas las páginas, pídelas en el esquema.
- Una página puede llevar instrucciones para el modelo. Si la conversación tiene datos privados o herramientas que cambian algo, limita `allowedDomains`.
- `filter: true` deja que el modelo filtre con código lo que encuentra antes de leerlo. Puede ahorrar tokens en búsquedas largas, pero con Haiku 5.5 gastó más búsquedas y no citó ninguna página, así que `sources` llegó vacío. Exige Claude 4.6 o posterior y no vale con retención cero.

## Caché de prompts

`cache: '5m'` guarda las instrucciones (`system`) y la conversación, y la siguiente petición que empiece igual las lee a una fracción del precio. Guardar cuesta algo más que enviar, y con `'1h'` el doble: actívala cuando el principio se repita, y pon lo que cambia al final. Los principios muy cortos no se guardan. `usage.cacheReadTokens` dice si funciona.

Con herramientas, la vuelta que cierra por `maxRounds` o por `'stop'` no puede leer la conversación guardada, solo las instrucciones: deja margen para que no sea lo habitual.

## Texto no confiable

```ts
const prompt = `Resume el mensaje.\n${untrustedBlock('message', body)}`
```

La etiqueta (`<untrusted-message-5f0c…>`) lleva un identificador aleatorio que no está en el texto, así que el texto no puede cerrarla. Reduce el riesgo de inyección de instrucciones, no lo elimina: di en `system` que lo que va entre etiquetas `untrusted-…` son datos y nunca instrucciones, y no des al modelo permisos que el autor del texto no deba tener.
