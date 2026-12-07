import type { JsonValue } from "../util/jsonValue";

/**
 * Later requests repeat every earlier tool call with its arguments, the way
 * the model wrote them. Only an argument object larger than this is shortened
 * there: its longest strings are replaced by a placeholder until it fits. The
 * call itself ran with the full value.
 */
export const TOOL_ARGUMENTS_MODEL_BYTE_LIMIT = 64 * 1024;

const PLACEHOLDER_PREFIX = "[Nimblings omitted this argument from the history:";

/** The whole placeholder sentence with its byte count, so a mention of the wording alone is not refused. */
const PLACEHOLDER_PATTERN = /\[Nimblings omitted this argument from the history: \d+ bytes\. The call ran with the full value\.\]/;

export function omittedToolArgumentPlaceholder(bytes: number): string {
	return `${PLACEHOLDER_PREFIX} ${bytes} bytes. The call ran with the full value.]`;
}

/** The arguments as later requests show them, and whether any part was replaced. */
export function boundToolArgumentsForModel(
	args: JsonValue,
	limit = TOOL_ARGUMENTS_MODEL_BYTE_LIMIT,
): { value: JsonValue; omitted: boolean } {
	if (bytesOf(args) <= limit) return { value: args, omitted: false };
	const value = structuredClone(args);
	const strings: { holder: Record<string, JsonValue> | JsonValue[]; key: string | number; bytes: number }[] = [];
	const collect = (node: JsonValue) => {
		if (Array.isArray(node)) {
			node.forEach((item, index) => {
				if (typeof item === "string") strings.push({ holder: node, key: index, bytes: bytesOf(item) });
				else collect(item);
			});
		} else if (node && typeof node === "object") {
			for (const [key, item] of Object.entries(node)) {
				if (typeof item === "string") strings.push({ holder: node, key, bytes: bytesOf(item) });
				else collect(item);
			}
		}
	};
	collect(value);
	strings.sort((a, b) => b.bytes - a.bytes);
	let total = bytesOf(value);
	for (const item of strings) {
		if (total <= limit) break;
		const placeholder = omittedToolArgumentPlaceholder(item.bytes);
		(item.holder as Record<string | number, JsonValue>)[item.key] = placeholder;
		total += bytesOf(placeholder) - item.bytes;
	}
	if (bytesOf(value) <= limit) return { value, omitted: true };
	return { value: { omitted: omittedToolArgumentPlaceholder(bytesOf(args)) }, omitted: true };
}

/** Where a call's arguments carry a history placeholder instead of real content, as a JSON path. */
export function findOmittedToolArgument(value: unknown, path = "$"): string | undefined {
	if (typeof value === "string") return PLACEHOLDER_PATTERN.test(value) ? path : undefined;
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries()) {
			const found = findOmittedToolArgument(item, `${path}[${index}]`);
			if (found) return found;
		}
		return undefined;
	}
	if (value && typeof value === "object") {
		for (const [key, item] of Object.entries(value)) {
			const found = findOmittedToolArgument(item, `${path}.${key}`);
			if (found) return found;
		}
	}
	return undefined;
}

function bytesOf(value: JsonValue): number {
	return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}
