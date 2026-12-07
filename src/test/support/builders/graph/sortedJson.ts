import type { JsonArray, JsonObject, JsonValue } from '../../types'

export function normalizeJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) {
    return value.map(item => normalizeJsonValue(item)) as JsonArray
  }

  if (value !== null && typeof value === 'object') {
    const normalized = Object.create(null) as JsonObject
    for (const key of Object.keys(value).sort()) {
      Object.defineProperty(normalized, key, {
        value: normalizeJsonValue(value[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return normalized
  }

  return value
}

export function sortedJsonStringify(value: unknown): string {
  return `${JSON.stringify(toSortedJsonValue(value), null, 2)}\n`
}

export function assertJsonValue(value: unknown, path = '$'): asserts value is JsonValue {
  if (value === null) {
    return
  }

  const valueType = typeof value
  if (valueType === 'string' || valueType === 'boolean') {
    return
  }

  if (valueType === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`${path} must be a finite JSON number`)
    }
    return
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      assertJsonValue(item, `${path}[${index}]`)
    })
    return
  }

  if (valueType === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      assertJsonValue(item, `${path}.${key}`)
    }
    return
  }

  throw new Error(`${path} is not JSON-safe`)
}

export function toSortedJsonValue(value: unknown): JsonValue {
  assertJsonValue(value)
  return normalizeJsonValue(value)
}
