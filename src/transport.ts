import { setTimeout as wait } from 'node:timers/promises'

import { AiError, httpError, streamError } from './errors'
import { readServerSentEvents } from './lines'
import { isToolBlock } from './turn'

const FIRST_RETRY_DELAY = 500
const MAX_RETRY_DELAY = 8_000
/** Si Anthropic pide esperar más, se falla ya: quien espera la respuesta no va a aguantar tanto. */
const MAX_RETRY_AFTER = 60_000
/** Milisegundos de margen para que Anthropic cierre una respuesta que ya terminó. */
const CLOSE_GRACE = 100

/** Cómo se llega a la API. */
export interface Transport {
	readonly endpoint: string
	readonly fetch: typeof fetch
	readonly headers: Readonly<Record<string, string>>
	readonly maxRetries: number
	/** Milisegundos sin recibir nada antes de dar la conexión por perdida. */
	readonly timeout: number
}

/** Bloque de contenido tal como lo escribe la API; solo se leen los campos que se conocen. */
export interface ContentBlock {
	readonly [field: string]: unknown
	readonly type: string
}

/** Mensaje completo del modelo, ya reunido a partir de sus eventos. */
export interface ModelMessage {
	/** Contenedor de Anthropic donde se ejecutó código, para seguir en el mismo. */
	readonly container?: string
	readonly content: readonly ContentBlock[]
	readonly model: string
	readonly stopReason: null | string
}

/** Mensaje que está llegando, con lo recibido hasta ahora. */
export interface MessageDraft {
	container?: string
	content: { [field: string]: unknown; type: string }[]
	/** Entradas de herramientas a medio recibir, por la posición de su bloque. */
	inputs: Map<number, string>
	/** Quien responde: el que diga la API o, mientras tanto, el pedido. */
	model: string
	/** Categoría del rechazo, si lo hubo. */
	refusal?: null | string
	/** Si el modelo llegó a empezar. */
	started: boolean
	stopReason: null | string
	/** Consumo con los nombres de la API. */
	usage: Record<string, unknown>
}

interface ContentDelta {
	readonly citation?: unknown
	readonly partial_json?: string
	readonly signature?: string
	readonly text?: string
	readonly thinking?: string
	readonly type?: string
}

interface StreamEvent {
	readonly content_block?: ContentBlock
	readonly delta?: ContentDelta & { readonly container?: { readonly id?: string } | null; readonly stop_details?: { readonly category?: null | string } | null; readonly stop_reason?: null | string }
	readonly error?: { readonly message?: string; readonly type?: string }
	readonly index?: number
	readonly message?: { readonly container?: { readonly id?: string } | null; readonly model?: string; readonly usage?: Record<string, unknown> }
	readonly type: string
	readonly usage?: Record<string, unknown>
}

/** Opciones de {@link requestMessage}. */
export interface RequestOptions {
	/** Si el texto se enseña según llega: entonces un fallo a medias no se repite, porque saldría dos veces. */
	readonly live: boolean
	/** Recibe cada intento cuando acaba, también si falla o se abandona: todos se pagan. */
	readonly onAttempt: (message: MessageDraft) => void
	readonly signal?: AbortSignal
}

/** Lo que se emite mientras llega un mensaje: su texto, o un bloque de herramienta que empieza y separa dos tramos. */
export type MessagePiece = ContentBlock | string

/**
 * Pide un mensaje, emite su texto según llega y devuelve el mensaje completo. Repite los fallos
 * pasajeros con espera creciente. Siempre en streaming: una respuesta larga no deja la conexión
 * callada y el tiempo límite mide silencio, no duración.
 */
export async function* requestMessage(transport: Transport, body: Readonly<Record<string, unknown>>, { live, onAttempt, signal }: RequestOptions): AsyncGenerator<MessagePiece, ModelMessage, undefined> {
	const payload = JSON.stringify({ ...body, stream: true })
	for (let retry = 0; ; retry++) {
		const message: MessageDraft = { content: [], inputs: new Map(), model: String(body.model), started: false, stopReason: null, usage: {} }
		let shown = false
		try {
			for await (const piece of receive(transport, payload, message, { onAttempt, signal })) {
				shown ||= typeof piece === 'string'
				yield piece
			}
			return message
		} catch (error) {
			if (!(error instanceof AiError) || !error.retryable || retry >= transport.maxRetries || (live && shown)) throw error
			const delay = error.retryAfter ?? Math.min(FIRST_RETRY_DELAY * 2 ** retry, MAX_RETRY_DELAY) * (1 - Math.random() / 4)
			if (delay > MAX_RETRY_AFTER) throw error
			await wait(delay, undefined, { signal }).catch(() => {
				throw canceled()
			})
		}
	}
}

