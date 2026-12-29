import type { ReadonlySignal } from '@meekojs/meeko'

import { batch, onCleanup, signal } from '@meekojs/meeko'
import { createBrowserClientOptions } from '@meekojs/meeko/framework'

import type { ChatErrorCode, ChatMessage, ChatSource, ChatStopReason, ChatStreamEvent } from './types'

import { readLines } from './lines'
import { CHAT_STREAM_CONTENT_TYPE } from './types'

/** Estado de `useChat`: sin petición, esperando o recibiendo la respuesta, o con un fallo. */
export type ChatStatus = 'error' | 'idle' | 'streaming'

/**
 * Fallo de la última petición de `useChat`. `status` es el HTTP de tu ruta, si respondió con error. Una respuesta
 * que llega sin texto falla con `max_tokens` (el modelo gastó el límite pensando), `refusal` (la rechazó) o `provider`.
 */
export interface ChatError {
	readonly code: ChatErrorCode | 'http'
	readonly status?: number
}

/** Qué falló si la respuesta acaba sin texto. Con `end` no falló nada: una herramienta puede haber contestado con sus datos. */
const EMPTY_REPLY_ERRORS: Record<ChatStopReason, ChatErrorCode | null> = { end: null, max_tokens: 'max_tokens', other: 'provider', refusal: 'refusal' }

/** Opciones de `useChat`. */
export interface UseChatOptions {
	/** Ruta `POST` que recibe `{ messages, ...body }` y responde con `stream.toResponse()`. */
	readonly api: string
	/** Campos extra del cuerpo de cada petición, por ejemplo el id de la conversación. */
	readonly body?: () => Record<string, unknown>
	/** `fetch` que se usa, para pruebas. Por defecto, el del navegador con el token CSRF de Meeko. */
	readonly fetch?: typeof fetch
	/** Conversación inicial. */
	readonly initialMessages?: readonly ChatMessage[]
	/** Se llama con cada dato que envían tus herramientas (`emit`, `announce`). Compruébalo antes de usarlo. */
	readonly onData?: (data: unknown) => void
	/** Se llama al terminar cada respuesta, también si llegó sin texto. */
	readonly onFinish?: (message: ChatMessage, stopReason: ChatStopReason) => void
}

/** Conversación con un modelo, respondida en streaming desde una ruta de tu app. */
export interface Chat {
	/**
	 * Último dato que envió una herramienta (`emit`, `announce`), mientras no llegue más texto; si no, `null`.
	 * Sirve para enseñar qué está haciendo el modelo: «Buscando el pedido…».
	 */
	readonly activity: ReadonlySignal<unknown>
	readonly error: ReadonlySignal<ChatError | null>
	/** La conversación; el último mensaje `assistant` crece mientras llega la respuesta. */
	readonly messages: ReadonlySignal<readonly ChatMessage[]>
	/** Vacía la conversación y cancela la respuesta en curso. */
	reset(): void
	/** Envía un mensaje del usuario y espera la respuesta. No hace nada con texto vacío o en streaming. */
	send(text: string): Promise<void>
	readonly status: ReadonlySignal<ChatStatus>
	/** Detiene la respuesta en curso y conserva el texto recibido. */
	stop(): void
}

/**
 * Conversación con un modelo de IA: envía la conversación a una ruta `POST` de tu app y va
 * mostrando la respuesta según llega. La ruta valida el cuerpo y llama al modelo en el servidor,
 * así que la clave nunca llega al navegador.
 *
 * @example
 * ```ts
 * const chat = useChat({ api: '/api/chat' })
 * await chat.send('Hola')
 * chat.messages.value // [{ role: 'user', content: 'Hola' }, { role: 'assistant', content: '¡Hola! …' }]
 * ```
 */
export function useChat(options: UseChatOptions): Chat {
	const messages = signal<readonly ChatMessage[]>(options.initialMessages ?? [])
	const status = signal<ChatStatus>('idle')
	const error = signal<ChatError | null>(null)
	const activity = signal<unknown>(null)
	let controller: AbortController | undefined

	const stop = (): void => controller?.abort()
	onCleanup(stop)

	async function send(text: string): Promise<void> {
		const content = text.trim()
		if (!content || status.value === 'streaming') return
		const history: readonly ChatMessage[] = [...messages.value, { content, role: 'user' }]
		const current = new AbortController()
		controller = current
		batch(() => {
			messages.value = [...history, { content: '', role: 'assistant' }]
			error.value = null
			status.value = 'streaming'
		})
		let reply = ''
		/** Cierra la respuesta de una vez: quien lo vea, o envíe otro mensaje al verlo, encuentra ya todo en su sitio. */
		const settle = (failure: ChatError | null, sources: readonly ChatSource[] = []): ChatMessage => {
			const message: ChatMessage = { content: reply, role: 'assistant', ...(sources.length > 0 ? { sources } : {}) }
			// After reset(), what was still arriving belongs to a conversation that no longer exists.
			if (controller !== current) return message
			controller = undefined
			batch(() => {
				// Una respuesta vacía no se queda en la conversación.
				messages.value = reply ? [...history, message] : history
				activity.value = null
				error.value = failure
				status.value = failure ? 'error' : 'idle'
			})
			return message
		}
		try {
			const response = await post(options, history, current.signal)
			if (!response.ok || !response.body) return void settle({ code: 'http', status: response.status })
			for await (const line of readLines(response.body)) {
				// One chunk may bring several events: those after stop() or reset() do not count.
				if (current.signal.aborted) break
				if (!line) continue
				const event = JSON.parse(line) as ChatStreamEvent
				switch (event.type) {
					case 'data':
						activity.value = event.data
						notify(() => options.onData?.(event.data))
						break
					case 'done': {
						const code = reply ? null : EMPTY_REPLY_ERRORS[event.stopReason]
						const message = settle(code && { code }, event.sources)
						notify(() => options.onFinish?.(message, event.stopReason))
						return
					}
					case 'error':
						return void settle({ code: event.code })
					case 'text':
						reply += event.text
						batch(() => {
							messages.value = [...history, { content: reply, role: 'assistant' }]
							activity.value = null
						})
				}
			}
			settle(current.signal.aborted ? null : { code: 'network' })
		} catch {
			settle(current.signal.aborted ? null : { code: 'network' })
		}
	}

	return {
		activity,
		error,
		messages,
		reset() {
			stop()
			controller = undefined
			batch(() => {
				activity.value = null
				messages.value = []
				error.value = null
				status.value = 'idle'
			})
		},
		send,
		status,
		stop,
	}
}

/** Llama a una función de la página, que puede ser asíncrona. Si falla, la respuesta sigue: no es un fallo de la red. */
function notify(callback: () => unknown): void {
	void (async () => callback())().catch((error: unknown) => console.error('[useChat]', error))
}

async function post(options: UseChatOptions, messages: readonly ChatMessage[], abort: AbortSignal): Promise<Response> {
	const client: ReturnType<typeof createBrowserClientOptions> = options.fetch ? { fetch: options.fetch } : createBrowserClientOptions()
	const token = typeof client.csrfToken === 'function' ? client.csrfToken() : client.csrfToken
	const headers: Record<string, string> = { accept: CHAT_STREAM_CONTENT_TYPE, 'content-type': 'application/json', ...(token ? { 'x-meeko-csrf': token } : {}) }
	const send = client.fetch ?? fetch
	const conversation = messages.map(({ content, role }) => ({ content, role }))
	return send(options.api, { body: JSON.stringify({ ...options.body?.(), messages: conversation }), credentials: 'same-origin', headers, method: 'POST', signal: abort })
}
