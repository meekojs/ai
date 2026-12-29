import type { JsonSchemaSource, SchemaOutput } from './json-schema'
import type { PromptMessage } from './prompt'
import type { ChatTool } from './tools'
import type { ContentBlock, MessageDraft, MessagePiece, ModelMessage, Transport } from './transport'
import type { ChatSource, ChatStopReason, ChatStreamEvent, ChatUsage } from './types'
import type { ChatSpend } from './usage'

import { AiError } from './errors'
import { strictJsonSchema } from './json-schema'
import { toApiMessages } from './prompt'
import { eventData, runTools } from './tools'
import { canceled, requestMessage } from './transport'
import { answerOf, hasPendingServerTool, lastTextOf, replayable, sourcesOf } from './turn'
import { CHAT_STREAM_CONTENT_TYPE } from './types'
import { addUsage, NO_USAGE, spendsOf } from './usage'

/** Modelo por defecto. */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-opus-5-6'
/** Límite de tokens de salida por defecto de cada respuesta. */
export const DEFAULT_MAX_TOKENS = 16_000
/** Vueltas por defecto de una respuesta con herramientas. */
export const DEFAULT_MAX_ROUNDS = 8
const DEFAULT_MAX_RETRIES = 2
const DEFAULT_TIMEOUT = 5 * 60_000
/** Acompaña a los últimos resultados: sin este aviso, el modelo intenta seguir usando herramientas y divaga. */
const CLOSING_NOTE = 'Ya no puedes usar más herramientas. Responde ahora, en el idioma del usuario, con lo que has averiguado, y di lo que te haya faltado.'
/** Tu ruta guarda solo el texto de cada respuesta: sin este aviso, el modelo cree que se la inventó y se desdice. */
const HISTORY_NOTE = 'De tus respuestas anteriores en esta conversación solo ves el texto, no las herramientas que usaste para darlas. Que no las veas no significa que no las usaras: no te desdigas por eso.'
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
	/**
	 * Recibe los fallos de tu propio código que no llegan a quien llama: los de una herramienta, los
	 * de `onSpend` y, en `stream`, los de `onRound`. Por defecto, `console.error`.
	 */
	readonly onError?: (error: unknown) => void
	/** Milisegundos sin recibir nada de Anthropic antes de dar la conexión por perdida. Por defecto, 5 minutos. */
	readonly timeout?: number
}

/** Una vuelta terminada: una respuesta del modelo, que pide herramientas o cierra la conversación. */
export interface ChatRound {
	readonly model: string
	/** Número de la vuelta, desde 1. */
	readonly round: number
	/** Consumo de esta vuelta, con los intentos que hubo que repetir y los modelos que rechazaron. */
	readonly usage: ChatUsage
}

/** Una petición de chat. */
export interface ChatRequest {
	/** Guarda en la caché las instrucciones y la conversación, para que la siguiente petición las reutilice. */
	readonly cache?: CacheDuration
	readonly effort?: AnthropicEffort
	/**
	 * Vueltas como máximo con `tools`: cada una es una petición, y se paga. En la última el modelo ya no
	 * puede usar herramientas y responde con lo que tenga. Por defecto, 8.
	 */
	readonly maxRounds?: number
	/** Tokens de salida de cada vuelta. */
	readonly maxTokens?: number
	/** La conversación: empieza por un mensaje `user`. */
	readonly messages: readonly PromptMessage[]
	readonly model?: string
	/**
	 * Se llama tras cada vuelta con respuesta, aunque sea un rechazo o venga cortada; no si la petición falla. Sirve para cortar
	 * por coste: con `'stop'`, la siguiente vuelta es la última. Para apuntar el consumo, usa `onSpend`.
	 */
	readonly onRound?: (round: ChatRound) => 'stop' | Promise<'stop' | undefined | void> | undefined | void
	/**
	 * Se llama con lo que gastó cada modelo en cada petición a la API, también si falla, se cancela o el visitante se va a
	 * media respuesta. No se espera a que termine, y si falla, la respuesta sigue.
	 */
	readonly onSpend?: (spend: ChatSpend) => Promise<void> | void
	/** Cancela la petición, por ejemplo con `request.signal` de la ruta. */
	readonly signal?: AbortSignal
	/** Instrucciones de sistema. */
	readonly system?: string
	/** Herramientas que puede usar el modelo. Mantén el orden entre peticiones: cambiarlo invalida la caché. */
	readonly tools?: readonly ChatTool[]
}

