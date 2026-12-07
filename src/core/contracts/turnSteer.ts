import {
	parseTransportConversationInput,
	type TransportConversationInput,
} from "./conversationInput";

export const TURN_STEER_COMMAND_TYPES = [
	"turn.steer",
	"steer.cancel",
	"steer.retarget_as_queue",
] as const;
export type TurnSteerCommandType = (typeof TURN_STEER_COMMAND_TYPES)[number];
export type TurnSteerRequest = {
	client_command_id: string;
	conversation_id: string;
	expected_turn_id: string;
	input_content: TransportConversationInput;
	now?: string;
};
/** Selects one already accepted input; Guide never accepts replacement content. */
export type QueueGuideRequest = {
	client_command_id: string;
	queue_scope: string;
	target_command_id: string;
	expected_input_item_id: string;
	expected_snapshot_event_seq: number;
	expected_turn_id: string;
	now?: string;
};
export type TurnSteerActionRequest = {
	command_type: "steer.cancel" | "steer.retarget_as_queue";
	client_command_id: string;
	steer_command_id: string;
	conversation_id: string;
	now?: string;
};
export type TurnSteerSelection = {
	turn_id: string;
	command_ids: readonly string[];
	/** Exact selected message refs, so an internal summary can omit their bodies. */
	input_item_ids?: readonly string[];
	retry_of_model_call_id?: string;
};

/** Transient dispatch metadata, deliberately absent from JSON/recording inputs. */
const selections = new WeakMap<object, TurnSteerSelection>();
export function setTurnSteerSelection(
	request: object,
	selection: TurnSteerSelection,
): void {
	identifier(selection.turn_id);
	if (
		!Array.isArray(selection.command_ids) ||
		new Set(selection.command_ids).size !== selection.command_ids.length
	)
		throw new Error("steer_selection_invalid");
	for (const id of selection.command_ids) identifier(id);
	if (selection.input_item_ids) {
		if (selection.input_item_ids.length !== selection.command_ids.length) throw new Error("steer_selection_invalid");
		for (const id of selection.input_item_ids) identifier(id);
	}
	if (selection.retry_of_model_call_id !== undefined)
		identifier(selection.retry_of_model_call_id);
	selections.set(
		request,
		Object.freeze({
			...selection,
			command_ids: Object.freeze([...selection.command_ids]),
			...(selection.input_item_ids ? { input_item_ids: Object.freeze([...selection.input_item_ids]) } : {}),
		}),
	);
}
export function getTurnSteerSelection(
	request: object,
): TurnSteerSelection | undefined {
	return selections.get(request);
}
export function copyTurnSteerSelection(from: object, to: object): void {
	const selection = selections.get(from);
	if (selection) selections.set(to, selection);
}
export class TurnSteerSelectionStaleError extends Error {
	readonly code = "steer_selection_stale";
	constructor(readonly turnId: string) {
		super("Steer selection changed; rebuild the same Turn request.");
		this.name = "TurnSteerSelectionStaleError";
	}
}
export class TurnSteerContinuationRequiredError extends Error {
	readonly code = "steer_continuation_required";
	constructor(readonly turnId: string) {
		super("Accepted Steer requires another ModelCall in the same Turn.");
		this.name = "TurnSteerContinuationRequiredError";
	}
}
export function parseTurnSteerRequest(value: unknown): TurnSteerRequest {
	const row = object(value, [
		"client_command_id",
		"conversation_id",
		"expected_turn_id",
		"input_content",
		"now",
	]);
	return {
		client_command_id: identifier(row.client_command_id),
		conversation_id: identifier(row.conversation_id),
		expected_turn_id: identifier(row.expected_turn_id),
		input_content: parseTransportConversationInput(row.input_content),
		...(row.now === undefined ? {} : { now: identifier(row.now) }),
	};
}
export function parseQueueGuideRequest(value: unknown): QueueGuideRequest {
	const row = object(value, [
		"client_command_id",
		"queue_scope",
		"target_command_id",
		"expected_input_item_id",
		"expected_snapshot_event_seq",
		"expected_turn_id",
		"now",
	]);
	const scope = identifier(row.queue_scope);
	if (
		!scope.startsWith("conversation:") ||
		!scope.slice("conversation:".length) ||
		!Number.isSafeInteger(row.expected_snapshot_event_seq) ||
		Number(row.expected_snapshot_event_seq) < 0
	)
		throw new Error("queue_guide_request_invalid");
	return {
		client_command_id: identifier(row.client_command_id),
		queue_scope: scope,
		target_command_id: identifier(row.target_command_id),
		expected_input_item_id: identifier(row.expected_input_item_id),
		expected_snapshot_event_seq: row.expected_snapshot_event_seq as number,
		expected_turn_id: identifier(row.expected_turn_id),
		...(row.now === undefined ? {} : { now: identifier(row.now) }),
	};
}
export function parseTurnSteerActionRequest(
	value: unknown,
): TurnSteerActionRequest {
	const row = object(value, [
		"command_type",
		"client_command_id",
		"conversation_id",
		"steer_command_id",
		"now",
	]);
	if (
		row.command_type !== "steer.cancel" &&
		row.command_type !== "steer.retarget_as_queue"
	)
		throw new Error("steer_request_invalid");
	return {
		command_type: row.command_type,
		client_command_id: identifier(row.client_command_id),
		conversation_id: identifier(row.conversation_id),
		steer_command_id: identifier(row.steer_command_id),
		...(row.now === undefined ? {} : { now: identifier(row.now) }),
	};
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).some((key) => !keys.includes(key))
	)
		throw new Error("steer_request_invalid");
	return value as Record<string, unknown>;
}
function identifier(value: unknown): string {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.length > 2048 ||
		[...value].some((character) => character.charCodeAt(0) < 32)
	)
		throw new Error("steer_request_invalid");
	return value;
}
