import { isProxy } from "node:util/types";

import type { ModelInputItem, ModelRequest } from "./types";

export type InternalRecordingNormalizationRuleId =
	| "rendered_runtime_reference"
	| "captain_project_path"
	| "captain_session_id";

export type InternalRecordingNormalizationSource =
	| "llm_context_builder"
	| "captain_graph_generator"
	| "runtime_project_context";

export type InternalRecordingNormalizationSpan = Readonly<{
	rule_id: InternalRecordingNormalizationRuleId;
	start: number;
	end: number;
}>;

export type InternalRecordingNormalizationAuthority = Readonly<{
	source: InternalRecordingNormalizationSource;
	text_spans: readonly InternalRecordingNormalizationSpan[];
}>;

export type InternalModelRequestRecordingNormalizationAuthority = Readonly<{
	source: InternalRecordingNormalizationSource;
}>;

type StoredAuthority = InternalRecordingNormalizationAuthority & {
	item_snapshot: string;
};

type StoredModelRequestAuthority = {
	authority: InternalModelRequestRecordingNormalizationAuthority;
	request_snapshot: string;
	input_items: readonly ModelInputItem[];
};

const ArrayIntrinsic = Array;
const ErrorIntrinsic = Error;
const NumberIntrinsic = Number;
const StringIntrinsic = String;
const WeakMapIntrinsic = WeakMap;
const WeakSetIntrinsic = WeakSet;
const arrayPrototypeIntrinsic = ArrayIntrinsic.prototype;
const objectPrototypeIntrinsic = Object.prototype;
const arrayIsArrayIntrinsic = Array.isArray;
const numberIsFiniteIntrinsic = Number.isFinite;
const numberIsSafeIntegerIntrinsic = Number.isSafeInteger;
const numberToStringIntrinsic = Number.prototype.toString;
const objectDefinePropertyIntrinsic = Object.defineProperty;
const objectFreezeIntrinsic = Object.freeze;
const objectGetOwnPropertyDescriptorIntrinsic =
	Object.getOwnPropertyDescriptor;
const objectGetPrototypeOfIntrinsic = Object.getPrototypeOf;
const objectIsIntrinsic = Object.is;
const objectKeysIntrinsic = Object.keys;
const reflectApplyIntrinsic = Reflect.apply;
const reflectOwnKeysIntrinsic = Reflect.ownKeys;
const regexpExecIntrinsic = RegExp.prototype.exec;
const stringCharCodeAtIntrinsic = String.prototype.charCodeAt;
const weakMapGetIntrinsic = WeakMap.prototype.get;
const weakMapHasIntrinsic = WeakMap.prototype.has;
const weakMapSetIntrinsic = WeakMap.prototype.set;
const weakSetAddIntrinsic = WeakSet.prototype.add;
const weakSetDeleteIntrinsic = WeakSet.prototype.delete;
const weakSetHasIntrinsic = WeakSet.prototype.has;
const normalizedArrayIndexPattern = /^(?:0|[1-9][0-9]*)$/;
const identifierPathPattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const normalizationAuthorities = new WeakMapIntrinsic<
	ModelInputItem,
	StoredAuthority
>();
const modelRequestNormalizationAuthorities = new WeakMapIntrinsic<
	ModelRequest,
	StoredModelRequestAuthority
>();

export function markModelRequestForRecordingNormalization(
	request: ModelRequest,
	authority: InternalModelRequestRecordingNormalizationAuthority,
): ModelRequest {
	if (isProxy(request)) {
		throwIntrinsicError(
			"Model request normalization authority rejects a Proxy request.",
		);
	}
	if (modelRequestNormalizationAuthorityHas(request)) {
		throwIntrinsicError(
			"Model request normalization authority is already attached.",
		);
	}
	const snapshot = snapshotModelRequest(request);
	const normalizedAuthority = validateModelRequestNormalizationAuthority(authority);
	storeModelRequestNormalizationAuthority(
		request,
		normalizedAuthority,
		snapshot.normalized,
		readModelRequestInputItems(request),
	);
	return request;
}

