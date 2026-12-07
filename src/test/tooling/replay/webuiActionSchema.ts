import { EXTENDED_ACTION_KINDS, extendedActionPayloadSchemas, isExtendedActionKind } from "./engine/scenarioExtendedContracts";
import { isChannelConversationReference, isChannelTurnReference, isReplayAsyncWait, type ChannelConversationReference, type ChannelTurnReference, type ReplayAsyncWait } from "./engine/scenarioAsyncContracts";

export const WEBUI_ACTION_KINDS = [
	...EXTENDED_ACTION_KINDS,
	"session.create",
	"captain.prompt.submit",
	"graph.preview.wait",
	"graph.preview.confirm",
	"graph.run.start",
	"conversation.message.submit",
	"conversation.interrupt",
	"input.answer",
	"flow.pause",
	"flow.resume",
	"flow.cancel",
	"recovery.restart",
	"tab.open",
	"tab.focus",
	"tab.close",
	"graph.node.open",
	"guard.open",
	"operation.open",
	"file_change.open",
	"ui.wait_for",
	"ui.assert_visible",
	"ui.screenshot",
] as const;

export type WebUIActionKind = (typeof WEBUI_ACTION_KINDS)[number];

export type SessionReferenceHandle = Readonly<{
	type: "session";
	scope: "current";
}>;

export type PreviewReferenceHandle = Readonly<{
	type: "preview";
	scope: "latest";
	graph_binding_id: string;
}>;

export type GraphVersionReferenceHandle = Readonly<{
	type: "graph_version";
	scope: "current";
	graph_binding_id: string;
}>;

export type FlowRunReferenceHandle = Readonly<{
	type: "flow_run";
	scope: "last_started";
	graph_binding_id: string;
}>;

export type GraphNodeReferenceHandle = Readonly<{
	type: "graph_node";
	scope: "named";
	graph_binding_id: string;
	name: string;
}>;

export type PendingInputReferenceHandle = Readonly<{
	type: "pending_input";
	scope: "for_node";
	node: GraphNodeReferenceHandle;
}>;

export type OperationReferenceHandle = Readonly<{
	type: "operation";
	scope: "for_node";
	node: GraphNodeReferenceHandle;
	operation_kind: string;
}>;

export type ActorReferenceHandle = Readonly<{
	type: "actor";
	scope: "for_node";
	node: GraphNodeReferenceHandle;
}>;

export type ConversationReferenceHandle = Readonly<{
	type: "conversation";
	scope: "for_actor";
	actor: ActorReferenceHandle;
}>;

export type GuardReferenceHandle = Readonly<{
	type: "guard";
	scope: "for_node";
	node: GraphNodeReferenceHandle;
	port: "input" | "output" | "contract";
}>;

export type FileChangeReferenceHandle = Readonly<{
	type: "file_change";
	scope: "for_operation";
	operation: OperationReferenceHandle;
}>;

export type NonTabReferenceHandle =
	| ChannelConversationReference
	| ChannelTurnReference
	| SessionReferenceHandle
	| PreviewReferenceHandle
	| GraphVersionReferenceHandle
	| FlowRunReferenceHandle
	| GraphNodeReferenceHandle
	| PendingInputReferenceHandle
	| OperationReferenceHandle
	| ActorReferenceHandle
	| ConversationReferenceHandle
	| GuardReferenceHandle
	| FileChangeReferenceHandle;

export type TabReferenceHandle = Readonly<{
	type: "tab";
	scope: "for_target";
	target: NonTabReferenceHandle;
}>;

export type WebUIReferenceHandle = NonTabReferenceHandle | TabReferenceHandle;

export type WebUIActionTarget =
	| Readonly<{ control: "new_session" }>
	| Readonly<{ ref: WebUIReferenceHandle }>;

export type WebUIWaitFor =
	| ReplayAsyncWait
	| Readonly<{ kind: "none" }>
	| Readonly<{
			kind: "command.result";
			status:
				| "accepted"
				| "completed"
				| "failed"
				| "command_conflict"
				| "already_applied"
				| "rejected"
				| "applied";
			code?: string;
		  }>
	| Readonly<{
			kind: "read_model.changed";
			reference: WebUIReferenceHandle;
	  }>
	| Readonly<{
			kind: "event_seq.at_least";
			flow_run: FlowRunReferenceHandle;
			value: number;
	  }>
	| Readonly<{
			kind: "business_ref.available";
			reference: WebUIReferenceHandle;
	  }>
	| Readonly<{
			kind: "ui.visible" | "ui.hidden";
			reference: WebUIReferenceHandle;
	  }>
	| Readonly<{
			kind: "flow.status";
			flow_run: FlowRunReferenceHandle;
			status: WebUIFlowStatus;
	  }>;

export type WebUIFlowStatus =
	| "queued"
	| "running"
	| "paused"
	| "waiting_input"
	| "waiting_interaction"
	| "waiting_agent"
	| "succeeded"
	| "failed"
	| "cancelled"
	| "interrupted";

export type WebUIActionPayload = Readonly<Record<string, unknown>>;

export type WebUIAction = Readonly<{
	action_id: string;
	kind: WebUIActionKind;
	target: WebUIActionTarget;
	payload: WebUIActionPayload;
	wait_for: WebUIWaitFor;
	timeout_ms: number;
}>;

declare const WEBUI_ACTION_BATCH_BRAND: unique symbol;

