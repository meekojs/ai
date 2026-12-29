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
export type PromptMessage = ChatMessage | { readonly content: readonly PromptPart[]; readonly role: 'user' }

/** Convierte la conversación al formato de la API. Lanza `AiError` si no es válida. */
export function toApiMessages(messages: readonly PromptMessage[]): object[] {
	if (messages[0]?.role !== 'user') throw new AiError('bad_request', 'La conversación debe empezar con un mensaje del usuario.')
	return messages.map(({ content, role }) => {
		if (role !== 'user' && role !== 'assistant') throw invalidMessage()
		if (typeof content === 'string') {
			if (!content.trim()) throw invalidMessage()
			return { content, role }
		}
		if (role !== 'user' || !Array.isArray(content) || content.length === 0) throw invalidMessage()
		return { content: content.map(toApiBlock), role }
	})
}

function toApiBlock(part: PromptPart): object {
	switch (part.type) {
		case 'document':
			return { ...titleOf(part), source: { data: part.text, media_type: 'text/plain', type: 'text' }, type: 'document' }
		case 'image':
			return { source: 'url' in part ? { type: 'url', url: part.url } : fileSource(part.data, part.mediaType), type: 'image' }
		case 'pdf':
			return { ...titleOf(part), source: 'url' in part ? { type: 'url', url: part.url } : fileSource(part.data, 'application/pdf'), type: 'document' }
		case 'text':
			if (!part.text.trim()) throw invalidMessage()
			return { text: part.text, type: 'text' }
		default:
			throw invalidMessage()
	}
}

function titleOf({ title }: { readonly title?: string }): { title?: string } {
	return title ? { title } : {}
}

function fileSource(data: FileData, mediaType: string): object {
	return { data: typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'), media_type: mediaType, type: 'base64' }
}

function invalidMessage(): AiError {
	return new AiError('bad_request', 'Cada mensaje necesita un rol válido y contenido.')
}
