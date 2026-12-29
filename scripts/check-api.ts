/**
 * Prueba el paquete contra la API real de Anthropic. Gasta dinero (céntimos): se ejecuta a mano, nunca en la CI.
 *
 * `bun run check:api` hace todas las comprobaciones; `bun run check:api tools cache`, solo esas. Lee
 * `ANTHROPIC_API_KEY` del entorno o de `.env`, y el modelo de `CHECK_API_MODEL`.
 */
import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'

import type { AnthropicOptions, ChatRound, JsonSchemaSource } from '../src/server'

import { AiError, createAnthropic, defineTool, webFetch, webSearch } from '../src/server'

const model = process.env.CHECK_API_MODEL ?? 'claude-haiku-5-5'
const options: AnthropicOptions = { effort: 'low', maxTokens: 2000, model }
const claude = createAnthropic(options)
/** Consumo de todas las comprobaciones que terminaron. */
const spent: Record<string, number> = {}

const ask = (content: string) => [{ content, role: 'user' }] as const

/** Un esquema de un objeto cuyas propiedades son textos o números, sin librería. */
function schemaOf<T extends Record<string, 'number' | 'string'>>(properties: T) {
	type Value = { [K in keyof T]: T[K] extends 'number' ? number : string }
	const isValid = (value: unknown): value is Value => Object.entries(properties).every(([name, type]) => typeof (value as Record<string, unknown> | null)?.[name] === type)
	return {
		'~standard': {
			jsonSchema: { input: () => ({ properties: Object.fromEntries(Object.entries(properties).map(([name, type]) => [name, { type }])), required: Object.keys(properties), type: 'object' }) },
			validate: (value: unknown): { issues: readonly unknown[] } | { issues?: undefined; value: Value } => (isValid(value) ? { value } : { issues: [{ message: 'No tiene la forma pedida.' }] }),
			version: 1,
		},
	} as const satisfies JsonSchemaSource
}

/** Dos herramientas encadenadas: la segunda necesita lo que devuelve la primera, así que hacen falta tres vueltas. */
function orderTools() {
	return [
		defineTool({ description: 'Devuelve el código interno de un pedido a partir de su número.', input: schemaOf({ order: 'number' }), name: 'find_code', run: ({ order }) => ({ code: `ZK-${order}` }) }),
		defineTool({ description: 'Devuelve la ciudad de un envío a partir del código interno del pedido.', input: schemaOf({ code: 'string' }), name: 'find_city', run: ({ code }) => (code === 'ZK-7' ? 'Arequipa' : 'Código desconocido') }),
	]
}

/** Un PNG cuadrado de un solo color. */
function solidPng(size: number, rgb: readonly number[]): Uint8Array {
	const chunk = (type: string, data: Uint8Array): Buffer => {
		const body = Buffer.concat([Buffer.from(type), data])
		const head = Buffer.alloc(4)
		head.writeUInt32BE(data.length)
		const tail = Buffer.alloc(4)
		tail.writeUInt32BE(crc32(body))
		return Buffer.concat([head, body, tail])
	}
	const header = Buffer.alloc(13)
	header.writeUInt32BE(size, 0)
	header.writeUInt32BE(size, 4)
	header.set([8, 2], 8)
	const row = [0, ...Array.from({ length: size }, () => rgb).flat()]
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', header),
		chunk('IDAT', deflateSync(Uint8Array.from(Array.from({ length: size }, () => row).flat()))),
		chunk('IEND', new Uint8Array()),
	])
}