export type WebUIActionBatch = readonly WebUIAction[] &
	Readonly<{ [WEBUI_ACTION_BATCH_BRAND]: "normalized-webui-action-batch" }>;

export type WebUIActionDiagnosticCode =
	| "INVALID_JSON"
	| "DUPLICATE_JSON_KEY"
	| "JSON_NESTING_LIMIT"
	| "ACTION_NOT_OBJECT"
	| "ACTION_SHAPE"
	| "FIELD_NOT_OBJECT"
	| "UNSAFE_ACTION_ID"
	| "DUPLICATE_ACTION_ID"
	| "UNKNOWN_ACTION_KIND"
	| "TIMEOUT_POLICY"
	| "UNSAFE_CAPABILITY"
	| "INVALID_REFERENCE"
	| "TARGET_KIND_MISMATCH"
	| "INVALID_PAYLOAD"
	| "UNSAFE_ARTIFACT_NAME"
	| "INVALID_WAIT"
	| "COMPOUND_SEQUENCE"
	| "LINE_TOO_LONG"
	| "ACTION_LIMIT"
	| "DIAGNOSTIC_LIMIT"
	| "INVALID_POLICY";

export type WebUIActionDiagnostic = Readonly<{
	line: number;
	code: WebUIActionDiagnosticCode;
	message: string;
}>;

export type WebUIActionSchemaPolicy = Readonly<{
	minTimeoutMs: number;
	maxTimeoutMs: number;
	maxDiagnostics: number;
	maxActions: number;
	maxLineBytes: number;
	maxTextBytes: number;
}>;

export const DEFAULT_WEBUI_ACTION_SCHEMA_POLICY: WebUIActionSchemaPolicy =
	Object.freeze({
		minTimeoutMs: 1,
		// A declared Run may include a full browser matrix. Each action still
		// keeps its own explicit hard deadline; shorter budgets are unchanged.
		maxTimeoutMs: 900_000,
		maxDiagnostics: 8,
		maxActions: 10_000,
		maxLineBytes: 64 * 1024,
		maxTextBytes: 64 * 1024,
	});

const REQUIRED_ACTION_KEYS = [
	"action_id",
	"kind",
	"payload",
	"target",
	"timeout_ms",
	"wait_for",
] as const;

const ACTION_KIND_SET = new Set<string>(WEBUI_ACTION_KINDS);

const UNSAFE_FIELD_NAMES = new Set([
	"command_client",
	"commandclient",
	"css",
	"database",
	"db",
	"direct_command",
	"expected_event",
	"expected_events",
	"expected_state",
	"first",
	"fixture",
	"fixture_id",
	"fixture_projection",
	"index",
	"last",
	"locator",
	"nth",
	"path",
	"projection",
	"reload",
	"restart",
	"restart_runner",
	"runner_restart",
	"scheduler",
	"selector",
	"sleep",
	"sleep_ms",
	"storage",
	"text_contains",
	"xpath",
]);

const UNSAFE_KIND_VALUES = new Set([
	"db.write",
	"event.append",
	"projection.seed",
	"scheduler.kick",
	"runtime.set_state",
	"fixture.load_success",
	"fixture_projection",
	"command_client.invoke",
	"ui.reload",
	"ui.sleep",
	"runner.restart",
	"expected_state",
]);

