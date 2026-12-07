import {
	admitInputRequestAnswer,
	idSchema,
	type JsonValue,
} from "../../core";

export type ProductCommandRequestedBy = Readonly<{
	actor_id: string;
	conversation_id?: string;
	turn_id?: string;
}>;

type WithRequester = Readonly<{
	requested_by: ProductCommandRequestedBy;
}>;

export type ProductCommandRequestInput =
	| (WithRequester &
			Readonly<{
				kind: "session.create";
				title?: string;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "captain.prompt.submit";
				message_text: string;
				conversation_id?: string;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "graph.preview.confirm";
				graph_id: string;
				preview_id: string;
				preview_hash: string;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "graph.preview.restore";
				graph_id: string;
				base_preview_id: string;
				base_preview_hash: string;
				source_preview_id: string;
				source_preview_hash: string;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "graph.ai_node.update";
				graph_id: string;
				base_snapshot_id: string;
				graph_node_id: string;
				initial_prompt?: string;
				teammate_id?: string | null;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "graph.run.start";
				graph_id: string;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "flow.pause" | "flow.resume" | "flow.cancel";
			}>)
	| (WithRequester &
			Readonly<{
				kind: "input.answer";
				answer: JsonValue;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "conversation.message.submit";
				message_text: string;
				mode?: "guide" | "queue_after_turn" | "interrupt_and_send";
				expected_active_turn_id?: string;
			}>)
	| (WithRequester &
			Readonly<{
				kind: "conversation.continue";
				handoff_text?: string;
			}>);

export type ProductCommandRequestEnvelope = Readonly<{
	client_command_id: string;
	payload: Readonly<Record<string, unknown>>;
}>;

export type ProductCommandRouteIdentity =
	| Readonly<{ kind: "session.create" }>
	| Readonly<{
			kind:
				| "captain.prompt.submit"
				| "graph.preview.confirm"
				| "graph.preview.restore"
				| "graph.ai_node.update";
			session_id: string;
	  }>
	| Readonly<{
			kind: "graph.run.start";
			session_id: string;
			graph_version_id: string;
	  }>
	| Readonly<{
			kind: "flow.pause" | "flow.resume" | "flow.cancel";
			session_id: string;
			flow_run_id: string;
	  }>
	| Readonly<{
			kind: "input.answer";
			session_id: string;
			input_request_id: string;
	  }>
	| Readonly<{
			kind: "conversation.message.submit" | "conversation.continue";
			session_id: string;
			node_run_id: string;
	  }>;

export type AdmittedProductCommandRequest = Readonly<{
	method: "POST";
	path: string;
	body: ProductCommandRequestEnvelope;
}>;

export const PRODUCT_COMMAND_RESOURCE_LIMITS = Object.freeze({
	maxIdLength: 4_096,
	maxPathLength: 4_096,
	maxTextLength: 4_096,
	maxContentTextLength: 64 * 1_024,
	maxSnapshotDepth: 8,
	maxSnapshotNodes: 64,
	maxObjectKeys: 16,
});

type SnapshotResult =
	| Readonly<{ ok: true; value: unknown }>
	| Readonly<{ ok: false }>;

type ProductCommandSnapshotState = {
	states: WeakMap<object, "visiting" | "done">;
	clones: WeakMap<object, object>;
	nodes: number;
};

type OwnDataFieldObservation = Readonly<{
	key: PropertyKey;
	value: unknown;
	enumerable: boolean;
}>;

type OwnDataRecordObservation = Readonly<{
	source: object;
	fields: readonly OwnDataFieldObservation[];
}>;

const REJECTED_SNAPSHOT: SnapshotResult = Object.freeze({ ok: false });

const publicStructuredClone = globalThis.structuredClone;

