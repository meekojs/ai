import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { JsonSchemaSource } from '../src/json-schema.ts'

import { createAnthropic } from '../src/anthropic.ts'
import { AiError } from '../src/errors.ts'
import { anthropicStream, chunkedResponse, fakeFetch, fetchSequence, sentBody, streamUsage } from './helpers.ts'

const messages = [{ content: 'Lee el recibo.', role: 'user' }] as const

/** A schema with a rule that the model only sees in the description: a positive total. */
const receipt = {
	'~standard': {
		jsonSchema: { input: () => ({ properties: { total: { minimum: 1, type: 'number' } }, required: ['total'], type: 'object' }) },
		validate: (value: unknown) => ((value as { total: number }).total >= 1 ? { value: value as { total: number } } : { issues: [{ message: 'too small' }] }),
		vendor: 'test',
		version: 1,
	},
} as const satisfies JsonSchemaSource

const answering = (text: string, stopReason?: string) => () => chunkedResponse([anthropicStream([text], stopReason)])

test('generateObject sends the strict schema and returns the validated value', async () => {
	const fetch = fakeFetch(answering('{"total":12}'))

	const result = await createAnthropic({ apiKey: 'test-key', effort: 'low', fetch }).generateObject({ messages, schema: receipt })

	assert.deepEqual(result, { model: 'claude-test', sources: [], usage: streamUsage, value: { total: 12 } })
	assert.deepEqual(sentBody(fetch).output_config, {
		effort: 'low',
		format: { schema: { additionalProperties: false, properties: { total: { description: '{minimum: 1}', type: 'number' } }, required: ['total'], type: 'object' }, type: 'json_schema' },
	})
})

for (const [name, text, stopReason, code] of [
	['a refusal', 'No puedo.', 'refusal', 'refusal'],
	['an answer that does not fit', '{"tot', 'max_tokens', 'max_tokens'],
	['a value that breaks a rule of the schema', '{"total":0}', 'end_turn', 'invalid_output'],
	['text that is not JSON', 'Son 12.', 'end_turn', 'invalid_output'],
] as const) {
	test(`${name} fails with the code ${code}`, async () => {
		const claude = createAnthropic({ apiKey: 'test-key', fetch: fakeFetch(answering(text, stopReason)) })

		await assert.rejects(claude.generateObject({ messages, schema: receipt }), (error: unknown) => error instanceof AiError && error.code === code)
	})
}

test('an answer that Anthropic could not fit to the schema is discarded and asked again', async () => {
	const fetch = fetchSequence(answering('{"tot', 'schema_enforcement_failed'), answering('{"total":12}'))

	const { value } = await createAnthropic({ apiKey: 'test-key', fetch }).generateObject({ messages, schema: receipt })

	assert.deepEqual(value, { total: 12 })
})