const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const FLOW_STATUSES = new Set<WebUIFlowStatus>([
	"queued",
	"running",
	"paused",
	"waiting_input",
	"waiting_interaction",
	"waiting_agent",
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);

const COMMAND_RESULT_STATUSES = new Set([
	"rejected",
	"accepted",
	"completed",
	"failed",
	"command_conflict",
	"already_applied",
	"applied",
]);

const MAX_JSON_NESTING_DEPTH = 64;

export class WebUIActionSchemaError extends Error {
	readonly diagnostics: readonly WebUIActionDiagnostic[];

	constructor(diagnostics: readonly WebUIActionDiagnostic[]) {
		super(
			`WebUI action JSONL rejected with ${diagnostics.length} bounded diagnostic${
				diagnostics.length === 1 ? "" : "s"
			}.`,
		);
		this.name = "WebUIActionSchemaError";
		this.diagnostics = deepFreeze(
			diagnostics.map((diagnostic) => ({ ...diagnostic })),
		);
	}
}

type MutableDiagnostic = {
	line: number;
	code: WebUIActionDiagnosticCode;
	message: string;
};

type ParsedAction = {
	line: number;
	action: WebUIAction;
};

type ValidationResult<T> =
	| { ok: true; value: T }
	| {
			ok: false;
			code: WebUIActionDiagnosticCode;
			message: string;
	  };

const ACTION_BATCHES = new WeakSet<readonly WebUIAction[]>();

export function parseWebUIActions(
	jsonl: string,
	policyOverride: Partial<WebUIActionSchemaPolicy> = {},
): WebUIActionBatch {
	const policy = resolvePolicy(policyOverride);
	const diagnostics: MutableDiagnostic[] = [];
	let diagnosticsTruncated = false;
	const addDiagnostic = (
		line: number,
		code: WebUIActionDiagnosticCode,
		message: string,
	): void => {
		if (diagnosticsTruncated) return;
		if (diagnostics.length < policy.maxDiagnostics - 1) {
			diagnostics.push({ line, code, message: boundedMessage(message) });
			return;
		}
		diagnostics.push({
			line,
			code: "DIAGNOSTIC_LIMIT",
			message: "Additional diagnostics were omitted by the bounded policy.",
		});
		diagnosticsTruncated = true;
	};

	const parsedActions: ParsedAction[] = [];
	const seenActionIds = new Set<string>();
	let nonblankRows = 0;
	for (const row of boundedJsonlRows(jsonl, policy.maxLineBytes)) {
		const { lineNumber, rawLine } = row;
		if (!row.nonblank) continue;
		nonblankRows += 1;
		if (nonblankRows > policy.maxActions) {
			addDiagnostic(
				lineNumber,
				"ACTION_LIMIT",
				"The nonblank action-row count exceeds the configured limit.",
			);
			break;
		}
		if (row.tooLong) {
			addDiagnostic(
				lineNumber,
				"LINE_TOO_LONG",
				"The JSONL line exceeds the configured byte limit.",
			);
			continue;
		}
		if (jsonNestingExceeds(rawLine, MAX_JSON_NESTING_DEPTH)) {
			addDiagnostic(
				lineNumber,
				"JSON_NESTING_LIMIT",
				"The JSON value exceeds the absolute nesting limit.",
			);
			continue;
		}
		if (hasDuplicateJsonMemberName(rawLine)) {
			addDiagnostic(
				lineNumber,
				"DUPLICATE_JSON_KEY",
				"The JSON object contains a duplicate decoded member name.",
			);
			continue;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawLine) as unknown;
		} catch {
			addDiagnostic(
				lineNumber,
				"INVALID_JSON",
				"The line is not valid JSON.",
			);
			continue;
		}
		if (!isPlainObject(parsed)) {
			addDiagnostic(
				lineNumber,
				"ACTION_NOT_OBJECT",
				"Each nonblank JSONL line must contain exactly one object.",
			);
			continue;
		}
		if (!hasExactKeys(parsed, REQUIRED_ACTION_KEYS)) {
			addDiagnostic(
				lineNumber,
				"ACTION_SHAPE",
				"The action object must contain exactly the six normalized fields.",
			);
			continue;
		}
		if (
			!isPlainObject(parsed.target) ||
			!isPlainObject(parsed.payload) ||
			!isPlainObject(parsed.wait_for)
		) {
			addDiagnostic(
				lineNumber,
				"FIELD_NOT_OBJECT",
				"Target, payload, and wait_for must each be plain objects.",
			);
			continue;
		}
		if (containsUnsafeCapability(parsed.target)) {
			addDiagnostic(
				lineNumber,
				"UNSAFE_CAPABILITY",
				"The target requests a forbidden selector, fixture, or mutation capability.",
			);
			continue;
		}
		if (containsUnsafeCapability(parsed.payload)) {
			addDiagnostic(
				lineNumber,
				"UNSAFE_CAPABILITY",
				"The payload requests a forbidden direct capability.",
			);
			continue;
		}
		if (containsUnsafeCapability(parsed.wait_for)) {
			addDiagnostic(
				lineNumber,
				"UNSAFE_CAPABILITY",
				"The wait requests a forbidden selector, expected state, or lifecycle capability.",
			);
			continue;
		}

		if (!isSafeActionId(parsed.action_id)) {
			addDiagnostic(
				lineNumber,
				"UNSAFE_ACTION_ID",
				"The action_id must be a bounded safe identifier.",
			);
			continue;
		}
		if (seenActionIds.has(parsed.action_id)) {
			addDiagnostic(
				lineNumber,
				"DUPLICATE_ACTION_ID",
				"Each action_id must be unique within the JSONL input.",
			);
			continue;
		}
		seenActionIds.add(parsed.action_id);
		if (typeof parsed.kind !== "string" || !ACTION_KIND_SET.has(parsed.kind)) {
			addDiagnostic(
				lineNumber,
				"UNKNOWN_ACTION_KIND",
				"The action kind is not in the closed allowlist.",
			);
			continue;
		}
		if (
			!Number.isInteger(parsed.timeout_ms) ||
			typeof parsed.timeout_ms !== "number" ||
			parsed.timeout_ms < policy.minTimeoutMs ||
			parsed.timeout_ms > policy.maxTimeoutMs
		) {
			addDiagnostic(
				lineNumber,
				"TIMEOUT_POLICY",
				"The timeout must be an integer within the configured policy.",
			);
			continue;
		}

		const kind = parsed.kind as WebUIActionKind;
		const targetResult = validateTarget(kind, parsed.target);
		if (!targetResult.ok) {
			addDiagnostic(
				lineNumber,
				targetResult.code,
				targetResult.message,
			);
			continue;
		}
		const payloadResult = validatePayload(kind, parsed.payload, policy);
		if (!payloadResult.ok) {
			addDiagnostic(
				lineNumber,
				payloadResult.code,
				payloadResult.message,
			);
			continue;
		}
		const waitResult = validateWait(parsed.wait_for);
		if (!waitResult.ok) {
			addDiagnostic(
				lineNumber,
				waitResult.code,
				waitResult.message,
			);
			continue;
		}

		const action: WebUIAction = deepFreeze({
			action_id: parsed.action_id,
			kind,
			target: targetResult.value,
			payload: payloadResult.value,
			wait_for: waitResult.value,
			timeout_ms: parsed.timeout_ms,
		});
		parsedActions.push({ line: lineNumber, action });
	}

	validateCompoundSequence(parsedActions, addDiagnostic);
	if (diagnostics.length > 0) {
		throw new WebUIActionSchemaError(diagnostics);
	}
	const batch = Object.freeze(
		parsedActions.map(({ action }) => action),
	) as WebUIActionBatch;
	ACTION_BATCHES.add(batch);
	return batch;
}

