import { setTimeout as wait } from 'node:timers/promises'

import { AiError, httpError, streamError } from './errors'
import { readServerSentEvents } from './lines'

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
	readonly content: readonly ContentBlock[]
	readonly model: string
	readonly stopReason: null | string
	/** Consumo con los nombres de la API. */
	readonly usage: Readonly<Record<string, unknown>>
}

interface MessageDraft {
	content: { [field: string]: unknown; type: string }[]
	model: string
	stopReason: null | string
	usage: Record<string, unknown>
}

interface StreamEvent {
	readonly content_block?: ContentBlock
	readonly delta?: { readonly stop_reason?: null | string; readonly text?: string; readonly type?: string }
	readonly error?: { readonly message?: string; readonly type?: string }
	readonly index?: number
	readonly message?: { readonly model?: string; readonly usage?: Record<string, unknown> }
	readonly type: string
	readonly usage?: Record<string, unknown>
}

/** Opciones de {@link requestMessage}. */
export interface RequestOptions {
	/** Si el texto se enseña según llega: entonces un fallo a medias no se repite, porque saldría dos veces. */
	readonly live: boolean
	readonly signal?: AbortSignal
}

/**
 * Pide un mensaje, emite su texto según llega y devuelve el mensaje completo. Repite los fallos
 * pasajeros con espera creciente. Siempre en streaming: una respuesta larga no deja la conexión
 * callada y el tiempo límite mide silencio, no duración.
 */
export async function* requestMessage(transport: Transport, body: Readonly<Record<string, unknown>>, { live, signal }: RequestOptions): AsyncGenerator<string, ModelMessage, undefined> {
	const payload = JSON.stringify({ ...body, stream: true })
	for (let retry = 0; ; retry++) {
		const message: MessageDraft = { content: [], model: '', stopReason: null, usage: {} }
		let shown = false
		try {
			for await (const text of receive(transport, payload, message, signal)) {
				shown = true
				yield text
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
async function* receive(transport: Transport, body: string, message: MessageDraft, signal: AbortSignal | undefined): AsyncGenerator<string, void, undefined> {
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
				complete = true
				// Reading until the end lets the next request reuse the connection.
				clearTimeout(timer)
				timer = setTimeout(() => connection.abort(), CLOSE_GRACE)
				continue
			}
			const text = applyEvent(message, event)
			if (!text) continue
			waiting = false
			yield text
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
	}
}

/** El `AiError` de un intento fallido, sea cual sea su origen. */
function failureOf(error: unknown): AiError {
	if (error instanceof AiError) return error
	if (error instanceof SyntaxError) return new AiError('provider', 'Anthropic envió un evento que no se entiende.', undefined, { cause: error, retryable: true })
	return new AiError('network', 'Se perdió la conexión con Anthropic.', undefined, { cause: error, retryable: true })
}

/** Aplica un evento al mensaje y devuelve el texto nuevo, si lo trae. */
function applyEvent(message: MessageDraft, event: StreamEvent): string | undefined {
	const { delta, index = 0 } = event
	switch (event.type) {
		case 'content_block_delta': {
			if (delta?.type !== 'text_delta' || !delta.text) return
			const block = (message.content[index] ??= { type: 'text' })
			block.text = `${block.text ?? ''}${delta.text}`
			return delta.text
		}
		case 'content_block_start':
			if (event.content_block) message.content[index] = { ...event.content_block }
			// Another model takes over from here: it is the one that answers.
			if (event.content_block?.type === 'fallback') message.model = (event.content_block.to as undefined | { model?: string })?.model ?? message.model
			return
		case 'error':
			throw streamError(event.error)
		case 'message_delta':
			message.stopReason = delta?.stop_reason ?? message.stopReason
			// The counts are cumulative, and the ones that did not change may be missing or null.
			for (const [name, count] of Object.entries(event.usage ?? {})) if (count !== null) message.usage[name] = count
			return
		case 'message_start':
			message.model = event.message?.model ?? ''
			message.usage = { ...event.message?.usage }
	}
}

function canceled(): AiError {
	return new AiError('aborted', 'La petición se canceló.')
}
