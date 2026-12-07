import type { JsonValue } from "../core";
import { stableJson } from "./utils";
import {
	PayloadAdmissionError,
	utf8ByteLength,
} from "../core";

export {
	MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
	MAX_TOOL_INPUT_BYTES,
	MODEL_VISIBLE_TEXT_LIMIT,
	PayloadAdmissionError,
	assertToolInputWithinLimit,
	sortedJsonByteLength,
	utf8ByteLength,
	utf8PrefixWithinByteLimit,
} from "../core";

export const ARTIFACT_FILE_THRESHOLD_BYTES = 1024 * 1024;
export const SHELL_DIAGNOSTICS_MAX_BYTES = 64 * 1024;
export const SHELL_DIAGNOSTICS_MAX_DEPTH = 32;
export const SHELL_DIAGNOSTICS_MAX_NODES = 4096;
export const SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES = 1024;

/**
 * Captures Shell diagnostics once before normalized serialization. Captain depth is
 * zero and every expanded JSON primitive or container counts as a node.
 */
export function encodeShellDiagnostics(value: JsonValue): string {
	let snapshot: JsonValue;
	try {
		snapshot = snapshotShellDiagnostics(value);
	} catch (error) {
		if (error instanceof PayloadAdmissionError) throw error;
		throwInvalidShellDiagnostics();
	}
	const encoded = stableJson(snapshot);
	const bytes = utf8ByteLength(encoded);
	if (bytes > SHELL_DIAGNOSTICS_MAX_BYTES) {
		throw new PayloadAdmissionError(
			"shell_diagnostics_too_large",
			`Shell diagnostics are ${bytes} bytes; the maximum is ${SHELL_DIAGNOSTICS_MAX_BYTES} bytes.`,
			{
				actual_bytes: bytes,
				maximum_bytes: SHELL_DIAGNOSTICS_MAX_BYTES,
			},
		);
	}
	return encoded;
}

type ShellDiagnosticsTraversalFrame =
	| {
			kind: "visit";
			value: unknown;
			depth: number;
			parent: Record<string, unknown> | unknown[];
			key: string | number;
	  }
	| { kind: "leave"; source: object; snapshot: object };

type CapturedShellDiagnosticsContainer =
	| Readonly<{
			kind: "array";
			entries: number;
			children: readonly unknown[];
	  }>
	| Readonly<{
			kind: "record";
			entries: number;
			children: readonly Readonly<{ key: string; value: unknown }>[];
	  }>;

