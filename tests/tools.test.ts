import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import type { AnthropicOptions, ChatRequest, ChatRound } from '../src/anthropic.ts'
import type { JsonSchemaSource } from '../src/json-schema.ts'
import type { ChatTool, ToolOptions } from '../src/tools.ts'
import type { ChatSpend } from '../src/usage.ts'
import type { AnthropicEvent } from './helpers.ts'

import { createAnthropic } from '../src/anthropic.ts'
import { AiError } from '../src/errors.ts'
import { defineTool, ToolError, webFetch, webSearch } from '../src/tools.ts'
import { addUsage } from '../src/usage.ts'
import { anthropicMessage, fetchSequence, sentBody } from './helpers.ts'

const messages = [{ content: '¿Dónde está el pedido 7?', role: 'user' }] as const

const orderInput = {
	'~standard': {
		jsonSchema: { input: () => ({ properties: { id: { type: 'string' } }, required: ['id'], type: 'object' }) },
		validate: (value: unknown) => (typeof (value as { id?: unknown }).id === 'string' ? { value: value as { id: string } } : { issues: [{ message: 'Obligatorio', path: ['id'] }] }),
		vendor: 'test',
		version: 1,
	},
} as const satisfies JsonSchemaSource

function orderTool(run: ToolOptions<typeof orderInput>['run'] = () => 'Enviado'): ChatTool {
	return defineTool({ description: 'Busca un pedido.', input: orderInput, name: 'find_order', run })
}

const call = (id: string, input: object = { id: '7' }, name = 'find_order'): AnthropicEvent => ({ id, input, name, type: 'tool_use' })
const text = (value: string, citations?: object[]): AnthropicEvent => ({ text: value, type: 'text', ...(citations ? { citations } : {}) })
const asks =
	(...blocks: AnthropicEvent[]) =>
	() =>
		anthropicMessage(blocks, 'tool_use')
const answers =
	(value = 'Salió ayer.') =>
	() =>
		anthropicMessage([text(value)])

function ask(responses: readonly (() => Response)[], request: Partial<ChatRequest>, options: AnthropicOptions = {}) {
	const fetch = fetchSequence(...responses)
	const claude = createAnthropic({ apiKey: 'test-key', fetch, ...options })
	return { fetch, result: claude.generate({ messages, tools: [orderTool()], ...request }) }
}

/** The content of the last message of the request number `index`. */
function lastContent(fetch: ReturnType<typeof fetchSequence>, index: number): unknown {
	return sentBody(fetch, index).messages.at(-1)!.content
}

