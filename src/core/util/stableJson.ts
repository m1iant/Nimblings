const payloadJsonStringify = JSON.stringify;
const payloadArrayIsArray = Array.isArray;
const payloadObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const payloadObjectGetPrototypeOf = Object.getPrototypeOf;
const payloadObjectKeys = Object.keys;
const payloadObjectPrototype = Object.prototype;
const payloadReflectApply = Reflect.apply;
const payloadStringCharCodeAt = String.prototype.charCodeAt;
const payloadTypeErrorConstructor = TypeError;

/**
 * Normalizes structural JSON without invoking getters or custom toJSON
 * hooks. This is the shared payload identity/admission encoder used by storage
 * and runtime boundaries.
 */
export function stableJson(value: unknown): string {
	const encoded = encodeSortedJson(value, []);
	if (encoded === undefined) {
		throw new payloadTypeErrorConstructor(
			"stableJson does not support this root value.",
		);
	}
	return encoded;
}

function encodeSortedJson(
	value: unknown,
	ancestors: object[],
): string | undefined {
	if (value === null) return "null";
	if (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	) {
		return payloadJsonStringify(value) as string;
	}
	if (typeof value === "bigint") {
		throw new payloadTypeErrorConstructor(
			"stableJson does not support BigInt values.",
		);
	}
	if (typeof value !== "object") return undefined;

	for (let index = 0; index < ancestors.length; index += 1) {
		if (ancestors[index] === value) {
			throw new payloadTypeErrorConstructor(
				"stableJson does not support cyclic values.",
			);
		}
	}
	ancestors[ancestors.length] = value;
	try {
		if (payloadArrayIsArray(value)) {
			rejectCustomToJson(value);
			let encoded = "[";
			for (let index = 0; index < value.length; index += 1) {
				if (index > 0) encoded += ",";
				const descriptor = payloadObjectGetOwnPropertyDescriptor(value, index);
				if (!descriptor) {
					encoded += "null";
					continue;
				}
				if (!("value" in descriptor)) {
					throw new payloadTypeErrorConstructor(
						"stableJson only supports own data properties.",
					);
				}
				encoded += encodeSortedJson(descriptor.value, ancestors) ?? "null";
			}
			return `${encoded}]`;
		}

		const record = value as Record<string, unknown>;
		const prototype = payloadObjectGetPrototypeOf(record);
		if (prototype !== payloadObjectPrototype && prototype !== null) {
			throw new payloadTypeErrorConstructor(
				"stableJson only supports arrays, ordinary records, and null-prototype records.",
			);
		}
		rejectCustomToJson(record);
		const keys =
			prototype === null
				? payloadObjectKeys(record)
				: normalizedlyOrderedObjectKeys(record);
		let encoded = "{";
		let written = 0;
		for (let index = 0; index < keys.length; index += 1) {
			const key = keys[index];
			if (key === undefined) continue;
			const descriptor = payloadObjectGetOwnPropertyDescriptor(record, key);
			if (!descriptor || !("value" in descriptor)) {
				throw new payloadTypeErrorConstructor(
					"stableJson only supports own data properties.",
				);
			}
			const child = encodeSortedJson(descriptor.value, ancestors);
			if (child === undefined) continue;
			if (written > 0) encoded += ",";
			encoded += `${payloadJsonStringify(key)}:${child}`;
			written += 1;
		}
		return `${encoded}}`;
	} finally {
		ancestors.length -= 1;
	}
}

function rejectCustomToJson(value: object): void {
	const descriptor = payloadObjectGetOwnPropertyDescriptor(value, "toJSON");
	if (!descriptor) return;
	if (!("value" in descriptor) || typeof descriptor.value === "function") {
		throw new payloadTypeErrorConstructor(
			"stableJson does not support custom toJSON values.",
		);
	}
}

function normalizedlyOrderedObjectKeys(value: object): string[] {
	const keys = payloadObjectKeys(value);
	for (let index = 1; index < keys.length; index += 1) {
		const candidate = keys[index];
		if (candidate === undefined) continue;
		let destination = index;
		while (
			destination > 0 &&
			compareJsonObjectKeys(candidate, keys[destination - 1] as string) < 0
		) {
			keys[destination] = keys[destination - 1] as string;
			destination -= 1;
		}
		keys[destination] = candidate;
	}
	return keys;
}

/** Orders JSON object keys: array-index keys (normalized decimal 0..4294967294) numerically first, then the rest by UTF-16 code units. */
export function compareJsonObjectKeys(left: string, right: string): number {
	const leftIndex = jsonArrayIndex(left);
	const rightIndex = jsonArrayIndex(right);
	if (leftIndex !== undefined && rightIndex !== undefined) {
		return leftIndex - rightIndex;
	}
	if (leftIndex !== undefined) return -1;
	if (rightIndex !== undefined) return 1;
	return left < right ? -1 : left > right ? 1 : 0;
}

function jsonArrayIndex(value: string): number | undefined {
	if (value.length === 0) return undefined;
	if (value.length > 1 && value[0] === "0") return undefined;
	let parsed = 0;
	for (let index = 0; index < value.length; index += 1) {
		const code = payloadReflectApply(payloadStringCharCodeAt, value, [
			index,
		]) as number;
		if (code < 48 || code > 57) return undefined;
		parsed = parsed * 10 + code - 48;
		if (parsed > 4_294_967_294) return undefined;
	}
	return parsed;
}
