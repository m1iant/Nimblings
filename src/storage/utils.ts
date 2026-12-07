import { closeSync, fsyncSync, openSync } from "node:fs";
import { createHash, randomUUID } from 'node:crypto'

import type { JsonObject, JsonValue } from "../core";

export { isTerminalFlowRunStatus, stableJson } from '../core'

const storageArrayConstructor = Array
const storageArrayIsArray = Array.isArray
const storageObjectCreate = Object.create
const storageObjectDefineProperty = Object.defineProperty
const storageObjectGetPrototypeOf = Object.getPrototypeOf
const storageObjectKeys = Object.keys
const storageObjectPrototype = Object.prototype

export function nowIso(): string {
  return new Date().toISOString()
}

export function newStorageId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function sortJson(value: unknown): unknown {
  if (storageArrayIsArray(value)) {
    const sorted = new storageArrayConstructor<unknown>(value.length)
    for (let index = 0; index < value.length; index += 1) {
      sorted[index] = sortJson(value[index])
    }
    return sorted
  }
  if (
    value &&
    typeof value === 'object' &&
    storageObjectGetPrototypeOf(value) === storageObjectPrototype
  ) {
    const sorted = storageObjectCreate(null) as Record<string, unknown>
    const keys = lexicallySortedKeys(value)
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]
      if (key === undefined) continue
      storageObjectDefineProperty(sorted, key, {
        value: sortJson((value as Record<string, unknown>)[key]),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return sorted
  }
  return value
}

function lexicallySortedKeys(value: object): string[] {
  const keys = storageObjectKeys(value)
  for (let index = 1; index < keys.length; index += 1) {
    const candidate = keys[index]
    if (candidate === undefined) continue
    let destination = index
    while (
      destination > 0 &&
      candidate < (keys[destination - 1] as string)
    ) {
      keys[destination] = keys[destination - 1] as string
      destination -= 1
    }
    keys[destination] = candidate
  }
  return keys
}

export function parseJsonValue(text: string | null | undefined): JsonValue | undefined {
  if (text == null) return undefined
  return JSON.parse(text) as JsonValue
}

export function isTerminalNodeStatus(status: string): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'interrupted'
}

export function asUtf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

export function fsyncDirectory(path: string): void {
	const fd = openSync(path, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function renderArtifactValue(input: { mime?: string; value: JsonValue }): string {
	if (input.mime === "text/plain" && typeof input.value === "string") {
		return input.value;
	}
	return JSON.stringify(input.value);
}