export function snapshotProductCommandOwnData<T>(value: T): T | undefined {
	try {
		const result = snapshotProductCommandData(
			value,
			{
				states: new WeakMap(),
				clones: new WeakMap(),
				nodes: 0,
			},
			0,
		);
		return result.ok ? (result.value as T) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Snapshots the exported browser API's Input-answer argument before its
 * builder can discard malformed fields. This intentionally has a distinct
 * camel-case shape from the public product command above.
 */
export function snapshotInputAnswerClientCommandOwnData<T>(
	value: T,
): T | undefined {
	try {
		const fields = exactOwnEnumerableDataFields(
			value,
			["sessionId", "inputRequestId", "answer"],
			["requestedBy", "clientCommandId"],
		);
		if (!fields) return undefined;
		const answerAdmission = admitInputRequestAnswer(fields.answer);
		const requestedBy = Object.hasOwn(fields, "requestedBy")
			? fields.requestedBy === undefined
				? undefined
				: snapshotExactRequestedBy(fields.requestedBy)
			: undefined;
		if (
			!answerAdmission.ok ||
			!isProductCommandId(fields.sessionId) ||
			!isProductCommandId(fields.inputRequestId) ||
			(Object.hasOwn(fields, "requestedBy") &&
				fields.requestedBy !== undefined &&
				!requestedBy) ||
			(Object.hasOwn(fields, "clientCommandId") &&
				fields.clientCommandId !== undefined &&
				!isProductCommandId(fields.clientCommandId)) ||
			!passesStructuredCloneOracle(value)
		) {
			return undefined;
		}
		return freezeExactRecord({
			sessionId: fields.sessionId,
			inputRequestId: fields.inputRequestId,
			answer: answerAdmission.answer,
			...(Object.hasOwn(fields, "requestedBy")
				? { requestedBy }
				: {}),
			...(Object.hasOwn(fields, "clientCommandId")
				? { clientCommandId: fields.clientCommandId }
				: {}),
		}) as T;
	} catch {
		return undefined;
	}
}

export function isProductCommandId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= PRODUCT_COMMAND_RESOURCE_LIMITS.maxIdLength &&
		idSchema.safeParse(value).success
	);
}

export function isProductCommandPath(value: unknown): value is string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > PRODUCT_COMMAND_RESOURCE_LIMITS.maxPathLength ||
		!value.startsWith("/") ||
		value.includes("?") ||
		value.includes("#") ||
		value.includes("\\") ||
		value.endsWith("/")
	)
		return false;
	const segments = value.slice(1).split("/");
	if (segments.some((segment) => segment.length === 0)) return false;
	try {
		return segments.every((segment) => {
			const decoded = decodeURIComponent(segment);
			return (
				decoded.length > 0 &&
				!decoded.includes("\0") &&
				encodeURIComponent(decoded) === segment
			);
		});
	} catch {
		return false;
	}
}

export function buildProductCommandPayload(
	input: ProductCommandRequestInput,
): Readonly<Record<string, unknown>> | undefined {
	const snapshot = snapshotProductCommandRequestInput(input);
	if (!validProductCommandRequestInput(snapshot)) return undefined;
	return buildProductCommandPayloadFromSnapshot(snapshot);
}

function buildProductCommandPayloadFromSnapshot(
	input: ProductCommandRequestInput,
): Readonly<Record<string, unknown>> {
	const requestedBy = requestedByPayload(input.requested_by);
	switch (input.kind) {
		case "session.create": {
			const title = ownOptionalField(input, "title");
			return {
				...(title === undefined ? {} : { title }),
				requested_by: requestedBy,
			};
		}
		case "captain.prompt.submit": {
			const conversationId = ownOptionalField(input, "conversation_id");
			return {
				message_text: input.message_text,
				...(conversationId === undefined
					? {}
					: { conversation_id: conversationId }),
				requested_by: requestedBy,
			};
		}
		case "graph.preview.confirm":
			return {
				graph_id: input.graph_id,
				preview_id: input.preview_id,
				confirmed: true,
				preview_hash: input.preview_hash,
				source: "webui_graph_preview_confirm",
				requested_by: requestedBy,
			};
		case "graph.preview.restore":
			return {
				graph_id: input.graph_id,
				base_preview_id: input.base_preview_id,
				base_preview_hash: input.base_preview_hash,
				source_preview_id: input.source_preview_id,
				source_preview_hash: input.source_preview_hash,
				requested_by: requestedBy,
			};
		case "graph.ai_node.update":
			return {
				graph_id: input.graph_id,
				base_snapshot_id: input.base_snapshot_id,
				graph_node_id: input.graph_node_id,
				...(input.initial_prompt !== undefined ? { initial_prompt: input.initial_prompt } : {}),
				...(input.teammate_id !== undefined ? { teammate_id: input.teammate_id } : {}),
				requested_by: requestedBy,
			};
		case "graph.run.start":
			return { graph_id: input.graph_id, requested_by: requestedBy };
		case "flow.pause":
		case "flow.resume":
		case "flow.cancel":
			return { requested_by: requestedBy };
		case "input.answer":
			return { answer: input.answer, requested_by: requestedBy };
		case "conversation.message.submit":
			return {
				message_text: input.message_text,
				requested_by: requestedBy,
			};
		case "conversation.continue": {
			const handoffText = ownOptionalField(input, "handoff_text");
			return {
				...(handoffText === undefined ? {} : { handoff_text: handoffText }),
				requested_by: requestedBy,
			};
		}
	}
}

