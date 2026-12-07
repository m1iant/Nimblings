import type {
	ConversationActorKind,
	ConversationItemArtifactRefRow,
	ConversationOwnerRow,
	ConversationRow,
	ConversationTurnRow,
	ConversationTurnStatus,
} from "./conversations";
import { isRegisteredEventForSubject, isRegisteredEventPayload } from "../eventWriter";
import {
	foldActorLifecycle,
	foldCommandLifecycle,
	foldInputRequestLifecycle,
	foldOperationLifecycle,
} from "./lifecycleAtEvent";
import type { JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";

type SubjectEventRow = {
	event_seq: number;
	event_type: string;
	occurred_at: string;
	payload_json: string;
};

type ImmutableConversationRow = {
	conversation_id: string;
	owner_actor_id: string | null;
	owner_discriminator: "actor_default_ai_node" | null;
};

type ImmutableActorRow = {
	actor_id: string;
	actor_kind: ConversationActorKind;
	parent_actor_id: string | null;
	teammate_id: string | null;
};

type ImmutableTurnRow = {
	turn_id: string;
	conversation_id: string;
	input_item_id: string;
	actor_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	node_run_id: string | null;
	parent_turn_id: string | null;
	retry_of_turn_id: string | null;
	execution_teammate_id: string | null;
	turn_ordinal: number;
};

export type HistoricalOperationState = {
	operation_status: "starting" | "running" | "finished" | "crashed";
	outcome?:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
	created_at: string;
	started_at?: string;
	terminal_at?: string;
};

export type HistoricalInputRequestState = {
	status: "pending" | "answered" | "cancelled";
	created_at: string;
};

export type HistoricalCommandState = {
	status: "queued" | "applied" | "cancelled" | "failed";
	created_at: string;
	updated_at: string;
};

export function readConversationAtEventSync(
	tx: StorageReader,
	conversationId: string,
	throughEventSeq: number,
): ConversationRow | null {
	assertBoundary(throughEventSeq);
	const row = tx.sqlite
		.prepare(`
			SELECT conversation_id, owner_actor_id, owner_discriminator
			FROM conversations WHERE conversation_id=?
		`)
		.get(conversationId) as ImmutableConversationRow | undefined;
	const events = readSubjectEvents(
		tx,
		"conversation",
		conversationId,
		throughEventSeq,
	);
	const created = exactlyOneOrNone(
		events.filter((event) => event.event_type === "conversation.created"),
		`conversation_history_created_cardinality: ${conversationId}`,
	);
	for (const event of events) {
		if (
			event.event_type !== "conversation.created" &&
			event.event_type !== "conversation.title_updated" &&
			event.event_type !== "conversation.closed" &&
			!isRegisteredEventForSubject(event.event_type, "conversation")
		) {
			throw new Error(
				`conversation_history_event_kind_invalid: ${conversationId}/${event.event_type}`,
			);
		}
	}
	if (!created) return null;
	if (!row) throw new Error(`conversation_history_fact_missing: ${conversationId}`);
	const createdPayload = exactStringPayload(created, "title");
	let title = createdPayload;
	let closedAt: string | undefined;
	for (const event of events) {
		if (event.event_seq < created.event_seq) {
			throw new Error(
				`conversation_history_event_before_creation: ${conversationId}`,
			);
		}
		if (event.event_type === "conversation.title_updated") {
			title = exactStringPayload(event, "title");
		}
		if (event.event_type === "conversation.closed") {
			registeredPayload(event);
			if (closedAt !== undefined) {
				throw new Error(
					`conversation_history_closed_cardinality: ${conversationId}`,
				);
			}
			closedAt = event.occurred_at;
		}
	}
	const owner = conversationOwnerAtEventSync(
		tx,
		row,
		throughEventSeq,
	);
	return {
		conversation_id: row.conversation_id,
		...(row.owner_actor_id ? { owner_actor_id: row.owner_actor_id } : {}),
		...(row.owner_discriminator
			? { owner_discriminator: row.owner_discriminator }
			: {}),
		title,
		created_at: created.occurred_at,
		...(closedAt ? { closed_at: closedAt } : {}),
		owner,
	};
}

export function listConversationsAtEventSync(
	tx: StorageReader,
	input: {
		owner_actor_id?: string;
		owner_discriminator?: "actor_default_ai_node";
		closed?: boolean;
	},
	throughEventSeq: number,
): ConversationRow[] {
	assertBoundary(throughEventSeq);
	const ids = tx.sqlite
		.prepare("SELECT conversation_id FROM conversations ORDER BY conversation_id")
		.all() as Array<{ conversation_id: string }>;
	return ids
		.map((row) =>
			readConversationAtEventSync(tx, row.conversation_id, throughEventSeq),
		)
		.filter((row): row is ConversationRow => row !== null)
		.filter((row) =>
			input.owner_actor_id === undefined
				? true
				: row.owner_actor_id === input.owner_actor_id,
		)
		.filter((row) =>
			input.owner_discriminator === undefined
				? true
				: row.owner_discriminator === input.owner_discriminator,
		)
		.filter((row) =>
			input.closed === undefined
				? true
				: input.closed === (row.closed_at !== undefined),
		)
		.sort(
			(left, right) =>
				left.created_at.localeCompare(right.created_at) ||
				left.conversation_id.localeCompare(right.conversation_id),
		);
}

export function readConversationTurnAtEventSync(
	tx: StorageReader,
	turnId: string,
	throughEventSeq: number,
): ConversationTurnRow | null {
	assertBoundary(throughEventSeq);
	const row = tx.sqlite
		.prepare(`
			SELECT turn_id, conversation_id, input_item_id, actor_id,
			       actor_discriminator, node_run_id, parent_turn_id,
			       retry_of_turn_id, execution_teammate_id, turn_ordinal
			FROM turns WHERE turn_id=?
		`)
		.get(turnId) as ImmutableTurnRow | undefined;
	const events = readSubjectEvents(tx, "turn", turnId, throughEventSeq);
	const readyEvents = events.filter((event) => event.event_type === "turn.ready");
	if (readyEvents.length === 0) return null;
	if (!row) throw new Error(`conversation_turn_history_fact_missing: ${turnId}`);
	for (const event of events) validateTurnEvent(event, turnId);
	const firstReady = readyEvents[0];
	const latestReady = readyEvents.at(-1);
	if (!firstReady || !latestReady) return null;
	let status: ConversationTurnStatus = "queued";
	let startedAt: string | undefined;
	let terminalAt: string | undefined;
	for (const event of events) {
		if (event.event_seq < firstReady.event_seq) {
			throw new Error(`conversation_turn_event_before_ready: ${turnId}`);
		}
		switch (event.event_type) {
			case "turn.ready":
				registeredPayload(event);
				status = "queued";
				break;
			case "turn.running":
				registeredPayload(event);
				status = "running";
				startedAt ??= event.occurred_at;
				break;
			case "turn.waiting":
				status = exactEnumPayload(event, "status", [
					"waiting_input",
					"waiting_agent",
					"waiting_tool",
				]);
				break;
			case "turn.pausing":
				registeredPayload(event);
				status = "pausing";
				break;
			case "turn.paused":
				registeredPayload(event);
				status = "paused";
				break;
			case "turn.continued":
				status = exactEnumPayload(event, "status", [
					"queued",
					"waiting_input",
					"waiting_agent",
					"waiting_tool",
				]);
				break;
			case "turn.terminal":
				// Checked against the writer's own payload type: an interruption also records stopped_by.
				status = exactEnumValue(registeredPayloadObject(event).status, [
					"completed",
					"failed",
					"cancelled",
					"interrupted",
				], event, "status");
				terminalAt = event.occurred_at;
				break;
			case "turn.interrupted_retryable":
				registeredPayload(event);
				break;
			case "turn.interrupted_retried":
				exactStringPayload(event, "retry_turn_id");
				break;
		}
	}
	const actor = turnOwnerAtEventSync(tx, row, throughEventSeq);
	return {
		turn_id: row.turn_id,
		conversation_id: row.conversation_id,
		input_item_id: row.input_item_id,
		...(row.actor_id ? { actor_id: row.actor_id } : {}),
		...(row.actor_discriminator
			? { actor_discriminator: row.actor_discriminator }
			: {}),
		...(row.node_run_id ? { node_run_id: row.node_run_id } : {}),
		...(row.parent_turn_id ? { parent_turn_id: row.parent_turn_id } : {}),
		...(row.retry_of_turn_id
			? { retry_of_turn_id: row.retry_of_turn_id }
			: {}),
		...(row.execution_teammate_id
			? { execution_teammate_id: row.execution_teammate_id }
			: {}),
		ready_event_seq: latestReady.event_seq,
		status,
		turn_ordinal: row.turn_ordinal,
		created_at: firstReady.occurred_at,
		...(startedAt ? { started_at: startedAt } : {}),
		...(terminalAt ? { terminal_at: terminalAt } : {}),
		actor,
	};
}

export function listConversationTurnsAtEventSync(
	tx: StorageReader,
	input: {
		conversation_id?: string;
		actor_id?: string;
		flow_run_id?: string;
		node_run_id?: string;
		statuses?: ConversationTurnStatus[];
	},
	throughEventSeq: number,
): ConversationTurnRow[] {
	assertBoundary(throughEventSeq);
	const ids = tx.sqlite
		.prepare("SELECT turn_id FROM turns ORDER BY turn_ordinal, turn_id")
		.all() as Array<{ turn_id: string }>;
	return ids
		.map((row) => readConversationTurnAtEventSync(tx, row.turn_id, throughEventSeq))
		.filter((row): row is ConversationTurnRow => row !== null)
		.filter((row) =>
			input.conversation_id === undefined
				? true
				: row.conversation_id === input.conversation_id,
		)
		.filter((row) =>
			input.actor_id === undefined ? true : row.actor_id === input.actor_id,
		)
		.filter((row) =>
			input.node_run_id === undefined
				? true
				: row.node_run_id === input.node_run_id,
		)
		.filter((row) =>
			input.flow_run_id === undefined
				? true
				: turnBelongsToFlowRun(tx, row, input.flow_run_id),
		)
		.filter((row) =>
			!input.statuses?.length ? true : input.statuses.includes(row.status),
		)
		.sort(
			(left, right) =>
				left.turn_ordinal - right.turn_ordinal ||
				left.turn_id.localeCompare(right.turn_id),
		);
}

export function conversationItemPublishedAtEventSync(
	tx: StorageReader,
	itemId: string,
	throughEventSeq: number,
): SubjectEventRow | null {
	const events = readSubjectEvents(
		tx,
		"conversation_item",
		itemId,
		throughEventSeq,
	);
	for (const event of events) {
		if (
			event.event_type !== "conversation_item.published" &&
			event.event_type !== "conversation_item.artifact_linked"
		) {
			throw new Error(
				`conversation_item_history_event_kind_invalid: ${itemId}/${event.event_type}`,
			);
		}
	}
	const published = exactlyOneOrNone(
		events.filter(
			(event) => event.event_type === "conversation_item.published",
		),
		`conversation_item_history_published_cardinality: ${itemId}`,
	);
	if (published) registeredPayload(published);
	return published;
}

export function readConversationItemArtifactRefsAtEventSync(
	tx: StorageReader,
	itemId: string,
	throughEventSeq: number,
): ConversationItemArtifactRefRow[] {
	const published = conversationItemPublishedAtEventSync(
		tx,
		itemId,
		throughEventSeq,
	);
	if (!published) return [];
	const events = readSubjectEvents(
		tx,
		"conversation_item",
		itemId,
		throughEventSeq,
	).filter((event) => event.event_type === "conversation_item.artifact_linked");
	const seen = new Set<number>();
	const refs: ConversationItemArtifactRefRow[] = [];
	for (const event of events) {
		if (event.event_seq < published.event_seq) {
			throw new Error(`conversation_item_link_before_publication: ${itemId}`);
		}
		const linkId = exactPositiveIntegerPayload(event, "artifact_link_id");
		if (seen.has(linkId)) {
			throw new Error(`conversation_item_link_event_duplicate: ${itemId}/${linkId}`);
		}
		seen.add(linkId);
		const link = tx.sqlite
			.prepare(`
				SELECT artifact_id, conversation_item_id, role, ordinal
				FROM artifact_links WHERE artifact_link_id=?
			`)
			.get(linkId) as
			| {
					artifact_id: string;
					conversation_item_id: string | null;
					role: string;
					ordinal: number;
			  }
			| undefined;
		if (!link || link.conversation_item_id !== itemId) {
			throw new Error(`conversation_item_link_history_invalid: ${itemId}/${linkId}`);
		}
		refs.push({
			artifact_id: link.artifact_id,
			role: link.role,
			ordinal: link.ordinal,
		});
	}
	return refs.sort(
		(left, right) =>
			left.ordinal - right.ordinal || left.artifact_id.localeCompare(right.artifact_id),
	);
}

export function readOperationStateAtEventSync(
	tx: StorageReader,
	operationId: string,
	throughEventSeq: number,
): HistoricalOperationState | null {
	const events = tx.sqlite
		.prepare(`
			SELECT event_seq, event_type, occurred_at, payload_json
			FROM events
			WHERE operation_id=? AND event_seq<=?
			  AND event_type IN ('operation.starting', 'operation.running', 'operation.terminal')
			ORDER BY event_seq
		`)
		.all(operationId, throughEventSeq) as SubjectEventRow[];
	const starting = exactlyOneOrNone(
		events.filter((event) => event.event_type === "operation.starting"),
		`operation_history_starting_cardinality: ${operationId}`,
	);
	if (!starting) return null;
	let terminalSeen = false;
	for (const event of events) {
		if (event.event_seq < starting.event_seq) {
			throw new Error(`operation_history_event_before_start: ${operationId}`);
		}
		if (event.event_type === "operation.starting") registeredPayload(event);
		else if (event.event_type === "operation.running") {
			registeredPayload(event);
		} else if (event.event_type === "operation.terminal") {
			if (terminalSeen) {
				throw new Error(`operation_history_terminal_cardinality: ${operationId}`);
			}
			const payload = exactObjectPayload(event, ["operation_status", "outcome"]);
			exactEnumValue(
				payload.operation_status,
				["finished", "crashed"],
				event,
				"operation_status",
			);
			exactEnumValue(
				payload.outcome,
				[
					"success",
					"failure",
					"denied",
					"invalid",
					"cancelled",
					"interrupted",
					"unknown",
				],
				event,
				"outcome",
			);
			terminalSeen = true;
		} else {
			throw new Error(
				`operation_history_event_kind_invalid: ${operationId}/${event.event_type}`,
			);
		}
	}
	const folded = foldOperationLifecycle(events);
	return {
		operation_status: folded.operation_status,
		...(folded.outcome ? { outcome: folded.outcome } : {}),
		created_at: folded.created_at,
		...(folded.started_at ? { started_at: folded.started_at } : {}),
		...(folded.terminal_at ? { terminal_at: folded.terminal_at } : {}),
	};
}

export function readInputRequestStateAtEventSync(
	tx: StorageReader,
	inputRequestId: string,
	throughEventSeq: number,
): HistoricalInputRequestState | null {
	const events = readSubjectEvents(
		tx,
		"input_request",
		inputRequestId,
		throughEventSeq,
	);
	const created = exactlyOneOrNone(
		events.filter((event) => event.event_type === "input_request.created"),
		`input_request_history_created_cardinality: ${inputRequestId}`,
	);
	if (!created) return null;
	let terminal = false;
	for (const event of events) {
		if (event.event_seq < created.event_seq) {
			throw new Error(`input_request_history_event_before_creation: ${inputRequestId}`);
		}
		if (event.event_type === "input_request.created") registeredPayload(event);
		else if (
			event.event_type === "input_request.answered" ||
			event.event_type === "input_request.cancelled"
		) {
			registeredPayload(event);
			if (terminal) {
				throw new Error(`input_request_history_terminal_cardinality: ${inputRequestId}`);
			}
			terminal = true;
		} else {
			throw new Error(
				`input_request_history_event_kind_invalid: ${inputRequestId}/${event.event_type}`,
			);
		}
	}
	const folded = foldInputRequestLifecycle(events);
	return { status: folded.status, created_at: folded.created_at };
}

export function readCommandStateAtEventSync(
	tx: StorageReader,
	commandId: string,
	throughEventSeq: number,
): HistoricalCommandState | null {
	const events = readSubjectEvents(tx, "command", commandId, throughEventSeq).filter((event) => ["command.accepted", "command.applied", "command.cancelled", "command.failed"].includes(event.event_type));
	const accepted = exactlyOneOrNone(
		events.filter((event) => event.event_type === "command.accepted"),
		`command_history_accepted_cardinality: ${commandId}`,
	);
	if (!accepted) return null;
	let terminal = false;
	for (const event of events) {
		if (event.event_seq < accepted.event_seq) {
			throw new Error(`command_history_event_before_acceptance: ${commandId}`);
		}
		if (event.event_type === "command.accepted") {
			exactStringPayload(event, "command_type");
		} else if (event.event_type === "command.applied") {
			if (terminal) throw new Error(`command_history_terminal_cardinality: ${commandId}`);
			exactStringPayload(event, "command_type");
			terminal = true;
		} else if (event.event_type === "command.cancelled") {
			if (terminal) throw new Error(`command_history_terminal_cardinality: ${commandId}`);
			registeredPayload(event);
			terminal = true;
		} else if (event.event_type === "command.failed") {
			if (terminal) throw new Error(`command_history_terminal_cardinality: ${commandId}`);
			exactObjectPayload(event, ["command_type", "failure_code"]);
			terminal = true;
		} else {
			throw new Error(
				`command_history_event_kind_invalid: ${commandId}/${event.event_type}`,
			);
		}
	}
	const folded = foldCommandLifecycle(events);
	return {
		status: folded.status,
		created_at: folded.created_at,
		updated_at: folded.updated_at,
	};
}

function conversationOwnerAtEventSync(
	tx: StorageReader,
	row: ImmutableConversationRow,
	throughEventSeq: number,
): ConversationOwnerRow {
	if (row.owner_actor_id) {
		return readActorOwnerAtEventSync(tx, row.owner_actor_id, throughEventSeq);
	}
	if (row.owner_discriminator !== "actor_default_ai_node") {
		throw new Error(`conversation_history_owner_invalid: ${row.conversation_id}`);
	}
	return {
		kind: "default_ai_node",
		discriminator: "actor_default_ai_node",
	};
}

function turnOwnerAtEventSync(
	tx: StorageReader,
	row: ImmutableTurnRow,
	throughEventSeq: number,
): ConversationOwnerRow {
	if (row.actor_id) {
		return readActorOwnerAtEventSync(tx, row.actor_id, throughEventSeq);
	}
	if (row.actor_discriminator !== "actor_default_ai_node") {
		throw new Error(`conversation_turn_history_owner_invalid: ${row.turn_id}`);
	}
	return {
		kind: "default_ai_node",
		discriminator: "actor_default_ai_node",
	};
}

function readActorOwnerAtEventSync(
	tx: StorageReader,
	actorId: string,
	throughEventSeq: number,
): Extract<ConversationOwnerRow, { kind: "actor" }> {
	const actor = tx.sqlite
		.prepare(`
			SELECT actor_id, actor_kind, parent_actor_id, teammate_id
			FROM actors WHERE actor_id=?
		`)
		.get(actorId) as ImmutableActorRow | undefined;
	if (!actor) throw new Error(`conversation_actor_history_fact_missing: ${actorId}`);
	const events = readSubjectEvents(tx, "actor", actorId, throughEventSeq);
	const created = exactlyOneOrNone(
		events.filter((event) => event.event_type === "actor.created"),
		`conversation_actor_history_created_cardinality: ${actorId}`,
	);
	if (!created) throw new Error(`conversation_actor_history_not_created: ${actorId}`);
	const actorKind = exactEnumPayload(created, "actor_kind", [
		"captain",
		"ordinary",
		"teammate",
		"nimbling",
	]);
	if (actorKind !== actor.actor_kind) {
		throw new Error(`conversation_actor_history_kind_mismatch: ${actorId}`);
	}
	for (const event of events) {
		if (event.event_seq < created.event_seq) {
			throw new Error(`conversation_actor_event_before_creation: ${actorId}`);
		}
		if (event.event_type === "actor.created") continue;
		if (event.event_type !== "actor.lifecycle_changed") {
			throw new Error(
				`conversation_actor_history_event_kind_invalid: ${actorId}/${event.event_type}`,
			);
		}
		exactEnumPayload(event, "lifecycle", ["closed", "archived"]);
	}
	const { lifecycle } = foldActorLifecycle(events);
	return {
		kind: "actor",
		actor_id: actor.actor_id,
		actor_kind: actor.actor_kind,
		...(actor.parent_actor_id ? { parent_actor_id: actor.parent_actor_id } : {}),
		...(actor.teammate_id ? { teammate_id: actor.teammate_id } : {}),
		lifecycle,
	};
}

function readSubjectEvents(
	tx: StorageReader,
	subjectKind: string,
	subjectId: string,
	throughEventSeq: number,
): SubjectEventRow[] {
	assertBoundary(throughEventSeq);
	return tx.sqlite
		.prepare(`
			SELECT event_seq, event_type, occurred_at, payload_json
			FROM events
			WHERE subject_kind=? AND subject_id=? AND event_seq<=?
			ORDER BY event_seq
		`)
		.all(subjectKind, subjectId, throughEventSeq) as SubjectEventRow[];
}

function validateTurnEvent(event: SubjectEventRow, turnId: string): void {
	if (
		event.event_type !== "turn.ready" &&
		event.event_type !== "turn.running" &&
		event.event_type !== "turn.waiting" &&
		event.event_type !== "turn.pausing" &&
		event.event_type !== "turn.paused" &&
		event.event_type !== "turn.continued" &&
		event.event_type !== "turn.terminal" &&
		event.event_type !== "turn.interrupted_retryable" &&
		event.event_type !== "turn.interrupted_retried" &&
		!isRegisteredEventForSubject(event.event_type, "turn")
	) {
		throw new Error(
			`conversation_turn_history_event_kind_invalid: ${turnId}/${event.event_type}`,
		);
	}
}

function turnBelongsToFlowRun(
	tx: StorageReader,
	turn: ConversationTurnRow,
	flowRunId: string,
): boolean {
	if (!turn.node_run_id) return false;
	return Boolean(
		tx.sqlite
			.prepare("SELECT 1 FROM node_runs WHERE node_run_id=? AND flow_run_id=?")
			.get(turn.node_run_id, flowRunId),
	);
}

function exactlyOneOrNone<T>(rows: T[], message: string): T | null {
	if (rows.length > 1) throw new Error(message);
	return rows[0] ?? null;
}

/** Accepts exactly what the Event registry accepts for this type (optional phase/refusal, work_count). */
function registeredPayload(event: SubjectEventRow): void {
	let parsed: unknown;
	try {
		parsed = JSON.parse(event.payload_json);
	} catch {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}`);
	}
	if (!isRegisteredEventPayload(event.event_type, parsed)) {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}`);
	}
}

