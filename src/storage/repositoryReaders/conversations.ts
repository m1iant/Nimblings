import {
	type TurnInterruptSummary,
} from "../conversations/turnInterruptState";
import {
	type TurnSteerSummary,
} from "../conversations/turnSteerState";
import {
	type QuestionnaireQuestion,
	type JsonValue,
} from "../../core";
import type {
	SessionDbHandle,
	StorageTransaction,
	StorageReader,
} from "../types";
import {
	listConversationsAtEventSync,
	listConversationTurnsAtEventSync,
	readConversationAtEventSync,
	readConversationTurnAtEventSync,
} from "./conversationHistoryAtEvent";

export const DEFAULT_CONVERSATION_TURN_LIMIT = 40;
export const DEFAULT_CONVERSATION_QUEUE_LIMIT = 40;
export const MAX_CONVERSATION_TURN_LIMIT = 100;
export const MAX_CONVERSATION_ITEM_LIMIT = 500;
export const MAX_CONVERSATION_QUEUE_LIMIT = 100;

export type ConversationActorKind =
	| "captain"
	| "ordinary"
	| "teammate"
	| "nimbling";

export type ConversationOwnerRow =
	| {
			kind: "actor";
			actor_id: string;
			actor_kind: ConversationActorKind;
			parent_actor_id?: string;
			teammate_id?: string;
			lifecycle: "active" | "closed" | "archived";
	  }
	| { kind: "default_ai_node"; discriminator: "actor_default_ai_node" };

export type ConversationRow = {
	conversation_id: string;
	owner_actor_id?: string;
	owner_discriminator?: "actor_default_ai_node";
	title: string;
	created_at: string;
	closed_at?: string;
	owner: ConversationOwnerRow;
};

export type ConversationTurnStatus =
	| "queued"
	| "running"
	| "pausing"
	| "waiting_input"
	| "waiting_agent"
	| "waiting_tool"
	| "paused"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type ConversationTurnRow = {
	turn_id: string;
	conversation_id: string;
	input_item_id: string;
	actor_id?: string;
	actor_discriminator?: "actor_default_ai_node";
	node_run_id?: string;
	parent_turn_id?: string;
	retry_of_turn_id?: string;
	execution_teammate_id?: string;
	ready_event_seq: number;
	status: ConversationTurnStatus;
	turn_ordinal: number;
	created_at: string;
	started_at?: string;
	terminal_at?: string;
	actor: ConversationOwnerRow;
};

export type ConversationItemKind =
	| "user_input"
	| "assistant_output"
	| "tool_call"
	| "tool_result"
	| "result_handoff"
	| "system";

export type ConversationItemArtifactRefRow = {
	artifact_id: string;
	role: string;
	ordinal: number;
};

export type ConversationItemToolRow = {
	tool_invocation_id: string;
	tool_id: string;
	operation_status: "starting" | "running" | "finished" | "crashed";
	outcome?:
		| "success"
		| "failure"
		| "denied"
		| "invalid"
		| "cancelled"
		| "interrupted"
		| "unknown";
	terminal_at?: string;
};

export type ConversationItemRow = {
	item_id: string;
	conversation_id: string;
	item_ordinal: number;
	item_kind: ConversationItemKind;
	message_phase?: "commentary" | "final_answer";
	/** The provider declined; the body is its refusal text (from the publication event). */
	refusal?: true;
	accepted_command_id?: string;
	accepted_client_command_id?: string;
	steer?: TurnSteerSummary;
	interrupt?:TurnInterruptSummary;
	text_body?: string;
	json_body?: JsonValue;
	producer_turn_id?: string;
	created_at: string;
	artifact_refs: ConversationItemArtifactRefRow[];
	tool?: ConversationItemToolRow;
};

export type ConversationTurnDependencyRow =
	| {
			kind: "input_request";
			input_request_id: string;
			tool_invocation_id: string;
			status: "pending" | "answered" | "cancelled";
			prompt?: string;
			answer_label?: string;
			/** Present when the agent asked a multiple-choice questionnaire. */
			questions?: QuestionnaireQuestion[];
			created_at: string;
	  }
	| {
			kind: "agent_spawn";
			agent_spawn_id: string;
			child_turn_id: string;
			child_turn_status: ConversationTurnStatus;
			operation_status: "starting" | "running" | "finished" | "crashed";
	  }
	| {
			kind: "tool_operation";
			tool_invocation_id: string;
			tool_id: string;
			operation_status: "starting" | "running" | "finished" | "crashed";
			outcome?: string;
	  };

