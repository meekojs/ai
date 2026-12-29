import type { ContentBlock } from './transport'
import type { ChatSource } from './types'

/** Bloques que un modelo de reserva no lee: no vuelven si son anteriores al relevo. */
const UNREADABLE_AFTER_FALLBACK: ReadonlySet<string> = new Set(['connector_text', 'redacted_thinking', 'thinking', 'tool_use'])

/** Lo único que se da como fuente: la página lo pondrá en un enlace, y un `javascript:` ahí sería código. */
const WEB_URL = /^https?:\/\//i

/** Si un bloque es de una herramienta, propia o de Anthropic: su llamada o su resultado. */
export function isToolBlock({ type }: ContentBlock): boolean {
	return type === 'tool_use' || type === 'server_tool_use' || type.endsWith('_tool_result')
}

/** Si queda una herramienta de Anthropic sin ejecutar: lo hará en la petición siguiente, que solo admite resultados. */
export function hasPendingServerTool(content: readonly ContentBlock[]): boolean {
	const answered = new Set(content.map((block) => block.tool_use_id))
	return content.some(({ id, type }) => type === 'server_tool_use' && !answered.has(id))
}

/**
 * El contenido de una respuesta tal como hay que devolverlo en la vuelta siguiente: sin cambios, salvo
 * si otro modelo tomó el relevo a medias. Entonces sobra lo que el primero dejó sin terminar.
 */
export function replayable(content: readonly ContentBlock[]): readonly ContentBlock[] {
	const handover = content.findLastIndex(({ type }) => type === 'fallback')
	if (handover === -1) return content
	const answered = new Set(content.map((block) => block.tool_use_id))
	return content.filter((block, index) => index >= handover || !(UNREADABLE_AFTER_FALLBACK.has(block.type) || (block.type === 'server_tool_use' && !answered.has(block.id))))
}

/**
 * El texto de la respuesta: el último tramo entre herramientas. Los anteriores son comentarios sobre la
 * marcha («Voy a buscarlo»), y tras la última herramienta el modelo puede no añadir nada.
 */
export function answerOf(turn: readonly ContentBlock[]): string {
	let answer = ''
	let stretch = ''
	for (const block of turn) {
		if (isToolBlock(block)) stretch = ''
		else if (block.type === 'text' && block.text) answer = stretch += String(block.text)
	}
	return answer
}

/** El último texto: con un esquema, el JSON. Los anteriores pueden ser comentarios, aunque no haya una herramienta en medio. */
export function lastTextOf(turn: readonly ContentBlock[]): string {
	return String(turn.findLast(({ text, type }) => type === 'text' && text)?.text ?? '')
}

/** Las páginas en las que se apoya la respuesta, sin repetir: las que cita y las que abrió enteras. */
export function sourcesOf(turn: readonly ContentBlock[]): readonly ChatSource[] {
	const sources = new Map<string, ChatSource>()
	const add = (url: unknown, title: unknown): void => {
		if (typeof url === 'string' && WEB_URL.test(url) && !sources.has(url)) sources.set(url, { url, ...(typeof title === 'string' && title ? { title } : {}) })
	}
	for (const block of turn) {
		if (block.type === 'text' && Array.isArray(block.citations)) for (const { title, url } of block.citations) add(url, title)
		if (block.type !== 'web_fetch_tool_result') continue
		const page = block.content as { content?: { title?: unknown }; url?: unknown } | undefined
		add(page?.url, page?.content?.title)
	}
	return [...sources.values()]
}
