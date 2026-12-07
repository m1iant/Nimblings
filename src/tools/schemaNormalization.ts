import type { JsonValue } from "../core";

const JSON_SCHEMA_TYPES = new Set([
	"string",
	"number",
	"boolean",
	"integer",
	"object",
	"array",
	"null",
]);

export function normalizeToolInputSchema(
	schema: JsonValue | undefined,
): JsonValue {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
		return {
			type: "object",
			properties: {},
			additionalProperties: true,
		};
	}
	const normalized = sanitizeJsonSchema(schema);
	if (isSingletonNullSchema(normalized)) {
		throw new Error("Tool input schema must not be a singleton null type.");
	}
	return normalized;
}

function sanitizeJsonSchema(value: JsonValue): JsonValue {
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeJsonSchema(item));
	}
	if (!value || typeof value !== "object") return value;

	const input = value as Record<string, JsonValue>;
	const output: Record<string, JsonValue> = {};
	for (const [key, item] of Object.entries(input)) {
		if (key === "const") continue;
		if (key === "properties" && item && typeof item === "object") {
			output.properties = sanitizeProperties(item);
			continue;
		}
		if (key === "items") {
			output.items = sanitizeJsonSchema(item);
			continue;
		}
		if (key === "additionalProperties") {
			output.additionalProperties =
				typeof item === "boolean" ? item : sanitizeJsonSchema(item);
			continue;
		}
		if (key === "prefixItems" || key === "anyOf") {
			output[key] = sanitizeJsonSchema(item);
			continue;
		}
		output[key] = item;
	}
	if ("const" in input) output.enum = [input.const as JsonValue];

	const schemaTypes = normalizedSchemaTypes(output);
	if (schemaTypes.length === 0 && "anyOf" in output) return output;
	const effectiveTypes =
		schemaTypes.length > 0 ? schemaTypes : inferSchemaTypes(output);

	writeSchemaTypes(output, effectiveTypes);
	ensureDefaultChildrenForSchemaTypes(output, effectiveTypes);
	return output;
}

function sanitizeProperties(value: JsonValue): JsonValue {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const output: Record<string, JsonValue> = {};
	for (const [key, item] of Object.entries(value)) {
		output[key] = sanitizeJsonSchema(item);
	}
	return output;
}

function normalizedSchemaTypes(record: Record<string, JsonValue>): string[] {
	const schemaType = record.type;
	if (typeof schemaType === "string") {
		return JSON_SCHEMA_TYPES.has(schemaType) ? [schemaType] : [];
	}
	if (Array.isArray(schemaType)) {
		return schemaType.filter(
			(item): item is string =>
				typeof item === "string" && JSON_SCHEMA_TYPES.has(item),
		);
	}
	return [];
}

function inferSchemaTypes(record: Record<string, JsonValue>): string[] {
	if (
		"properties" in record ||
		"required" in record ||
		"additionalProperties" in record
	) {
		return ["object"];
	}
	if ("items" in record || "prefixItems" in record) return ["array"];
	if ("enum" in record) {
		const enumType = inferEnumType(record.enum);
		return enumType ? [enumType] : [];
	}
	if ("format" in record) return ["string"];
	if (
		"minimum" in record ||
		"maximum" in record ||
		"exclusiveMinimum" in record ||
		"exclusiveMaximum" in record ||
		"multipleOf" in record
	) {
		return ["number"];
	}
	// Empty and annotation-only schemas allow every JSON value.
	return [];
}

function inferEnumType(value: JsonValue | undefined): string | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const types = new Set(value.map(jsonSchemaTypeForEnumValue));
	if (types.size !== 1) return undefined;
	return [...types][0];
}

function jsonSchemaTypeForEnumValue(value: JsonValue): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number" && Number.isInteger(value)) return "integer";
	if (typeof value === "number") return "number";
	if (typeof value === "boolean") return "boolean";
	if (typeof value === "string") return "string";
	return "object";
}

function writeSchemaTypes(
	record: Record<string, JsonValue>,
	schemaTypes: readonly string[],
): void {
	if (schemaTypes.length === 0) return;
	record.type = schemaTypes.length === 1 ? schemaTypes[0] : [...schemaTypes];
}

function ensureDefaultChildrenForSchemaTypes(
	record: Record<string, JsonValue>,
	schemaTypes: readonly string[],
): void {
	if (schemaTypes.includes("object") && !("properties" in record)) {
		record.properties = {};
	}
	if (schemaTypes.includes("array") && !("items" in record)) {
		record.items = {};
	}
}

function isSingletonNullSchema(schema: JsonValue): boolean {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
		return false;
	}
	const schemaType = (schema as Record<string, JsonValue>).type;
	return (
		schemaType === "null" ||
		(Array.isArray(schemaType) &&
			schemaType.length === 1 &&
			schemaType[0] === "null")
	);
}
