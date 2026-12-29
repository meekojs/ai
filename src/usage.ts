import type { ContentBlock, MessageDraft } from './transport'
import type { ChatUsage } from './types'

/** Lo gastado por un modelo en una petición a la API. */
export interface ChatSpend {
	/**
	 * Si la respuesta se cortó antes de que Anthropic diera la cuenta final. La salida se calcula entonces por lo
	 * recibido, y `usage` puede quedarse corto: no llega el razonamiento del modelo ni cuánto leyó en la web.
	 */
	readonly estimated: boolean
	/** Modelo que gastó: cada uno tiene su precio. */
	readonly model: string
	readonly usage: ChatUsage
}

export const NO_USAGE: ChatUsage = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 0, outputTokens: 0, webSearches: 0 }

/** Caracteres por token al estimar lo que escribió un modelo. */
const CHARS_PER_TOKEN = 3

/** Rechazos que no se cobran si el modelo no llegó a escribir. Uno que no se conozca se cuenta, por si acaso. */
const FREE_REFUSALS: ReadonlySet<unknown> = new Set([null, undefined, 'cryptanalysis', 'cyber', 'general_harms'])

type ApiUsage = Readonly<Record<string, unknown>>

/** Cómo anota la API que otro modelo tomó el relevo del que rechazó. */
interface Handover {
	readonly from?: { readonly model?: string }
	readonly to?: { readonly model?: string }
	readonly trigger?: { readonly category?: null | string }
}

/** Lo que hizo un modelo en la respuesta, hasta terminar o hasta que otro tomó el relevo. */
interface Turn {
	/** Categoría del rechazo; `undefined` si no rechazó. */
	readonly category?: null | string
	readonly declined: boolean
	readonly model: string
	/** Tokens de salida, calculados por lo recibido. */
	readonly outputTokens: number
	readonly webSearches: number
	readonly wrote: boolean
}

/**
 * Lo que se paga de un intento, haya terminado o no: una entrada por cada modelo que intervino. Vacío si ninguno
 * llegó a empezar o si el único rechazó sin coste.
 */
export function spendsOf(message: MessageDraft): readonly ChatSpend[] {
	if (!message.started) return []
	const turns = turnsOf(message)
	const known = usageOf(message.usage)
	// The final count arrives with the reason why the answer stopped.
	const finished = message.stopReason !== null
	return turns.flatMap(({ category, declined, model, outputTokens, webSearches, wrote }, index): ChatSpend[] => {
		const last = index === turns.length - 1
		// After a handover, the main count is the last model's, but may keep what the first one said at the start.
		const counted = finished ? ((turns.length > 1 ? iterationsOf(message, model) : undefined) ?? (last ? known : undefined)) : undefined
		if (declined && !wrote && !counted?.outputTokens && FREE_REFUSALS.has(category)) return []
		// Each entry of `iterations` counts tokens, not searches.
		const searches = Math.max(webSearches, last ? known.webSearches : 0)
		if (counted) return [{ estimated: false, model, usage: { ...counted, webSearches: searches } }]
		// The input is the one of whoever started: the others read almost the same.
		return [{ estimated: true, model, usage: { ...known, outputTokens: Math.max(outputTokens, last ? known.outputTokens : 0), webSearches: searches } }]
	})
}

/** Reparte lo recibido entre los modelos que se relevaron. */
function turnsOf({ content, inputs, model, refusal, stopReason }: MessageDraft): readonly Turn[] {
	const turns: Turn[] = []
	let chars = 0
	let webSearches = 0
	let wrote = false
	const close = (writer: string, declined: boolean, category?: null | string): void => {
		turns.push({ category, declined, model: writer, outputTokens: Math.ceil(chars / CHARS_PER_TOKEN), webSearches, wrote })
		chars = webSearches = 0
		wrote = false
	}
	content.forEach((block, index) => {
		if (isHandover(block)) return close(block.from?.model ?? model, true, block.trigger?.category)
		wrote = true
		for (const text of [block.text, block.thinking, inputs.get(index)]) if (typeof text === 'string') chars += text.length
		// A failed search brings an error instead of a list, and is not charged.
		if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) webSearches++
	})
	close(model, stopReason === 'refusal', refusal)
	return turns
}

/** La cuenta final de un modelo cuando hubo relevo. Son varias entradas si usó herramientas; `undefined` si la API no da ninguna. */
function iterationsOf({ usage: { iterations } }: MessageDraft, model: string): ChatUsage | undefined {
	if (!Array.isArray(iterations)) return
	const usages = (iterations as readonly ApiUsage[]).filter((entry) => entry.model === model).map(usageOf)
	return usages.length > 0 ? usages.reduce(addUsage) : undefined
}

function isHandover(block: ContentBlock): block is ContentBlock & Handover {
	return block.type === 'fallback'
}

function usageOf(usage: ApiUsage): ChatUsage {
	const count = (name: string): number => Number(usage[name] ?? 0)
	return {
		cacheReadTokens: count('cache_read_input_tokens'),
		cacheWriteTokens: count('cache_creation_input_tokens'),
		inputTokens: count('input_tokens'),
		outputTokens: count('output_tokens'),
		webSearches: (usage.server_tool_use as null | undefined | { web_search_requests?: number })?.web_search_requests ?? 0,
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
