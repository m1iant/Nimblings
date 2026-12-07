import type { JsonValue } from "../util/jsonValue";

export const INPUT_REQUEST_ANSWER_MAX_BYTES = 64 * 1_024;
export const INPUT_REQUEST_ANSWER_MAX_DEPTH = 256;
export const INPUT_REQUEST_ANSWER_MAX_NODES = 65_536;

export type InputRequestAnswerDraftMode = "text" | "json";

export type InputRequestAnswerAdmission =
	| {
			ok: true;
			answer: JsonValue;
			encoded_json: string;
			encoded_bytes: number;
	  }
	| {
			ok: false;
			code:
				| "invalid_answer_json"
				| "invalid_answer"
				| "answer_too_deep"
				| "answer_too_many_nodes"
				| "answer_too_large";
			message: string;
	  };

type InputAnswerContainer = unknown[] | Record<string, unknown>;

type InputAnswerTraversalFrame =
	| {
			kind: "visit";
			value: unknown;
			depth: number;
			target?: InputAnswerContainer;
			key?: string | number;
	  }
	| { kind: "leave"; source: object; clone: InputAnswerContainer };

const inputArrayIsArray = Array.isArray;
const inputJsonStringify = JSON.stringify;
const inputObjectCreate = Object.create;
const inputObjectDefineProperty = Object.defineProperty;
const inputObjectFreeze = Object.freeze;
const inputObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const inputObjectGetPrototypeOf = Object.getPrototypeOf;
const inputObjectPrototype = Object.prototype;
const inputObjectSetPrototypeOf = Object.setPrototypeOf;
const inputReflectOwnKeys = Reflect.ownKeys;
const inputTextEncoder = new TextEncoder();

export function admitInputRequestAnswer(
	answer: unknown,
): InputRequestAnswerAdmission {
	// A blank answer resumes the Flow with nothing to act on; both the form and the server refuse it.
	if (typeof answer === "string" && answer.trim().length === 0) {
		return {
			ok: false,
			code: "invalid_answer",
			message: "Enter an answer before submitting.",
		};
	}
	const structural = snapshotInputRequestAnswer(answer);
	if (!structural.ok) return structural;
	const encodedJson = inputJsonStringify(structural.answer);
	const encodedBytes = inputTextEncoder.encode(encodedJson).byteLength;
	if (encodedBytes > INPUT_REQUEST_ANSWER_MAX_BYTES) {
		return {
			ok: false,
			code: "answer_too_large",
			message: `Input request answer is ${encodedBytes} encoded bytes; the maximum is ${INPUT_REQUEST_ANSWER_MAX_BYTES}.`,
		};
	}
	return {
		ok: true,
		answer: structural.answer,
		encoded_json: encodedJson,
		encoded_bytes: encodedBytes,
	};
}

export function parseInputRequestAnswerDraft(
	mode: InputRequestAnswerDraftMode,
	draft: string,
): InputRequestAnswerAdmission {
	if (mode === "text") return admitInputRequestAnswer(draft);
	let parsed: unknown;
	try {
		parsed = JSON.parse(draft);
	} catch {
		return {
			ok: false,
			code: "invalid_answer_json",
			message:
				"Enter valid JSON: an object, array, string, number, boolean, or null.",
		};
	}
	return admitInputRequestAnswer(parsed);
}

/**
 * Takes an immutable, hook-free structural snapshot before any recursive JSON
 * helper runs. Captain depth is zero and every primitive or container counts as
 * one node. Shared references are copied by value; active ancestors are the
 * only references rejected as cycles.
 */
function snapshotInputRequestAnswer(
	answer: unknown,
):
	| { ok: true; answer: JsonValue }
	| Extract<InputRequestAnswerAdmission, { ok: false }> {
	const activeAncestors = new WeakSet<object>();
	const frames: InputAnswerTraversalFrame[] = [
		{ kind: "visit", value: answer, depth: 0 },
	];
	let root: unknown;
	let nodes = 0;

	try {
		while (frames.length > 0) {
			const frame = frames.pop();
			if (!frame) continue;
			if (frame.kind === "leave") {
				activeAncestors.delete(frame.source);
				inputObjectFreeze(frame.clone);
				continue;
			}

			if (frame.depth > INPUT_REQUEST_ANSWER_MAX_DEPTH) {
				return {
					ok: false,
					code: "answer_too_deep",
					message: `Input request answer exceeds the maximum depth of ${INPUT_REQUEST_ANSWER_MAX_DEPTH}.`,
				};
			}
			nodes += 1;
			if (nodes > INPUT_REQUEST_ANSWER_MAX_NODES) {
				return {
					ok: false,
					code: "answer_too_many_nodes",
					message: `Input request answer exceeds the maximum of ${INPUT_REQUEST_ANSWER_MAX_NODES} nodes.`,
				};
			}

			const primitive = snapshotInputAnswerPrimitive(frame.value);
			if (primitive.ok) {
				root = assignInputAnswerValue(frame, primitive.value, root);
				continue;
			}
			if (frame.value === null || typeof frame.value !== "object") {
				return invalidInputRequestAnswer();
			}
			if (activeAncestors.has(frame.value)) {
				return invalidInputRequestAnswer();
			}

			const children = inputAnswerChildren(frame.value);
			if (!children) return invalidInputRequestAnswer();
			if (nodes + children.length > INPUT_REQUEST_ANSWER_MAX_NODES) {
				return {
					ok: false,
					code: "answer_too_many_nodes",
					message: `Input request answer exceeds the maximum of ${INPUT_REQUEST_ANSWER_MAX_NODES} nodes.`,
				};
			}

			const clone: InputAnswerContainer = children.array
				? inputObjectSetPrototypeOf(new Array<unknown>(children.length), null)
				: inputObjectCreate(null);
			root = assignInputAnswerValue(frame, clone, root);
			activeAncestors.add(frame.value);
			frames.push({ kind: "leave", source: frame.value, clone });
			for (let index = children.values.length - 1; index >= 0; index -= 1) {
				const child = children.values[index];
				if (!child) continue;
				frames.push({
					kind: "visit",
					value: child.value,
					depth: frame.depth + 1,
					target: clone,
					key: child.key,
				});
			}
		}
	} catch {
		return invalidInputRequestAnswer();
	}

	return { ok: true, answer: root as JsonValue };
}

