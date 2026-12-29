import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChatStreamEvent } from '../src/types.ts'

import { createAnthropic } from '../src/anthropic.ts'
import { AiError } from '../src/errors.ts'
import { anthropicError, anthropicStream, chunkedResponse, fakeFetch, sentBody, serverSentEvents, splitEvery, streamUsage } from './helpers.ts'

const conversation = [{ content: 'Hola', role: 'user' }] as const

async function collect(events: AsyncIterable<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
	const all: ChatStreamEvent[] = []
	for await (const event of events) all.push(event)
	return all
}

test('stream turns the Anthropic events into text and a final done, even when chunks cut events in half', async () => {
	const fetch = fakeFetch(() => chunkedResponse(splitEvery(anthropicStream(['¡Ho', 'la!']), 7)))
	const claude = createAnthropic({ apiKey: 'test-key', effort: 'low', fetch })

	const events = await collect(claude.stream({ messages: conversation, system: 'Sé breve.' }))

	assert.deepEqual(events, [
		{ text: '¡Ho', type: 'text' },
		{ text: 'la!', type: 'text' },
		{ model: 'claude-test', sources: [], stopReason: 'end', type: 'done', usage: streamUsage },
	])
	const [{ init, url }] = fetch.calls
	assert.equal(url, 'https://api.anthropic.com/v1/messages')
	assert.deepEqual(init.headers, { 'anthropic-beta': 'server-side-fallback-2026-07-01', 'anthropic-version': '2026-10-21', 'content-type': 'application/json', 'x-api-key': 'test-key' })
	assert.deepEqual(JSON.parse(String(init.body)), { fallbacks: 'default', max_tokens: 16_000, messages: conversation, model: 'claude-opus-5-6', output_config: { effort: 'low' }, stream: true, system: 'Sé breve.' })
})

test('generate joins the text blocks and reports why the answer stopped, what it used and which model answered', async () => {
	const fetch = fakeFetch(() =>
		chunkedResponse([
			serverSentEvents([
				{ message: { model: 'claude-haiku-5-5', usage: { input_tokens: 3, output_tokens: 1 } }, type: 'message_start' },
				{ content_block: { signature: '', thinking: '', type: 'thinking' }, index: 0, type: 'content_block_start' },
				{ delta: { signature: 'abc', type: 'signature_delta' }, index: 0, type: 'content_block_delta' },
				{ content_block: { text: '', type: 'text' }, index: 1, type: 'content_block_start' },
				{ delta: { text: 'Uno ', type: 'text_delta' }, index: 1, type: 'content_block_delta' },
				{ content_block: { text: '', type: 'text' }, index: 2, type: 'content_block_start' },
				{ delta: { text: 'dos', type: 'text_delta' }, index: 2, type: 'content_block_delta' },
				{ delta: { stop_reason: 'max_tokens' }, type: 'message_delta', usage: { output_tokens: 4 } },
				{ type: 'message_stop' },
			]),
		]),
	)
	const claude = createAnthropic({ apiKey: 'test-key', fetch, model: 'claude-haiku-5-5' })

	const result = await claude.generate({ messages: conversation })

	assert.deepEqual(result, { model: 'claude-haiku-5-5', sources: [], stopReason: 'max_tokens', text: 'Uno dos', usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 3, outputTokens: 4, webSearches: 0 } })
	assert.equal(sentBody(fetch).model, 'claude-haiku-5-5')
	assert.equal(sentBody(fetch).fallbacks, undefined, 'models without fallback support must not send it')
})

test('when another model takes over halfway, the result names the one that answered', async () => {
	const events = serverSentEvents([
		{ message: { model: 'claude-opus-5-6', usage: {} }, type: 'message_start' },
		{ content_block: { from: { model: 'claude-opus-5-6' }, to: { model: 'claude-opus-5-5' }, type: 'fallback' }, index: 0, type: 'content_block_start' },
		{ delta: { stop_reason: 'end_turn' }, type: 'message_delta' },
		{ type: 'message_stop' },
	])
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(() => chunkedResponse([events])) })

	assert.equal((await claude.generate({ messages: conversation })).model, 'claude-opus-5-5')
})

for (const [status, type, code] of [
	[401, 'authentication_error', 'auth'],
	[429, 'rate_limit_error', 'rate_limited'],
	[529, 'overloaded_error', 'overloaded'],
	[400, 'invalid_request_error', 'bad_request'],
	[500, 'api_error', 'provider'],
] as const) {
	test(`an HTTP ${status} from Anthropic becomes the safe code ${code}`, async () => {
		const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(() => anthropicError(status, type)), maxRetries: 0 })

		await assert.rejects(claude.generate({ messages: conversation }), (error: unknown) => error instanceof AiError && error.code === code && error.status === status && !error.message.includes('internal detail') && error.cause === 'internal detail')
		assert.deepEqual(await collect(claude.stream({ messages: conversation })), [{ code, type: 'error' }])
	})
}

test('an error event in the middle of the stream ends it with that error', async () => {
	const sse = `event: content_block_delta\ndata: ${JSON.stringify({ delta: { text: 'Hola', type: 'text_delta' }, type: 'content_block_delta' })}\n\nevent: error\ndata: ${JSON.stringify({ error: { type: 'overloaded_error' }, type: 'error' })}\n\n`
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(() => chunkedResponse([sse])) })

	assert.deepEqual(await collect(claude.stream({ messages: conversation })), [
		{ text: 'Hola', type: 'text' },
		{ code: 'overloaded', type: 'error' },
	])
})