export function getModelRequestRecordingNormalizationAuthority(
	request: ModelRequest,
): InternalModelRequestRecordingNormalizationAuthority | undefined {
	const stored = modelRequestNormalizationAuthorityGet(request);
	if (!stored) return undefined;
	validateStoredModelRequestAuthority(
		request,
		stored,
		"Model request normalization authorization is invalid after request mutation or item detachment.",
	);
	return stored.authority;
}

export function markModelInputItemForRecordingNormalization(
	item: ModelInputItem,
	authority: InternalRecordingNormalizationAuthority,
): ModelInputItem {
	if (isProxy(item)) {
		throwIntrinsicError("Model input normalization authority rejects a Proxy item.");
	}
	if (normalizationAuthorityHas(item)) {
		throwIntrinsicError(
			"Model input normalization authority is already attached.",
		);
	}
	const snapshot = snapshotModelInputItem(item);
	const authorityData = readNormalizationAuthority(authority);
	const textSpans = validateInternalRecordingNormalizationSpans(
		snapshot.text,
		authority,
	);
	const stored = objectFreezeIntrinsic({
		source: authorityData.source,
		text_spans: textSpans,
		item_snapshot: snapshot.normalized,
	});
	normalizationAuthoritySet(item, stored);
	return item;
}

export function getModelInputRecordingNormalizationAuthority(
	item: ModelInputItem,
): InternalRecordingNormalizationAuthority | undefined {
	const stored = normalizationAuthorityGet(item);
	if (!stored) return undefined;
	if (snapshotModelInputItem(item).normalized !== stored.item_snapshot) {
		throwIntrinsicError(
			"Model input normalization authorization is invalid after item mutation.",
		);
	}
	return stored;
}

export function validateInternalRecordingNormalizationSpans(
	text: string,
	authority: InternalRecordingNormalizationAuthority,
): readonly InternalRecordingNormalizationSpan[] {
	const authorityData = readNormalizationAuthority(authority);
	if (
		(authorityData.source !== "llm_context_builder" &&
			authorityData.source !== "captain_graph_generator" &&
			authorityData.source !== "runtime_project_context") ||
		!arrayIsArrayIntrinsic(authorityData.textSpans) ||
		authorityData.textSpans.length === 0
	) {
		throwIntrinsicError("Invalid model input structural normalization authority.");
	}
	const spans: InternalRecordingNormalizationSpan[] = [];
	let priorEnd: number | undefined;
	for (let index = 0; index < authorityData.textSpans.length; index += 1) {
		const candidateDescriptor = objectGetOwnPropertyDescriptorIntrinsic(
			authorityData.textSpans,
			StringIntrinsic(index),
		);
		if (
			!candidateDescriptor?.enumerable ||
			!("value" in candidateDescriptor)
		) {
			throwIntrinsicError("Invalid model input structural normalization span.");
		}
		const candidate = readNormalizationSpan(candidateDescriptor.value);
		const allowedRule =
			authorityData.source === "llm_context_builder"
				? candidate.rule_id === "rendered_runtime_reference"
				: authorityData.source === "captain_graph_generator"
					? candidate.rule_id === "captain_project_path" || candidate.rule_id === "captain_session_id"
					: candidate.rule_id === "captain_project_path";
		if (
			!allowedRule ||
			!numberIsSafeIntegerIntrinsic(candidate.start) ||
			!numberIsSafeIntegerIntrinsic(candidate.end) ||
			candidate.start < 0 ||
			candidate.end <= candidate.start ||
			candidate.end > text.length ||
			(priorEnd !== undefined && candidate.start <= priorEnd) ||
			splitsUtf16SurrogatePair(text, candidate.start) ||
			splitsUtf16SurrogatePair(text, candidate.end)
		) {
			throwIntrinsicError("Invalid model input structural normalization span.");
		}
		appendOwnArrayValue(
			spans,
			objectFreezeIntrinsic({
				rule_id: candidate.rule_id,
				start: candidate.start,
				end: candidate.end,
			}),
		);
		priorEnd = candidate.end;
	}
	return objectFreezeIntrinsic(spans);
}

