/** A response whose body arrives in the given text chunks, like a real network stream. */
export function chunkedResponse(chunks: readonly string[], init: ResponseInit = {}): Response {
	const encoder = new TextEncoder()
	let index = 0
	const body = new ReadableStream<Uint8Array>({
		pull(controller) {
			if (index < chunks.length) controller.enqueue(encoder.encode(chunks[index++]))
			else controller.close()
		},
	})
	return new Response(body, init)
}

/** An event of a streamed Anthropic message, as sent in `data:`. */
export type AnthropicEvent = { readonly type: string } & Record<string, unknown>

/** Writes events as Server-Sent Events. */
export function serverSentEvents(events: readonly AnthropicEvent[]): string {
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

/** Server-Sent Events of a streamed Anthropic message that says `parts` and ends with `stopReason`. */
export function anthropicStream(parts: readonly string[], stopReason = 'end_turn'): string {
	return serverSentEvents([
		{ message: { model: 'claude-test', usage: { cache_creation_input_tokens: 5, cache_read_input_tokens: 90, input_tokens: 12, output_tokens: 1 } }, type: 'message_start' },
		{ content_block: { text: '', type: 'text' }, index: 0, type: 'content_block_start' },
		...parts.map((text) => ({ delta: { text, type: 'text_delta' }, index: 0, type: 'content_block_delta' })),
		{ type: 'ping' },
		{ index: 0, type: 'content_block_stop' },
		{ delta: { stop_reason: stopReason }, type: 'message_delta', usage: { cache_read_input_tokens: null, output_tokens: 7 } },
		{ type: 'message_stop' },
	])
}

/** The usage that {@link anthropicStream} reports. */
export const streamUsage = { cacheReadTokens: 90, cacheWriteTokens: 5, inputTokens: 12, outputTokens: 7 }

/** An HTTP error of Anthropic. `retry-after: 0` makes a retry immediate. */
export function anthropicError(status: number, type: string, headers: Record<string, string> = { 'retry-after': '0' }, details?: object): Response {
	return Response.json({ error: { details, message: 'internal detail', type }, type: 'error' }, { headers, status })
}

/** Splits text into pieces of `size` characters, to cut events and lines at arbitrary points. */
export function splitEvery(text: string, size: number): string[] {
	const pieces: string[] = []
	for (let start = 0; start < text.length; start += size) pieces.push(text.slice(start, start + size))
	return pieces
}

/** Records every call to a fake `fetch` that answers with `respond`. */
export function fakeFetch(respond: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch & { calls: { init: RequestInit; url: string }[] } {
	const calls: { init: RequestInit; url: string }[] = []
	const fake = async (input: RequestInfo | URL, init: RequestInit = {}) => {
		const url = String(input)
		calls.push({ init, url })
		return respond(url, init)
	}
	return Object.assign(fake as typeof fetch, { calls })
}

/** A fake `fetch` that gives each response in order and repeats the last one. */
export function fetchSequence(...responses: readonly (() => Response)[]): ReturnType<typeof fakeFetch> {
	let next = 0
	return fakeFetch(() => responses[Math.min(next++, responses.length - 1)]!())
}

interface SentBody extends Record<string, unknown> {
	readonly messages: readonly { readonly content: unknown; readonly role: string }[]
}

/** The JSON body of the request number `index` of a fake `fetch`. */
export function sentBody(fetch: ReturnType<typeof fakeFetch>, index = 0): SentBody {
	return JSON.parse(String(fetch.calls[index]!.init.body))
}
