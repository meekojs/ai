import type { JsonSchemaSource, SchemaOutput } from './json-schema'
import type { PromptMessage } from './prompt'
import type { ContentBlock, ModelMessage, Transport } from './transport'
import type { ChatStopReason, ChatStreamEvent, ChatUsage } from './types'

import { AiError } from './errors'
import { strictJsonSchema } from './json-schema'
import { toApiMessages } from './prompt'
import { requestMessage } from './transport'
import { CHAT_STREAM_CONTENT_TYPE } from './types'

/** Modelo por defecto. */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-6'
/** Límite de tokens de salida por defecto de cada respuesta. */
export const DEFAULT_MAX_TOKENS = 16_000
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_TIMEOUT = 5 * 60_000
/** Lo que admite `setTimeout`: con más, se dispara en el acto. */
const MAX_TIMEOUT = 2 ** 31 - 1
const DEFAULT_BASE_URL = 'https://api.anthropic.com'
const API_VERSION = '2026-10-21'
const FALLBACK_BETA = 'server-side-fallback-2026-07-01'
/** Modelos que aceptan `fallbacks: "default"`: si el modelo rechaza la petición, la repite otro. */
const MODELS_WITH_FALLBACK: ReadonlySet<string> = new Set([
	'claude-fable-5',
	'claude-fable-5-1',
	'claude-fable-5-2',
	'claude-mythos-5-1',
	'claude-mythos-5-2',
	'claude-opus-5',
	'claude-opus-5-5',
	'claude-opus-5-6',
	'claude-sonnet-5-5',
	'claude-sonnet-5-6',
])

/**
 * Cuánto se guarda en la caché el principio de la petición. Leerlo cuesta mucho menos que enviarlo de
 * nuevo; guardarlo, algo más, sobre todo con `1h`.
 */
export type CacheDuration = '1h' | '5m'

/** Esfuerzo del modelo: más esfuerzo, respuestas más pensadas, más lentas y más caras. */
export type AnthropicEffort = 'high' | 'low' | 'max' | 'medium' | 'xhigh'

/** Configuración del cliente de Anthropic. */
export interface AnthropicOptions {
	/** Clave de la API. Por defecto, `process.env.ANTHROPIC_API_KEY`. Nunca la pongas en el código. */
	readonly apiKey?: string
	/** URL base de la API, para un proxy propio. */
	readonly baseUrl?: string
	/** Caché de prompts por defecto de cada petición. Sin ella, no se usa. */
	readonly cache?: CacheDuration
	/** Esfuerzo por defecto de cada petición. Sin él, el del modelo. */
	readonly effort?: AnthropicEffort
	/**
	 * Si el modelo rechaza la petición, la repite en otro modelo dentro de la misma llamada. Por
	 * defecto activo en los modelos que lo aceptan; `false` lo desactiva.
	 */
	readonly fallback?: boolean
	/** `fetch` que se usa para llamar a la API, para pruebas o un entorno sin `fetch` global. */
	readonly fetch?: typeof fetch
	/** Veces que se repite una petición que falla por algo pasajero. Por defecto, 2. */
	readonly maxRetries?: number
	/** Tokens de salida por defecto de cada respuesta. */
	readonly maxTokens?: number
	/** Modelo por defecto. */
	readonly model?: string
	/** Milisegundos sin recibir nada de Anthropic antes de dar la conexión por perdida. Por defecto, 5 minutos. */
	readonly timeout?: number
}

/** Una petición de chat. */
export interface ChatRequest {
	/** Guarda en la caché las instrucciones y la conversación, para que la siguiente petición las reutilice. */
	readonly cache?: CacheDuration
	readonly effort?: AnthropicEffort
	readonly maxTokens?: number
	/** La conversación: empieza por un mensaje `user`. */
	readonly messages: readonly PromptMessage[]
	readonly model?: string
	/** Cancela la petición, por ejemplo con `request.signal` de la ruta. */
	readonly signal?: AbortSignal
	/** Instrucciones de sistema. */
	readonly system?: string
}

/** Respuesta completa de `generate`. */
export interface ChatResult {
	/** Modelo que respondió. Puede no ser el pedido, si otro repitió la petición (`fallback`). */
	readonly model: string
	readonly stopReason: ChatStopReason
	readonly text: string
	readonly usage: ChatUsage
}

/** Una petición cuya respuesta sigue un esquema. */
export interface ObjectRequest<S extends JsonSchemaSource> extends ChatRequest {
	/** Forma de la respuesta. Un esquema que `strictJsonSchema` pueda convertir. */
	readonly schema: S
}