/** Un PDF de una página con una línea de texto. */
function textPdf(line: string): Uint8Array {
	const stream = `BT /F1 24 Tf 40 100 Td (${line}) Tj ET`
	const objects = [
		'<</Type/Catalog/Pages 2 0 R>>',
		'<</Type/Pages/Kids[3 0 R]/Count 1>>',
		'<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>',
		`<</Length ${stream.length}>>stream\n${stream}\nendstream`,
		'<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
	]
	let pdf = '%PDF-1.4\n'
	const offsets = objects.map((object, index) => {
		const offset = pdf.length
		pdf += `${index + 1} 0 obj${object}endobj\n`
		return `${String(offset).padStart(10, '0')} 00000 n \n`
	})
	const table = pdf.length
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${table}\n%%EOF`
	return new TextEncoder().encode(pdf)
}

function count({ usage }: ChatRound): void {
	for (const [name, tokens] of Object.entries(usage)) spent[name] = (spent[name] ?? 0) + tokens
}

/** Cada comprobación lanza si algo falla y devuelve lo que conviene leer. */
const checks: Record<string, () => Promise<unknown>> = {
	async generate() {
		const { model: answered, stopReason, text, usage } = await claude.generate({ messages: ask('Responde solo con la palabra: hola'), onRound: count })
		assert.equal(stopReason, 'end')
		assert.match(text, /hola/i)
		assert.ok(usage.inputTokens > 0 && usage.outputTokens > 0)
		return { answered, text }
	},
	async stream() {
		let text = ''
		let last: unknown
		for await (const event of claude.stream({ messages: ask('Cuenta del 1 al 10, separado por comas.'), onRound: count })) {
			if (event.type === 'text') text += event.text
			last = event
		}
		assert.equal((last as { type: string }).type, 'done')
		assert.match(text, /1.*10/s)
		return text
	},
	async object() {
		const { value } = await claude.generateObject({ messages: ask('Ana compró 3 cuadernos a 4 soles cada uno. ¿Quién compró y cuánto pagó en total?'), onRound: count, schema: schemaOf({ buyer: 'string', total: 'number' }) })
		assert.deepEqual(value, { buyer: 'Ana', total: 12 })
		return value
	},
	/** La API comprueba que la conversación que se le devuelve, con su `thinking`, es la que ella escribió. */
	async tools() {
		const rounds: number[] = []
		const { text } = await claude.generate({
			effort: 'high',
			maxTokens: 4000,
			messages: ask('¿A qué ciudad va el pedido 7, y es primo el número 7919?'),
			onRound: (round) => {
				rounds.push(round.round)
				count(round)
			},
			tools: orderTools(),
		})
		assert.match(text, /Arequipa/)
		assert.ok(rounds.length >= 3, `solo hubo ${rounds.length} vueltas`)
		return { rounds: rounds.length, text }
	},
	async 'tools-object'() {
		const { value } = await claude.generateObject({ messages: ask('¿A qué ciudad va el pedido 7?'), onRound: count, schema: schemaOf({ city: 'string' }), tools: orderTools() })
		assert.deepEqual(value, { city: 'Arequipa' })
		return value
	},
	/** La última vuelta va con `tool_choice: none` y tiene que responder con lo que sabe. */
	async limit() {
		const { stopReason, text } = await claude.generate({ cache: '5m', maxRounds: 2, messages: ask('¿A qué ciudad va el pedido 7? Si no llegas a saberlo, dilo.'), onRound: count, tools: orderTools() })
		assert.equal(stopReason, 'end')
		assert.ok(text.length > 20 && text.length < 1000, text)
		return text
	},
	/** Tras buscar llama a una herramienta propia: los resultados cifrados tienen que volver intactos a la API. */
	async search() {
		let saved = ''
		const save = defineTool({ description: 'Guarda la versión encontrada.', input: schemaOf({ version: 'string' }), name: 'save_version', run: ({ version }) => void (saved = version) })
		const { sources, text, usage } = await claude.generate({
			maxTokens: 4000,
			messages: ask('Busca en la web cuál es la última versión estable de Node.js, guárdala con save_version y después respóndela en una frase.'),
			onRound: count,
			tools: [webSearch({ maxUses: 2 }), save],
		})
		assert.ok(usage.webSearches > 0, 'no buscó')
		assert.ok(saved, 'no guardó')
		return { saved, sources, text }
	},
	async sources() {
		const { sources, text } = await claude.generate({ maxTokens: 4000, messages: ask('Busca en la web cuál es la última versión estable de Node.js y respóndelo en una frase.'), onRound: count, tools: [webSearch({ maxUses: 2 })] })
		assert.ok(sources.length > 0, 'no hay fuentes')
		return { sources, text }
	},
	/** Con filtro hay un contenedor de Anthropic de por medio. No siempre cita, así que aquí no se exige. */
	async filter() {
		const { sources, stopReason, text } = await claude.generate({ maxTokens: 4000, messages: ask('Busca en la web cuál es la última versión estable de Bun y respóndelo en una frase.'), onRound: count, tools: [webSearch({ filter: true, maxUses: 3 })] })
		assert.equal(stopReason, 'end')
		return { sources, text }
	},
	async fetch() {
		const { sources, text } = await claude.generate({
			maxTokens: 4000,
			messages: ask('Abre https://example.com y dime en una frase para qué sirve ese dominio.'),
			onRound: count,
			tools: [webFetch({ allowedDomains: ['example.com'], citations: true, maxContentTokens: 2000, maxUses: 1 })],
		})
		assert.ok(
			sources.some(({ url }) => url.includes('example.com')),
			'no hay fuentes',
		)
		return { sources, text }
	},
	async files() {
		const { text } = await claude.generate({
			messages: [
				{
					content: [
						{ data: solidPng(64, [255, 0, 0]), mediaType: 'image/png', type: 'image' },
						{ data: textPdf('Total 482'), title: 'Factura', type: 'pdf' },
						{ text: 'producto,unidades\nlápiz,35', title: 'Pedidos', type: 'document' },
						{ text: 'Di de qué color es la imagen, el total de la factura y las unidades de lápiz.', type: 'text' },
					],
					role: 'user',
				},
			],
			onRound: count,
		})
		assert.match(text, /roj/i)
		assert.match(text, /482/)
		assert.match(text, /35/)
		return text
	},
	async cache() {
		// Unique, so that an earlier run does not hide a failure to write.
		const system = `Prueba ${crypto.randomUUID()}.\n${Array.from({ length: 700 }, (_, index) => `Regla ${index}: responde siempre con brevedad.`).join('\n')}`
		const request = { cache: '5m', messages: ask('Di: ok'), onRound: count, system } as const
		const { usage: first } = await claude.generate(request)
		const { usage: second } = await claude.generate(request)
		assert.ok(first.cacheWriteTokens > 0, 'la primera no guardó')
		assert.ok(second.cacheReadTokens > 0, 'la segunda no leyó')
		return { read: second.cacheReadTokens, written: first.cacheWriteTokens }
	},
	async errors() {
		const failure = await createAnthropic({ ...options, model: 'claude-no-existe' })
			.generate({ messages: ask('Hola') })
			.catch((error: unknown) => error)
		assert.ok(failure instanceof AiError)
		assert.equal(failure.code, 'bad_request')
		assert.ok(failure.requestId)
		return { cause: failure.cause, status: failure.status }
	},
	async cancel() {
		const controller = new AbortController()
		const answer = claude.generate({ messages: ask('Escribe un cuento largo.'), signal: controller.signal })
		setTimeout(() => controller.abort(), 300)
		await assert.rejects(answer, (error: unknown) => error instanceof AiError && error.code === 'aborted')
	},
}

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(checks)
const unknown = names.filter((name) => !Object.hasOwn(checks, name))
if (unknown.length > 0) throw new Error(`No existe: ${unknown.join(', ')}. Hay: ${Object.keys(checks).join(', ')}.`)

const results = await Promise.allSettled(names.map((name) => checks[name]!()))
for (const [index, result] of results.entries()) {
	if (result.status === 'fulfilled') console.info(`✓ ${names[index]}`, result.value ?? '')
	else console.error(`✗ ${names[index]}`, result.reason instanceof AiError ? { cause: result.reason.cause, code: result.reason.code, requestId: result.reason.requestId, status: result.reason.status } : result.reason)
}
console.info(`\n${model}`, spent)
if (results.some(({ status }) => status === 'rejected')) process.exitCode = 1
