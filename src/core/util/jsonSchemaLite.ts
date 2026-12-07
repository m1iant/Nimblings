import { sortedJson } from "./sortedJson";
import { isJsonSafe, jsonValueKind, type JsonValue } from "./jsonValue";
import { didYouMean } from "./nearestNames";

export function validateJsonSchemaLite(
	value: JsonValue,
	schema: JsonValue,
	path = "$",
): string | null {
	return validateJsonSchemaLiteWithCache(
		value,
		schema,
		path,
		new WeakMap<object, JsonSafety>(),
	);
}

type JsonSafety = boolean | "checking";

function validateJsonSchemaLiteWithCache(
	value: JsonValue,
	schema: JsonValue,
	path: string,
	schemaSafety: WeakMap<object, JsonSafety>,
): string | null {
	if (schema === true) return null;
	if (schema === false) return `${path} is disallowed by schema`;
	if (!schema || typeof schema !== "object" || Array.isArray(schema))
		return null;

	const objectSchema = schema as Record<string, JsonValue>;
	const anyOf = objectSchema.anyOf;
	if (Array.isArray(anyOf)) {
		const failures = anyOf.map((branch) =>
			validateJsonSchemaLiteWithCache(value, branch, path, schemaSafety),
		);
		if (!failures.some((failure) => failure === null)) {
			return `${path} did not match anyOf: ${failures.length === 0 ? "no branches" : failures.map((failure, index) => `[${index}] ${failure}`).join("; ")}`;
		}
	}

	const type = objectSchema.type;
	if (typeof type === "string") {
		const allowed = type === "integer" ? "number" : type;
		if (type === "integer") {
			if (typeof value !== "number" || !Number.isInteger(value))
				return `${path} expected integer`;
		} else if (jsonValueKind(value) !== allowed) {
			return `${path} expected ${type}, received ${jsonValueKind(value)}`;
		}
	} else if (Array.isArray(type)) {
		const allowedTypes = type.filter(
			(item): item is string => typeof item === "string",
		);
		if (
			!allowedTypes.some(
				(item) =>
					item === jsonValueKind(value) ||
					(item === "integer" &&
						typeof value === "number" &&
						Number.isInteger(value)),
			)
		) {
			return `${path} expected one of ${allowedTypes.join(", ")}, received ${jsonValueKind(value)}`;
		}
	}

	const enumValues = objectSchema.enum;
	if (
		Array.isArray(enumValues) &&
		!enumValues.some(
			(item) =>
				isJsonSafe(item) && sortedJson(item) === sortedJson(value),
		)
	) {
		return `${path} did not match any enum value; allowed: ${enumValues.filter(isJsonSafe).map((item) => sortedJson(item)).join(", ")}`;
	}

	if (
		"const" in objectSchema &&
		isJsonSafe(objectSchema.const) &&
		sortedJson(objectSchema.const) !== sortedJson(value)
	) {
		return `${path} must be the constant ${sortedJson(objectSchema.const)}`;
	}

	if (value && typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, JsonValue>;
		const required = objectSchema.required;
		if (Array.isArray(required)) {
			for (const key of required) {
				if (typeof key === "string" && !(key in record)) {
					// Say what did arrive: a wrapper left out (e.g. `revision`) is obvious once the sent keys are visible.
					const sent = Object.keys(record);
					const received = sent.length ? `; received keys: ${sent.slice(0, 12).join(", ")}${sent.length > 12 ? ", …" : ""}` : "; received an empty object, so write out every required argument in this call";
					// Only a key the schema does not know can be a misspelling of the missing one.
					const known = objectSchema.properties && typeof objectSchema.properties === "object" ? Object.keys(objectSchema.properties) : [];
					return `${path}.${key} is required${received}${didYouMean(key, sent.filter((name) => !known.includes(name)))}`;
				}
			}
		}

		const properties = objectSchema.properties;
		if (
			properties &&
			typeof properties === "object" &&
			!Array.isArray(properties)
		) {
			for (const [key, nestedSchema] of Object.entries(properties)) {
				if (
					!(key in record) ||
					!isJsonSafeWithCache(nestedSchema, schemaSafety)
				)
					continue;
				const nestedFailure = validateJsonSchemaLiteWithCache(
					record[key],
					nestedSchema,
					`${path}.${key}`,
					schemaSafety,
				);
				if (nestedFailure) return nestedFailure;
			}
			if (objectSchema.additionalProperties === false) {
				const allowedKeys = new Set(Object.keys(properties));
				for (const key of Object.keys(record)) {
					if (!allowedKeys.has(key))
						return `${path}.${key} is not allowed; allowed keys: ${[...allowedKeys].join(", ") || "(none)"}${didYouMean(key, [...allowedKeys])}`;
				}
			}
		}
	}

	if (
		Array.isArray(value) &&
		isJsonSafeWithCache(objectSchema.items, schemaSafety)
	) {
		for (const [index, item] of value.entries()) {
			const itemFailure = validateJsonSchemaLiteWithCache(
				item,
				objectSchema.items,
				`${path}[${index}]`,
				schemaSafety,
			);
			if (itemFailure) return itemFailure;
		}
	}

	return null;
}

function isJsonSafeWithCache(
	value: unknown,
	schemaSafety: WeakMap<object, JsonSafety>,
): boolean {
	if (value === null || typeof value === "string" || typeof value === "boolean")
		return true;
	if (typeof value === "number") return Number.isFinite(value);
	if (!value || typeof value !== "object") return false;
	const cached = schemaSafety.get(value);
	if (cached !== undefined) return cached === true;
	const prototype = Object.getPrototypeOf(value);
	if (
		!Array.isArray(value) &&
		prototype !== Object.prototype &&
		prototype !== null
	) {
		const safe = isJsonSafe(value);
		schemaSafety.set(value, safe);
		return safe;
	}
	schemaSafety.set(value, "checking");
	if (Array.isArray(value)) {
		for (const item of value) {
			if (!isJsonSafeWithCache(item, schemaSafety)) {
				schemaSafety.set(value, false);
				return false;
			}
		}
	} else {
		for (const item of Object.values(value)) {
			if (!isJsonSafeWithCache(item, schemaSafety)) {
				schemaSafety.set(value, false);
				return false;
			}
		}
	}
	schemaSafety.set(value, true);
	return true;
}