export type ConversationTranscriptTurnRow = {
	turn: ConversationTurnRow;
	retry_captain_turn_id: string;
	retry_ordinal: number;
	input_item?: ConversationItemRow;
	produced_items: ConversationItemRow[];
	applied_inputs?: ConversationItemRow[];
	dependencies: ConversationTurnDependencyRow[];
	active_model_call_id?: string;
	/** Produced items before the returned ones that this page left out (item_limit / before_item_ordinal). */
	earlier_items?: { count: number; before_item_ordinal: number };
};

export type QueuedConversationInputRow = {
	command_id: string;
	command_type: "captain.send_message" | "ainode.send_message" | "steer.retarget_as_queue";
	queue_scope: string;
	queue_seq: number;
	queue_position: number;
	status: "queued";
	created_at: string;
	updated_at: string;
	item: ConversationItemRow;
};

export type ConversationTranscriptPageRow = {
	conversation: ConversationRow;
	turns: ConversationTranscriptTurnRow[];
	queued_inputs: QueuedConversationInputRow[];
	/** Every input waiting in the Conversation's queue, not only the page of them in `queued_inputs`. */
	queued_input_total?: number;
	retryable_interrupted_turn_id?: string;
	turn_limit: number;
	queue_limit: number;
	has_older_turns: boolean;
	next_before_turn_ordinal?: number;
	has_more_queued_inputs: boolean;
};

export type ReadConversationTranscriptOptions = {
	/** UI pages count every actual Turn, including retries; runtime readers keep base chains. */
	paging_mode?: "base" | "actual";
	turn_limit?: number;
	queue_limit?: number;
	before_turn_ordinal?: number;
	/** Only Turns at or after this ordinal: a live refresh rereads just the Turns that can still change. */
	from_turn_ordinal?: number;
	/** At most this many produced items per Turn, the newest; earlier ones are counted, not returned. */
	item_limit?: number;
	/** Only produced items before this ordinal: the next earlier slice of a large Turn. */
	before_item_ordinal?: number;
	/** Only produced items at or after this ordinal; the earlier ones are counted, not returned. */
	from_item_ordinal?: number;
	node_run_id?: string;
	/**
	 * Internal historical-read boundary. Public AppServer callers deliberately
	 * omit this and therefore keep the ordinary current-state view.
	 */
	through_event_seq?: number;
};

export type ReadConversationQueuedInputsOptions = Pick<
	ReadConversationTranscriptOptions,
	"queue_limit" | "through_event_seq"
>;

export type ConversationQueuedInputsRow = Pick<
	ConversationTranscriptPageRow,
	"queued_inputs" | "queue_limit" | "has_more_queued_inputs"
>;

export class ConversationReadInputError extends Error {
	readonly code:
		| "invalid_turn_limit"
		| "invalid_queue_limit"
		| "invalid_turn_cursor"
		| "retry_chain_too_long";

	constructor(code: ConversationReadInputError["code"], message: string) {
		super(message);
		this.name = "ConversationReadInputError";
		this.code = code;
	}
}

export async function readConversation(
	db: SessionDbHandle,
	conversationId: string,
): Promise<ConversationRow | null> {
	return db.transaction((tx) => readConversationSync(tx, conversationId));
}

export function readConversationSync(
	tx: StorageReader,
	conversationId: string,
	throughEventSeq?: number,
): ConversationRow | null {
	if (throughEventSeq !== undefined) {
		return readConversationAtEventSync(tx, conversationId, throughEventSeq);
	}
	const row = tx.sqlite
		.prepare(`
			SELECT conversation.conversation_id, conversation.owner_actor_id,
			       conversation.owner_discriminator, conversation.title,
			       conversation.created_at, conversation.closed_at,
			       actor.actor_kind, actor.parent_actor_id, actor.teammate_id,
			       actor.lifecycle AS actor_lifecycle
			FROM conversations conversation
			LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			WHERE conversation.conversation_id=?
		`)
		.get(conversationId) as ConversationSqlRow | null;
	return row ? conversationFromRow(row) : null;
}

