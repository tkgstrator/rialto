/**
 * Gemini's `Schema` object as JSON Schema.
 *
 * It is an OpenAPI 3.0 subset: type names are in capitals, `nullable` is a
 * keyword, and 64-bit numbers such as `minItems` are written as strings.
 */
import type { JSONObject, JSONValue } from '@ai-sdk/provider'
import { camelKeysShallow, isRecord, type JsonSchema, JsonSchemaSchema } from './shared'

const NUMERIC: ReadonlySet<string> = new Set([
  'minItems',
  'maxItems',
  'minLength',
  'maxLength',
  'minProperties',
  'maxProperties'
])

// Google's own, with no meaning to a JSON Schema validator.
const DROPPED: ReadonlySet<string> = new Set(['nullable', 'propertyOrdering', 'example'])

const convertType = (type: JSONValue, nullable: boolean): JSONValue => {
  if (typeof type !== 'string') return type
  const name = type.toLowerCase()
  return nullable ? [name, 'null'] : name
}

const convertEntry = (key: string, value: JSONValue, nullable: boolean): JSONValue => {
  if (key === 'type') return convertType(value, nullable)
  if (NUMERIC.has(key)) return Number(value)
  if (key === 'anyOf' && Array.isArray(value)) return value.map(convert)
  if (key === 'items') return convert(value)
  if (key === 'properties' && isJsonRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([name, schema]) => [name, convert(schema)]))
  }
  return value
}

const isJsonRecord = (value: unknown): value is JSONObject => isRecord(value)

const convert = (schema: JSONValue | undefined): JSONValue => {
  const spelled = camelKeysShallow(schema)
  if (!isJsonRecord(spelled)) return schema === undefined ? {} : schema
  return Object.fromEntries(
    Object.entries(spelled)
      .filter(([key]) => !DROPPED.has(key))
      .map(([key, value]) => [
        key,
        value === undefined ? undefined : convertEntry(key, value, spelled.nullable === true)
      ])
  )
}

export const geminiSchema = (schema: JSONObject | undefined): JsonSchema => {
  const converted = JsonSchemaSchema.safeParse(convert(schema))
  return converted.success && schema !== undefined ? converted.data : { type: 'object', properties: {} }
}