function snapshotInputAnswerPrimitive(
	value: unknown,
): { ok: true; value: null | string | number | boolean } | { ok: false } {
	if (value === null) return { ok: true, value: null };
	if (typeof value === "string" || typeof value === "boolean") {
		return { ok: true, value };
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return { ok: true, value };
	}
	return { ok: false };
}

function assignInputAnswerValue(
	frame: Extract<InputAnswerTraversalFrame, { kind: "visit" }>,
	value: unknown,
	root: unknown,
): unknown {
	if (!frame.target || frame.key === undefined) return value;
	inputObjectDefineProperty(frame.target, frame.key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
	return root;
}

function inputAnswerChildren(value: object):
	| {
			array: boolean;
			length: number;
			values: Array<{ key: string | number; value: unknown }>;
	  }
	| undefined {
	if (inputArrayIsArray(value)) {
		const keys = inputReflectOwnKeys(value);
		if (keys.length !== value.length + 1) return undefined;
		const lengthDescriptor = inputObjectGetOwnPropertyDescriptor(value, "length");
		if (
			!lengthDescriptor ||
			!("value" in lengthDescriptor) ||
			lengthDescriptor.value !== value.length
		) {
			return undefined;
		}
		const values = new Array<{ key: number; value: unknown }>(value.length);
		for (let index = 0; index < value.length; index += 1) {
			const descriptor = inputObjectGetOwnPropertyDescriptor(value, index);
			if (
				!descriptor ||
				!("value" in descriptor) ||
				descriptor.enumerable !== true
			) {
				return undefined;
			}
			values[index] = { key: index, value: descriptor.value };
		}
		for (const key of keys) {
			if (key === "length") continue;
			if (typeof key !== "string" || !isInputArrayIndex(key, value.length)) {
				return undefined;
			}
		}
		return { array: true, length: value.length, values };
	}

	const prototype = inputObjectGetPrototypeOf(value);
	if (prototype !== inputObjectPrototype && prototype !== null) return undefined;
	const ownKeys = inputReflectOwnKeys(value);
	if (ownKeys.some((key) => typeof key !== "string")) return undefined;
	const keys = (ownKeys as string[]).sort(compareNormalizedInputAnswerKeys);
	const values: Array<{ key: string; value: unknown }> = [];
	for (const key of keys) {
		const descriptor = inputObjectGetOwnPropertyDescriptor(value, key);
		if (
			!descriptor ||
			!("value" in descriptor) ||
			descriptor.enumerable !== true
		) {
			return undefined;
		}
		values.push({ key, value: descriptor.value });
	}
	return { array: false, length: values.length, values };
}

function isInputArrayIndex(key: string, length: number): boolean {
	if (key.length === 0 || (key.length > 1 && key[0] === "0")) return false;
	let parsed = 0;
	for (let index = 0; index < key.length; index += 1) {
		const code = key.charCodeAt(index);
		if (code < 48 || code > 57) return false;
		parsed = parsed * 10 + code - 48;
		if (parsed >= length) return false;
	}
	return String(parsed) === key;
}

function compareNormalizedInputAnswerKeys(left: string, right: string): number {
	const leftIndex = inputAnswerArrayIndex(left);
	const rightIndex = inputAnswerArrayIndex(right);
	if (leftIndex !== undefined && rightIndex !== undefined) {
		return leftIndex - rightIndex;
	}
	if (leftIndex !== undefined) return -1;
	if (rightIndex !== undefined) return 1;
	return left < right ? -1 : left > right ? 1 : 0;
}

function inputAnswerArrayIndex(value: string): number | undefined {
	if (value.length === 0 || (value.length > 1 && value[0] === "0")) {
		return undefined;
	}
	let parsed = 0;
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 48 || code > 57) return undefined;
		parsed = parsed * 10 + code - 48;
		if (parsed > 4_294_967_294) return undefined;
	}
	return parsed;
}

function invalidInputRequestAnswer(): Extract<
	InputRequestAnswerAdmission,
	{ ok: false }
> {
	return {
		ok: false,
		code: "invalid_answer",
		message: "Input request answer must be structural JSON data.",
	};
}