describe('tool rounds', () => {
	test('with tools, the instructions explain from the first message why earlier answers show no tool use', async () => {
		const first = ask([answers()], { system: 'Sé breve.' })
		const later = ask([answers()], { messages: [...messages, { content: 'En reparto.', role: 'assistant' }, { content: '¿Seguro?', role: 'user' }], system: 'Sé breve.' })
		const plain = ask([answers()], { system: 'Sé breve.', tools: [] })
		await Promise.all([first.result, later.result, plain.result])

		const system = String(sentBody(first.fetch).system)
		assert.match(system, /^Sé breve\.\n\n.*no las herramientas que usaste/)
		assert.equal(sentBody(later.fetch).system, system, 'a change would discard the cached conversation')
		assert.equal(sentBody(plain.fetch).system, 'Sé breve.')
	})

	test('the model asks, the tool runs and its result goes back with the untouched answer', async () => {
		const inputs: unknown[] = []
		const thinking = { signature: 'firma', thinking: '', type: 'thinking' }
		const tools = [
			orderTool((input) => {
				inputs.push(input)
				return { status: 'enviado' }
			}),
		]
		const { fetch, result } = ask([asks(thinking, text('Voy a mirarlo.'), call('a')), answers()], { tools })

		assert.deepEqual(await result, {
			model: 'claude-test',
			sources: [],
			stopReason: 'end',
			text: 'Salió ayer.',
			usage: { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 20, outputTokens: 10, webSearches: 0 },
		})
		assert.deepEqual(inputs, [{ id: '7' }])
		assert.deepEqual(sentBody(fetch, 0).tools, [
			{ description: 'Busca un pedido.', input_schema: { additionalProperties: false, properties: { id: { type: 'string' } }, required: ['id'], type: 'object' }, name: 'find_order', strict: true },
		])
		assert.deepEqual(sentBody(fetch, 1).messages, [
			...messages,
			{ content: [thinking, text('Voy a mirarlo.'), call('a')], role: 'assistant' },
			{ content: [{ content: '{"status":"enviado"}', tool_use_id: 'a', type: 'tool_result' }], role: 'user' },
		])
	})

	test('several calls run at the same time and answer in one message, in order', async () => {
		let release = () => {}
		const second = new Promise<void>((resolve) => (release = resolve))
		const tools = [
			orderTool(async ({ id }) => {
				if (id === '1') await second
				else release()
				return id
			}),
		]
		const { fetch, result } = ask([asks(call('a', { id: '1' }), call('b', { id: '2' })), answers()], { tools })
		await result

		assert.deepEqual(lastContent(fetch, 1), [
			{ content: '1', tool_use_id: 'a', type: 'tool_result' },
			{ content: '2', tool_use_id: 'b', type: 'tool_result' },
		])
	})

	for (const [name, block, run, content, reported] of [
		['an invalid input', call('a', {}), undefined, 'La entrada no es válida. id: Obligatorio', false],
		['an unknown tool', call('a', {}, 'delete_all'), undefined, 'Esa herramienta no existe.', false],
		[
			'a ToolError',
			call('a'),
			() => {
				throw new ToolError('No existe ese pedido.')
			},
			'No existe ese pedido.',
			false,
		],
		[
			'any other error',
			call('a'),
			() => {
				throw new Error('connect 10.0.0.4')
			},
			'La herramienta falló por un error interno.',
			true,
		],
	] as const) {
		test(`${name} reaches the model as a failed result, ${reported ? 'without its detail, and onError gets it' : 'with its reason'}`, async () => {
			const errors: unknown[] = []
			const { fetch, result } = ask([asks(block), answers()], { tools: [orderTool(run)] }, { onError: (error) => errors.push(error) })
			await result

			assert.deepEqual(lastContent(fetch, 1), [{ content, is_error: true, tool_use_id: 'a', type: 'tool_result' }])
			assert.equal(errors.length, reported ? 1 : 0)
		})
	}

	test('a tool that never ends does not hold a canceled answer', async () => {
		const controller = new AbortController()
		const tools = [
			orderTool(() => {
				controller.abort()
				return new Promise(() => {})
			}),
		]
		const { fetch, result } = ask([asks(call('a')), answers()], { signal: controller.signal, tools })

		await assert.rejects(result, (error: unknown) => error instanceof AiError && error.code === 'aborted')
		assert.equal(fetch.calls.length, 1)
	})

	test('a tool does not run if the answer was canceled before', async () => {
		const controller = new AbortController()
		let runs = 0
		const { result } = ask([asks(call('a')), answers()], { onRound: () => controller.abort(), signal: controller.signal, tools: [orderTool(() => runs++)] })

		await assert.rejects(result, (error: unknown) => error instanceof AiError && error.code === 'aborted')
		assert.equal(runs, 0)
	})

	test('a tool that returns nothing tells the model that it finished', async () => {
		const { fetch, result } = ask([asks(call('a')), answers()], { tools: [orderTool(() => undefined)] })
		await result

		assert.deepEqual(lastContent(fetch, 1), [{ content: 'Hecho.', tool_use_id: 'a', type: 'tool_result' }])
	})

	test('an onError that fails does not break the answer', async () => {
		const { result } = ask(
			[asks(call('a')), answers()],
			{ tools: [orderTool(() => new Error('returned'))] },
			{
				onError: () => {
					throw new Error('no log')
				},
			},
		)

		assert.equal((await result).text, 'Salió ayer.')
	})

	test('a call cut by the token limit is not run', async () => {
		let runs = 0
		const { result } = ask([() => anthropicMessage([call('a')], 'max_tokens')], { tools: [orderTool(() => runs++)] })

		assert.equal((await result).stopReason, 'max_tokens')
		assert.equal(runs, 0)
	})

	test('a paused turn goes on from where it was, in the same container', async () => {
		const paused = () => anthropicMessage([text('Busco.')], 'pause_turn', { container: { id: 'box' } })
		const { fetch, result } = ask([paused, answers()], { tools: [webSearch()] })

		assert.equal((await result).stopReason, 'end')
		assert.equal(sentBody(fetch, 1).container, 'box')
		assert.deepEqual(sentBody(fetch, 1).messages, [...messages, { content: [text('Busco.')], role: 'assistant' }])
	})

	test('after another model takes over, only what it can read goes back', async () => {
		const handover = { from: { model: 'a' }, to: { model: 'b' }, type: 'fallback' }
		const thinking = { signature: 'firma', thinking: '', type: 'thinking' }
		const { fetch, result } = ask([asks(thinking, text('Voy.'), call('lost'), handover, thinking, call('a')), answers()], {})
		await result

		assert.deepEqual(sentBody(fetch, 1).messages.at(-2)!.content, [text('Voy.'), handover, thinking, call('a')])
		assert.equal((lastContent(fetch, 1) as unknown[]).length, 1)
	})
})