function snapshotShellDiagnostics(value: JsonValue): JsonValue {
	const activeAncestors = new WeakSet<object>();
	const capturedContainers = new WeakMap<
		object,
		CapturedShellDiagnosticsContainer
	>();
	const root = Object.create(null) as Record<string, unknown>;
	const frames: ShellDiagnosticsTraversalFrame[] = [
		{ kind: "visit", value, depth: 0, parent: root, key: "value" },
	];
	let nodes = 0;

	while (frames.length > 0) {
		const frame = frames.pop();
		if (!frame) continue;
		if (frame.kind === "leave") {
			Object.freeze(frame.snapshot);
			activeAncestors.delete(frame.source);
			continue;
		}

		if (frame.depth > SHELL_DIAGNOSTICS_MAX_DEPTH) {
			throw new PayloadAdmissionError(
				"shell_diagnostics_too_deep",
				`Shell diagnostics exceed the maximum depth of ${SHELL_DIAGNOSTICS_MAX_DEPTH}.`,
				{
					actual_depth: frame.depth,
					maximum_depth: SHELL_DIAGNOSTICS_MAX_DEPTH,
				},
			);
		}
		nodes += 1;
		if (nodes > SHELL_DIAGNOSTICS_MAX_NODES) {
			throw new PayloadAdmissionError(
				"shell_diagnostics_too_many_nodes",
				`Shell diagnostics exceed the maximum of ${SHELL_DIAGNOSTICS_MAX_NODES} nodes.`,
				{
					actual_nodes: nodes,
					maximum_nodes: SHELL_DIAGNOSTICS_MAX_NODES,
				},
			);
		}

		if (frame.value === null) {
			assignShellDiagnosticsSnapshot(frame.parent, frame.key, null);
			continue;
		}
		switch (typeof frame.value) {
			case "string":
			case "boolean":
				assignShellDiagnosticsSnapshot(
					frame.parent,
					frame.key,
					frame.value,
				);
				continue;
			case "number":
				if (!Number.isFinite(frame.value)) throwInvalidShellDiagnostics();
				assignShellDiagnosticsSnapshot(
					frame.parent,
					frame.key,
					frame.value,
				);
				continue;
			case "object":
				break;
			default:
				throwInvalidShellDiagnostics();
		}

		if (typeof frame.value !== "object" || frame.value === null) {
			throwInvalidShellDiagnostics();
		}
		if (activeAncestors.has(frame.value)) {
			throw new PayloadAdmissionError(
				"shell_diagnostics_cyclic",
				"Shell diagnostics must not contain a cycle.",
			);
		}

		const container = captureShellDiagnosticsContainer(
			frame.value,
			capturedContainers,
		);
		if (container.entries > SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES) {
			throwShellDiagnosticsContainerTooLarge(container.entries);
		}

		const snapshot =
			container.kind === "array"
				? new Array<unknown>(container.entries)
				: (Object.create(null) as Record<string, unknown>);
		assignShellDiagnosticsSnapshot(frame.parent, frame.key, snapshot);
		activeAncestors.add(frame.value);
		frames.push({ kind: "leave", source: frame.value, snapshot });
		if (container.kind === "array") {
			for (
				let index = container.children.length - 1;
				index >= 0;
				index -= 1
			) {
				frames.push({
					kind: "visit",
					value: container.children[index],
					depth: frame.depth + 1,
					parent: snapshot as unknown[],
					key: index,
				});
			}
		} else {
			for (
				let index = container.children.length - 1;
				index >= 0;
				index -= 1
			) {
				const child = container.children[index];
				if (!child) continue;
				frames.push({
					kind: "visit",
					value: child.value,
					depth: frame.depth + 1,
					parent: snapshot as Record<string, unknown>,
					key: child.key,
				});
			}
		}
	}
	return root.value as JsonValue;
}

function captureShellDiagnosticsContainer(
	value: object,
	captured: WeakMap<object, CapturedShellDiagnosticsContainer>,
): CapturedShellDiagnosticsContainer {
	const prior = captured.get(value);
	if (prior) return prior;
	const prototype = Object.getPrototypeOf(value);
	if (Array.isArray(value)) {
		const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
		if (
			!lengthDescriptor ||
			!Object.hasOwn(lengthDescriptor, "value") ||
			typeof lengthDescriptor.value !== "number" ||
			!Number.isSafeInteger(lengthDescriptor.value) ||
			lengthDescriptor.value < 0
		) {
			throwInvalidShellDiagnostics();
		}
		const entries = lengthDescriptor.value;
		if (entries > SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES) {
			throwShellDiagnosticsContainerTooLarge(entries);
		}
		assertNoCustomShellDiagnosticsToJson(value);
		const children = new Array<unknown>(entries);
		for (let index = 0; index < entries; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, index);
			if (!descriptor) {
				children[index] = null;
				continue;
			}
			if (!("value" in descriptor)) {
				throwInvalidShellDiagnostics();
			}
			children[index] = normalizedArrayChild(descriptor.value);
		}
		const result = Object.freeze({
			kind: "array" as const,
			children: Object.freeze(children),
			entries,
		});
		captured.set(value, result);
		return result;
	}
	if (prototype !== Object.prototype && prototype !== null) {
		throwInvalidShellDiagnostics();
	}
	const keys = Reflect.ownKeys(value);
	const children: Array<Readonly<{ key: string; value: unknown }>> = [];
	let entries = 0;
	for (let index = 0; index < keys.length; index += 1) {
		const key = keys[index];
		if (typeof key !== "string") continue;
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor) {
			throwInvalidShellDiagnostics();
		}
		if (
			key === "toJSON" &&
			(!Object.hasOwn(descriptor, "value") ||
				typeof descriptor.value === "function")
		) {
			throwInvalidShellDiagnostics();
		}
		if (!descriptor.enumerable) continue;
		entries += 1;
		if (entries > SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES) {
			throwShellDiagnosticsContainerTooLarge(entries);
		}
		if (!Object.hasOwn(descriptor, "value")) {
			throwInvalidShellDiagnostics();
		}
		if (!isNormalizedObjectOmission(descriptor.value)) {
			children.push(Object.freeze({ key, value: descriptor.value }));
		}
	}
	if (prototype === Object.prototype) {
		sortNormalizedShellDiagnosticsChildren(children);
	}
	const result = Object.freeze({
		kind: "record" as const,
		children: Object.freeze(children),
		entries,
	});
	captured.set(value, result);
	return result;
}