/** The payload as an object, after the writer's registered contract for this Event type accepts it. */
function registeredPayloadObject(event: SubjectEventRow): Record<string, JsonValue> {
	registeredPayload(event);
	const parsed = JSON.parse(event.payload_json) as JsonValue;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}`);
	}
	return parsed as Record<string, JsonValue>;
}

function exactStringPayload(event: SubjectEventRow, key: string): string {
	const payload = exactObjectPayload(event, [key]);
	if (typeof payload[key] !== "string") {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}/${key}`);
	}
	return payload[key];
}

function exactPositiveIntegerPayload(
	event: SubjectEventRow,
	key: string,
): number {
	const payload = exactObjectPayload(event, [key]);
	const value = payload[key];
	if (!Number.isSafeInteger(value) || Number(value) <= 0) {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}/${key}`);
	}
	return Number(value);
}

function exactEnumPayload<const T extends string>(
	event: SubjectEventRow,
	key: string,
	allowed: readonly T[],
): T {
	const payload = exactObjectPayload(event, [key]);
	return exactEnumValue(payload[key], allowed, event, key);
}

function exactEnumValue<const T extends string>(
	value: JsonValue | undefined,
	allowed: readonly T[],
	event: SubjectEventRow,
	key: string,
): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}/${key}`);
	}
	return value as T;
}

function exactObjectPayload(
	event: SubjectEventRow,
	keys: readonly string[],
): Record<string, JsonValue> {
	let parsed: JsonValue;
	try {
		parsed = JSON.parse(event.payload_json) as JsonValue;
	} catch {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}`);
	}
	const record = parsed as Record<string, JsonValue>;
	const actual = Object.keys(record).sort();
	const expected = [...keys].sort();
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(`historical_event_payload_invalid: ${event.event_seq}`);
	}
	return record;
}

function assertBoundary(throughEventSeq: number): void {
	if (!Number.isSafeInteger(throughEventSeq) || throughEventSeq < 0) {
		throw new Error("conversation_history_event_boundary_invalid");
	}
}