export async function listConversations(
	db: SessionDbHandle,
	input: {
		owner_actor_id?: string;
		owner_discriminator?: "actor_default_ai_node";
		closed?: boolean;
	} = {},
): Promise<ConversationRow[]> {
	return db.transaction((tx) => listConversationsSync(tx, input));
}

export function listConversationsSync(
	tx: StorageReader,
	input: {
		owner_actor_id?: string;
		owner_discriminator?: "actor_default_ai_node";
		closed?: boolean;
		through_event_seq?: number;
	} = {},
): ConversationRow[] {
	if (input.through_event_seq !== undefined) {
		return listConversationsAtEventSync(tx, input, input.through_event_seq);
	}
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.owner_actor_id) {
		clauses.push("conversation.owner_actor_id=?");
		params.push(input.owner_actor_id);
	}
	if (input.owner_discriminator) {
		clauses.push("conversation.owner_discriminator=?");
		params.push(input.owner_discriminator);
	}
	if (input.closed !== undefined) {
		clauses.push(
			input.closed
				? "conversation.closed_at IS NOT NULL"
				: "conversation.closed_at IS NULL",
		);
	}
	const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(`
			SELECT conversation.conversation_id, conversation.owner_actor_id,
			       conversation.owner_discriminator, conversation.title,
			       conversation.created_at, conversation.closed_at,
			       actor.actor_kind, actor.parent_actor_id, actor.teammate_id,
			       actor.lifecycle AS actor_lifecycle
			FROM conversations conversation
			LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
			${where}
			ORDER BY conversation.created_at, conversation.conversation_id
		`)
		.all(...params) as ConversationSqlRow[];
	return rows.map(conversationFromRow);
}

export async function readConversationTurn(
	db: SessionDbHandle,
	turnId: string,
): Promise<ConversationTurnRow | null> {
	return db.transaction((tx) => readConversationTurnSync(tx, turnId));
}

export function readConversationTurnSync(
	tx: StorageReader,
	turnId: string,
	throughEventSeq?: number,
): ConversationTurnRow | null {
	if (throughEventSeq !== undefined) {
		return readConversationTurnAtEventSync(tx, turnId, throughEventSeq);
	}
	const row = tx.sqlite
		.prepare(`${turnSelectSql()} WHERE turn_row.turn_id=?`)
		.get(turnId) as ConversationTurnSqlRow | null;
	return row ? turnFromRow(row) : null;
}

export async function listConversationTurns(
	db: SessionDbHandle,
	input: {
		conversation_id?: string;
		actor_id?: string;
		/** Derived through Turn.node_run_id; FlowRun is not copied onto Turn. */
		flow_run_id?: string;
		node_run_id?: string;
		statuses?: ConversationTurnStatus[];
	} = {},
): Promise<ConversationTurnRow[]> {
	return db.transaction((tx) => listConversationTurnsSync(tx, input));
}

export function listConversationTurnsSync(
	tx: StorageReader,
	input: {
		conversation_id?: string;
		actor_id?: string;
		flow_run_id?: string;
		node_run_id?: string;
		statuses?: ConversationTurnStatus[];
		through_event_seq?: number;
	} = {},
): ConversationTurnRow[] {
	if (input.through_event_seq !== undefined) {
		return listConversationTurnsAtEventSync(tx, input, input.through_event_seq);
	}
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.conversation_id) {
		clauses.push("turn_row.conversation_id=?");
		params.push(input.conversation_id);
	}
	if (input.actor_id) {
		clauses.push("turn_row.actor_id=?");
		params.push(input.actor_id);
	}
	if (input.flow_run_id) {
		clauses.push(
			"turn_row.node_run_id IN (SELECT node_run_id FROM node_runs WHERE flow_run_id=?)",
		);
		params.push(input.flow_run_id);
	}
	if (input.node_run_id) {
		clauses.push("turn_row.node_run_id=?");
		params.push(input.node_run_id);
	}
	if (input.statuses?.length) {
		clauses.push(
			`turn_row.status IN (${input.statuses.map(() => "?").join(",")})`,
		);
		params.push(...input.statuses);
	}
	const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
	const rows = tx.sqlite
		.prepare(`${turnSelectSql()}${where} ORDER BY turn_row.turn_ordinal`)
		.all(...params) as ConversationTurnSqlRow[];
	return rows.map(turnFromRow);
}