/** Respuesta completa de `generate`. */
export interface ChatResult {
	/** Modelo que respondió. Puede no ser el pedido, si otro repitió la petición (`fallback`). */
	readonly model: string
	/** Páginas que cita la respuesta o que abrió `webFetch`. Enséñalas junto al texto. */
	readonly sources: readonly ChatSource[]
	readonly stopReason: ChatStopReason
	/** La respuesta. Con herramientas, sin los comentarios anteriores a la última. */
	readonly text: string
	/**
	 * Consumo de todas las vueltas, aunque respondiera más de un modelo: para calcular el dinero, usa `onSpend`.
	 * Si se cortó algún intento, incluye su estimación.
	 */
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
	readonly sources: readonly ChatSource[]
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

/** Lo que emite una respuesta mientras llega: texto, o un dato para el navegador. */
type ReplyPiece = string | { readonly data: unknown }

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

	const onError = options.onError ?? ((error: unknown) => console.error('[@meekojs/ai]', error))
	/** Avisa de un fallo del código propio. Si el aviso falla, la respuesta sigue. */
	const report = (error: unknown): void => {
		void (async () => onError(error))().catch(() => {})
	}

	/** Emite el texto de la respuesta según llega y devuelve el resultado completo, tras las vueltas que hagan falta. */
	async function* respond(chat: ChatRequest, live: boolean, format?: object): AsyncGenerator<ReplyPiece, ChatResult, undefined> {
		const { maxRounds = DEFAULT_MAX_ROUNDS, signal = new AbortController().signal, tools = [] } = chat
		integerOption('maxRounds', maxRounds, 1)
		const model = chat.model ?? options.model ?? DEFAULT_ANTHROPIC_MODEL
		const effort = chat.effort ?? options.effort
		const cache = chat.cache ?? options.cache
		const cacheControl = cache && { cache_control: { ttl: cache, type: 'ephemeral' } }
		const fallback = options.fallback !== false && MODELS_WITH_FALLBACK.has(model)
		const messages = toApiMessages(chat.messages)
		// Also in the first message: instructions that change later would leave the cached conversation unusable.
		const system = [chat.system, tools.length > 0 && HISTORY_NOTE].filter(Boolean).join('\n\n')
		const request = {
			max_tokens: chat.maxTokens ?? options.maxTokens ?? DEFAULT_MAX_TOKENS,
			// The conversation only grows: the API rejects one whose earlier messages, tools or instructions change.
			messages,
			model,
			// The conversation gets its own breakpoint; this one lets other conversations reuse the instructions.
			...(system ? { system: cacheControl ? [{ ...cacheControl, text: system, type: 'text' }] : system } : {}),
			...cacheControl,
			...(effort || format ? { output_config: { ...(effort ? { effort } : {}), ...(format ? { format } : {}) } } : {}),
			...(fallback ? { fallbacks: 'default' } : {}),
			...(tools.length > 0 ? { tools: tools.map(({ definition }) => definition) } : {}),
		}
		const route = fallback ? { ...transport, headers: { ...headers, 'anthropic-beta': FALLBACK_BETA } } : transport
		const present = piecePresenter(tools)
		const turn: ContentBlock[] = []
		let usage = NO_USAGE
		let container: string | undefined
		let last = false
		let spent = NO_USAGE
		const onAttempt = (attempt: MessageDraft): void => {
			try {
				for (const spend of spendsOf(attempt)) {
					spent = addUsage(spent, spend.usage)
					void (async () => chat.onSpend?.(spend))().catch(report)
				}
			} catch (error) {
				// The answer is already paid for: a count that cannot be read must not lose it.
				report(error)
			}
		}
		for (let round = 1; ; round++) {
			last ||= round >= maxRounds
			const closing = last && tools.length > 0
			spent = NO_USAGE
			const message: ModelMessage = yield* present(
				requestMessage(
					route,
					{
						...request,
						...(container ? { container } : {}),
						...(closing ? { tool_choice: { type: 'none' } } : {}),
						// Changing `tool_choice` leaves the cached conversation unusable: saving it again would only cost more.
						...(closing && round > 1 ? { cache_control: undefined } : {}),
					},
					{ live, onAttempt, signal },
				),
			)
			const content = replayable(message.content)
			turn.push(...content)
			usage = addUsage(usage, spent)
			container = message.container ?? container
			const decision: 'stop' | undefined | void = await chat.onRound?.({ model: message.model, round, usage: spent })
			// Any other reason may leave a call cut halfway: running it is not safe.
			const calls = message.stopReason === 'tool_use' ? content.filter(({ type }) => type === 'tool_use') : []
			if (last || (calls.length === 0 && message.stopReason !== 'pause_turn')) {
				return { model: message.model, sources: sourcesOf(turn), stopReason: stopReasonOf(message.stopReason), text: format ? lastTextOf(turn) : answerOf(turn), usage }
			}
			last = decision === 'stop'
			// Before running anything: a tool may charge or send, and nobody is waiting for the answer anymore.
			if (signal.aborted) throw canceled()
			messages.push({ content, role: 'assistant' })
			if (calls.length === 0) continue
			const results = yield* withEvents((emit) => unlessCanceled(runTools(calls, tools, { emit, signal }, report), signal), report)
			last ||= round + 1 >= maxRounds
			messages.push({ content: last && !hasPendingServerTool(content) ? [...results, { text: CLOSING_NOTE, type: 'text' }] : results, role: 'user' })
		}
	}