export function prepareModelRequestForDispatch(
	request: ModelRequest,
): ModelRequest {
	const requestAuthority = modelRequestNormalizationAuthorityGet(request);
	if (requestAuthority) {
		validateStoredModelRequestAuthority(
			request,
			requestAuthority,
			"Model request normalization authorization is invalid after request mutation during dispatch or item detachment.",
		);
	}
	const cloned = clonePlainJsonTree(request, {
		label: "Model request dispatch",
		onObjectCloned(source, plain) {
			const stored = normalizationAuthorityGet(source as ModelInputItem);
			if (!stored) return;
			if (normalizedPlainJson(plain) !== stored.item_snapshot) {
				throwIntrinsicError(
					"Model input normalization authorization is invalid after item mutation during dispatch.",
				);
			}
			markModelInputItemForRecordingNormalization(
				plain as ModelInputItem,
				stored,
			);
		},
	}) as ModelRequest;
	if (!arrayIsArrayIntrinsic(cloned.input)) {
		throwIntrinsicError("Model request dispatch requires an input array.");
	}
	for (let index = 0; index < cloned.input.length; index += 1) {
		const item = cloned.input[index]!;
		delete (item as ModelInputItem & Record<string, unknown>)
			.recording_normalization;
	}
	if (requestAuthority) {
		const clonedSnapshot = snapshotModelRequest(cloned);
		if (clonedSnapshot.normalized !== requestAuthority.request_snapshot) {
			throwIntrinsicError(
				"Model request normalization authorization is invalid after request mutation during dispatch.",
			);
		}
		storeModelRequestNormalizationAuthority(
			cloned,
			requestAuthority.authority,
			clonedSnapshot.normalized,
			readModelRequestInputItems(cloned),
		);
	}
	return cloned;
}

const OMIT_JSON_PROPERTY = Symbol("omit-json-property");

type PlainJsonCloneOptions = {
	label: string;
	onObjectCloned?: (
		source: object,
		plain: unknown[] | Record<string, unknown>,
	) => void;
};

function snapshotModelInputItem(item: ModelInputItem): {
	normalized: string;
	text: string;
} {
	const plain = clonePlainJsonTree(item, {
		label: "Model input normalization authorization",
	});
	if (!isPlainRecord(plain)) {
		throwIntrinsicError(
			"Model input normalization authority requires an item object.",
		);
	}
	const textDescriptor = objectGetOwnPropertyDescriptorIntrinsic(plain, "text");
	if (
		!textDescriptor?.enumerable ||
		!("value" in textDescriptor) ||
		typeof textDescriptor.value !== "string"
	) {
		throwIntrinsicError("Model input normalization authority requires item text.");
	}
	return {
		normalized: normalizedPlainJson(plain),
		text: textDescriptor.value,
	};
}

function snapshotModelRequest(request: ModelRequest): {
	normalized: string;
} {
	const plain = clonePlainJsonTree(request, {
		label: "Model request normalization authorization",
	});
	if (!isPlainRecord(plain)) {
		throwIntrinsicError(
			"Model request normalization authority requires a request object.",
		);
	}
	const inputDescriptor = objectGetOwnPropertyDescriptorIntrinsic(plain, "input");
	if (
		!inputDescriptor?.enumerable ||
		!("value" in inputDescriptor) ||
		!arrayIsArrayIntrinsic(inputDescriptor.value)
	) {
		throwIntrinsicError(
			"Model request normalization authority requires an input array.",
		);
	}
	return {
		normalized: normalizedPlainJson(plain),
	};
}

function validateModelRequestNormalizationAuthority(
	authority: InternalModelRequestRecordingNormalizationAuthority,
): InternalModelRequestRecordingNormalizationAuthority {
	const authorityData = readModelRequestNormalizationAuthority(authority);
	return objectFreezeIntrinsic({
		source: authorityData.source,
	});
}