describe('limits', () => {
	test('the last round cannot use tools, and the model is told', async () => {
		const { fetch, result } = ask([asks(call('a')), answers()], { maxRounds: 2 })
		await result

		assert.equal(sentBody(fetch, 0).tool_choice, undefined)
		assert.deepEqual(sentBody(fetch, 1).tool_choice, { type: 'none' })
		const content = lastContent(fetch, 1) as { type: string }[]
		assert.deepEqual(
			content.map(({ type }) => type),
			['tool_result', 'text'],
		)
	})

	test('while a web search is pending, only the results go back', async () => {
		const pending = { id: 's', input: { query: 'x' }, name: 'web_search', type: 'server_tool_use' }
		const { fetch, result } = ask([asks(pending, call('a')), answers()], { maxRounds: 2 })
		await result

		assert.equal((lastContent(fetch, 1) as unknown[]).length, 1)
	})

	test('the last round does not save a conversation that nobody can read', async () => {
		const { fetch, result } = ask([asks(call('a')), answers()], { cache: '5m', maxRounds: 2 })
		await result

		assert.deepEqual(sentBody(fetch, 0).cache_control, { ttl: '5m', type: 'ephemeral' })
		assert.equal(sentBody(fetch, 1).cache_control, undefined)
	})

	test('onSpend reports every round and every repeated attempt, and together they are the usage of the answer', async () => {
		const spends: ChatSpend[] = []
		const discarded = () => anthropicMessage([text('{')], 'schema_enforcement_failed')
		const { result } = ask([asks(call('a')), discarded, answers()], { onSpend: (spend) => void spends.push(spend) })

		const { usage } = await result

		assert.equal(spends.length, 3)
		assert.deepEqual(spends.map((spend) => spend.usage).reduce(addUsage), usage)
		assert.equal(usage.inputTokens, 30)
	})

	test('a maxRounds that would not limit anything is rejected before asking', async () => {
		const { fetch, result } = ask([asks(call('a'))], { maxRounds: Number.NaN })

		await assert.rejects(result, RangeError)
		assert.equal(fetch.calls.length, 0)
	})

	test('onRound sees each round and can make the next one the last', async () => {
		const rounds: ChatRound[] = []
		const { fetch, result } = ask([asks(call('a')), answers()], {
			onRound: (round) => {
				rounds.push(round)
				return 'stop'
			},
		})
		await result

		const usage = { cacheReadTokens: 0, cacheWriteTokens: 0, inputTokens: 10, outputTokens: 5, webSearches: 0 }
		assert.deepEqual(rounds, [
			{ model: 'claude-test', round: 1, usage },
			{ model: 'claude-test', round: 2, usage },
		])
		assert.deepEqual(sentBody(fetch, 1).tool_choice, { type: 'none' })
	})
})

test('a stream separates the text before and after a tool', async () => {
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fetchSequence(asks(text('Voy a mirarlo.'), call('a')), answers()) })
	let shown = ''
	for await (const event of claude.stream({ messages, tools: [orderTool()] })) if (event.type === 'text') shown += event.text

	assert.equal(shown, 'Voy a mirarlo.\n\nSalió ayer.')
})

