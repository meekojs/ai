import type { ChatErrorCode } from './types'

/** Datos de un {@link AiError} que no van en el mensaje. */
export interface AiErrorOptions extends ErrorOptions {
	/** Identificador de la petición en Anthropic, para su soporte. */
	readonly requestId?: string
	/** Si repetir la misma petición puede funcionar. */
	readonly retryable?: boolean
	/** Milisegundos que Anthropic pide esperar antes de repetirla. */
	readonly retryAfter?: number
}

/**
 * Error de una petición al proveedor, con un código seguro de enseñar al usuario. El detalle que da
 * Anthropic queda en `cause`, solo para los registros del servidor.
 */
export class AiError extends Error {
	override readonly name = 'AiError'
	/** Identificador de la petición en Anthropic, para su soporte. */
	requestId?: string
	readonly retryable: boolean
	readonly retryAfter?: number

	constructor(
		readonly code: ChatErrorCode,
		message: string,
		readonly status?: number,
		options: AiErrorOptions = {},
	) {
		super(message, options)
		this.requestId = options.requestId
		this.retryable = options.retryable ?? false
		this.retryAfter = options.retryAfter
	}
}

interface ProviderErrorPayload {
	readonly error?: { readonly details?: { readonly error_code?: string } | null; readonly message?: string; readonly type?: string }
}

/** El error de una respuesta HTTP sin éxito. */
export async function httpError(response: Response): Promise<AiError> {
	const { headers, status } = response
	const { error } = ((await response.json().catch(() => null)) ?? {}) as ProviderErrorPayload
	const advice = headers.get('x-should-retry')
	const retryAfter = Number.parseFloat(headers.get('retry-after') ?? '') * 1000
	// A spend limit keeps failing until access resumes, however long the wait.
	const spent = error?.details?.error_code === 'enforced_spend_limit_reached'
	return new AiError(errorCodeOf(error?.type, status), `Anthropic respondió ${status}.`, status, {
		cause: error?.message,
		requestId: headers.get('request-id') ?? undefined,
		retryable: !spent && (advice === null ? status === 408 || status === 409 || status === 429 || status >= 500 : advice === 'true'),
		retryAfter: Number.isNaN(retryAfter) ? undefined : retryAfter,
	})
}

/** El error de un evento `error` en medio de una respuesta. */
export function streamError(error: ProviderErrorPayload['error']): AiError {
	const code = errorCodeOf(error?.type)
	return new AiError(code, 'Anthropic interrumpió la respuesta.', undefined, { cause: error?.message, retryable: code !== 'auth' && code !== 'bad_request' })
}

function errorCodeOf(type: string | undefined, status?: number): ChatErrorCode {
	if (type === 'authentication_error' || type === 'permission_error' || status === 401 || status === 403) return 'auth'
	if (type === 'rate_limit_error' || status === 429) return 'rate_limited'
	if (type === 'overloaded_error' || status === 529 || status === 503) return 'overloaded'
	if (type === 'invalid_request_error' || type === 'not_found_error' || type === 'request_too_large' || status === 400 || status === 404 || status === 413) return 'bad_request'
	return 'provider'
}