export function buildProductCommandRequestEnvelope(
	input: ProductCommandRequestInput,
	clientCommandId: string,
): ProductCommandRequestEnvelope | undefined {
	const authority = snapshotProductCommandRequestInput(input);
	if (
		!authority ||
		!isProductCommandId(clientCommandId) ||
		!validProductCommandRequestInput(authority)
	) {
		return undefined;
	}
	return {
		client_command_id: clientCommandId,
		payload: buildProductCommandPayloadFromSnapshot(authority),
	};
}

export function admitProductCommandRequest(
	input: ProductCommandRequestInput,
	clientCommandId: string,
	route: ProductCommandRouteIdentity,
): AdmittedProductCommandRequest | undefined {
	const authority = snapshotProductCommandRequestInput(input);
	const routeSnapshot =
		authority?.kind === "input.answer"
			? snapshotInputAnswerRouteOwnData(route)
			: snapshotProductCommandOwnData(route);
	if (
		!authority ||
		!isProductCommandId(clientCommandId) ||
		!validProductCommandRequestInput(authority) ||
		!validProductCommandRouteIdentity(routeSnapshot, authority.kind)
	) {
		return undefined;
	}
	const path = productCommandPath(routeSnapshot);
	if (!isProductCommandPath(path)) return undefined;
	return {
		method: "POST",
		path,
		body: {
			client_command_id: clientCommandId,
			payload: buildProductCommandPayloadFromSnapshot(authority),
		},
	};
}

function snapshotProductCommandRequestInput(
	value: unknown,
): ProductCommandRequestInput | undefined {
	try {
		const observation = captureOwnDataRecordObservation(value);
		if (!observation) return undefined;
		const kind = observation.fields.find((field) => field.key === "kind")?.value;
		const snapshot =
			kind === "input.answer"
				? snapshotInputAnswerCommandObservation(observation)
				: snapshotObservedProductCommandRecord(observation);
		return validProductCommandRequestInput(snapshot) ? snapshot : undefined;
	} catch {
		return undefined;
	}
}

function validProductCommandRequestInput(
	value: unknown,
): value is ProductCommandRequestInput {
	if (!isPlainRecord(value) || !validRequestedBy(value.requested_by))
		return false;
	switch (value.kind) {
		case "session.create":
			return (
				hasOnlyRequired(value, ["kind", "requested_by"], ["title"]) &&
				optionalText(ownOptionalField(value, "title"))
			);
		case "captain.prompt.submit":
			return (
				hasOnlyRequired(
					value,
					["kind", "message_text", "requested_by"],
					["conversation_id"],
				) &&
				requiredContentText(value.message_text) &&
				optionalId(ownOptionalField(value, "conversation_id"))
			);
		case "graph.preview.confirm":
			return (
				hasOnlyRequired(
					value,
					["kind", "graph_id", "preview_id", "preview_hash", "requested_by"],
					[],
				) &&
				isProductCommandId(value.graph_id) &&
				isProductCommandId(value.preview_id) &&
				isProductCommandId(value.preview_hash)
			);
		case "graph.preview.restore":
			return (
				hasOnlyRequired(
					value,
					[
						"kind",
						"graph_id",
						"base_preview_id",
						"base_preview_hash",
						"source_preview_id",
						"source_preview_hash",
						"requested_by",
					],
					[],
				) &&
				isProductCommandId(value.graph_id) &&
				isProductCommandId(value.base_preview_id) &&
				isProductCommandId(value.base_preview_hash) &&
				isProductCommandId(value.source_preview_id) &&
				isProductCommandId(value.source_preview_hash)
			);
		case "graph.ai_node.update":
			return (
				hasOnlyRequired(value, ["kind", "graph_id", "base_snapshot_id", "graph_node_id", "requested_by"], ["initial_prompt", "teammate_id"]) &&
				isProductCommandId(value.graph_id) &&
				isProductCommandId(value.base_snapshot_id) &&
				isProductCommandId(value.graph_node_id) &&
				(value.initial_prompt !== undefined || value.teammate_id !== undefined) &&
				(value.initial_prompt === undefined || requiredContentText(value.initial_prompt)) &&
				(value.teammate_id === undefined || value.teammate_id === null || isProductCommandId(value.teammate_id))
			);
		case "graph.run.start":
			return (
				hasOnlyRequired(value, ["kind", "graph_id", "requested_by"], []) &&
				isProductCommandId(value.graph_id)
			);
		case "flow.pause":
		case "flow.resume":
		case "flow.cancel":
			return hasOnlyRequired(value, ["kind", "requested_by"], []);
		case "input.answer":
			return (
				hasOnlyRequired(value, ["kind", "answer", "requested_by"], []) &&
				validAnswer(value.answer)
			);
		case "conversation.message.submit":
			return (
				hasOnlyRequired(value, ["kind", "message_text", "requested_by"], []) &&
				requiredContentText(value.message_text)
			);
		case "conversation.continue":
			return (
				hasOnlyRequired(value, ["kind", "requested_by"], ["handoff_text"]) &&
				optionalContentText(ownOptionalField(value, "handoff_text"))
			);
		default:
			return false;
	}
}