function normalizedArrayChild(value: unknown): unknown {
	return isNormalizedObjectOmission(value) ? null : value;
}

function isNormalizedObjectOmission(value: unknown): boolean {
	return (
		typeof value === "undefined" ||
		typeof value === "function" ||
		typeof value === "symbol"
	);
}

function assertNoCustomShellDiagnosticsToJson(value: object): void {
	const descriptor = Object.getOwnPropertyDescriptor(value, "toJSON");
	if (
		descriptor &&
		(!("value" in descriptor) || typeof descriptor.value === "function")
	) {
		throwInvalidShellDiagnostics();
	}
}

function assignShellDiagnosticsSnapshot(
	parent: Record<string, unknown> | unknown[],
	key: string | number,
	value: unknown,
): void {
	Object.defineProperty(parent, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function sortNormalizedShellDiagnosticsChildren(
	children: Array<Readonly<{ key: string; value: unknown }>>,
): void {
	for (let index = 1; index < children.length; index += 1) {
		const candidate = children[index];
		if (!candidate) continue;
		let destination = index;
		while (
			destination > 0 &&
			compareShellDiagnosticsKeys(
				candidate.key,
				(children[destination - 1] as { key: string }).key,
			) < 0
		) {
			children[destination] = children[destination - 1] as Readonly<{
				key: string;
				value: unknown;
			}>;
			destination -= 1;
		}
		children[destination] = candidate;
	}
}

function compareShellDiagnosticsKeys(left: string, right: string): number {
	const leftIndex = shellDiagnosticsArrayIndex(left);
	const rightIndex = shellDiagnosticsArrayIndex(right);
	if (leftIndex !== undefined && rightIndex !== undefined) {
		return leftIndex - rightIndex;
	}
	if (leftIndex !== undefined) return -1;
	if (rightIndex !== undefined) return 1;
	return left < right ? -1 : left > right ? 1 : 0;
}

function shellDiagnosticsArrayIndex(value: string): number | undefined {
	if (value.length === 0) return undefined;
	if (value.length > 1 && value[0] === "0") return undefined;
	let parsed = 0;
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 48 || code > 57) return undefined;
		parsed = parsed * 10 + code - 48;
		if (parsed > 4_294_967_294) return undefined;
	}
	return parsed;
}

function throwShellDiagnosticsContainerTooLarge(entries: number): never {
	throw new PayloadAdmissionError(
		"shell_diagnostics_container_too_large",
		`A Shell diagnostics container has ${entries} entries; the maximum is ${SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES}.`,
		{
			actual_entries: entries,
			maximum_entries: SHELL_DIAGNOSTICS_MAX_CONTAINER_ENTRIES,
		},
	);
}

function throwInvalidShellDiagnostics(): never {
	throw new PayloadAdmissionError(
		"shell_diagnostics_invalid",
		"Shell diagnostics must be structural JSON data.",
	);
}
