import assert from 'node:assert/strict'
import test from 'node:test'

import type { AnthropicOptions, ChatRequest } from '../src/anthropic.ts'
import type { ChatSpend } from '../src/usage.ts'
import type { AnthropicEvent } from './helpers.ts'

import { createAnthropic } from '../src/anthropic.ts'
import { anthropicError, anthropicStream, chunkedResponse, fakeFetch, serverSentEvents, streamUsage } from './helpers.ts'

const messages = [{ content: 'Hola', role: 'user' }] as const

/** A client and a request that write down what each call to the API spent. */
function spending(fetch: typeof globalThis.fetch, options: AnthropicOptions = {}) {
	const spends: ChatSpend[] = []
	const request = { messages, onSpend: (spend: ChatSpend) => void spends.push(spend) } satisfies ChatRequest
	return { claude: createAnthropic({ apiKey: 'test-key', fetch, ...options }), request, spends }
}

const started = { message: { model: 'claude-test', usage: { input_tokens: 10, output_tokens: 1 } }, type: 'message_start' }
const block = (index: number, content: object, ...deltas: object[]): AnthropicEvent[] => [{ content_block: content, index, type: 'content_block_start' }, ...deltas.map((delta) => ({ delta, index, type: 'content_block_delta' }))]
const thirtyChars = block(0, { text: '', type: 'text' }, { text: 'a'.repeat(30), type: 'text_delta' })

/** A response that sends `events` and then stays silent until the request is canceled. */
function silentAfter(events: readonly AnthropicEvent[]) {
	return fakeFetch((_url, { signal }) => {
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(serverSentEvents(events)))
				signal!.addEventListener('abort', () => controller.error(signal!.reason))
			},
		})
		return new Response(body)
	})
}

/** What was used until the cut: the input is exact and the output comes from the received text. */
const cut = { estimated: true, model: 'claude-test', usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 10, outputTokens: 10, webSearches: 0 } }

test('a complete answer reports exactly what it spent, once', async () => {
	const { claude, request, spends } = spending(fakeFetch(() => chunkedResponse([anthropicStream(['Hola'])])))

	await claude.generate(request)

	assert.deepEqual(spends, [{ estimated: false, model: 'claude-test', usage: streamUsage }])
})

test('a visitor who leaves halfway still leaves the spend written down', async () => {
	const { claude, request, spends } = spending(silentAfter([started, ...thirtyChars]))

	const reader = claude.stream(request).toResponse().body!.getReader()
	await reader.read()
	await reader.cancel()

	assert.deepEqual(spends, [cut])
})

test('a canceled request reports what it had spent', async () => {
	const controller = new AbortController()
	const { claude, request, spends } = spending(silentAfter([started, ...thirtyChars]))

	const events = claude.stream({ ...request, signal: controller.signal })[Symbol.asyncIterator]()
	await events.next()
	controller.abort()

	assert.deepEqual((await events.next()).value, { code: 'aborted', type: 'error' })
	assert.deepEqual(spends, [cut])
})

for (const [name, ending] of [
	['an error event', [{ error: { type: 'invalid_request_error' }, type: 'error' }]],
	['a lost connection', []],
] as const) {
	test(`an answer that ${name} cuts reports what it had spent`, async () => {
		const { claude, request, spends } = spending(
			fakeFetch(() => chunkedResponse([serverSentEvents([started, ...thirtyChars, ...ending])])),
			{ maxRetries: 0 },
		)

		await assert.rejects(claude.generate(request))

		assert.deepEqual(spends, [cut])
	})
}

test('the estimate counts reasoning, tool inputs and the searches that worked', async () => {
	const events = [
		started,
		...block(0, { thinking: '', type: 'thinking' }, { thinking: 'a'.repeat(15), type: 'thinking_delta' }),
		...block(1, { id: 's', input: {}, name: 'web_search', type: 'server_tool_use' }, { partial_json: 'b'.repeat(15), type: 'input_json_delta' }),
		...block(2, { content: [], tool_use_id: 's', type: 'web_search_tool_result' }),
		...block(3, { content: { error_code: 'unavailable', type: 'web_search_tool_result_error' }, tool_use_id: 's', type: 'web_search_tool_result' }),
	]
	const { claude, request, spends } = spending(
		fakeFetch(() => chunkedResponse([serverSentEvents(events)])),
		{ maxRetries: 0 },
	)

	await assert.rejects(claude.generate(request))

	assert.deepEqual(spends, [{ ...cut, usage: { ...cut.usage, webSearches: 1 } }])
})

test('a request that Anthropic rejects spends nothing', async () => {
	const { claude, request, spends } = spending(fakeFetch(() => anthropicError(400, 'invalid_request_error')))

	await assert.rejects(claude.generate(request))

	assert.deepEqual(spends, [])
})

test('failing to write down the spend does not lose the answer', async () => {
	const errors: unknown[] = []
	const { claude } = spending(
		fakeFetch(() => chunkedResponse([anthropicStream(['Hola'])])),
		{ onError: (error) => errors.push(error) },
	)

	const { text } = await claude.generate({ messages, onSpend: () => Promise.reject(new Error('database down')) })

	assert.equal(text, 'Hola')
	assert.deepEqual(errors, [new Error('database down')])
})