function validProductCommandRouteIdentity(
	value: unknown,
	kind: ProductCommandRequestInput["kind"],
): value is ProductCommandRouteIdentity {
	try {
		if (!isPlainRecord(value) || value.kind !== kind) return false;
		switch (kind) {
			case "session.create":
				return hasOnlyRequired(value, ["kind"], []);
			case "captain.prompt.submit":
			case "graph.preview.confirm":
			case "graph.preview.restore":
			case "graph.ai_node.update":
				return (
					hasOnlyRequired(value, ["kind", "session_id"], []) &&
					isProductCommandId(value.session_id)
				);
			case "graph.run.start":
				return (
					hasOnlyRequired(
						value,
						["kind", "session_id", "graph_version_id"],
						[],
					) &&
					isProductCommandId(value.session_id) &&
					isProductCommandId(value.graph_version_id)
				);
			case "flow.pause":
			case "flow.resume":
			case "flow.cancel":
				return (
					hasOnlyRequired(value, ["kind", "session_id", "flow_run_id"], []) &&
					isProductCommandId(value.session_id) &&
					isProductCommandId(value.flow_run_id)
				);
			case "input.answer":
				return (
					hasOnlyRequired(
						value,
						["kind", "session_id", "input_request_id"],
						[],
					) &&
					isProductCommandId(value.session_id) &&
					isProductCommandId(value.input_request_id)
				);
			case "conversation.message.submit":
			case "conversation.continue":
				return (
					hasOnlyRequired(value, ["kind", "session_id", "node_run_id"], []) &&
					isProductCommandId(value.session_id) &&
					isProductCommandId(value.node_run_id)
				);
		}
	} catch {
		return false;
	}
}

function productCommandPath(route: ProductCommandRouteIdentity): string {
	switch (route.kind) {
		case "session.create":
			return "/sessions";
		case "captain.prompt.submit":
			return `/sessions/${encodeURIComponent(route.session_id)}/captain-turns`;
		case "graph.preview.confirm":
			return `/sessions/${encodeURIComponent(route.session_id)}/graph-previews/confirm`;
		case "graph.preview.restore":
			return `/sessions/${encodeURIComponent(route.session_id)}/graph-previews/restore`;
		case "graph.ai_node.update":
			return `/sessions/${encodeURIComponent(route.session_id)}/graph-previews/ai-node`;
		case "graph.run.start":
			return `/sessions/${encodeURIComponent(route.session_id)}/graph-versions/${encodeURIComponent(
				route.graph_version_id,
			)}/runs`;
		case "flow.pause":
			return flowRunControlPath(route, "pause");
		case "flow.resume":
			return flowRunControlPath(route, "resume");
		case "flow.cancel":
			return flowRunControlPath(route, "cancel");
		case "input.answer":
			return `/sessions/${encodeURIComponent(route.session_id)}/input-requests/${encodeURIComponent(
				route.input_request_id,
			)}/answer`;
		case "conversation.message.submit":
			return `/sessions/${encodeURIComponent(route.session_id)}/ai-nodes/${encodeURIComponent(
				route.node_run_id,
			)}/messages`;
		case "conversation.continue":
			return `/sessions/${encodeURIComponent(route.session_id)}/ai-nodes/${encodeURIComponent(
				route.node_run_id,
			)}/continue`;
	}
}