export type NormalizedTranscriptOptions = Required<
	Pick<ReadConversationTranscriptOptions, "turn_limit" | "queue_limit" | "paging_mode">
> &
	Pick<
		ReadConversationTranscriptOptions,
		"before_turn_ordinal" | "from_turn_ordinal" | "item_limit" | "before_item_ordinal" | "from_item_ordinal" | "node_run_id" | "through_event_seq"
	>;

export function normalizeTranscriptOptions(
	options: ReadConversationTranscriptOptions,
): NormalizedTranscriptOptions {
	const turnLimit = options.turn_limit ?? DEFAULT_CONVERSATION_TURN_LIMIT;
	const queueLimit = options.queue_limit ?? DEFAULT_CONVERSATION_QUEUE_LIMIT;
	if (
		!Number.isSafeInteger(turnLimit) ||
		turnLimit < 1 ||
		turnLimit > MAX_CONVERSATION_TURN_LIMIT
	) {
		throw new ConversationReadInputError(
			"invalid_turn_limit",
			`turn_limit must be an integer from 1 to ${MAX_CONVERSATION_TURN_LIMIT}.`,
		);
	}
	if (
		!Number.isSafeInteger(queueLimit) ||
		queueLimit < 1 ||
		queueLimit > MAX_CONVERSATION_QUEUE_LIMIT
	) {
		throw new ConversationReadInputError(
			"invalid_queue_limit",
			`queue_limit must be an integer from 1 to ${MAX_CONVERSATION_QUEUE_LIMIT}.`,
		);
	}
	if (
		options.before_turn_ordinal !== undefined &&
		(!Number.isSafeInteger(options.before_turn_ordinal) ||
			options.before_turn_ordinal < 1)
	) {
		throw new ConversationReadInputError(
			"invalid_turn_cursor",
			"before_turn_ordinal must be a positive integer.",
		);
	}
	for (const [name, value, max] of [
		["from_turn_ordinal", options.from_turn_ordinal, Number.MAX_SAFE_INTEGER],
		["item_limit", options.item_limit, MAX_CONVERSATION_ITEM_LIMIT],
		["before_item_ordinal", options.before_item_ordinal, Number.MAX_SAFE_INTEGER],
		["from_item_ordinal", options.from_item_ordinal, Number.MAX_SAFE_INTEGER],
	] as const) {
		if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > max)) {
			throw new ConversationReadInputError(
				"invalid_turn_cursor",
				`${name} must be an integer from 1 to ${max}.`,
			);
		}
	}
	if (
		options.through_event_seq !== undefined &&
		(!Number.isSafeInteger(options.through_event_seq) ||
			options.through_event_seq < 0)
	) {
		throw new ConversationReadInputError(
			"invalid_turn_cursor",
			"through_event_seq must be a nonnegative integer.",
		);
	}
	return {
		turn_limit: turnLimit,
		queue_limit: queueLimit,
		paging_mode: options.paging_mode ?? "base",
		before_turn_ordinal: options.before_turn_ordinal,
		from_turn_ordinal: options.from_turn_ordinal,
		item_limit: options.item_limit,
		before_item_ordinal: options.before_item_ordinal,
		from_item_ordinal: options.from_item_ordinal,
		node_run_id: options.node_run_id,
		through_event_seq: options.through_event_seq,
	};
}

