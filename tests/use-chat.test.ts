import { createRoot } from '@meekojs/meeko'
import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChatMessage, ChatStopReason, ChatStreamEvent } from '../src/types.ts'
import type { UseChatOptions } from '../src/use-chat.ts'

import { createAnthropic } from '../src/anthropic.ts'
import { useChat } from '../src/use-chat.ts'
import { anthropicStream, chunkedResponse, fakeFetch, splitEvery } from './helpers.ts'

/** Mounts useChat inside a reactive root, as a component would. */
function mountChat(options: UseChatOptions) {
	let dispose!: () => void
	const chat = createRoot((release) => {
		dispose = release
		return useChat(options)
	})
	return { chat, dispose }
}

/** A chat route served by the real server stream, as `stream.toResponse()` would answer it. */
function routeAnsweringWith(parts: readonly string[]) {
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(() => chunkedResponse(splitEvery(anthropicStream(parts), 11))) })
	return fakeFetch(async (_url, init) => {
		const { messages } = JSON.parse(String(init.body)) as { messages: ChatMessage[] }
		return claude.stream({ messages }).toResponse()
	})
}

test('send shows the reply as it arrives and leaves the chat idle with the full conversation', async () => {
	const route = routeAnsweringWith(['¡Hola', ', Diego!'])
	const finished: [ChatMessage, ChatStopReason][] = []
	const { chat } = mountChat({ api: '/api/chat', body: () => ({ conversationId: 'c1' }), fetch: route, onFinish: (message, reason) => finished.push([message, reason]) })

	const sending = chat.send('  Hola  ')
	assert.equal(chat.status.value, 'streaming')
	await sending

	assert.equal(chat.status.value, 'idle')
	assert.equal(chat.error.value, null)
	assert.deepEqual(chat.messages.value, [
		{ content: 'Hola', role: 'user' },
		{ content: '¡Hola, Diego!', role: 'assistant' },
	])
	assert.deepEqual(finished, [[{ content: '¡Hola, Diego!', role: 'assistant' }, 'end']])
	assert.deepEqual(JSON.parse(String(route.calls[0]!.init.body)), { conversationId: 'c1', messages: [{ content: 'Hola', role: 'user' }] })
})

for (const [name, response, error] of [
	['the route answers with an HTTP error', () => Response.json({ code: 'FORBIDDEN' }, { status: 403 }), { code: 'http', status: 403 }],
	['the stream reports a provider error', () => chunkedResponse([`${JSON.stringify({ code: 'rate_limited', type: 'error' })}\n`]), { code: 'rate_limited' }],
	['the stream ends without done', () => chunkedResponse([`${JSON.stringify({ text: 'Ho', type: 'text' })}\n`]), { code: 'network' }],
	['the network fails', () => Promise.reject(new TypeError('fetch failed')), { code: 'network' }],
] as const) {
	test(`when ${name}, the chat shows an error and keeps the user's message to retry`, async () => {
		const { chat } = mountChat({ api: '/api/chat', fetch: fakeFetch(response) })

		await chat.send('Hola')

		assert.equal(chat.status.value, 'error')
		assert.deepEqual(chat.error.value, error)
		assert.equal(chat.messages.value[0]?.content, 'Hola')
		assert.notEqual(chat.messages.value.at(-1)?.content, '', 'an empty assistant reply must not stay in the conversation')
	})
}