test('a stream announces the tools that ask for it and shows their data while they run', async () => {
	let release = () => {}
	const shown = new Promise<void>((resolve) => (release = resolve))
	const order = defineTool({
		announce: 'Buscando el pedido…',
		description: 'Busca un pedido.',
		input: orderInput,
		name: 'find_order',
		run: async ({ id }, { emit }) => {
			emit({ order: id })
			// It only ends if the page got the data before the result.
			await shown
			return 'Enviado'
		},
	})
	const search = { id: 's', input: { query: 'x' }, name: 'web_search', type: 'server_tool_use' }
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fetchSequence(asks(search, call('a')), answers()) })
	const events = []
	for await (const event of claude.stream({ messages, tools: [order, webSearch({ announce: { step: 'web' } })] })) {
		events.push(event.type === 'data' ? event.data : event.type)
		if (event.type === 'data' && (event.data as { order?: string }).order) release()
	}

	assert.deepEqual(events, [{ step: 'web' }, 'Buscando el pedido…', { order: '7' }, 'text', 'done'])
})

test('data that cannot reach the browser is reported and does not fail the tool', async () => {
	const errors: unknown[] = []
	const tools = [
		orderTool((_input, { emit }) => {
			emit(() => {})
			return 'Cobrado'
		}),
	]
	const { fetch, result } = ask([asks(call('a')), answers()], { tools }, { onError: (error) => errors.push(error) })
	await result

	assert.deepEqual(lastContent(fetch, 1), [{ content: 'Cobrado', tool_use_id: 'a', type: 'tool_result' }])
	assert.ok(errors[0] instanceof TypeError)
	assert.throws(() => webSearch({ announce: () => {} }), TypeError)
})

test('generateObject can use tools before answering, and ignores a comment before the JSON', async () => {
	const claude = createAnthropic({ apiKey: 'test-key', fetch: fetchSequence(asks(text('Lo busco.'), call('a')), () => anthropicMessage([text('Listo.'), text('{"id":"7"}')])) })

	const { value } = await claude.generateObject({ messages, schema: orderInput, tools: [orderTool()] })

	assert.deepEqual(value, { id: '7' })
})

describe('web tools', () => {
	test('their options reach Anthropic in its format', () => {
		assert.deepEqual(webSearch({ allowedDomains: ['example.com'], location: { country: 'PE' }, maxUses: 2 }).definition, {
			allowed_callers: ['direct'],
			allowed_domains: ['example.com'],
			max_uses: 2,
			name: 'web_search',
			type: 'web_search_20260318',
			user_location: { country: 'PE', type: 'approximate' },
		})
		assert.deepEqual(webFetch({ blockedDomains: ['example.com'], citations: true, filter: true, maxContentTokens: 900 }).definition, {
			blocked_domains: ['example.com'],
			citations: { enabled: true },
			max_content_tokens: 900,
			name: 'web_fetch',
			type: 'web_fetch_20260318',
		})
	})

	test('the answer lists once each page it cites or opened, and counts the searches', async () => {
		const cited = { title: 'Precios', type: 'web_search_result_location', url: 'https://example.com/precios' }
		const opened = { content: { content: { title: 'Envíos', type: 'document' }, type: 'web_fetch_result', url: 'https://example.com/envios' }, tool_use_id: 's', type: 'web_fetch_tool_result' }
		const unsafe = { title: 'x', type: 'web_search_result_location', url: 'javascript:alert(1)' }
		const failed = { content: { error_code: 'url_not_accessible', type: 'web_fetch_tool_result_error' }, tool_use_id: 't', type: 'web_fetch_tool_result' }
		const { result } = ask([() => anthropicMessage([opened, failed, text('Cuesta 5', [cited, unsafe]), text(' y tarda 2 días.', [cited])], 'end_turn', { usage: { server_tool_use: { web_search_requests: 3 } } })], {
			tools: [webSearch(), webFetch()],
		})

		const { sources, text: answer, usage } = await result

		assert.equal(answer, 'Cuesta 5 y tarda 2 días.')
		assert.deepEqual(sources, [
			{ title: 'Envíos', url: 'https://example.com/envios' },
			{ title: 'Precios', url: 'https://example.com/precios' },
		])
		assert.equal(usage.webSearches, 3)
	})
})
