import { types as nodeUtilTypes } from "node:util";

import type { JsonValue } from "../core";

export const TOOL_INVOCATION_REQUEST_IDENTITY_ERROR =
	"Tool invocation request identity is invalid.";

export type SafeJsonSnapshot = {
	value: JsonValue;
	normalized: string;
};

const isProxy = nodeUtilTypes.isProxy;
const ErrorConstructor = Error;
const WeakSetConstructor = WeakSet;
const getPrototypeOf = Object.getPrototypeOf;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getOwnPropertyDescriptors = Object.getOwnPropertyDescriptors;
const reflectOwnKeys = Reflect.ownKeys;
const defineProperty = Object.defineProperty;
const createObject = Object.create;
const freeze = Object.freeze;
const setPrototypeOf = Object.setPrototypeOf;
const arrayIsArray = Array.isArray;
const numberIsFinite = Number.isFinite;
const numberIsSafeInteger = Number.isSafeInteger;
const objectIs = Object.is;
const stringify = JSON.stringify;
const parse = JSON.parse;
const stringFrom = String;
const weakSetHas = Function.prototype.call.bind(WeakSet.prototype.has) as (
	set: WeakSet<object>,
	value: object,
) => boolean;
const weakSetAdd = Function.prototype.call.bind(WeakSet.prototype.add) as (
	set: WeakSet<object>,
	value: object,
) => WeakSet<object>;
const weakSetDelete = Function.prototype.call.bind(WeakSet.prototype.delete) as (
	set: WeakSet<object>,
	value: object,
) => boolean;
const sortStrings = Function.prototype.call.bind(Array.prototype.sort) as (
	values: string[],
) => string[];
const joinStrings = Function.prototype.call.bind(Array.prototype.join) as (
	values: string[],
	separator: string,
) => string;
const objectPrototype = Object.prototype;
const arrayPrototype = Array.prototype;
const safeJsonContainers = new WeakSetConstructor<object>();
const safeArrayPrototype = createSafeArrayPrototype();

export function captureSafeJsonSnapshot(value: unknown): SafeJsonSnapshot {
	try {
		return captureJsonNode(value, new WeakSetConstructor<object>(), false);
	} catch {
		throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
	}
}

export function captureSafeDataRecord(
	value: unknown,
): Readonly<Record<string, unknown>> {
	try {
		if (!value || typeof value !== "object" || isProxy(value)) {
			throw new ErrorConstructor("invalid request record");
		}
		if (getPrototypeOf(value) !== objectPrototype) {
			throw new ErrorConstructor("unsupported request record prototype");
		}
		const keys = reflectOwnKeys(value);
		const clone = createObject(null) as Record<string, unknown>;
		for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
			const key = keys[keyIndex];
			if (typeof key !== "string" || key === "toJSON") {
				throw new ErrorConstructor("invalid request record key");
			}
			const descriptor = getOwnPropertyDescriptor(value, key);
			if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
				throw new ErrorConstructor("unsafe request record property");
			}
			defineProperty(clone, key, {
				value: descriptor.value,
				enumerable: true,
				writable: false,
				configurable: false,
			});
		}
		return freeze(clone);
	} catch {
		throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
	}
}

export function captureSafeJsonObjectOmittingUndefined<T extends object>(
	value: unknown,
): T {
	let snapshot: JsonValue;
	try {
		snapshot = captureJsonNode(
			value,
			new WeakSetConstructor<object>(),
			true,
		).value;
	} catch {
		throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
	}
	if (!snapshot || typeof snapshot !== "object" || arrayIsArray(snapshot)) {
		throw new ErrorConstructor(TOOL_INVOCATION_REQUEST_IDENTITY_ERROR);
	}
	return snapshot as T;
}

export function safeJsonNormalized(value: unknown): string {
	return captureSafeJsonSnapshot(value).normalized;
}

export function safeOptionalJsonNormalized(value: unknown): string {
	return value === undefined ? "<undefined>" : safeJsonNormalized(value);
}

export function materializeCompatibleJson(value: unknown): JsonValue {
	const snapshot = captureSafeJsonSnapshot(value);
	return parse(snapshot.normalized) as JsonValue;
}

function captureJsonNode(
	value: unknown,
	ancestors: WeakSet<object>,
	omitUndefinedObjectProperties: boolean,
): SafeJsonSnapshot {
	if (value === null) return { value: null, normalized: "null" };
	if (typeof value === "string") {
		return { value, normalized: stringify(value) };
	}
	if (typeof value === "boolean") {
		return { value, normalized: value ? "true" : "false" };
	}
	if (typeof value === "number") {
		if (!numberIsFinite(value)) throw new ErrorConstructor("invalid number");
		const normalized = objectIs(value, -0) ? 0 : value;
		return { value: normalized, normalized: stringFrom(normalized) };
	}
	if (
		typeof value === "undefined" ||
		typeof value === "bigint" ||
		typeof value === "symbol" ||
		typeof value === "function"
	) {
		throw new ErrorConstructor("non-JSON value");
	}
	if (isProxy(value)) throw new ErrorConstructor("Proxy value");
	if (weakSetHas(ancestors, value)) throw new ErrorConstructor("cyclic value");
	weakSetAdd(ancestors, value);
	try {
		return arrayIsArray(value)
			? captureArray(value, ancestors, omitUndefinedObjectProperties)
			: captureObject(value, ancestors, omitUndefinedObjectProperties);
	} finally {
		weakSetDelete(ancestors, value);
	}
}

