/** Autor de un mensaje de la conversación. */
export type ChatRole = 'assistant' | 'user'

/** Un mensaje de texto de la conversación, tal como lo envía el navegador y lo recibe el modelo. */
export interface ChatMessage {
	readonly content: string
	readonly role: ChatRole
}

/**
 * Por qué terminó la respuesta: `end` (terminó con naturalidad), `max_tokens` (se cortó al llegar al límite),
 * `refusal` (el modelo la rechazó) o `other` (cualquier otro motivo del proveedor).
 */
export type ChatStopReason = 'end' | 'max_tokens' | 'other' | 'refusal'

/**
 * Tokens consumidos por una respuesta. La entrada total es la suma de `inputTokens`, `cacheReadTokens`
 * y `cacheWriteTokens`: cada parte tiene su precio.
 */
export interface ChatUsage {
	/** Entrada leída de la caché. */
	readonly cacheReadTokens: number
	/** Entrada guardada en la caché. */
	readonly cacheWriteTokens: number
	/** Entrada que no pasó por la caché. */
	readonly inputTokens: number
	readonly outputTokens: number
	/** Búsquedas web, que se pagan aparte de los tokens. */
	readonly webSearches: number
}

/** Página web en la que se apoya una respuesta. */
export interface ChatSource {
	readonly title?: string
	readonly url: string
}

/**
 * Fallo de una respuesta, sin detalles internos del proveedor: es lo que llega al navegador. Una
 * respuesta con esquema falla además con `invalid_output` (no lo cumple), `max_tokens` (no cupo) o
 * `refusal` (el modelo la rechazó).
 */
export type ChatErrorCode = 'aborted' | 'auth' | 'bad_request' | 'invalid_output' | 'max_tokens' | 'network' | 'overloaded' | 'provider' | 'rate_limited' | 'refusal'

/**
 * Evento de una respuesta en streaming. El servidor los emite en orden: varios `text` y un único
 * `done` o `error` al final.
 */
export type ChatStreamEvent = { readonly code: ChatErrorCode; readonly type: 'error' } | { readonly model: string; readonly sources: readonly ChatSource[]; readonly stopReason: ChatStopReason; readonly type: 'done'; readonly usage: ChatUsage } | { readonly text: string; readonly type: 'text' }

/** Tipo de contenido de la respuesta en streaming entre el servidor y `useChat`: un evento JSON por línea. */
export const CHAT_STREAM_CONTENT_TYPE = 'application/x-ndjson; charset=utf-8'