function readModelRequestNormalizationAuthority(
	authority: InternalModelRequestRecordingNormalizationAuthority,
): {
	source: InternalRecordingNormalizationSource;
} {
	if (
		!authority ||
		typeof authority !== "object" ||
		isProxy(authority) ||
		!hasAllowedPlainPrototype(authority)
	) {
		throwIntrinsicError(
			"Invalid model request structural normalization authority.",
		);
	}
	const keys = reflectOwnKeysIntrinsic(authority);
	if (keys.length !== 1 || keys[0] !== "source") {
		throwIntrinsicError(
			"Invalid model request structural normalization authority.",
		);
	}
	const sourceDescriptor = objectGetOwnPropertyDescriptorIntrinsic(
		authority,
		"source",
	);
	if (
		!sourceDescriptor?.enumerable ||
		!("value" in sourceDescriptor) ||
		(sourceDescriptor.value !== "llm_context_builder" &&
			sourceDescriptor.value !== "captain_graph_generator")
	) {
		throwIntrinsicError(
			"Invalid model request structural normalization authority.",
		);
	}
	return {
		source: sourceDescriptor.value,
	};
}

function readModelRequestInputItems(request: ModelRequest): ModelInputItem[] {
	const inputDescriptor = objectGetOwnPropertyDescriptorIntrinsic(request, "input");
	if (
		!inputDescriptor?.enumerable ||
		!("value" in inputDescriptor) ||
		!arrayIsArrayIntrinsic(inputDescriptor.value)
	) {
		throwIntrinsicError(
			"Model request normalization authority requires an input array.",
		);
	}
	const items: ModelInputItem[] = [];
	for (let index = 0; index < inputDescriptor.value.length; index += 1) {
		const descriptor = objectGetOwnPropertyDescriptorIntrinsic(
			inputDescriptor.value,
			StringIntrinsic(index),
		);
		if (
			!descriptor?.enumerable ||
			!("value" in descriptor) ||
			!descriptor.value ||
			typeof descriptor.value !== "object" ||
			isProxy(descriptor.value)
		) {
			throwIntrinsicError(
				"Model request normalization authority requires plain input items.",
			);
		}
		appendOwnArrayValue(items, descriptor.value as ModelInputItem);
	}
	return items;
}

function validateStoredModelRequestAuthority(
	request: ModelRequest,
	stored: StoredModelRequestAuthority,
	message: string,
): void {
	const snapshot = snapshotModelRequest(request);
	if (snapshot.normalized !== stored.request_snapshot) {
		throwIntrinsicError(message);
	}
	const currentItems = readModelRequestInputItems(request);
	if (currentItems.length !== stored.input_items.length) {
		throwIntrinsicError(message);
	}
	for (let index = 0; index < currentItems.length; index += 1) {
		if (currentItems[index] !== stored.input_items[index]) {
			throwIntrinsicError(message);
		}
	}
}

function storeModelRequestNormalizationAuthority(
	request: ModelRequest,
	authority: InternalModelRequestRecordingNormalizationAuthority,
	requestSnapshot: string,
	inputItems: ModelInputItem[],
): void {
	const frozenItems = objectFreezeIntrinsic(inputItems);
	const stored = objectFreezeIntrinsic({
		authority,
		request_snapshot: requestSnapshot,
		input_items: frozenItems,
	});
	modelRequestNormalizationAuthoritySet(request, stored);
}

function clonePlainJsonTree(
	value: unknown,
	options: PlainJsonCloneOptions,
): unknown {
	const cloned = clonePlainJsonValue(
		value,
		{
			label: options.label,
			onObjectCloned: options.onObjectCloned,
			active: new WeakSetIntrinsic<object>(),
			consumedAuthorities: new WeakSetIntrinsic<object>(),
		},
		"$",
		false,
	);
	if (cloned === OMIT_JSON_PROPERTY) {
		throwIntrinsicError(`${options.label} requires a JSON object.`);
	}
	return cloned;
}