export function isWebUIActionBatch(value: unknown): value is WebUIActionBatch {
	return (
		Array.isArray(value) &&
		ACTION_BATCHES.has(value as readonly WebUIAction[])
	);
}

export function webUIReferenceKey(reference: WebUIReferenceHandle): string {
	switch (reference.type) {
		case "session":
			return "session.current";
		case "preview":
			return `preview.latest:${reference.graph_binding_id}`;
		case "graph_version":
			return `graph_version.current:${reference.graph_binding_id}`;
		case "flow_run":
			return `flow_run.last_started:${reference.graph_binding_id}`;
		case "graph_node":
			return `graph_node.named:${reference.graph_binding_id}:${reference.name}`;
		case "pending_input":
			return `pending_input.for_node:${webUIReferenceKey(reference.node)}`;
		case "operation":
			return `operation.for_node:${webUIReferenceKey(reference.node)}:${reference.operation_kind}`;
		case "actor":
			return `actor.for_node:${webUIReferenceKey(reference.node)}`;
		case "conversation":
			return reference.scope === "for_channel" ? `conversation.for_channel:${reference.channel_id}` : `conversation.for_actor:${webUIReferenceKey(reference.actor)}`;
		case "turn":
			return `turn.for_channel:${reference.channel_id}:${reference.turn_ordinal}`;
		case "guard":
			return `guard.for_node:${webUIReferenceKey(reference.node)}:${reference.port}`;
		case "file_change":
			return `file_change.for_operation:${webUIReferenceKey(reference.operation)}`;
		case "tab":
			return `tab.for_target:${webUIReferenceKey(reference.target)}`;
	}
}

function resolvePolicy(
	override: Partial<WebUIActionSchemaPolicy>,
): WebUIActionSchemaPolicy {
	let policy: WebUIActionSchemaPolicy;
	try {
		if (
			!isPlainObject(override) ||
			Object.keys(override).some(
				(key) => !(key in DEFAULT_WEBUI_ACTION_SCHEMA_POLICY),
			)
		) {
			throw new Error("invalid policy object");
		}
		policy = {
			...DEFAULT_WEBUI_ACTION_SCHEMA_POLICY,
			...override,
		};
	} catch {
		throw invalidPolicyError();
	}
	if (
		!Number.isInteger(policy.minTimeoutMs) ||
		!Number.isInteger(policy.maxTimeoutMs) ||
		policy.minTimeoutMs < 1 ||
		policy.maxTimeoutMs < policy.minTimeoutMs ||
		!Number.isInteger(policy.maxDiagnostics) ||
		policy.maxDiagnostics < 2 ||
		!Number.isInteger(policy.maxActions) ||
		policy.maxActions < 1 ||
		!Number.isInteger(policy.maxLineBytes) ||
		policy.maxLineBytes < 1 ||
		!Number.isInteger(policy.maxTextBytes) ||
		policy.maxTextBytes < 1 ||
		policy.maxTimeoutMs > DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxTimeoutMs ||
		policy.maxDiagnostics > DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxDiagnostics ||
		policy.maxActions > DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxActions ||
		policy.maxLineBytes > DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxLineBytes ||
		policy.maxTextBytes > DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxTextBytes
	) {
		throw invalidPolicyError();
	}
	return Object.freeze(policy);
}

function invalidPolicyError(): WebUIActionSchemaError {
	return new WebUIActionSchemaError([
		{
			line: 0,
			code: "INVALID_POLICY",
			message: "The action schema policy is invalid.",
		},
	]);
}

function validateTarget(
	kind: WebUIActionKind,
	target: Record<string, unknown>,
): ValidationResult<WebUIActionTarget> {
	if (kind === "session.create") {
		if (
			hasExactKeys(target, ["control"]) &&
			target.control === "new_session"
		) {
			return { ok: true, value: Object.freeze({ control: "new_session" }) };
		}
		return invalid(
			"TARGET_KIND_MISMATCH",
			"Session creation requires the closed new-session visible control target.",
		);
	}
	if (!hasExactKeys(target, ["ref"])) {
		return invalid(
			"INVALID_REFERENCE",
			"The target must contain exactly one structured reference.",
		);
	}
	const referenceResult = validateReference(target.ref, true);
	if (!referenceResult.ok) return referenceResult;
	const allowedTypes = targetTypesForKind(kind);
	if (!allowedTypes.has(referenceResult.value.type)) {
		return invalid(
			"TARGET_KIND_MISMATCH",
			"The structured target type is incompatible with the action kind.",
		);
	}
	return {
		ok: true,
		value: deepFreeze({ ref: referenceResult.value }),
	};
}