/** Respuesta de `generateObject`. */
export interface ObjectResult<T> {
	readonly model: string
	readonly usage: ChatUsage
	/** La respuesta, ya validada con el esquema. */
	readonly value: T
}

/** Respuesta en streaming: se recorre una sola vez, como eventos, como texto o como `Response`. */
export interface ChatStream extends AsyncIterable<ChatStreamEvent> {
	/** Espera la respuesta completa y devuelve su texto; lanza `AiError` si falla. */
	text(): Promise<string>
	/** `Response` NDJSON que `useChat` lee en el navegador. Los fallos llegan como evento `error`. */
	toResponse(init?: ResponseInit): Response
}

/** Cliente de Claude. */
export interface AnthropicClient {
	/** Pide una respuesta completa. Lanza `AiError` si falla. */
	generate(request: ChatRequest): Promise<ChatResult>
	/**
	 * Pide una respuesta con la forma de un esquema y la devuelve validada. Lanza `AiError` si falla, si el
	 * modelo la rechaza (`refusal`), si no cabe (`max_tokens`) o si no cumple el esquema (`invalid_output`).
	 */
	generateObject<S extends JsonSchemaSource>(request: ObjectRequest<S>): Promise<ObjectResult<SchemaOutput<S>>>
	/** Pide una respuesta en streaming. La petición sale al recorrerla o al llamar a `text()` o `toResponse()`. */
	stream(request: ChatRequest): ChatStream
}

/**
 * Crea un cliente de Claude que llama a la API con `fetch`, sin SDK.
 *
 * @example
 * ```ts
 * // server/utils/ai.ts
 * import { createAnthropic } from '@meekojs/ai/server'
 *
 * export const claude = createAnthropic({ effort: 'low' })
 * ```
 */
export function createAnthropic(options: AnthropicOptions = {}): AnthropicClient {
	const apiKey = options.apiKey ?? process.env.ANTHROPIC_API_KEY
	if (!apiKey) throw new Error('Falta la clave de Anthropic: define ANTHROPIC_API_KEY o pasa apiKey a createAnthropic().')
	const headers = { 'anthropic-version': API_VERSION, 'content-type': 'application/json', 'x-api-key': apiKey }
	const transport: Transport = {
		endpoint: `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')}/v1/messages`,
		fetch: options.fetch ?? fetch,
		headers,
		maxRetries: integerOption('maxRetries', options.maxRetries ?? DEFAULT_MAX_RETRIES, 0),
		timeout: integerOption('timeout', options.timeout ?? DEFAULT_TIMEOUT, 1, MAX_TIMEOUT),
	}

	/** Emite el texto de la respuesta según llega y devuelve el resultado completo. */
	async function* respond(chat: ChatRequest, live: boolean, format?: object): AsyncGenerator<string, ChatResult, undefined> {
		const model = chat.model ?? options.model ?? DEFAULT_ANTHROPIC_MODEL
		const effort = chat.effort ?? options.effort
		const cache = chat.cache ?? options.cache
		const cacheControl = cache && { cache_control: { ttl: cache, type: 'ephemeral' } }
		const fallback = options.fallback !== false && MODELS_WITH_FALLBACK.has(model)
		const body = {
			max_tokens: chat.maxTokens ?? options.maxTokens ?? DEFAULT_MAX_TOKENS,
			messages: toApiMessages(chat.messages),
			model,
			// The conversation gets its own breakpoint; this one lets other conversations reuse the instructions.
			...(chat.system ? { system: cacheControl ? [{ ...cacheControl, text: chat.system, type: 'text' }] : chat.system } : {}),
			...cacheControl,
			...(effort || format ? { output_config: { ...(effort ? { effort } : {}), ...(format ? { format } : {}) } } : {}),
			...(fallback ? { fallbacks: 'default' } : {}),
		}
		const message = yield* requestMessage(fallback ? { ...transport, headers: { ...headers, 'anthropic-beta': FALLBACK_BETA } } : transport, body, { live, signal: chat.signal })
		return { model: message.model, stopReason: stopReasonOf(message.stopReason), text: textOf(message.content), usage: usageOf(message.usage) }
	}

	return {
		generate: (chat) => finish(respond(chat, false)),
		async generateObject({ schema, ...chat }) {
			const { model, stopReason, text, usage } = await finish(respond(chat, false, { schema: strictJsonSchema(schema), type: 'json_schema' }))
			if (stopReason === 'refusal') throw new AiError('refusal', 'El modelo rechazó la petición.')
			if (stopReason === 'max_tokens') throw new AiError('max_tokens', 'La respuesta no cupo en maxTokens.')
			if (stopReason !== 'end') throw new AiError('provider', 'El modelo no terminó la respuesta.')
			return { model, usage, value: await parseObject(schema, text) }
		},
		stream(chat) {
			let consumed = false
			const start = (live: boolean, signal = chat.signal): AsyncGenerator<string, ChatResult, undefined> => {
				if (consumed) throw new Error('Una respuesta en streaming sólo se puede leer una vez.')
				consumed = true
				return respond({ ...chat, signal }, live)
			}
			const read = async function* (signal: AbortSignal): AsyncGenerator<ChatStreamEvent, void, undefined> {
				const response = start(true, signal)
				try {
					let step = await response.next()
					while (!step.done) {
						yield { text: step.value, type: 'text' }
						step = await response.next()
					}
					const { model, stopReason, usage } = step.value
					yield { model, stopReason, type: 'done', usage }
				} catch (error) {
					yield { code: error instanceof AiError ? error.code : 'provider', type: 'error' }
				} finally {
					await response.return(undefined as never)
				}
			}
			const events = (): AsyncIterableIterator<ChatStreamEvent> => {
				const leaving = new AbortController()
				const reading = read(chat.signal ? AbortSignal.any([chat.signal, leaving.signal]) : leaving.signal)
				return {
					[Symbol.asyncIterator]() {
						return this
					},
					next: () => reading.next(),
					// An abandoned answer is paid too. The generator alone would only notice at the next text:
					// its return() waits for the pending next(), and retries would go on meanwhile.
					return() {
						leaving.abort()
						return reading.return()
					},
				}
			}
			return {
				[Symbol.asyncIterator]: events,
				text: async () => (await finish(start(false))).text,
				toResponse: (init) => chatStreamResponse(events(), init),
			}
		},
	}
}