function flowRunControlPath(
	route: Extract<ProductCommandRouteIdentity, { flow_run_id: string }>,
	action: "pause" | "resume" | "cancel",
): string {
	return `/sessions/${encodeURIComponent(route.session_id)}/flow-runs/${encodeURIComponent(
		route.flow_run_id,
	)}/${action}`;
}

function requestedByPayload(
	value: ProductCommandRequestedBy,
): ProductCommandRequestedBy {
	const conversationId = ownOptionalField(value, "conversation_id");
	const turnId = ownOptionalField(value, "turn_id");
	return {
		actor_id: value.actor_id,
		...(conversationId === undefined
			? {}
			: { conversation_id: conversationId }),
		...(turnId === undefined ? {} : { turn_id: turnId }),
	};
}

function validRequestedBy(value: unknown): value is ProductCommandRequestedBy {
	return (
		isPlainRecord(value) &&
		hasOnlyRequired(value, ["actor_id"], ["conversation_id", "turn_id"]) &&
		isProductCommandId(value.actor_id) &&
		optionalId(ownOptionalField(value, "conversation_id")) &&
		optionalId(ownOptionalField(value, "turn_id"))
	);
}

function snapshotInputAnswerRouteOwnData(
	value: unknown,
): ProductCommandRouteIdentity | undefined {
	try {
		const fields = exactOwnEnumerableDataFields(
			value,
			["kind", "session_id", "input_request_id"],
			[],
		);
		if (!fields) return undefined;
		if (
			fields.kind !== "input.answer" ||
			!isProductCommandId(fields.session_id) ||
			!isProductCommandId(fields.input_request_id) ||
			!passesStructuredCloneOracle(value)
		) {
			return undefined;
		}
		return freezeExactRecord({
			kind: fields.kind,
			session_id: fields.session_id,
			input_request_id: fields.input_request_id,
		}) as ProductCommandRouteIdentity;
	} catch {
		return undefined;
	}
}

function snapshotExactRequestedBy(
	value: unknown,
): ProductCommandRequestedBy | undefined {
	const fields = exactOwnEnumerableDataFields(
		value,
		["actor_id"],
		["conversation_id", "turn_id"],
	);
	if (
		!fields ||
		!isProductCommandId(fields.actor_id) ||
		(Object.hasOwn(fields, "conversation_id") &&
			fields.conversation_id !== undefined &&
			!isProductCommandId(fields.conversation_id)) ||
		(Object.hasOwn(fields, "turn_id") &&
			fields.turn_id !== undefined &&
			!isProductCommandId(fields.turn_id))
	) {
		return undefined;
	}
	return freezeExactRecord({
		actor_id: fields.actor_id,
		...(Object.hasOwn(fields, "conversation_id")
			? { conversation_id: fields.conversation_id }
			: {}),
		...(Object.hasOwn(fields, "turn_id")
			? { turn_id: fields.turn_id }
			: {}),
	}) as ProductCommandRequestedBy;
}

function snapshotInputAnswerCommandObservation(
	observation: OwnDataRecordObservation,
): ProductCommandRequestInput | undefined {
	const fields = exactOwnEnumerableDataFieldsFromObservation(
		observation,
		["kind", "answer", "requested_by"],
		[],
	);
	if (!fields) return undefined;
	const answerAdmission = admitInputRequestAnswer(fields.answer);
	const requestedBy = snapshotExactRequestedBy(fields.requested_by);
	if (
		!answerAdmission.ok ||
		!requestedBy ||
		fields.kind !== "input.answer" ||
		!passesStructuredCloneOracle(observation.source)
	) {
		return undefined;
	}
	return freezeExactRecord({
		kind: fields.kind,
		answer: answerAdmission.answer,
		requested_by: requestedBy,
	}) as ProductCommandRequestInput;
}

function captureOwnDataRecordObservation(
	value: unknown,
): OwnDataRecordObservation | undefined {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const prototype = Object.getPrototypeOf(value) as object | null;
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const keys = Reflect.ownKeys(value);
	if (keys.length > PRODUCT_COMMAND_RESOURCE_LIMITS.maxObjectKeys) {
		return undefined;
	}
	const fields: OwnDataFieldObservation[] = [];
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !Object.hasOwn(descriptor, "value")) return undefined;
		fields.push(
			Object.freeze({
				key,
				value: descriptor.value,
				enumerable: descriptor.enumerable === true,
			}),
		);
	}
	return Object.freeze({ source: value, fields: Object.freeze(fields) });
}