function targetTypesForKind(kind: WebUIActionKind): ReadonlySet<string> {
	switch (kind) {
		case "process.stop":
		case "process.signal":
		case "reopen_report.send_to_captain":
		case "reopen_report.hand_back":
			return new Set(["turn"]);
		case "flow.continue_from":
			return new Set(["graph_node"]);
		case "captain.prompt.submit":
			return new Set(["session", "conversation"]);
		case "graph.preview.wait":
		case "graph.preview.confirm":
			return new Set(["preview"]);
		case "graph.run.start":
			return new Set(["preview", "graph_version"]);
		case "conversation.message.submit":
			return new Set(["conversation", "actor", "turn"]);
		case "conversation.interrupt":
			return new Set(["turn"]);
		case "input.answer":
			return new Set(["pending_input"]);
		case "flow.pause":
		case "flow.resume":
		case "flow.cancel":
		case "recovery.restart":
			return new Set(["flow_run"]);
		case "tab.open":
			return new Set([
				"session",
				"preview",
				"graph_version",
				"flow_run",
				"graph_node",
				"operation",
				"actor",
				"conversation",
				"file_change",
			]);
		case "tab.focus":
		case "tab.close":
			return new Set(["tab"]);
		case "graph.node.open":
			return new Set(["graph_node"]);
		case "guard.open":
			return new Set(["guard"]);
		case "operation.open":
			return new Set(["operation"]);
		case "file_change.open":
			return new Set(["file_change"]);
		case "ui.wait_for":
		case "ui.assert_visible":
		case "ui.screenshot":
			return new Set([
				"session",
				"preview",
				"graph_version",
				"flow_run",
				"graph_node",
				"pending_input",
				"operation",
				"actor",
				"conversation",
				"guard",
				"file_change",
				"tab",
			]);
		case "session.create":
			return new Set();
	}
}

function validateReference(
	value: unknown,
	allowTab: boolean,
): ValidationResult<WebUIReferenceHandle> {
	if (isChannelConversationReference(value) || isChannelTurnReference(value)) return { ok: true, value: deepFreeze({ ...value }) };
	if (!isPlainObject(value) || typeof value.type !== "string") {
		return invalid(
			"INVALID_REFERENCE",
			"A reference must be a closed typed object.",
		);
	}
	switch (value.type) {
		case "session":
			if (hasExactKeys(value, ["type", "scope"]) && value.scope === "current") {
				return {
					ok: true,
					value: Object.freeze({ type: "session", scope: "current" }),
				};
			}
			break;
		case "preview":
			if (
				hasExactKeys(value, ["type", "scope", "graph_binding_id"]) &&
				value.scope === "latest" &&
				isSafeComponent(value.graph_binding_id)
			) {
				return {
					ok: true,
					value: Object.freeze({
						type: "preview",
						scope: "latest",
						graph_binding_id: value.graph_binding_id,
					}),
				};
			}
			break;
		case "graph_version":
			if (
				hasExactKeys(value, ["type", "scope", "graph_binding_id"]) &&
				value.scope === "current" &&
				isSafeComponent(value.graph_binding_id)
			) {
				return {
					ok: true,
					value: Object.freeze({
						type: "graph_version",
						scope: "current",
						graph_binding_id: value.graph_binding_id,
					}),
				};
			}
			break;
		case "flow_run":
			if (
				hasExactKeys(value, ["type", "scope", "graph_binding_id"]) &&
				value.scope === "last_started" &&
				isSafeComponent(value.graph_binding_id)
			) {
				return {
					ok: true,
					value: Object.freeze({
						type: "flow_run",
						scope: "last_started",
						graph_binding_id: value.graph_binding_id,
					}),
				};
			}
			break;
		case "graph_node":
			if (
				hasExactKeys(value, ["type", "scope", "graph_binding_id", "name"]) &&
				value.scope === "named" &&
				isSafeComponent(value.graph_binding_id) &&
				isSafeComponent(value.name)
			) {
				return {
					ok: true,
					value: Object.freeze({
						type: "graph_node",
						scope: "named",
						graph_binding_id: value.graph_binding_id,
						name: value.name,
					}),
				};
			}
			break;
		case "pending_input": {
			if (
				!hasExactKeys(value, ["type", "scope", "node"]) ||
				value.scope !== "for_node"
			) {
				break;
			}
			const node = validateGraphNodeReference(value.node);
			if (!node.ok) return node;
			return {
				ok: true,
				value: deepFreeze({
					type: "pending_input",
					scope: "for_node",
					node: node.value,
				}),
			};
		}
		case "operation": {
			if (
				!hasExactKeys(value, [
					"type",
					"scope",
					"node",
					"operation_kind",
				]) ||
				value.scope !== "for_node" ||
				!isSafeComponent(value.operation_kind)
			) {
				break;
			}
			const node = validateGraphNodeReference(value.node);
			if (!node.ok) return node;
			return {
				ok: true,
				value: deepFreeze({
					type: "operation",
					scope: "for_node",
					node: node.value,
					operation_kind: value.operation_kind,
				}),
			};
		}
		case "actor": {
			if (
				!hasExactKeys(value, ["type", "scope", "node"]) ||
				value.scope !== "for_node"
			) {
				break;
			}
			const node = validateGraphNodeReference(value.node);
			if (!node.ok) return node;
			return {
				ok: true,
				value: deepFreeze({
					type: "actor",
					scope: "for_node",
					node: node.value,
				}),
			};
		}
		case "conversation": {
			if (
				!hasExactKeys(value, ["type", "scope", "actor"]) ||
				value.scope !== "for_actor"
			) {
				break;
			}
			const actor = validateReference(value.actor, false);
			if (!actor.ok || actor.value.type !== "actor") break;
			return {
				ok: true,
				value: deepFreeze({
					type: "conversation",
					scope: "for_actor",
					actor: actor.value,
				}),
			};
		}
		case "guard": {
			if (
				!hasExactKeys(value, ["type", "scope", "node", "port"]) ||
				value.scope !== "for_node" ||
				!isOneOf(value.port, ["input", "output", "contract"])
			) {
				break;
			}
			const node = validateGraphNodeReference(value.node);
			if (!node.ok) return node;
			return {
				ok: true,
				value: deepFreeze({
					type: "guard",
					scope: "for_node",
					node: node.value,
					port: value.port,
				}),
			};
		}
		case "file_change": {
			if (
				!hasExactKeys(value, ["type", "scope", "operation"]) ||
				value.scope !== "for_operation"
			) {
				break;
			}
			const operation = validateReference(value.operation, false);
			if (!operation.ok || operation.value.type !== "operation") break;
			return {
				ok: true,
				value: deepFreeze({
					type: "file_change",
					scope: "for_operation",
					operation: operation.value,
				}),
			};
		}
		case "tab": {
			if (
				!allowTab ||
				!hasExactKeys(value, ["type", "scope", "target"]) ||
				value.scope !== "for_target"
			) {
				break;
			}
			const target = validateReference(value.target, false);
			if (!target.ok || target.value.type === "tab") break;
			return {
				ok: true,
				value: deepFreeze({
					type: "tab",
					scope: "for_target",
					target: target.value,
				}),
			};
		}
	}
	return invalid(
		"INVALID_REFERENCE",
		"The structured reference has an unknown type, scope, key, or relation.",
	);
}

