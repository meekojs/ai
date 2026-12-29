import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { createAnthropic } from '../src/anthropic.ts'
import { AiError } from '../src/errors.ts'
import { anthropicError, anthropicStream, chunkedResponse, fakeFetch, fetchSequence, serverSentEvents } from './helpers.ts'

const messages = [{ content: 'Hola', role: 'user' }] as const
const answer = () => chunkedResponse([anthropicStream(['Hola'])])
const cut = () => chunkedResponse([anthropicStream(['Ho']).split('event: message_delta')[0]!])
const overloaded = () => chunkedResponse([serverSentEvents([{ error: { type: 'overloaded_error' }, type: 'error' }])])

function clientOf(fetch: typeof globalThis.fetch, options: { maxRetries?: number; timeout?: number } = {}) {
	return createAnthropic({ apiKey: 'test-key', fetch, ...options })
}

/** A `fetch` that never answers and fails when its signal is aborted, like the real one. */
function silentFetch() {
	return fakeFetch((_, { signal }) => new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason))))
}

function failsWith(code: string) {
	return (error: unknown) => error instanceof AiError && error.code === code
}

describe('retries', () => {
	for (const [name, failure] of [
		['a rate limit', () => anthropicError(429, 'rate_limit_error')],
		['an overload', () => anthropicError(529, 'overloaded_error')],
		['a status that Anthropic says to retry', () => anthropicError(400, 'invalid_request_error', { 'retry-after': '0', 'x-should-retry': 'true' })],
	] as const) {
		test(`${name} is retried until it answers`, async () => {
			const fetch = fetchSequence(failure, failure, answer)

			assert.equal((await clientOf(fetch).generate({ messages })).text, 'Hola')
			assert.equal(fetch.calls.length, 3)
		})
	}

	for (const [name, failure] of [
		['a bad request', () => anthropicError(400, 'invalid_request_error')],
		['a status that Anthropic says not to retry', () => anthropicError(500, 'api_error', { 'x-should-retry': 'false' })],
		['a spent budget', () => anthropicError(429, 'rate_limit_error', {}, { error_code: 'enforced_spend_limit_reached' })],
		['a wait too long for whoever is waiting', () => anthropicError(429, 'rate_limit_error', { 'retry-after': '3600' })],
	] as const) {
		test(`${name} is not retried`, async () => {
			const fetch = fetchSequence(failure, answer)

			await assert.rejects(clientOf(fetch).generate({ messages }), AiError)
			assert.equal(fetch.calls.length, 1)
		})
	}

	test('it gives up after maxRetries with the last error', async () => {
		const fetch = fetchSequence(() => anthropicError(529, 'overloaded_error', { 'request-id': 'req_1', 'retry-after': '0' }))

		await assert.rejects(clientOf(fetch, { maxRetries: 1 }).generate({ messages }), (error: unknown) => failsWith('overloaded')(error) && (error as AiError).requestId === 'req_1' && (error as AiError).retryable)
		assert.equal(fetch.calls.length, 2)
	})

	test('an answer cut halfway starts over when nobody saw it', async () => {
		const result = await clientOf(fetchSequence(cut, answer)).generate({ messages })

		assert.equal(result.text, 'Hola')
	})

	test('an answer cut halfway fails when its text was already shown', async () => {
		const fetch = fetchSequence(cut, answer)
		const events = []
		for await (const event of clientOf(fetch).stream({ messages })) events.push(event)

		assert.deepEqual(events, [
			{ text: 'Ho', type: 'text' },
			{ code: 'provider', type: 'error' },
		])
		assert.equal(fetch.calls.length, 1)
	})

	test('a failure halfway keeps the request id for support', async () => {
		const fetch = fakeFetch(() => chunkedResponse([], { headers: { 'request-id': 'req_9' } }))

		await assert.rejects(clientOf(fetch, { maxRetries: 0 }).generate({ messages }), (error: unknown) => failsWith('provider')(error) && (error as AiError).requestId === 'req_9')
	})

	test('a stream that fails before its first text is retried', async () => {
		const response = clientOf(fetchSequence(overloaded, answer)).stream({ messages })
		const events = []
		for await (const event of response) events.push(event.type)

		assert.deepEqual(events, ['text', 'done'])
	})
})

describe('cancellation and silence', () => {
	test('aborting cancels the request in flight', async () => {
		const controller = new AbortController()
		const response = clientOf(silentFetch()).generate({ messages, signal: controller.signal })
		controller.abort()

		await assert.rejects(response, failsWith('aborted'))
	})

	test('aborting cancels the wait before a retry', async () => {
		const controller = new AbortController()
		const fetch = fakeFetch(() => {
			setTimeout(() => controller.abort())
			return anthropicError(529, 'overloaded_error', { 'retry-after': '30' })
		})

		await assert.rejects(clientOf(fetch).generate({ messages, signal: controller.signal }), failsWith('aborted'))
		assert.equal(fetch.calls.length, 1)
	})

	test('leaving a stream halfway cancels the request', async () => {
		let released = false
		const body = new ReadableStream<Uint8Array>({
			cancel() {
				released = true
			},
			start: (controller) => controller.enqueue(new TextEncoder().encode(anthropicStream(['Hola']).split('event: message_delta')[0])),
		})
		const fetch = fakeFetch(() => new Response(body))
		for await (const _event of clientOf(fetch).stream({ messages })) break

		assert.equal(fetch.calls[0]!.init.signal!.aborted, true)
		assert.equal(released, true)
	})

	test('a reader that leaves before the first text cancels the request', async () => {
		const silent = silentFetch()
		let requested = (_signal: AbortSignal): void => {}
		const request = new Promise<AbortSignal>((resolve) => (requested = resolve))
		const fetch = fakeFetch((url, init) => {
			requested(init.signal!)
			return silent(url, init)
		})
		const body = clientOf(fetch).stream({ messages }).toResponse().body!
		const signal = await request
		await body.cancel()

		assert.equal(signal.aborted, true)
	})

	test('an answer is read to its end, so that its connection can be reused', async () => {
		let closed = false
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(anthropicStream(['Hola'])))
				setTimeout(() => {
					controller.close()
					closed = true
				})
			},
		})
		await clientOf(fakeFetch(() => new Response(body))).generate({ messages })

		assert.equal(closed, true)
	})

	test('a connection that goes silent fails as a network error', async () => {
		await assert.rejects(clientOf(silentFetch(), { maxRetries: 0, timeout: 5 }).generate({ messages }), failsWith('network'))
	})
})
