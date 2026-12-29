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

/**
 * Lo que se paga de un intento, haya terminado o no: una entrada por cada modelo que intervino. Vacío si ninguno
 * llegó a empezar o si el único rechazó sin coste.
 */
export function spendsOf(message: MessageDraft): readonly ChatSpend[] {
	if (!message.started) return []
	// The final count arrives with the reason why the answer stopped.
	return message.stopReason === null ? estimatedSpends(message) : countedSpends(message)
}

function countedSpends({ content, model, refusal, stopReason, usage }: MessageDraft): ChatSpend[] {
	const spends: ChatSpend[] = []
	// The main count is only that of the last model; `iterations` has the others, in several entries if they used tools.
	const iterations = (Array.isArray(usage.iterations) ? usage.iterations : []) as readonly ApiUsage[]
	for (const { from, trigger } of content.filter(isHandover)) {
		const declined = iterations.filter((entry) => entry.model === from?.model && entry.model !== model).map(usageOf)
		const total = declined.reduce(addUsage, NO_USAGE)
		if (from?.model && declined.length > 0 && isCharged(total.outputTokens > 0, trigger?.category)) spends.push({ estimated: false, model: from.model, usage: total })
	}
	const own = usageOf(usage)
	if (stopReason !== 'refusal' || isCharged(own.outputTokens > 0, refusal)) spends.push({ estimated: false, model, usage: own })
	return spends
}

/** Reparte lo recibido entre los modelos que se relevaron. La entrada se da por igual en todos: solo se conoce la del primero en escribir. */
function estimatedSpends({ content, inputs, model, usage }: MessageDraft): ChatSpend[] {
	const known = usageOf(usage)
	const spends: ChatSpend[] = []
	let chars = 0
	let searches = 0
	let wrote = false
	const close = (writer: string, least = 0): void => {
		spends.push({ estimated: true, model: writer, usage: { ...known, outputTokens: Math.max(least, Math.ceil(chars / CHARS_PER_TOKEN)), webSearches: searches } })
	}
	content.forEach((block, index) => {
		if (isHandover(block)) {
			if (block.from?.model && isCharged(wrote, block.trigger?.category)) close(block.from.model)
			chars = searches = 0
			wrote = false
			return
		}
		wrote = true
		for (const text of [block.text, block.thinking, inputs.get(index)]) if (typeof text === 'string') chars += text.length
		// A failed search brings an error instead of a list, and is not charged.
		if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) searches++
	})
	close(model, known.outputTokens)
	return spends
}

/** Si se cobra un modelo que rechazó la petición. */
function isCharged(wrote: boolean, category: unknown): boolean {
	return wrote || !FREE_REFUSALS.has(category)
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