function validateGraphNodeReference(
	value: unknown,
): ValidationResult<GraphNodeReferenceHandle> {
	const result = validateReference(value, false);
	if (!result.ok) return result;
	if (result.value.type !== "graph_node") {
		return invalid(
			"INVALID_REFERENCE",
			"The relation requires a named graph-node handle.",
		);
	}
	return { ok: true, value: result.value };
}

function validatePayload(
	kind: WebUIActionKind,
	payload: Record<string, unknown>,
	policy: WebUIActionSchemaPolicy,
): ValidationResult<WebUIActionPayload> {
	if (isExtendedActionKind(kind)) {
		const parsed = extendedActionPayloadSchemas[kind].safeParse(payload);
		return parsed.success ? { ok: true, value: deepFreeze(parsed.data) } : invalid("INVALID_PAYLOAD", "Extended action needs exact authored source coordinates and a closed payload.");
	}
	switch (kind) {
		case "session.create": {
			if (hasExactKeys(payload, [])) return { ok: true, value: Object.freeze({}) };
			if (
				hasExactKeys(payload, ["title"]) &&
				isBoundedString(payload.title, policy.maxTextBytes, true)
			) {
				return { ok: true, value: Object.freeze({ title: payload.title }) };
			}
			break;
		}
		case "captain.prompt.submit":
		case "input.answer":
			if (
				hasExactKeys(payload, ["text"]) &&
				isBoundedString(payload.text, policy.maxTextBytes, true)
			) {
				return { ok: true, value: Object.freeze({ text: payload.text }) };
			}
			break;
		case "conversation.message.submit":
			if (
				hasExactKeys(payload, ["text", "mode"]) &&
				isBoundedString(payload.text, policy.maxTextBytes, true) &&
				isOneOf(payload.mode, ["queue", "interrupt", "continue", "guide"])
			) {
				return {
					ok: true,
					value: Object.freeze({ text: payload.text, mode: payload.mode }),
				};
			}
			break;
		case "ui.screenshot": {
			const keysValid =
				hasExactKeys(payload, ["name"]) ||
				hasExactKeys(payload, ["name", "full_page"]);
			if (!keysValid || !isSafeArtifactName(payload.name)) {
				return invalid(
					"UNSAFE_ARTIFACT_NAME",
					"Screenshot payloads require one bounded logical artifact name.",
				);
			}
			if (
				"full_page" in payload &&
				typeof payload.full_page !== "boolean"
			) {
				break;
			}
			return {
				ok: true,
				value: Object.freeze({
					name: payload.name,
					...(typeof payload.full_page === "boolean"
						? { full_page: payload.full_page }
						: {}),
				}),
			};
		}
		default:
			if (hasExactKeys(payload, [])) {
				return { ok: true, value: Object.freeze({}) };
			}
	}
	return invalid(
		"INVALID_PAYLOAD",
		"The payload does not match the closed shape for its action kind.",
	);
}