function exactOwnEnumerableDataFields(
	value: unknown,
	required: readonly string[],
	optional: readonly string[],
): Record<string, unknown> | undefined {
	const observation = captureOwnDataRecordObservation(value);
	return observation
		? exactOwnEnumerableDataFieldsFromObservation(
				observation,
				required,
				optional,
			)
		: undefined;
}

function exactOwnEnumerableDataFieldsFromObservation(
	observation: OwnDataRecordObservation,
	required: readonly string[],
	optional: readonly string[],
): Record<string, unknown> | undefined {
	const allowed = new Set([...required, ...optional]);
	if (
		observation.fields.length < required.length ||
		observation.fields.length > required.length + optional.length
	) {
		return undefined;
	}
	const fields = Object.create(null) as Record<string, unknown>;
	for (const field of observation.fields) {
		if (typeof field.key !== "string" || !allowed.has(field.key)) {
			return undefined;
		}
		if (!field.enumerable) return undefined;
		Object.defineProperty(fields, field.key, {
			value: field.value,
			enumerable: true,
			writable: false,
			configurable: false,
		});
	}
	if (!required.every((key) => Object.hasOwn(fields, key))) return undefined;
	return fields;
}

function freezeExactRecord(
	fields: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
	const clone = Object.create(null) as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		Object.defineProperty(clone, key, {
			value: fields[key],
			enumerable: true,
			writable: false,
			configurable: false,
		});
	}
	return Object.freeze(clone);
}

/**
 * JavaScript exposes no standard Proxy predicate. Native structured clone is
 * therefore used only as a fail-closed Proxy/cloneability oracle after the
 * descriptor-only admission above has rejected accessors and callable hooks.
 * The oracle's clone is discarded; only our immutable owned snapshot escapes.
 */
function passesStructuredCloneOracle(value: unknown): boolean {
	if (typeof publicStructuredClone !== "function") return false;
	try {
		publicStructuredClone(value);
		return true;
	} catch {
		return false;
	}
}

function optionalText(value: unknown): value is string | undefined {
	return value === undefined || boundedText(value);
}

function requiredContentText(value: unknown): value is string {
	return boundedContentText(value) && value.trim().length > 0;
}

function validAnswer(value: unknown): value is JsonValue {
	return admitInputRequestAnswer(value).ok;
}

function optionalContentText(value: unknown): value is string | undefined {
	return value === undefined || boundedContentText(value);
}

function optionalId(value: unknown): value is string | undefined {
	return value === undefined || isProductCommandId(value);
}

function ownOptionalField<T extends object, K extends keyof T>(
	value: T,
	key: K,
): T[K] | undefined {
	return Object.hasOwn(value, key) ? value[key] : undefined;
}

function boundedText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= PRODUCT_COMMAND_RESOURCE_LIMITS.maxTextLength &&
		!value.includes("\0")
	);
}

function boundedContentText(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length <= PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength &&
		new TextEncoder().encode(value).byteLength <=
			PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength &&
		!value.includes("\0")
	);
}