test('a stream cut before message_stop ends with a provider error instead of a silent done', async () => {
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(() => chunkedResponse([anthropicStream(['Hola']).split('event: message_stop')[0]!])) })

	const events = await collect(claude.stream({ messages: conversation }))

	assert.deepEqual(events.at(-1), { code: 'provider', type: 'error' })
})

test('toResponse sends one JSON event per line for useChat', async () => {
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(() => chunkedResponse([anthropicStream(['Hola'])])) })

	const response = claude.stream({ messages: conversation }).toResponse()

	assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8')
	assert.equal(response.headers.get('cache-control'), 'no-store')
	const lines = (await response.text())
		.trimEnd()
		.split('\n')
		.map((line) => JSON.parse(line))
	assert.deepEqual(lines, [
		{ text: 'Hola', type: 'text' },
		{ model: 'claude-test', sources: [], stopReason: 'end', type: 'done', usage: streamUsage },
	])
})

for (const [name, messages] of [
	['an empty conversation', []],
	['a conversation that starts with the assistant', [{ content: 'Hola', role: 'assistant' }]],
	['a blank message', [{ content: '  ', role: 'user' }]],
	['an unknown role', [{ content: 'Hola', role: 'system' }]],
	['an empty message', [{ content: 'Hola', role: 'user' }, null]],
	['a part that is not one', [{ content: [null], role: 'user' }]],
	['a text part without text', [{ content: [{ type: 'text' }], role: 'user' }]],
	['a document without text', [{ content: [{ type: 'document' }], role: 'user' }]],
	['an image without data', [{ content: [{ mediaType: 'image/png', type: 'image' }], role: 'user' }]],
	['an image format that Claude does not read', [{ content: [{ data: 'cG5n', mediaType: 'image/svg+xml', type: 'image' }], role: 'user' }]],
	['a message without parts', [{ content: [], role: 'user' }]],
	['an unknown part', [{ content: [{ type: 'video' }], role: 'user' }]],
	[
		'a file from the assistant',
		[
			{ content: 'Hola', role: 'user' },
			{ content: [{ text: 'Hola', type: 'text' }], role: 'assistant' },
		],
	],
] as const) {
	test(`rejects ${name} without calling Anthropic`, async () => {
		const fetch = fakeFetch(() => Response.json({}))
		const claude = createAnthropic({ apiKey: 'test-key', fetch })

		// Invalid on purpose, as it may arrive from an unchecked caller.
		await assert.rejects(claude.generate({ messages: messages as never }), (error: unknown) => error instanceof AiError && error.code === 'bad_request')
		assert.equal(fetch.calls.length, 0)
	})
}

test('images and documents reach Anthropic in its format', async () => {
	const fetch = fakeFetch(() => chunkedResponse([anthropicStream(['Hola'])]))
	const claude = createAnthropic({ apiKey: 'test-key', fetch })

	await claude.generate({
		messages: [
			{
				content: [
					{ data: new TextEncoder().encode('png'), mediaType: 'image/png', type: 'image', url: undefined },
					{ type: 'image', url: 'https://example.com/a.png' },
					{ data: 'cGRm', title: 'Factura', type: 'pdf' },
					{ type: 'pdf', url: 'https://example.com/a.pdf' },
					{ text: 'a,b', title: 'Datos', type: 'document' },
					{ text: 'Compáralos.', type: 'text' },
				],
				role: 'user',
			},
		],
	})

	assert.deepEqual(sentBody(fetch).messages[0].content, [
		{ source: { data: 'cG5n', media_type: 'image/png', type: 'base64' }, type: 'image' },
		{ source: { type: 'url', url: 'https://example.com/a.png' }, type: 'image' },
		{ source: { data: 'cGRm', media_type: 'application/pdf', type: 'base64' }, title: 'Factura', type: 'document' },
		{ source: { type: 'url', url: 'https://example.com/a.pdf' }, type: 'document' },
		{ source: { data: 'a,b', media_type: 'text/plain', type: 'text' }, title: 'Datos', type: 'document' },
		{ text: 'Compáralos.', type: 'text' },
	])
})

test('cache marks the instructions and the conversation, and the request overrides the client', async () => {
	const fetch = fakeFetch(() => chunkedResponse([anthropicStream(['Hola'])]))
	const claude = createAnthropic({ apiKey: 'test-key', cache: '5m', fetch })

	await claude.generate({ cache: '1h', messages: conversation, system: 'Sé breve.' })

	const mark = { ttl: '1h', type: 'ephemeral' }
	assert.deepEqual(sentBody(fetch).cache_control, mark)
	assert.deepEqual(sentBody(fetch).system, [{ cache_control: mark, text: 'Sé breve.', type: 'text' }])
})

for (const [name, options] of [
	['maxRetries that is not a number', { maxRetries: Number.NaN }],
	['a timeout that would expire at once', { timeout: Infinity }],
] as const) {
	test(`${name} is rejected when the client is created`, () => {
		assert.throws(() => createAnthropic({ apiKey: 'test-key', ...options }), RangeError)
	})
}

test('without a key it fails when created, not on the first request', () => {
	const saved = process.env.ANTHROPIC_API_KEY
	delete process.env.ANTHROPIC_API_KEY
	try {
		assert.throws(() => createAnthropic(), /ANTHROPIC_API_KEY/)
	} finally {
		if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved
	}
})