function validateWait(
	wait: Record<string, unknown>,
): ValidationResult<WebUIWaitFor> {
	if (isReplayAsyncWait(wait)) return { ok: true, value: deepFreeze(wait) };
	if (typeof wait.kind !== "string") {
		return invalid("INVALID_WAIT", "The wait kind must be a closed string value.");
	}
	switch (wait.kind) {
		case "none":
			if (hasExactKeys(wait, ["kind"])) {
				return { ok: true, value: Object.freeze({ kind: "none" }) };
			}
			break;
		case "command.result":
			if (
				(hasExactKeys(wait, ["kind", "status"]) || hasExactKeys(wait, ["kind", "status", "code"])) &&
				(wait.status !== "rejected" || isSafeComponent(wait.code)) &&
				(wait.code === undefined || isSafeComponent(wait.code)) &&
				typeof wait.status === "string" &&
				COMMAND_RESULT_STATUSES.has(wait.status)
			) {
				return {
					ok: true,
					value: Object.freeze({
						kind: "command.result",
						...(typeof wait.code === "string" ? { code: wait.code } : {}),
						status: wait.status as
							| "accepted"
							| "completed"
							| "failed"
							| "command_conflict"
							| "already_applied"
							| "rejected"
							| "applied",
					}),
				};
			}
			break;
		case "read_model.changed":
		case "business_ref.available":
		case "ui.visible":
		case "ui.hidden": {
			if (!hasExactKeys(wait, ["kind", "reference"])) break;
			const reference = validateReference(wait.reference, true);
			if (!reference.ok) break;
			return {
				ok: true,
				value: deepFreeze({ kind: wait.kind, reference: reference.value }),
			};
		}
		case "event_seq.at_least": {
			if (
				!hasExactKeys(wait, ["kind", "flow_run", "value"]) ||
				!Number.isSafeInteger(wait.value) ||
				typeof wait.value !== "number" ||
				wait.value < 0
			) {
				break;
			}
			const flowRun = validateReference(wait.flow_run, false);
			if (!flowRun.ok || flowRun.value.type !== "flow_run") break;
			return {
				ok: true,
				value: deepFreeze({
					kind: "event_seq.at_least",
					flow_run: flowRun.value,
					value: wait.value,
				}),
			};
		}
		case "flow.status": {
			if (
				!hasExactKeys(wait, ["kind", "flow_run", "status"]) ||
				typeof wait.status !== "string" ||
				!FLOW_STATUSES.has(wait.status as WebUIFlowStatus)
			) {
				break;
			}
			const flowRun = validateReference(wait.flow_run, false);
			if (!flowRun.ok || flowRun.value.type !== "flow_run") break;
			return {
				ok: true,
				value: deepFreeze({
					kind: "flow.status",
					flow_run: flowRun.value,
					status: wait.status as WebUIFlowStatus,
				}),
			};
		}
	}
	return invalid(
		"INVALID_WAIT",
		"The wait predicate is not one of the closed typed shapes.",
	);
}

function validateCompoundSequence(
	parsed: readonly ParsedAction[],
	addDiagnostic: (
		line: number,
		code: WebUIActionDiagnosticCode,
		message: string,
	) => void,
): void {
	for (let index = 0; index < parsed.length; index += 1) {
		const current = parsed[index];
		if (!current) continue;
		if (current.action.kind === "graph.preview.confirm") {
			const next = parsed[index + 1];
			const currentReference = referenceFromTarget(current.action.target);
			const nextReference = next
				? referenceFromTarget(next.action.target)
				: undefined;
			if (
				!next ||
				next.action.kind !== "graph.run.start" ||
				!currentReference ||
				!nextReference ||
				webUIReferenceKey(currentReference) !== webUIReferenceKey(nextReference)
			) {
				addDiagnostic(
					next?.line ?? current.line,
					"COMPOUND_SEQUENCE",
					"Preview confirmation must be followed by one matching preview Run action.",
				);
			}
		}
		if (current.action.kind === "graph.run.start") {
			const reference = referenceFromTarget(current.action.target);
			if (reference?.type !== "preview") continue;
			const previous = parsed[index - 1];
			const previousReference = previous
				? referenceFromTarget(previous.action.target)
				: undefined;
			if (
				!previous ||
				previous.action.kind !== "graph.preview.confirm" ||
				!previousReference ||
				webUIReferenceKey(previousReference) !== webUIReferenceKey(reference)
			) {
				addDiagnostic(
					current.line,
					"COMPOUND_SEQUENCE",
					"A preview-targeted Run must be paired with the preceding confirmation.",
				);
			}
		}
	}
}

function referenceFromTarget(
	target: WebUIActionTarget,
): WebUIReferenceHandle | undefined {
	return "ref" in target ? target.ref : undefined;
}

function containsUnsafeCapability(value: unknown): boolean {
	if (Array.isArray(value)) {
		return value.some((entry) => containsUnsafeCapability(entry));
	}
	if (!isPlainObject(value)) return false;
	for (const key of Object.keys(value)) {
		const normalizedKey = normalizeCapabilityName(key);
		if (UNSAFE_FIELD_NAMES.has(normalizedKey)) return true;
		const child = value[key];
		if (
			key === "kind" &&
			typeof child === "string" &&
			UNSAFE_KIND_VALUES.has(normalizeCapabilityValue(child))
		) {
			return true;
		}
		if (containsUnsafeCapability(child)) return true;
	}
	return false;
}

function normalizeCapabilityName(value: string): string {
	return value.trim().toLowerCase().replaceAll("-", "_");
}

function normalizeCapabilityValue(value: string): string {
	return value.trim().toLowerCase().replaceAll("-", "_");
}

function isSafeActionId(value: unknown): value is string {
	return isSafeComponent(value);
}

function isSafeComponent(value: unknown): value is string {
	return (
		typeof value === "string" &&
		SAFE_COMPONENT.test(value) &&
		value !== "." &&
		value !== ".." &&
		!value.includes("..") &&
		!value.includes("\0")
	);
}

function isSafeArtifactName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		SAFE_ARTIFACT_NAME.test(value) &&
		value !== "." &&
		value !== ".." &&
		!value.includes("..") &&
		!value.includes("/") &&
		!value.includes("\\") &&
		!value.includes("\0")
	);
}