/** Un intento: emite el texto y va completando `message`. Al salir, por lo que sea, corta la conexión. */
async function* receive(transport: Transport, body: string, message: MessageDraft, { onAttempt, signal }: Omit<RequestOptions, 'live'>): AsyncGenerator<MessagePiece, void, undefined> {
	const connection = new AbortController()
	let complete = false
	let requestId: string | undefined
	let timedOut = false
	// While the reader is busy with the last text, the silence is not Anthropic's.
	let waiting = true
	let timer = setTimeout(() => {
		if (!waiting) return
		timedOut = true
		connection.abort()
	}, transport.timeout)
	try {
		const response = await transport.fetch(transport.endpoint, { body, headers: transport.headers, method: 'POST', signal: signal ? AbortSignal.any([signal, connection.signal]) : connection.signal })
		requestId = response.headers.get('request-id') ?? undefined
		if (!response.ok) throw await httpError(response)
		if (!response.body) throw new AiError('provider', 'Anthropic respondió sin cuerpo.')
		for await (const { data } of readServerSentEvents(response.body)) {
			if (complete) break
			timer.refresh()
			const event = JSON.parse(data) as StreamEvent
			if (event.type === 'message_stop') {
				if (message.stopReason === 'schema_enforcement_failed') throw new AiError('invalid_output', 'La respuesta del modelo no cumple el esquema.', undefined, { retryable: true, retryAfter: 0 })
				completeInputs(message)
				complete = true
				// Reading until the end lets the next request reuse the connection.
				clearTimeout(timer)
				timer = setTimeout(() => connection.abort(), CLOSE_GRACE)
				continue
			}
			const piece = applyEvent(message, event)
			if (piece === undefined) continue
			waiting = false
			yield piece
			waiting = true
			timer.refresh()
		}
		if (!complete) throw new AiError('provider', 'La respuesta de Anthropic se cortó antes de terminar.', undefined, { retryable: true })
	} catch (error) {
		if (complete) return
		if (signal?.aborted) throw canceled()
		const failure = timedOut ? new AiError('network', 'Anthropic dejó de responder.', undefined, { retryable: true }) : failureOf(error)
		failure.requestId ??= requestId
		throw failure
	} finally {
		clearTimeout(timer)
		connection.abort()
		onAttempt(message)
	}
}

/** El `AiError` de un intento fallido, sea cual sea su origen. */
function failureOf(error: unknown): AiError {
	if (error instanceof AiError) return error
	if (error instanceof SyntaxError) return new AiError('provider', 'Anthropic envió un evento que no se entiende.', undefined, { cause: error, retryable: true })
	return new AiError('network', 'Se perdió la conexión con Anthropic.', undefined, { cause: error, retryable: true })
}

/** Aplica un evento al mensaje y devuelve lo que hay que emitir, si trae algo. */
function applyEvent(message: MessageDraft, { content_block: block, delta, error, index = 0, message: start, type, usage }: StreamEvent): MessagePiece | undefined {
	switch (type) {
		case 'content_block_delta':
			return delta && applyDelta(message, index, delta)
		case 'content_block_start':
			if (!block) return
			message.content[index] = { ...block }
			// Another model takes over from here: it is the one that answers.
			if (block.type === 'fallback') message.model = (block.to as undefined | { model?: string })?.model ?? message.model
			return isToolBlock(block) ? block : undefined
		case 'error':
			throw streamError(error)
		case 'message_delta':
			message.container = delta?.container?.id ?? message.container
			message.stopReason = delta?.stop_reason ?? message.stopReason
			message.refusal = delta?.stop_details?.category ?? message.refusal
			// The counts are cumulative, and the ones that did not change may be missing or null.
			for (const [name, count] of Object.entries(usage ?? {})) if (count !== null) message.usage[name] = count
			return
		case 'message_start':
			message.container = start?.container?.id
			message.model = start?.model ?? message.model
			message.started = true
			message.usage = { ...start?.usage }
	}
}

/** Añade un fragmento a su bloque. Todos se conservan: el bloque puede tener que volver entero en la vuelta siguiente. */
function applyDelta(message: MessageDraft, index: number, delta: ContentDelta): string | undefined {
	const block = (message.content[index] ??= { type: 'text' })
	switch (delta.type) {
		case 'citations_delta':
			block.citations = [...((block.citations as null | unknown[] | undefined) ?? []), delta.citation]
			return
		case 'input_json_delta':
			message.inputs.set(index, (message.inputs.get(index) ?? '') + (delta.partial_json ?? ''))
			return
		case 'signature_delta':
			block.signature = delta.signature
			return
		case 'text_delta':
			block.text = `${block.text ?? ''}${delta.text ?? ''}`
			return delta.text || undefined
		case 'thinking_delta':
			block.thinking = `${block.thinking ?? ''}${delta.thinking ?? ''}`
	}
}

/** Lee las entradas de las herramientas. Solo si la conversación sigue: en otro caso pueden venir cortadas y no se usan. */
function completeInputs({ content, inputs, stopReason }: MessageDraft): void {
	if (stopReason !== 'tool_use' && stopReason !== 'pause_turn') return
	for (const [index, json] of inputs) if (json) content[index]!.input = JSON.parse(json)
}

/** El error de una petición que canceló quien la hizo. */
export function canceled(): AiError {
	return new AiError('aborted', 'La petición se canceló.')
}
