import type { MessageDraft } from './transport'
import type { ChatUsage } from './types'

/** Lo gastado en una petición a la API. */
export interface ChatSpend {
	/**
	 * Si la respuesta se cortó antes de que Anthropic diera la cuenta final. La salida se calcula entonces por lo
	 * recibido, y se queda corta si el modelo razonó: ese texto no llega.
	 */
	readonly estimated: boolean
	/** Modelo que respondió: cada uno tiene su precio. */
	readonly model: string
	readonly usage: ChatUsage
}

export const NO_USAGE: ChatUsage = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0, webSearches: 0 }

/** Caracteres por token al estimar. Son menos de los habituales a propósito: es mejor pasarse que gastar de más. */
const CHARS_PER_TOKEN = 3

/** Lo gastado en un intento, haya terminado o no; `undefined` si el modelo no llegó a empezar. */
export function spendOf({ content, inputs, model, stopReason, usage }: MessageDraft): ChatSpend | undefined {
	if (!model) return
	const count = (name: string): number => Number(usage[name] ?? 0)
	const counted: ChatUsage = {
		cacheReadTokens: count('cache_read_input_tokens'),
		cacheWriteTokens: count('cache_creation_input_tokens'),
		inputTokens: count('input_tokens'),
		outputTokens: count('output_tokens'),
		webSearches: (usage.server_tool_use as null | undefined | { web_search_requests?: number })?.web_search_requests ?? 0,
	}
	// The final count arrives with the reason why the answer stopped.
	if (stopReason !== null) return { estimated: false, model, usage: counted }
	const written = [...content.flatMap((block) => [block.text, block.thinking]), ...inputs.values()]
	const chars = written.reduce<number>((total, text) => total + (typeof text === 'string' ? text.length : 0), 0)
	// A failed search brings an error instead of a list, and is not charged.
	const searches = content.filter((block) => block.type === 'web_search_tool_result' && Array.isArray(block.content)).length
	return {
		estimated: true,
		model,
		usage: { ...counted, outputTokens: Math.max(counted.outputTokens, Math.ceil(chars / CHARS_PER_TOKEN)), webSearches: Math.max(counted.webSearches, searches) },
	}
}

export function addUsage(a: ChatUsage, b: ChatUsage): ChatUsage {
	return {
		cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
		cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
		inputTokens: a.inputTokens + b.inputTokens,
		outputTokens: a.outputTokens + b.outputTokens,
		webSearches: a.webSearches + b.webSearches,
	}
}