function isBoundedString(
	value: unknown,
	maxBytes: number,
	requireNonblank: boolean,
): value is string {
	return (
		typeof value === "string" &&
		(!requireNonblank || value.trim().length > 0) &&
		Buffer.byteLength(value, "utf8") <= maxBytes
	);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const prototype = Object.getPrototypeOf(value) as object | null;
	return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(
	object: Record<string, unknown>,
	expected: readonly string[],
): boolean {
	const actual = Object.keys(object).sort();
	const normalizedExpected = [...expected].sort();
	return (
		actual.length === normalizedExpected.length &&
		actual.every((key, index) => key === normalizedExpected[index])
	);
}

type BoundedJsonlRow = Readonly<{
	lineNumber: number;
	rawLine: string;
	nonblank: boolean;
	tooLong: boolean;
}>;

function* boundedJsonlRows(
	input: string,
	maxLineBytes: number,
): Generator<BoundedJsonlRow> {
	let lineNumber = 1;
	let characters: string[] = [];
	let byteCount = 0;
	let nonblank = false;
	let tooLong = false;
	const finish = (): BoundedJsonlRow => {
		if (characters.at(-1) === "\r") characters.pop();
		const rawLine = tooLong ? "" : characters.join("");
		const row = Object.freeze({
			lineNumber,
			rawLine,
			nonblank,
			tooLong,
		});
		lineNumber += 1;
		characters = [];
		byteCount = 0;
		nonblank = false;
		tooLong = false;
		return row;
	};

	for (const character of input) {
		if (character === "\n") {
			yield finish();
			continue;
		}
		if (!/\s/u.test(character)) nonblank = true;
		byteCount += Buffer.byteLength(character, "utf8");
		if (byteCount <= maxLineBytes) {
			characters.push(character);
		} else {
			tooLong = true;
			characters = [];
		}
	}
	yield finish();
}

function jsonNestingExceeds(input: string, maximum: number): boolean {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (const character of input) {
		if (inString) {
			if (escaped) {
				escaped = false;
			} else if (character === "\\") {
				escaped = true;
			} else if (character === '"') {
				inString = false;
			}
			continue;
		}
		if (character === '"') {
			inString = true;
			continue;
		}
		if (character === "{" || character === "[") {
			depth += 1;
			if (depth > maximum) return true;
		} else if (character === "}" || character === "]") {
			depth = Math.max(0, depth - 1);
		}
	}
	return false;
}

function hasDuplicateJsonMemberName(input: string): boolean {
	let cursor = 0;
	let duplicate = false;
	const skipWhitespace = (): void => {
		while (cursor < input.length && /\s/u.test(input[cursor] ?? "")) cursor += 1;
	};
	const parseString = (): string => {
		const start = cursor;
		if (input[cursor] !== '"') throw new Error("invalid JSON string");
		cursor += 1;
		let escaped = false;
		while (cursor < input.length) {
			const character = input[cursor] ?? "";
			cursor += 1;
			if (escaped) {
				escaped = false;
				continue;
			}
			if (character === "\\") {
				escaped = true;
				continue;
			}
			if (character === '"') {
				return JSON.parse(input.slice(start, cursor)) as string;
			}
		}
		throw new Error("unterminated JSON string");
	};
	const parsePrimitive = (): void => {
		const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/u.exec(
			input.slice(cursor),
		);
		if (!match) throw new Error("invalid JSON primitive");
		cursor += match[0].length;
	};
	const parseValue = (): void => {
		skipWhitespace();
		const token = input[cursor];
		if (token === '"') {
			parseString();
			return;
		}
		if (token === "{") {
			cursor += 1;
			skipWhitespace();
			const keys = new Set<string>();
			if (input[cursor] === "}") {
				cursor += 1;
				return;
			}
			while (cursor < input.length) {
				skipWhitespace();
				const key = parseString();
				if (keys.has(key)) duplicate = true;
				keys.add(key);
				skipWhitespace();
				if (input[cursor] !== ":") throw new Error("missing JSON colon");
				cursor += 1;
				parseValue();
				skipWhitespace();
				if (input[cursor] === "}") {
					cursor += 1;
					return;
				}
				if (input[cursor] !== ",") throw new Error("missing JSON comma");
				cursor += 1;
			}
			throw new Error("unterminated JSON object");
		}
		if (token === "[") {
			cursor += 1;
			skipWhitespace();
			if (input[cursor] === "]") {
				cursor += 1;
				return;
			}
			while (cursor < input.length) {
				parseValue();
				skipWhitespace();
				if (input[cursor] === "]") {
					cursor += 1;
					return;
				}
				if (input[cursor] !== ",") throw new Error("missing JSON comma");
				cursor += 1;
			}
			throw new Error("unterminated JSON array");
		}
		parsePrimitive();
	};

	try {
		parseValue();
		skipWhitespace();
		return cursor === input.length && duplicate;
	} catch {
		return false;
	}
}

function isOneOf<const T extends readonly string[]>(
	value: unknown,
	allowed: T,
): value is T[number] {
	return typeof value === "string" && allowed.includes(value);
}

function invalid<T = never>(
	code: WebUIActionDiagnosticCode,
	message: string,
): ValidationResult<T> {
	return { ok: false, code, message };
}

function boundedMessage(message: string): string {
	return message.length <= 180 ? message : `${message.slice(0, 177)}...`;
}

function deepFreeze<T>(value: T): T {
	if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
		return value;
	}
	for (const key of Reflect.ownKeys(value as object)) {
		deepFreeze((value as Record<PropertyKey, unknown>)[key]);
	}
	return Object.freeze(value);
}