function clonePlainJsonValue(
	value: unknown,
	state: PlainJsonCloneOptions & {
		active: WeakSet<object>;
		consumedAuthorities: WeakSet<object>;
	},
	path: string,
	inArray: boolean,
): unknown | typeof OMIT_JSON_PROPERTY {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "number") {
		if (!numberIsFiniteIntrinsic(value)) {
			throwIntrinsicError(
				`${state.label} rejects a non-finite number at ${path}.`,
			);
		}
		return objectIsIntrinsic(value, -0) ? 0 : value;
	}
	if (value === undefined) return inArray ? null : OMIT_JSON_PROPERTY;
	if (
		typeof value === "function" ||
		typeof value === "symbol" ||
		typeof value === "bigint"
	) {
		throwIntrinsicError(`${state.label} rejects non-JSON data at ${path}.`);
	}
	if (isProxy(value)) {
		throwIntrinsicError(`${state.label} rejects a Proxy at ${path}.`);
	}
	if (weakSetHas(state.active, value)) {
		throwIntrinsicError(
			`${state.label} rejects a cyclic object reference at ${path}.`,
		);
	}
	if (normalizationAuthorityHas(value as ModelInputItem)) {
		if (weakSetHas(state.consumedAuthorities, value)) {
			throwIntrinsicError(
				`${state.label} rejects repeated model input normalization authority at ${path}.`,
			);
		}
		weakSetAdd(state.consumedAuthorities, value);
	}
	weakSetAdd(state.active, value);

	try {
		if (arrayIsArrayIntrinsic(value)) {
			assertAllowedPrototype(value, arrayPrototypeIntrinsic, state.label, path);
			const ownKeys = reflectOwnKeysIntrinsic(value);
			for (let keyIndex = 0; keyIndex < ownKeys.length; keyIndex += 1) {
				const key = ownKeys[keyIndex]!;
				if (
					typeof key === "string" &&
					(key === "length" || isNormalizedArrayIndex(key, value.length))
				) {
					continue;
				}
				throwIntrinsicError(
					`${state.label} rejects non-index array properties at ${path}.`,
				);
			}
			const plain: unknown[] = [];
			for (let index = 0; index < value.length; index += 1) {
				const descriptor = objectGetOwnPropertyDescriptorIntrinsic(
					value,
					StringIntrinsic(index),
				);
				if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
					throwIntrinsicError(
						`${state.label} rejects sparse, hidden, or accessor-backed array entries at ${path}[${index}].`,
					);
				}
				const item = clonePlainJsonValue(
					descriptor.value,
					state,
					`${path}[${index}]`,
					true,
				);
				appendOwnArrayValue(
					plain,
					item === OMIT_JSON_PROPERTY ? null : item,
				);
			}
			state.onObjectCloned?.(value, plain);
			return plain;
		}

		const prototype = objectGetPrototypeOfIntrinsic(value);
		if (prototype !== objectPrototypeIntrinsic && prototype !== null) {
			throwIntrinsicError(
				`${state.label} rejects a custom prototype at ${path}.`,
			);
		}
		assertNoPrototypeSerializationHook(
			objectPrototypeIntrinsic,
			state.label,
			path,
		);
		const plain: Record<string, unknown> = {};
		const ownKeys = reflectOwnKeysIntrinsic(value);
		for (let keyIndex = 0; keyIndex < ownKeys.length; keyIndex += 1) {
			const key = ownKeys[keyIndex]!;
			if (typeof key !== "string") {
				throwIntrinsicError(`${state.label} rejects symbol keys at ${path}.`);
			}
			const descriptor = objectGetOwnPropertyDescriptorIntrinsic(value, key);
			if (!descriptor?.enumerable) {
				throwIntrinsicError(
					`${state.label} rejects non-enumerable properties at ${appendPath(path, key)}.`,
				);
			}
			if (!("value" in descriptor)) {
				throwIntrinsicError(
					`${state.label} rejects accessor-backed properties at ${appendPath(path, key)}.`,
				);
			}
			const item = clonePlainJsonValue(
				descriptor.value,
				state,
				appendPath(path, key),
				false,
			);
			if (item === OMIT_JSON_PROPERTY) continue;
			objectDefinePropertyIntrinsic(plain, key, {
				configurable: true,
				enumerable: true,
				value: item,
				writable: true,
			});
		}
		state.onObjectCloned?.(value, plain);
		return plain;
	} finally {
		weakSetDelete(state.active, value);
	}
}

