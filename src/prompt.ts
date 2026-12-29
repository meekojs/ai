import type { ChatMessage } from './types'

import { AiError } from './errors'

/** Formatos de imagen que admite Claude. */
export type ImageMediaType = 'image/gif' | 'image/jpeg' | 'image/png' | 'image/webp'

/** Contenido de un archivo: sus bytes, o el mismo contenido en base64 sin el prefijo `data:`. */
export type FileData = string | Uint8Array

/** Texto dentro de un mensaje con varias partes. */
export interface TextPart {
	readonly text: string
	readonly type: 'text'
}

/** Imagen, por su contenido o por una URL pública que descarga Anthropic. */
export type ImagePart = { readonly data: FileData; readonly mediaType: ImageMediaType; readonly type: 'image' } | { readonly type: 'image'; readonly url: string }

/** PDF, por su contenido o por una URL pública que descarga Anthropic. El modelo ve el texto y las páginas. */
export type PdfPart = { readonly title?: string; readonly type: 'pdf' } & ({ readonly data: FileData } | { readonly url: string })

/** Documento de texto (un CSV, un correo, un artículo) separado de las instrucciones. */
export interface DocumentPart {
	readonly text: string
	readonly title?: string
	readonly type: 'document'
}

/** Parte de un mensaje del usuario. */
export type PromptPart = DocumentPart | ImagePart | PdfPart | TextPart

/** Mensaje que recibe el modelo: como {@link ChatMessage}, y los del usuario admiten imágenes y documentos. */
export type PromptMessage = ChatMessage | { readonly content: readonly PromptPart[] | string; readonly role: 'user' }

const IMAGE_MEDIA_TYPES: ReadonlySet<unknown> = new Set<ImageMediaType>(['image/gif', 'image/jpeg', 'image/png', 'image/webp'])

/**
 * Convierte la conversación al formato de la API. Lanza `AiError` si no es válida: lo que llega puede
 * venir de un visitante, así que no se fía de los tipos.
 */
export function toApiMessages(messages: readonly PromptMessage[]): object[] {
	if (!Array.isArray(messages) || messages[0]?.role !== 'user') throw new AiError('bad_request', 'La conversación debe empezar con un mensaje del usuario.')
	return (messages as readonly (null | PromptMessage | undefined)[]).map((message) => {
		const { content, role } = message ?? {}
		if (role !== 'user' && role !== 'assistant') throw invalidMessage()
		if (typeof content === 'string') return { content: written(content), role }
		if (role !== 'user' || !Array.isArray(content) || content.length === 0) throw invalidMessage()
		return { content: (content as readonly (null | PromptPart | undefined)[]).map(toApiBlock), role }
	})
}

function toApiBlock(part: null | PromptPart | undefined): object {
	switch (part?.type) {
		case 'document':
			return { ...titleOf(part), source: { data: written(part.text), media_type: 'text/plain', type: 'text' }, type: 'document' }
		case 'image':
			return { source: fileSource(part, 'mediaType' in part ? part.mediaType : undefined), type: 'image' }
		case 'pdf':
			return { ...titleOf(part), source: fileSource(part, 'application/pdf'), type: 'document' }
		case 'text':
			return { text: written(part.text), type: 'text' }
		default:
			throw invalidMessage()
	}
}

function titleOf({ title }: { readonly title?: string }): { title?: string } {
	return title ? { title } : {}
}

/** El texto, si tiene algo escrito. */
function written(text: unknown): string {
	if (typeof text !== 'string' || !text.trim()) throw invalidMessage()
	return text
}

function fileSource({ data, url }: { readonly data?: FileData; readonly url?: string }, mediaType: string | undefined): object {
	if (typeof url === 'string' && url) return { type: 'url', url }
	if (mediaType !== 'application/pdf' && !IMAGE_MEDIA_TYPES.has(mediaType)) throw invalidMessage()
	if (!(typeof data === 'string' || data instanceof Uint8Array) || data.length === 0) throw invalidMessage()
	return { data: typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'), media_type: mediaType, type: 'base64' }
}

function invalidMessage(): AiError {
	return new AiError('bad_request', 'Cada mensaje necesita un rol válido y contenido.')
}