/** A route whose NDJSON lines the test sends one by one. */
function steppedRoute() {
	let controller!: ReadableStreamDefaultController<Uint8Array>
	const body = new ReadableStream<Uint8Array>({ start: (stream) => void (controller = stream) })
	return {
		close: () => controller.close(),
		fetch: fakeFetch(() => new Response(body)),
		async send(event: ChatStreamEvent) {
			controller.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`))
			await new Promise((resolve) => setImmediate(resolve))
		},
	}
}

const source = { title: 'Precios', url: 'https://example.com/precios' }
const usage = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 1, outputTokens: 1, webSearches: 1 }

test('the sources of a reply stay in its message and are not sent back', async () => {
	const reply = `${JSON.stringify({ text: 'Cuesta 5.', type: 'text' })}\n${JSON.stringify({ model: 'claude-test', sources: [source], stopReason: 'end', type: 'done', usage })}\n`
	const route = fakeFetch(() => chunkedResponse([reply]))
	const finished: ChatMessage[] = []
	const { chat } = mountChat({ api: '/api/chat', fetch: route, onFinish: (message) => finished.push(message) })

	await chat.send('¿Cuánto cuesta?')
	await chat.send('¿Seguro?')

	const answer = { content: 'Cuesta 5.', role: 'assistant', sources: [source] }
	assert.deepEqual(chat.messages.value[1], answer)
	assert.deepEqual(finished[0], answer)
	assert.deepEqual(JSON.parse(String(route.calls[1]!.init.body)).messages[1], { content: 'Cuesta 5.', role: 'assistant' })
})

test('activity shows the last data until more text arrives, and onData gets them all', async () => {
	const route = steppedRoute()
	const received: unknown[] = []
	const { chat } = mountChat({ api: '/api/chat', fetch: route.fetch, onData: (data) => received.push(data) })
	const sending = chat.send('Hola')

	await route.send({ data: 'Buscando…', type: 'data' })
	assert.equal(chat.activity.value, 'Buscando…')
	assert.equal(chat.messages.value.at(-1)?.content, '', 'data must not mix with the text')
	await route.send({ data: { order: 7 }, type: 'data' })
	await route.send({ text: 'Listo.', type: 'text' })
	assert.equal(chat.activity.value, null)
	await route.send({ data: 'Otra vez…', type: 'data' })
	route.close()
	await sending

	assert.equal(chat.activity.value, null, 'a finished reply has no activity')
	assert.deepEqual(received, ['Buscando…', { order: 7 }, 'Otra vez…'])
})

test('a page callback that fails does not turn a good reply into an error', async (context) => {
	const logged = context.mock.method(console, 'error', () => {})
	const { chat } = mountChat({
		api: '/api/chat',
		fetch: routeAnsweringWith(['Hola']),
		onFinish: () => {
			throw new Error('bug in the page')
		},
	})

	await chat.send('Hola')

	assert.equal(chat.status.value, 'idle')
	assert.equal(logged.mock.callCount(), 1)
})

for (const [stopReason, status, error] of [
	['max_tokens', 'error', { code: 'max_tokens' }],
	['refusal', 'error', { code: 'refusal' }],
	['other', 'error', { code: 'provider' }],
	['end', 'idle', null],
] as const) {
	test(`a reply without text that ends with ${stopReason} leaves the chat in ${status}`, async () => {
		const finished: ChatStopReason[] = []
		const done = { model: 'claude-test', sources: [], stopReason, type: 'done', usage }
		const { chat } = mountChat({ api: '/api/chat', fetch: fakeFetch(() => chunkedResponse([`${JSON.stringify(done)}\n`])), onFinish: (_message, reason) => finished.push(reason) })

		await chat.send('Hola')

		assert.deepEqual({ error: chat.error.value, status: chat.status.value }, { error, status })
		assert.deepEqual(chat.messages.value, [{ content: 'Hola', role: 'user' }])
		assert.deepEqual(finished, [stopReason])
	})
}

test('onFinish finds the reply already closed, so it can send another message', async () => {
	const done = { model: 'claude-test', sources: [], stopReason: 'refusal', type: 'done', usage }
	const route = fakeFetch(() => chunkedResponse([`${JSON.stringify({ data: 'Pensando…', type: 'data' })}\n${JSON.stringify(done)}\n`]))
	const seen: unknown[] = []
	let retry: Promise<void> | undefined
	const { chat } = mountChat({
		api: '/api/chat',
		fetch: route,
		onFinish: () => {
			seen.push(chat.status.value, chat.activity.value)
			retry ??= chat.send('Dos')
		},
	})

	await chat.send('Uno')
	await retry

	assert.deepEqual(seen.slice(0, 2), ['error', null])
	assert.deepEqual(JSON.parse(String(route.calls[1]!.init.body)).messages, [
		{ content: 'Uno', role: 'user' },
		{ content: 'Dos', role: 'user' },
	])
})

test('stop discards what had already arrived in the same chunk', async () => {
	const events = [
		{ text: 'Ho', type: 'text' },
		{ data: 'x', type: 'data' },
		{ text: 'la', type: 'text' },
		{ data: 'y', type: 'data' },
	]
	const received: unknown[] = []
	const { chat } = mountChat({
		api: '/api/chat',
		fetch: fakeFetch(() => chunkedResponse([events.map((event) => `${JSON.stringify(event)}\n`).join('')])),
		onData: (data) => {
			received.push(data)
			chat.stop()
		},
	})

	await chat.send('Hola')

	assert.deepEqual(received, ['x'])
	assert.equal(chat.messages.value.at(-1)?.content, 'Ho')
	assert.equal(chat.status.value, 'idle')
})

test('after reset, what was still arriving does not come back to the conversation', async () => {
	const route = steppedRoute()
	const { chat } = mountChat({ api: '/api/chat', fetch: route.fetch })
	const sending = chat.send('Hola')
	await route.send({ text: 'Uno', type: 'text' })

	chat.reset()
	await route.send({ model: 'claude-test', sources: [source], stopReason: 'end', type: 'done', usage })
	await sending

	assert.deepEqual(chat.messages.value, [])
	assert.equal(chat.status.value, 'idle')
})

test('stop keeps the text received so far and leaves the chat idle', async () => {
	let started!: () => void
	const startedStreaming = new Promise<void>((resolve) => (started = resolve))
	const route = fakeFetch((_url, init) => {
		const encoder = new TextEncoder()
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`${JSON.stringify({ text: 'Parcial', type: 'text' })}\n`))
				init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason))
				started()
			},
		})
		return new Response(body)
	})
	const { chat } = mountChat({ api: '/api/chat', fetch: route })

	const sending = chat.send('Hola')
	await startedStreaming
	await new Promise((resolve) => setImmediate(resolve))
	chat.stop()
	await sending

	assert.equal(chat.status.value, 'idle')
	assert.equal(chat.error.value, null)
	assert.deepEqual(chat.messages.value.at(-1), { content: 'Parcial', role: 'assistant' })
})

test('ignores blank messages and a second send while a reply is streaming', async () => {
	const route = routeAnsweringWith(['Hola'])
	const { chat } = mountChat({ api: '/api/chat', fetch: route })

	await chat.send('   ')
	const first = chat.send('Uno')
	await chat.send('Dos')
	await first

	assert.equal(route.calls.length, 1)
	assert.deepEqual(
		chat.messages.value.map((message) => message.content),
		['Uno', 'Hola'],
	)
})

test('disposing the component aborts the reply in flight', async () => {
	let aborted = false
	const route = fakeFetch(
		(_url, init) =>
			new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => {
					aborted = true
					reject(init.signal!.reason)
				})
			}),
	)
	const { chat, dispose } = mountChat({ api: '/api/chat', fetch: route })

	const sending = chat.send('Hola')
	dispose()
	await sending

	assert.equal(aborted, true)
})