function normalizedPlainJson(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "string") return quotePlainJsonString(value);
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "number") {
		if (!numberIsFiniteIntrinsic(value)) {
			throwIntrinsicError(
				"Internal plain JSON normalizedization received non-JSON data.",
			);
		}
		return objectIsIntrinsic(value, -0) ? "0" : numberToNormalizedString(value);
	}
	if (arrayIsArrayIntrinsic(value)) {
		const items: string[] = [];
		for (let index = 0; index < value.length; index += 1) {
			appendOwnArrayValue(items, normalizedPlainJson(value[index]));
		}
		return `[${joinNormalizedParts(items)}]`;
	}
	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const keys = sortStrings(objectKeysIntrinsic(record));
		const entries: string[] = [];
		for (let index = 0; index < keys.length; index += 1) {
			const key = keys[index]!;
			appendOwnArrayValue(
				entries,
				`${quotePlainJsonString(key)}:${normalizedPlainJson(record[key])}`,
			);
		}
		return `{${joinNormalizedParts(entries)}}`;
	}
	throwIntrinsicError(
		"Internal plain JSON normalizedization received non-JSON data.",
	);
}

function quotePlainJsonString(value: string): string {
	let result = '"';
	for (let index = 0; index < value.length; index += 1) {
		const code = stringCharCodeAt(value, index);
		if (code === 0x22) {
			result += '\\"';
			continue;
		}
		if (code === 0x5c) {
			result += "\\\\";
			continue;
		}
		if (code === 0x08) {
			result += "\\b";
			continue;
		}
		if (code === 0x09) {
			result += "\\t";
			continue;
		}
		if (code === 0x0a) {
			result += "\\n";
			continue;
		}
		if (code === 0x0c) {
			result += "\\f";
			continue;
		}
		if (code === 0x0d) {
			result += "\\r";
			continue;
		}
		if (code <= 0x1f) {
			result += unicodeEscape(code);
			continue;
		}
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = stringCharCodeAt(value, index + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				result += value[index] + value[index + 1];
				index += 1;
				continue;
			}
			result += unicodeEscape(code);
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) {
			result += unicodeEscape(code);
			continue;
		}
		result += value[index];
	}
	return `${result}"`;
}

function unicodeEscape(code: number): string {
	const hex = "0123456789abcdef";
	return `\\u${hex[(code >> 12) & 0x0f]}${hex[(code >> 8) & 0x0f]}${
		hex[(code >> 4) & 0x0f]
	}${hex[code & 0x0f]}`;
}

function numberToNormalizedString(value: number): string {
	return reflectApplyIntrinsic(numberToStringIntrinsic, value, []);
}

function stringCharCodeAt(value: string, index: number): number {
	return reflectApplyIntrinsic(stringCharCodeAtIntrinsic, value, [index]);
}

function joinNormalizedParts(values: readonly string[]): string {
	let joined = "";
	for (let index = 0; index < values.length; index += 1) {
		if (index > 0) joined += ",";
		joined += values[index];
	}
	return joined;
}

function sortStrings(values: string[]): string[] {
	for (let index = 1; index < values.length; index += 1) {
		const value = values[index]!;
		let insertion = index;
		while (insertion > 0 && values[insertion - 1]! > value) {
			defineOwnArrayValue(values, insertion, values[insertion - 1]!);
			insertion -= 1;
		}
		defineOwnArrayValue(values, insertion, value);
	}
	return values;
}