function hasOnlyRequired(
	value: Record<string, unknown>,
	required: readonly string[],
	optional: readonly string[],
): boolean {
	const allowed = new Set([...required, ...optional]);
	return (
		required.every((key) => Object.hasOwn(value, key)) &&
		Object.keys(value).every((key) => allowed.has(key))
	);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return false;
	const prototype = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

function snapshotObservedProductCommandRecord(
	observation: OwnDataRecordObservation,
): ProductCommandRequestInput | undefined {
	const state: ProductCommandSnapshotState = {
		states: new WeakMap(),
		clones: new WeakMap(),
		nodes: 1,
	};
	if (
		state.nodes > PRODUCT_COMMAND_RESOURCE_LIMITS.maxSnapshotNodes ||
		observation.fields.length > PRODUCT_COMMAND_RESOURCE_LIMITS.maxObjectKeys
	) {
		return undefined;
	}

	const clone = Object.create(null) as Record<string, unknown>;
	state.states.set(observation.source, "visiting");
	state.clones.set(observation.source, clone);
	for (const field of observation.fields) {
		if (
			typeof field.key !== "string" ||
			field.key.length > PRODUCT_COMMAND_RESOURCE_LIMITS.maxTextLength ||
			field.key.includes("\0")
		) {
			return undefined;
		}
		const child = snapshotProductCommandData(field.value, state, 1);
		if (!child.ok) return undefined;
		Object.defineProperty(clone, field.key, {
			value: child.value,
			writable: false,
			enumerable: field.enumerable,
			configurable: false,
		});
	}
	state.states.set(observation.source, "done");
	Object.freeze(clone);
	return clone as ProductCommandRequestInput;
}

function snapshotProductCommandData(
	value: unknown,
	state: ProductCommandSnapshotState,
	depth: number,
): SnapshotResult {
	state.nodes += 1;
	if (
		state.nodes > PRODUCT_COMMAND_RESOURCE_LIMITS.maxSnapshotNodes ||
		depth > PRODUCT_COMMAND_RESOURCE_LIMITS.maxSnapshotDepth
	) {
		return REJECTED_SNAPSHOT;
	}
	if (value === null || value === undefined || typeof value === "boolean") {
		return { ok: true, value };
	}
	if (typeof value === "string") {
		return value.length <=
			PRODUCT_COMMAND_RESOURCE_LIMITS.maxContentTextLength &&
			!value.includes("\0")
			? { ok: true, value }
			: REJECTED_SNAPSHOT;
	}
	if (typeof value === "number") {
		return Number.isFinite(value) ? { ok: true, value } : REJECTED_SNAPSHOT;
	}
	if (typeof value !== "object") {
		return REJECTED_SNAPSHOT;
	}
	if (Array.isArray(value)) {
		if (
			Object.keys(value).length !== value.length ||
			Object.keys(value).some((key, index) => key !== String(index))
		) {
			return REJECTED_SNAPSHOT;
		}
		const priorState = state.states.get(value);
		if (priorState === "visiting") return REJECTED_SNAPSHOT;
		if (priorState === "done") {
			const existing = state.clones.get(value);
			return existing ? { ok: true, value: existing } : REJECTED_SNAPSHOT;
		}
		const clone: unknown[] = [];
		state.states.set(value, "visiting");
		state.clones.set(value, clone);
		for (let index = 0; index < value.length; index += 1) {
			const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
			if (!descriptor || !Object.hasOwn(descriptor, "value")) {
				return REJECTED_SNAPSHOT;
			}
			const child = snapshotProductCommandData(
				descriptor.value,
				state,
				depth + 1,
			);
			if (!child.ok) return REJECTED_SNAPSHOT;
			clone.push(child.value);
		}
		state.states.set(value, "done");
		Object.freeze(clone);
		return { ok: true, value: clone };
	}

	const prototype = Object.getPrototypeOf(value) as object | null;
	if (prototype !== Object.prototype && prototype !== null) {
		return REJECTED_SNAPSHOT;
	}
	const priorState = state.states.get(value);
	if (priorState === "visiting") return REJECTED_SNAPSHOT;
	if (priorState === "done") {
		const existing = state.clones.get(value);
		return existing ? { ok: true, value: existing } : REJECTED_SNAPSHOT;
	}

	const keys = Reflect.ownKeys(value);
	if (keys.length > PRODUCT_COMMAND_RESOURCE_LIMITS.maxObjectKeys) {
		return REJECTED_SNAPSHOT;
	}
	const clone = Object.create(null) as Record<string, unknown>;
	state.states.set(value, "visiting");
	state.clones.set(value, clone);
	for (const key of keys) {
		if (
			typeof key !== "string" ||
			key.length > PRODUCT_COMMAND_RESOURCE_LIMITS.maxTextLength ||
			key.includes("\0")
		) {
			return REJECTED_SNAPSHOT;
		}
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		if (!descriptor || !Object.hasOwn(descriptor, "value")) {
			return REJECTED_SNAPSHOT;
		}
		const child = snapshotProductCommandData(
			descriptor.value,
			state,
			depth + 1,
		);
		if (!child.ok) return REJECTED_SNAPSHOT;
		Object.defineProperty(clone, key, {
			value: child.value,
			writable: false,
			enumerable: descriptor.enumerable,
			configurable: false,
		});
	}
	state.states.set(value, "done");
	Object.freeze(clone);
	return { ok: true, value: clone };
}