function captureArray(
	value: unknown[],
	ancestors: WeakSet<object>,
	omitUndefinedObjectProperties: boolean,
): SafeJsonSnapshot {
	const prototype = getPrototypeOf(value);
	if (
		prototype !== arrayPrototype &&
		(prototype !== safeArrayPrototype || !weakSetHas(safeJsonContainers, value))
	) {
		throw new ErrorConstructor("unsupported Array prototype");
	}
	const keys = reflectOwnKeys(value);
	for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
		if (typeof keys[keyIndex] !== "string") {
			throw new ErrorConstructor("symbol Array key");
		}
	}
	const lengthDescriptor = getOwnPropertyDescriptor(value, "length");
	if (
		!lengthDescriptor ||
		!("value" in lengthDescriptor) ||
		typeof lengthDescriptor.value !== "number" ||
		!numberIsSafeInteger(lengthDescriptor.value) ||
		lengthDescriptor.value < 0
	) {
		throw new ErrorConstructor("invalid Array length");
	}
	const length = lengthDescriptor.value;
	if (keys.length !== length + 1) {
		throw new ErrorConstructor("sparse or extended Array");
	}
	const clone: JsonValue[] = [];
	setPrototypeOf(clone, safeArrayPrototype);
	weakSetAdd(safeJsonContainers, clone);
	const normalized: string[] = [];
	for (let index = 0; index < length; index += 1) {
		const key = stringFrom(index);
		const descriptor = getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			throw new ErrorConstructor("sparse or accessor Array");
		}
		const item = captureJsonNode(
			descriptor.value,
			ancestors,
			omitUndefinedObjectProperties,
		);
		defineOwnArrayValue(clone, index, item.value);
		defineOwnArrayValue(normalized, index, item.normalized);
	}
	return {
		value: freeze(clone) as JsonValue,
		normalized: `[${joinStrings(normalized, ",")}]`,
	};
}

function captureObject(
	value: object,
	ancestors: WeakSet<object>,
	omitUndefinedObjectProperties: boolean,
): SafeJsonSnapshot {
	const prototype = getPrototypeOf(value);
	if (
		prototype !== objectPrototype &&
		(prototype !== null || !weakSetHas(safeJsonContainers, value))
	) {
		throw new ErrorConstructor("unsupported Object prototype");
	}
	const ownKeys = reflectOwnKeys(value);
	for (let keyIndex = 0; keyIndex < ownKeys.length; keyIndex += 1) {
		if (typeof ownKeys[keyIndex] !== "string") {
			throw new ErrorConstructor("symbol Object key");
		}
	}
	const keys = ownKeys as string[];
	sortStrings(keys);
	const clone = createObject(null) as Record<string, JsonValue>;
	weakSetAdd(safeJsonContainers, clone);
	const normalized: string[] = [];
	for (let keyIndex = 0; keyIndex < keys.length; keyIndex += 1) {
		const key = keys[keyIndex] as string;
		if (key === "toJSON") {
			throw new ErrorConstructor("Object serialization hook");
		}
		const descriptor = getOwnPropertyDescriptor(value, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) {
			throw new ErrorConstructor("hidden or accessor Object property");
		}
		if (
			omitUndefinedObjectProperties &&
			descriptor.value === undefined
		) {
			continue;
		}
		const item = captureJsonNode(
			descriptor.value,
			ancestors,
			omitUndefinedObjectProperties,
		);
		defineProperty(clone, key, {
			value: item.value,
			enumerable: true,
			writable: false,
			configurable: false,
		});
		defineOwnArrayValue(
			normalized,
			normalized.length,
			`${stringify(key)}:${item.normalized}`,
		);
	}
	return {
		value: freeze(clone),
		normalized: `{${joinStrings(normalized, ",")}}`,
	};
}

function defineOwnArrayValue<T>(target: T[], index: number, value: T): void {
	defineProperty(target, stringFrom(index), {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function createSafeArrayPrototype(): object {
	const prototype = createObject(null) as Record<PropertyKey, unknown>;
	const descriptors = getOwnPropertyDescriptors(arrayPrototype);
	const keys = reflectOwnKeys(descriptors);
	for (let index = 0; index < keys.length; index += 1) {
		const key = keys[index] as PropertyKey;
		const descriptor = getOwnPropertyDescriptor(descriptors, key);
		if (!descriptor || !("value" in descriptor)) continue;
		defineProperty(prototype, key, descriptor.value as PropertyDescriptor);
	}
	return freeze(prototype);
}