function assertAllowedPrototype(
	value: object,
	expected: object,
	label: string,
	path: string,
): void {
	if (objectGetPrototypeOfIntrinsic(value) !== expected) {
		throwIntrinsicError(`${label} rejects a custom prototype at ${path}.`);
	}
	assertNoPrototypeSerializationHook(expected, label, path);
}

function assertNoPrototypeSerializationHook(
	prototype: object | null,
	label: string,
	path: string,
): void {
	let current = prototype;
	while (current) {
		if (isProxy(current)) {
			throwIntrinsicError(`${label} rejects a Proxy prototype at ${path}.`);
		}
		const descriptor = objectGetOwnPropertyDescriptorIntrinsic(
			current,
			"toJSON",
		);
		if (descriptor) {
			if (!("value" in descriptor) || typeof descriptor.value === "function") {
				throwIntrinsicError(
					`${label} rejects a prototype serialization hook at ${path}.`,
				);
			}
			return;
		}
		current = objectGetPrototypeOfIntrinsic(current);
	}
}

function isNormalizedArrayIndex(key: string, length: number): boolean {
	if (!matchesIntrinsicRegExp(normalizedArrayIndexPattern, key)) return false;
	const index = NumberIntrinsic(key);
	return numberIsSafeIntegerIntrinsic(index) && index >= 0 && index < length;
}

function appendPath(path: string, key: string): string {
	return matchesIntrinsicRegExp(identifierPathPattern, key)
		? `${path}.${key}`
		: `${path}[${quotePlainJsonString(key)}]`;
}

function splitsUtf16SurrogatePair(text: string, boundary: number): boolean {
	if (boundary <= 0 || boundary >= text.length) return false;
	const before = stringCharCodeAt(text, boundary - 1);
	const after = stringCharCodeAt(text, boundary);
	return (
		before >= 0xd800 &&
		before <= 0xdbff &&
		after >= 0xdc00 &&
		after <= 0xdfff
	);
}

function readNormalizationAuthority(
	authority: InternalRecordingNormalizationAuthority,
): {
	source: InternalRecordingNormalizationSource;
	textSpans: unknown[];
} {
	if (
		!authority ||
		typeof authority !== "object" ||
		isProxy(authority) ||
		!hasAllowedPlainPrototype(authority)
	) {
		throwIntrinsicError("Invalid model input structural normalization authority.");
	}
	const sourceDescriptor = objectGetOwnPropertyDescriptorIntrinsic(
		authority,
		"source",
	);
	const spansDescriptor = objectGetOwnPropertyDescriptorIntrinsic(
		authority,
		"text_spans",
	);
	if (
		!sourceDescriptor?.enumerable ||
		!("value" in sourceDescriptor) ||
		(sourceDescriptor.value !== "llm_context_builder" &&
			sourceDescriptor.value !== "captain_graph_generator" &&
			sourceDescriptor.value !== "runtime_project_context") ||
		!spansDescriptor?.enumerable ||
		!("value" in spansDescriptor) ||
		!spansDescriptor.value ||
		typeof spansDescriptor.value !== "object" ||
		isProxy(spansDescriptor.value) ||
		!arrayIsArrayIntrinsic(spansDescriptor.value)
	) {
		throwIntrinsicError("Invalid model input structural normalization authority.");
	}
	return {
		source: sourceDescriptor.value,
		textSpans: spansDescriptor.value,
	};
}