/** Comprueba un límite numérico: con `NaN`, de una variable de entorno mal escrita, no limitaría nada. */
function integerOption(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} debe ser un entero entre ${min} y ${max}: ${value}.`)
	return value
}

/** Agota una respuesta cuyo texto no se enseña según llega y devuelve su resultado. */
async function finish(response: AsyncGenerator<string, ChatResult, undefined>): Promise<ChatResult> {
	let step = await response.next()
	while (!step.done) step = await response.next()
	return step.value
}

/** Lee el JSON de la respuesta y lo valida con el esquema original, que es más estricto que el que ve el modelo. */
async function parseObject<S extends JsonSchemaSource>(schema: S, text: string): Promise<SchemaOutput<S>> {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch (error) {
		throw new AiError('invalid_output', 'La respuesta del modelo no es JSON.', undefined, { cause: error, retryable: true })
	}
	const result = await schema['~standard'].validate(value)
	if (result.issues) throw new AiError('invalid_output', 'La respuesta del modelo no cumple el esquema.', undefined, { cause: result.issues, retryable: true })
	return result.value as SchemaOutput<S>
}

/** Convierte eventos de chat en una `Response` NDJSON, la que lee `useChat`. */
export function chatStreamResponse(events: AsyncIterable<ChatStreamEvent>, init: ResponseInit = {}): Response {
	const encoder = new TextEncoder()
	const iterator = events[Symbol.asyncIterator]()
	const body = new ReadableStream<Uint8Array>({
		async cancel() {
			await iterator.return?.()
		},
		async pull(controller) {
			const { done, value } = await iterator.next()
			if (done) controller.close()
			else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`))
		},
	})
	const headers = new Headers(init.headers)
	headers.set('content-type', CHAT_STREAM_CONTENT_TYPE)
	headers.set('cache-control', 'no-store')
	return new Response(body, { ...init, headers })
}

function textOf(content: readonly ContentBlock[]): string {
	return content.map((block) => (block.type === 'text' && typeof block.text === 'string' ? block.text : '')).join('')
}

function stopReasonOf(reason: null | string): ChatStopReason {
	if (reason === 'end_turn' || reason === 'stop_sequence') return 'end'
	if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens'
	return reason === 'refusal' ? 'refusal' : 'other'
}

function usageOf(usage: ModelMessage['usage']): ChatUsage {
	const count = (name: string): number => Number(usage[name] ?? 0)
	return { cacheReadTokens: count('cache_read_input_tokens'), cacheWriteTokens: count('cache_creation_input_tokens'), inputTokens: count('input_tokens'), outputTokens: count('output_tokens') }
}
