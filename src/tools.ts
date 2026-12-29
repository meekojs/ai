import type { JsonSchemaSource, SchemaOutput } from './json-schema'
import type { ContentBlock } from './transport'

import { jsonSchemaOf, strictJsonSchema } from './json-schema'

const WEB_SEARCH_TOOL = 'web_search_20260318'
const WEB_FETCH_TOOL = 'web_fetch_20260318'
/** Lo que lee el modelo cuando una herramienta no devuelve nada: sin ello no sabe si funcionó. */
const NO_OUTPUT = 'Hecho.'
const INTERNAL_ERROR = 'La herramienta falló por un error interno.'
/** Motivos que se le cuentan al modelo cuando la entrada no es válida; con más, solo gasta. */
const MAX_INPUT_ISSUES = 10

/** Lo que recibe una herramienta además de su entrada. */
export interface ToolContext {
	/**
	 * Envía un dato al navegador en el acto, sin que lo lea el modelo: un aviso de progreso o un resultado
	 * que enseñar. Solo llega en `stream`. Un dato que no pueda pasar a JSON se pierde y avisa a `onError`:
	 * la herramienta sigue.
	 */
	readonly emit: (data: unknown) => void
	/** Se activa si se cancela la petición: pásala a lo que hagas dentro. */
	readonly signal: AbortSignal
}

/** Herramienta que puede usar el modelo: las tuyas, con `defineTool`, o las de Anthropic, `webSearch` y `webFetch`. */
export interface ChatTool {
	/** Dato que recibe el navegador, solo en `stream`, cuando el modelo empieza a usar la herramienta. */
	readonly announce?: unknown
	/** Definición que recibe la API. */
	readonly definition: Readonly<Record<string, unknown>> & { readonly name: string }
	/** Valida la entrada, ejecuta la herramienta y devuelve el texto que lee el modelo. Las de Anthropic se ejecutan allí. */
	readonly execute?: (input: unknown, context: ToolContext) => Promise<string>
}

/** Definición de una herramienta propia. */
export interface ToolOptions<S extends JsonSchemaSource> {
	/** Dato que recibe el navegador en `stream` cuando el modelo empieza a usarla: «Buscando el pedido…». Sin él, no se avisa. */
	readonly announce?: unknown
	/** Qué hace, cuándo usarla y qué devuelve: es lo que lee el modelo para decidir. */
	readonly description: string
	/** Forma de la entrada. Se valida antes de cada ejecución. */
	readonly input: S
	/** Nombre para el modelo: letras, números, `_` y `-`. */
	readonly name: string
	/**
	 * Ejecuta la herramienta. Un texto llega al modelo tal cual y lo demás, como JSON: convierte antes lo
	 * que no lo sea (`Map`, bytes). Lanza
	 * {@link ToolError} para explicarle un fallo; de cualquier otro error solo sabe que ocurrió.
	 */
	readonly run: (input: SchemaOutput<S>, context: ToolContext) => unknown
	/**
	 * Obliga al modelo a seguir el esquema (por defecto). Con `false` se envía sin convertir, para los que
	 * el modo estricto no admite.
	 */
	readonly strict?: boolean
}

/** Fallo de una herramienta cuyo mensaje se le cuenta al modelo, para que lo corrija o lo explique. */
export class ToolError extends Error {
	override readonly name = 'ToolError'
}

/**
 * Define una herramienta que el modelo puede pedir. El modelo decide cuándo y con qué entrada: comprueba
 * dentro de `run` los permisos de quien pregunta, igual que en una ruta.
 *
 * @throws {TypeError} Si el esquema no se puede convertir en modo estricto.
 *
 * @example
 * ```ts
 * const findOrder = defineTool({
 *   name: 'find_order',
 *   description: 'Busca un pedido del cliente por su número y devuelve su estado.',
 *   input: z.object({ id: z.string() }),
 *   run: async ({ id }, { signal }) => {
 *     const order = await orders.find(id, { customer, signal })
 *     if (!order) throw new ToolError('No hay ningún pedido con ese número.')
 *     return order
 *   },
 * })
 * ```
 */
export function defineTool<S extends JsonSchemaSource>({ announce, description, input: schema, name, run, strict = true }: ToolOptions<S>): ChatTool {
	return {
		...announcing(announce),
		definition: { description, input_schema: strict ? strictJsonSchema(schema) : jsonSchemaOf(schema), name, ...(strict ? { strict } : {}) },
		async execute(input, context) {
			const result = await schema['~standard'].validate(input)
			if (result.issues) throw new ToolError(`La entrada no es válida. ${describeIssues(result.issues)}`)
			const output = await run(result.value as SchemaOutput<S>, context)
			// A returned error would reach the model as an empty object that looks like a success.
			if (output instanceof Error) throw output
			return typeof output === 'string' ? output : (JSON.stringify(output) ?? NO_OUTPUT)
		},
	}
}

