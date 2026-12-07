import { type JsonValue } from "../../../core";

const UNSUPPORTED_PROVIDER_SCHEMA_KEYS = new Set([
	"$anchor",
	"$comment",
	"$defs",
	"$id",
	"$schema",
	"allOf",
	"contentEncoding",
	"contentMediaType",
	"contentSchema",
	"default",
	"definitions",
	"dependencies",
	"dependentRequired",
	"dependentSchemas",
	"deprecated",
	"discriminator",
	"else",
	"examples",
	"externalDocs",
	"if",
	"not",
	"oneOf",
	"patternProperties",
	"propertyNames",
	"readOnly",
	"then",
	"unevaluatedItems",
	"unevaluatedProperties",
	"writeOnly",
	"xml",
]);

type ProviderJsonSchemaPayloadOptions = {
	requireObjectAdditionalPropertiesFalse?: boolean;
	requireAllObjectProperties?: boolean;
};

export function providerToolInputSchema(schema: JsonValue): JsonValue {
	return providerJsonSchemaPayload(schema);
}

export function providerJsonSchemaPayload(schema: JsonValue): JsonValue {
	return sanitizeProviderSchemaValue(schema, {});
}

export function providerStrictJsonSchemaPayload(schema: JsonValue): JsonValue {
	return sanitizeProviderSchemaValue(schema, {
		requireAllObjectProperties: true,
		requireObjectAdditionalPropertiesFalse: true,
	});
}

function sanitizeProviderSchemaValue(
	value: JsonValue,
	options: ProviderJsonSchemaPayloadOptions,
): JsonValue {
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeProviderSchemaValue(item, options));
	}
	if (!value || typeof value !== "object") return value;

	const output: Record<string, JsonValue> = {};
	for (const [key, item] of Object.entries(value)) {
		if (UNSUPPORTED_PROVIDER_SCHEMA_KEYS.has(key) || key.startsWith("$")) {
			continue;
		}
		if (key === "properties" && item && typeof item === "object") {
			output.properties = sanitizeProviderSchemaProperties(item, options);
			continue;
		}
		if (key === "additionalProperties") {
			output.additionalProperties =
				options.requireObjectAdditionalPropertiesFalse
					? false
					: typeof item === "boolean"
						? item
						: sanitizeProviderSchemaValue(item, options);
			continue;
		}
		if (key === "required" && options.requireAllObjectProperties) {
			continue;
		}
		output[key] = sanitizeProviderSchemaValue(item, options);
	}
	if (
		options.requireObjectAdditionalPropertiesFalse &&
		isProviderObjectSchema(output)
	) {
		output.additionalProperties = false;
		if (output.properties === undefined) {
			output.properties = {};
		}
	}
	if (options.requireAllObjectProperties) {
		const required = strictRequiredProperties(output);
		if (required) {
			output.required = required;
		}
	}
	return output;
}

function sanitizeProviderSchemaProperties(
	value: JsonValue,
	options: ProviderJsonSchemaPayloadOptions,
): JsonValue {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const output: Record<string, JsonValue> = {};
	for (const [key, item] of Object.entries(value)) {
		output[key] = sanitizeProviderSchemaValue(item, options);
	}
	return output;
}

function isProviderObjectSchema(value: Record<string, JsonValue>): boolean {
	if (value.properties !== undefined) return true;
	if (value.type === "object") return true;
	return Array.isArray(value.type) && value.type.includes("object");
}

function strictRequiredProperties(
	value: Record<string, JsonValue>,
): string[] | undefined {
	const properties = value.properties;
	if (
		!properties ||
		typeof properties !== "object" ||
		Array.isArray(properties)
	) {
		return undefined;
	}
	return Object.keys(properties);
}