function readNormalizationSpan(value: unknown): {
	rule_id: InternalRecordingNormalizationRuleId;
	start: number;
	end: number;
} {
	if (
		!value ||
		typeof value !== "object" ||
		isProxy(value) ||
		!hasAllowedPlainPrototype(value)
	) {
		throwIntrinsicError("Invalid model input structural normalization span.");
	}
	const ruleDescriptor = objectGetOwnPropertyDescriptorIntrinsic(value, "rule_id");
	const startDescriptor = objectGetOwnPropertyDescriptorIntrinsic(value, "start");
	const endDescriptor = objectGetOwnPropertyDescriptorIntrinsic(value, "end");
	if (
		!ruleDescriptor?.enumerable ||
		!("value" in ruleDescriptor) ||
		(ruleDescriptor.value !== "rendered_runtime_reference" &&
			ruleDescriptor.value !== "captain_project_path" &&
			ruleDescriptor.value !== "captain_session_id") ||
		!startDescriptor?.enumerable ||
		!("value" in startDescriptor) ||
		typeof startDescriptor.value !== "number" ||
		!endDescriptor?.enumerable ||
		!("value" in endDescriptor) ||
		typeof endDescriptor.value !== "number"
	) {
		throwIntrinsicError("Invalid model input structural normalization span.");
	}
	return {
		rule_id: ruleDescriptor.value,
		start: startDescriptor.value,
		end: endDescriptor.value,
	};
}

function hasAllowedPlainPrototype(value: object): boolean {
	const prototype = objectGetPrototypeOfIntrinsic(value);
	return prototype === objectPrototypeIntrinsic || prototype === null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!arrayIsArrayIntrinsic(value) &&
		!isProxy(value) &&
		hasAllowedPlainPrototype(value)
	);
}

function normalizationAuthorityGet(
	item: ModelInputItem,
): StoredAuthority | undefined {
	return reflectApplyIntrinsic(weakMapGetIntrinsic, normalizationAuthorities, [
		item,
	]) as StoredAuthority | undefined;
}

function normalizationAuthorityHas(item: ModelInputItem): boolean {
	return reflectApplyIntrinsic(weakMapHasIntrinsic, normalizationAuthorities, [
		item,
	]) as boolean;
}

function normalizationAuthoritySet(
	item: ModelInputItem,
	stored: StoredAuthority,
): void {
	reflectApplyIntrinsic(weakMapSetIntrinsic, normalizationAuthorities, [
		item,
		stored,
	]);
}

function modelRequestNormalizationAuthorityGet(
	request: ModelRequest,
): StoredModelRequestAuthority | undefined {
	return reflectApplyIntrinsic(
		weakMapGetIntrinsic,
		modelRequestNormalizationAuthorities,
		[request],
	) as StoredModelRequestAuthority | undefined;
}

function modelRequestNormalizationAuthorityHas(request: ModelRequest): boolean {
	return reflectApplyIntrinsic(
		weakMapHasIntrinsic,
		modelRequestNormalizationAuthorities,
		[request],
	) as boolean;
}

function modelRequestNormalizationAuthoritySet(
	request: ModelRequest,
	stored: StoredModelRequestAuthority,
): void {
	reflectApplyIntrinsic(
		weakMapSetIntrinsic,
		modelRequestNormalizationAuthorities,
		[request, stored],
	);
}

function weakSetHas(set: WeakSet<object>, value: object): boolean {
	return reflectApplyIntrinsic(weakSetHasIntrinsic, set, [value]) as boolean;
}

function weakSetAdd(set: WeakSet<object>, value: object): void {
	reflectApplyIntrinsic(weakSetAddIntrinsic, set, [value]);
}

function weakSetDelete(set: WeakSet<object>, value: object): void {
	reflectApplyIntrinsic(weakSetDeleteIntrinsic, set, [value]);
}

function appendOwnArrayValue<T>(values: T[], value: T): void {
	defineOwnArrayValue(values, values.length, value);
}

function defineOwnArrayValue<T>(values: T[], index: number, value: T): void {
	objectDefinePropertyIntrinsic(values, StringIntrinsic(index), {
		configurable: true,
		enumerable: true,
		value,
		writable: true,
	});
}

function matchesIntrinsicRegExp(pattern: RegExp, value: string): boolean {
	return reflectApplyIntrinsic(regexpExecIntrinsic, pattern, [value]) !== null;
}

function throwIntrinsicError(message: string): never {
	throw new ErrorIntrinsic(message);
}