/** Límites comunes de las herramientas web. */
export interface WebToolOptions {
	/** Dato que recibe el navegador en `stream` cuando el modelo empieza a usarla: «Buscando en la web…». Sin él, no se avisa. */
	readonly announce?: unknown
	/** Únicos dominios permitidos, sin `https://`; incluyen sus subdominios. No se combina con `blockedDomains`. */
	readonly allowedDomains?: readonly string[]
	readonly blockedDomains?: readonly string[]
	/**
	 * El modelo filtra con código lo que encuentra antes de leerlo. Puede ahorrar tokens en búsquedas largas,
	 * pero gasta usos en intentos fallidos y a veces no cita las páginas, así que `sources` puede quedar
	 * vacío. Exige Claude 4.6 o posterior y no vale con retención cero. Por defecto, no filtra.
	 */
	readonly filter?: boolean
	/** Usos como máximo en cada respuesta. */
	readonly maxUses?: number
}

/** Opciones de {@link webSearch}. */
export interface WebSearchOptions extends WebToolOptions {
	/** Desde dónde se busca, para resultados locales. */
	readonly location?: { readonly city?: string; readonly country?: string; readonly region?: string; readonly timezone?: string }
}

/** Opciones de {@link webFetch}. */
export interface WebFetchOptions extends WebToolOptions {
	/** Permite que la respuesta cite las páginas. No se admite en `generateObject`. */
	readonly citations?: boolean
	/** Tokens como máximo de cada página; lo que sobra se corta. */
	readonly maxContentTokens?: number
}

/** Búsqueda web de Anthropic. Cada búsqueda se paga aparte de los tokens (`usage.webSearches`). */
export function webSearch({ announce, location, ...options }: WebSearchOptions = {}): ChatTool {
	return { ...announcing(announce), definition: { ...webTool(options), name: 'web_search', type: WEB_SEARCH_TOOL, ...(location ? { user_location: { ...location, type: 'approximate' } } : {}) } }
}

/**
 * Lectura de páginas y PDF de Anthropic. El modelo solo puede abrir direcciones que ya estén en la
 * conversación, pero una página puede llevar instrucciones: si la conversación tiene datos privados,
 * limita `allowedDomains`.
 */
export function webFetch({ announce, citations, maxContentTokens, ...options }: WebFetchOptions = {}): ChatTool {
	return {
		...announcing(announce),
		definition: { ...webTool(options), name: 'web_fetch', type: WEB_FETCH_TOOL, ...(citations ? { citations: { enabled: true } } : {}), ...(maxContentTokens === undefined ? {} : { max_content_tokens: maxContentTokens }) },
	}
}

function webTool({ allowedDomains, blockedDomains, filter = false, maxUses }: WebToolOptions): object {
	return {
		...(allowedDomains ? { allowed_domains: allowedDomains } : {}),
		...(blockedDomains ? { blocked_domains: blockedDomains } : {}),
		...(filter ? {} : { allowed_callers: ['direct'] }),
		...(maxUses === undefined ? {} : { max_uses: maxUses }),
	}
}

function announcing(announce: unknown): { announce?: unknown } {
	return announce === undefined ? {} : { announce: eventData(announce) }
}

/**
 * Copia un dato como llegará al navegador.
 *
 * @throws {TypeError} Si no puede pasar a JSON.
 */
export function eventData(data: unknown): unknown {
	const json = JSON.stringify(data)
	if (json === undefined) throw new TypeError('El dato para el navegador no se puede pasar a JSON.')
	return JSON.parse(json)
}

/** Ejecuta a la vez las llamadas de una vuelta y devuelve sus resultados, en el mismo orden. */
export function runTools(calls: readonly ContentBlock[], tools: readonly ChatTool[], context: ToolContext, report: (error: unknown) => void): Promise<object[]> {
	return Promise.all(
		calls.map(async ({ id, input, name }) => {
			const result = { tool_use_id: id, type: 'tool_result' }
			try {
				const execute = tools.find(({ definition }) => definition.name === name)?.execute
				if (!execute) throw new ToolError('Esa herramienta no existe.')
				return { ...result, content: await execute(input, context) }
			} catch (error) {
				if (error instanceof ToolError) return { ...result, content: error.message || INTERNAL_ERROR, is_error: true }
				// A canceled request makes its tools fail: that is not a bug to report.
				if (!context.signal.aborted) report(error)
				return { ...result, content: INTERNAL_ERROR, is_error: true }
			}
		}),
	)
}

/** Los motivos de un esquema en texto: `items.0.id: Obligatorio`. */
function describeIssues(issues: readonly unknown[]): string {
	return (issues as readonly { message?: string; path?: readonly unknown[] }[])
		.slice(0, MAX_INPUT_ISSUES)
		.map(({ message = 'No es válido.', path = [] }) => {
			const keys = path.map((segment) => (typeof segment === 'object' && segment !== null && 'key' in segment ? segment.key : segment))
			return keys.length > 0 ? `${keys.join('.')}: ${message}` : message
		})
		.join('\n')
}