function conversationFromRow(row: ConversationSqlRow): ConversationRow {
	if (row.owner_actor_id) {
		if (!row.actor_kind || !row.actor_lifecycle) {
			throw new Error(`conversation_actor_missing: ${row.conversation_id}`);
		}
		return {
			conversation_id: row.conversation_id,
			owner_actor_id: row.owner_actor_id,
			title: row.title,
			created_at: row.created_at,
			...(row.closed_at ? { closed_at: row.closed_at } : {}),
			owner: {
				kind: "actor",
				actor_id: row.owner_actor_id,
				actor_kind: row.actor_kind,
				...(row.parent_actor_id
					? { parent_actor_id: row.parent_actor_id }
					: {}),
				...(row.teammate_id ? { teammate_id: row.teammate_id } : {}),
				lifecycle: row.actor_lifecycle,
			},
		};
	}
	if (row.owner_discriminator !== "actor_default_ai_node") {
		throw new Error(`conversation_owner_invalid: ${row.conversation_id}`);
	}
	return {
		conversation_id: row.conversation_id,
		owner_discriminator: row.owner_discriminator,
		title: row.title,
		created_at: row.created_at,
		...(row.closed_at ? { closed_at: row.closed_at } : {}),
		owner: {
			kind: "default_ai_node",
			discriminator: row.owner_discriminator,
		},
	};
}

export function turnFromRow(row: ConversationTurnSqlRow): ConversationTurnRow {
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
		ready_event_seq: row.ready_event_seq,
		status: row.status,
		turn_ordinal: row.turn_ordinal,
		created_at: row.created_at,
		...(row.started_at ? { started_at: row.started_at } : {}),
		...(row.terminal_at ? { terminal_at: row.terminal_at } : {}),
		actor: turnActorFromRow(row),
	};
}

function turnActorFromRow(row: ConversationTurnSqlRow): ConversationOwnerRow {
	if (row.actor_id) {
		if (!row.actor_kind || !row.actor_lifecycle) {
			throw new Error(`turn_actor_missing: ${row.turn_id}`);
		}
		return {
			kind: "actor",
			actor_id: row.actor_id,
			actor_kind: row.actor_kind,
			...(row.actor_parent_actor_id
				? { parent_actor_id: row.actor_parent_actor_id }
				: {}),
			...(row.actor_teammate_id
				? { teammate_id: row.actor_teammate_id }
				: {}),
			lifecycle: row.actor_lifecycle,
		};
	}
	if (row.actor_discriminator !== "actor_default_ai_node") {
		throw new Error(`turn_owner_invalid: ${row.turn_id}`);
	}
	return {
		kind: "default_ai_node",
		discriminator: row.actor_discriminator,
	};
}

export function turnSelectSql(prefix = ""): string {
	return `
		SELECT ${prefix}
		       turn_row.turn_id, turn_row.conversation_id,
		       turn_row.input_item_id, turn_row.actor_id,
		       turn_row.actor_discriminator, turn_row.node_run_id,
		       turn_row.parent_turn_id, turn_row.retry_of_turn_id,
		       turn_row.execution_teammate_id, turn_row.ready_event_seq,
		       turn_row.status, turn_row.turn_ordinal, turn_row.created_at,
		       turn_row.started_at, turn_row.terminal_at,
		       actor.actor_kind, actor.parent_actor_id AS actor_parent_actor_id,
		       actor.teammate_id AS actor_teammate_id,
		       actor.lifecycle AS actor_lifecycle
		FROM turns turn_row
		LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
	`;
}

type ConversationSqlRow = {
	conversation_id: string;
	owner_actor_id: string | null;
	owner_discriminator: "actor_default_ai_node" | null;
	title: string;
	created_at: string;
	closed_at: string | null;
	actor_kind: ConversationActorKind | null;
	parent_actor_id: string | null;
	teammate_id: string | null;
	actor_lifecycle: "active" | "closed" | "archived" | null;
};

export type ConversationTurnSqlRow = {
	turn_id: string;
	conversation_id: string;
	input_item_id: string;
	actor_id: string | null;
	actor_discriminator: "actor_default_ai_node" | null;
	node_run_id: string | null;
	parent_turn_id: string | null;
	retry_of_turn_id: string | null;
	execution_teammate_id: string | null;
	ready_event_seq: number;
	status: ConversationTurnStatus;
	turn_ordinal: number;
	created_at: string;
	started_at: string | null;
	terminal_at: string | null;
	actor_kind: ConversationActorKind | null;
	actor_parent_actor_id: string | null;
	actor_teammate_id: string | null;
	actor_lifecycle: "active" | "closed" | "archived" | null;
};