	return {
		generate: (chat) => finish(respond(chat, false)),
		async generateObject({ schema, ...chat }) {
			const { model, sources, stopReason, text, usage } = await finish(respond(chat, false, { schema: strictJsonSchema(schema), type: 'json_schema' }))
			if (stopReason === 'refusal') throw new AiError('refusal', 'El modelo rechazó la petición.')
			if (stopReason === 'max_tokens') throw new AiError('max_tokens', 'La respuesta no cupo en maxTokens.')
			if (stopReason !== 'end') throw new AiError('provider', 'El modelo no terminó la respuesta.')
			return { model, sources, usage, value: await parseObject(schema, text) }
		},
		stream(chat) {
			let consumed = false
			const start = (live: boolean, signal = chat.signal): AsyncGenerator<ReplyPiece, ChatResult, undefined> => {
				if (consumed) throw new Error('Una respuesta en streaming sólo se puede leer una vez.')
				consumed = true
				return respond({ ...chat, signal }, live)
			}
			const read = async function* (signal: AbortSignal): AsyncGenerator<ChatStreamEvent, void, undefined> {
				const response = start(true, signal)
				try {
					let step = await response.next()
					while (!step.done) {
						yield typeof step.value === 'string' ? { text: step.value, type: 'text' } : { data: step.value.data, type: 'data' }
						step = await response.next()
					}
					const { model, sources, stopReason, usage } = step.value
					yield { model, sources, stopReason, type: 'done', usage }
				} catch (error) {
					if (!(error instanceof AiError)) report(error)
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

/** Espera un trabajo, o falla en cuanto se cancela la petición: una herramienta puede no atender a su señal. */
function unlessCanceled<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const cancel = (): void => reject(canceled())
		if (signal.aborted) cancel()
		signal.addEventListener('abort', cancel, { once: true })
		void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
	})
}

/** Comprueba un límite numérico: con `NaN`, de una variable de entorno mal escrita, no limitaría nada. */
function integerOption(name: string, value: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`${name} debe ser un entero entre ${min} y ${max}: ${value}.`)
	return value
}

/** Agota una respuesta cuyo texto no se enseña según llega y devuelve su resultado. */
async function finish(response: AsyncGenerator<ReplyPiece, ChatResult, undefined>): Promise<ChatResult> {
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

/**
 * Prepara lo que se emite de cada vuelta. Avisa de las herramientas que lo piden y separa con una línea en
 * blanco el texto de antes y de después, que si no llegaría pegado («Voy a mirarlo.Tu pedido salió ayer»).
 * Recuerda lo emitido de una vuelta a otra.
 */
function piecePresenter(tools: readonly ChatTool[]): (pieces: AsyncGenerator<MessagePiece, ModelMessage, undefined>) => AsyncGenerator<ReplyPiece, ModelMessage, undefined> {
	let started = false
	let pending = false
	return async function* (pieces) {
		try {
			let step = await pieces.next()
			for (; !step.done; step = await pieces.next()) {
				const piece = step.value
				if (typeof piece === 'string') {
					yield pending ? `\n\n${piece}` : piece
					started = true
					pending = false
					continue
				}
				pending = started
				const announce = tools.find(({ definition }) => definition.name === piece.name)?.announce
				if (announce !== undefined) yield { data: announce }
			}
			return step.value
		} finally {
			await pieces.return(undefined as never)
		}
	}
}

/** Espera un trabajo y emite mientras tanto lo que envíe. Lo que envíe después de terminar se pierde. */
async function* withEvents<T>(work: (emit: (data: unknown) => void) => Promise<T>, report: (error: unknown) => void): AsyncGenerator<{ readonly data: unknown }, T, undefined> {
	const queue: { data: unknown }[] = []
	let done = false
	let wake = (): void => {}
	const emit = (data: unknown): void => {
		if (done) return
		try {
			queue.push({ data: eventData(data) })
			wake()
		} catch (error) {
			// Not the tool's failure: told so, the model might repeat a charge that did go through.
			report(error)
		}
	}
	const result = work(emit).finally(() => {
		done = true
		wake()
	})
	// If the reader leaves while an event is being shown, nobody awaits it anymore.
	result.catch(() => {})
	for (;;) {
		while (queue.length > 0) yield queue.shift()!
		if (done) return result
		await new Promise<void>((resolve) => (wake = resolve))
	}
}

function stopReasonOf(reason: null | string): ChatStopReason {
	if (reason === 'end_turn' || reason === 'stop_sequence') return 'end'
	if (reason === 'max_tokens' || reason === 'model_context_window_exceeded') return 'max_tokens'
	return reason === 'refusal' ? 'refusal' : 'other'
}
