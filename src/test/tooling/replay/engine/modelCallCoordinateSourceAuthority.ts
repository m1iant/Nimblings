import type { SessionDbHandle } from "../../../../storage";
import { readCurrentModelToolCallItemSync } from "../../../../storage/operations/currentToolCallParser";

export type TurnCoordinateAuthorityScope =
	| Readonly<{
			kind: "captain";
			conversation_id?: string;
			owner_actor_id?: string;
	  }>
	| Readonly<{ kind: "graph"; graph_node_id: string }>
	| Readonly<{ kind: "spawn"; spawn_input_message_id: string }>;

/** Agent lineage is owned by the Tool-call Item and child Turn. */
export type AgentSpawnLineage = Readonly<{
	agent_spawn_id: string;
	child_turn_id: string;
	child_turn_ordinal: number;
	child_input_item_id: string;
	child_input_json: Readonly<Record<string, unknown>>;
	child_actor_id: string;
	child_actor_kind: "ordinary" | "teammate" | "nimbling";
	child_teammate_id: string | null;
	child_conversation_id: string;
	parent_model_call_id: string;
	parent_turn_id: string;
	parent_actor_id: string;
	parent_conversation_id: string;
	source_tool_call_item_id: string;
	spawn_tool_call_id: string;
	spawn_arguments_json: unknown;
}>;

type AuthenticatedTurnCoordinateBase = Readonly<{
	turn_id: string;
	conversation_id: string;
	status: string;
	parent_turn_id: string | null;
	input_item_id: string;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_version_id: string | null;
	graph_node_id: string | null;
	attempt: number | null;
	turn_ordinal: number;
	started_at: string | null;
	started_event_seq: number;
}>;

export type AuthenticatedTurnCoordinateRow = AuthenticatedTurnCoordinateBase &
	(
		| Readonly<{
				owner_actor_id: string;
				actor_discriminator: null;
			  }>
		| Readonly<{
				owner_actor_id: null;
				actor_discriminator: "actor_default_ai_node";
			  }>
	);

type AuthenticatedModelCallCoordinateBase = Readonly<{
	model_call_id: string;
	operation_id: string;
	call_ordinal: number;
	provider_id: string;
	model_id: string;
	operation_status: string;
	outcome: string | null;
	response_first_item_id: string | null;
	response_last_item_id: string | null;
	conversation_id: string;
	turn_id: string;
	flow_run_id: string | null;
	node_run_id: string | null;
	graph_version_id: string | null;
	graph_node_id: string | null;
	created_at: string;
	updated_at: string;
	terminal_at: string | null;
	created_event_seq: number;
	last_event_seq: number;
}>;

export type AuthenticatedModelCallCoordinateRow =
	AuthenticatedModelCallCoordinateBase &
		(
			| Readonly<{ actor_id: string; actor_discriminator: null }>
			| Readonly<{
					actor_id: null;
					actor_discriminator: "actor_default_ai_node";
			  }>
		);

export class ModelCallCoordinateSourceAuthorityError extends Error {
	readonly reason: "missing" | "ambiguous" | "invalid";

	constructor(reason: "missing" | "ambiguous" | "invalid", message: string) {
		super(message);
		this.name = "ModelCallCoordinateSourceAuthorityError";
		this.reason = reason;
	}
}

export function readAgentSpawnByChildTurn(
	db: SessionDbHandle,
	childTurnId: string,
): AgentSpawnLineage {
	return readAgentSpawn(db, "spawn.child_turn_id=?", [childTurnId]);
}

export function readAgentSpawnByParentToolCall(
	db: SessionDbHandle,
	parentModelCallId: string,
	spawnToolCallId: string,
): AgentSpawnLineage {
	return readAgentSpawn(
		db,
		`tool.source_model_call_id=?
		 AND json_extract(source_item.json_body, '$.model_tool_call_id')=?`,
		[parentModelCallId, spawnToolCallId],
		spawnToolCallId,
	);
}

function readAgentSpawn(
	db: SessionDbHandle,
	predicate: string,
	params: string[],
	expectedToolCallId?: string,
): AgentSpawnLineage {
	const rows = db.sqlite
		.prepare(`
			SELECT spawn.agent_spawn_id, child.turn_id AS child_turn_id,
			       child.turn_ordinal AS child_turn_ordinal,
			       child.input_item_id AS child_input_item_id,
			       child_input.json_body AS child_input_json,
			       child.actor_id AS child_actor_id,
			       child_actor.actor_kind AS child_actor_kind,
			       child_actor.teammate_id AS child_teammate_id,
			       child.conversation_id AS child_conversation_id,
			       call.model_call_id AS parent_model_call_id,
			       parent.turn_id AS parent_turn_id,
			       parent.actor_id AS parent_actor_id,
			       parent.conversation_id AS parent_conversation_id,
			       tool.source_tool_call_item_id
			  FROM agent_spawns spawn
			  JOIN tool_invocations tool ON tool.tool_invocation_id=spawn.agent_spawn_id
			  JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			  JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			  JOIN turns parent ON parent.turn_id=call.turn_id
			  JOIN actors parent_actor ON parent_actor.actor_id=parent.actor_id
			  JOIN conversations parent_conversation
			    ON parent_conversation.conversation_id=parent.conversation_id
			   AND parent_conversation.owner_actor_id=parent.actor_id
			  JOIN conversation_items source_item
			    ON source_item.item_id=tool.source_tool_call_item_id
			   AND source_item.conversation_id=parent.conversation_id
			   AND source_item.producer_turn_id=parent.turn_id
			   AND source_item.item_kind='tool_call'
			  JOIN conversation_items response_first
			    ON response_first.item_id=call.response_first_item_id
			   AND response_first.conversation_id=parent.conversation_id
			   AND response_first.producer_turn_id=parent.turn_id
			  JOIN conversation_items response_last
			    ON response_last.item_id=call.response_last_item_id
			   AND response_last.conversation_id=parent.conversation_id
			   AND response_last.producer_turn_id=parent.turn_id
			  JOIN turns child ON child.turn_id=spawn.child_turn_id
			   AND child.parent_turn_id=parent.turn_id
			  JOIN actors child_actor ON child_actor.actor_id=child.actor_id
			   AND child_actor.parent_actor_id=parent_actor.actor_id
			  JOIN conversations child_conversation
			    ON child_conversation.conversation_id=child.conversation_id
			   AND child_conversation.owner_actor_id=child.actor_id
			  JOIN conversation_items child_input
			    ON child_input.item_id=child.input_item_id
			   AND child_input.conversation_id=child.conversation_id
			   AND child_input.item_kind='user_input'
			   AND child_input.producer_turn_id IS NULL
			 WHERE tool.tool_id='tool:agent.spawn'
			   AND operation.operation_kind='tool'
			   AND source_item.item_ordinal BETWEEN response_first.item_ordinal
			                                    AND response_last.item_ordinal
			   AND ${predicate}
			 ORDER BY spawn.agent_spawn_id`)
		.all(...params) as NormalizedAgentSpawnSqlRow[];
	if (rows.length > 1) ambiguous("The normalized Agent-spawn lineage is ambiguous.");
	const row = rows[0];
	if (!row) missing("The child Turn has no normalized Agent-spawn lineage.");
	const toolCall = readCurrentModelToolCallItemSync(db, row.source_tool_call_item_id);
	const childInput = parseRecord(row.child_input_json);
	if (
		!toolCall ||
		toolCall.tool_id !== "tool:agent.spawn" ||
		toolCall.producer_turn_id !== row.parent_turn_id ||
		toolCall.conversation_id !== row.parent_conversation_id ||
		(expectedToolCallId !== undefined && toolCall.model_tool_call_id !== expectedToolCallId) ||
		!childInput ||
		childInput.kind !== "agent.spawn_input" ||
		typeof childInput.text !== "string" ||
		childInput.text.length === 0
	) {
		invalid("The normalized Agent-spawn Tool-call or child input is invalid.");
	}
	return Object.freeze({
		...row,
		child_input_json: childInput,
		spawn_tool_call_id: toolCall.model_tool_call_id,
		spawn_arguments_json: toolCall.arguments_json,
	});
}

type NormalizedAgentSpawnSqlRow = Omit<
	AgentSpawnLineage,
	"child_input_json" | "spawn_tool_call_id" | "spawn_arguments_json"
> & { child_input_json: string };

const TURN_COORDINATE_SELECT = `
	SELECT turn_row.turn_id, turn_row.conversation_id,
	       turn_row.actor_id AS owner_actor_id, turn_row.actor_discriminator,
	       turn_row.status,
	       turn_row.parent_turn_id, turn_row.input_item_id,
	       node.flow_run_id, turn_row.node_run_id,
	       flow.graph_snapshot_id AS graph_version_id,
	       node.graph_node_id, node.attempt, turn_row.turn_ordinal,
	       turn_row.started_at, turn_row.ready_event_seq AS started_event_seq
	  FROM turns turn_row
	  LEFT JOIN actors actor ON actor.actor_id=turn_row.actor_id
	  JOIN conversations conversation
	    ON conversation.conversation_id=turn_row.conversation_id
	   AND (
	        (turn_row.actor_id IS NOT NULL
	         AND turn_row.actor_discriminator IS NULL
	         AND conversation.owner_actor_id=turn_row.actor_id
	         AND conversation.owner_discriminator IS NULL)
	        OR
	        (turn_row.actor_id IS NULL
	         AND turn_row.actor_discriminator='actor_default_ai_node'
	         AND conversation.owner_actor_id IS NULL
	         AND conversation.owner_discriminator='actor_default_ai_node')
	       )
	  LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
	  LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id`;

export function readAuthenticatedTurnCoordinateCandidates(
	db: SessionDbHandle,
	scope: TurnCoordinateAuthorityScope,
	beforeCandidate?: () => void,
): readonly AuthenticatedTurnCoordinateRow[] {
	const clauses: string[] = [];
	const bindings: string[] = [];
	if (scope.kind === "captain") {
		clauses.push("actor.actor_kind='captain'", "turn_row.node_run_id IS NULL");
		if (scope.conversation_id) {
			clauses.push("turn_row.conversation_id=?");
			bindings.push(scope.conversation_id);
		}
		if (scope.owner_actor_id) {
			clauses.push("turn_row.actor_id=?");
			bindings.push(scope.owner_actor_id);
		}
	} else if (scope.kind === "graph") {
		clauses.push("node.graph_node_id=?");
		bindings.push(scope.graph_node_id);
	} else {
		clauses.push(
			"EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=turn_row.turn_id)",
			"turn_row.input_item_id=?",
		);
		bindings.push(scope.spawn_input_message_id);
	}
	// Graph channels span Conversations; local ordinals and resumed ready pointers
	// cannot define their immutable chronology. Captain/spawn remain Conversation-local.
	const orderBy =
		scope.kind === "graph"
			? `(SELECT MIN(event.event_seq) FROM events event
		     WHERE event.subject_kind='turn'
		       AND event.subject_id=turn_row.turn_id
		       AND event.event_type='turn.ready')`
			: "turn_row.turn_ordinal, turn_row.turn_id";
	const rows: AuthenticatedTurnCoordinateRow[] = [];
	for (const row of db.sqlite.prepare(`${TURN_COORDINATE_SELECT} WHERE ${clauses.join(" AND ")}
		          ORDER BY ${orderBy}${beforeCandidate ? " LIMIT 4097" : ""}`).all(...bindings) as AuthenticatedTurnCoordinateRow[]) {
		beforeCandidate?.();
		authenticateTurn(db, row);
		rows.push(row);
	}
	return Object.freeze(rows.map((row) => Object.freeze({ ...row })));
}

function authenticateTurn(db: SessionDbHandle, row: AuthenticatedTurnCoordinateRow): void {
	const ready = db.sqlite
		.prepare("SELECT event_type, subject_kind, subject_id FROM events WHERE event_seq=?")
		.get(row.started_event_seq) as
		| { event_type: string; subject_kind: string | null; subject_id: string | null }
		| undefined;
	if (
		!ready ||
		ready.event_type !== "turn.ready" ||
		ready.subject_kind !== "turn" ||
		ready.subject_id !== row.turn_id ||
		(row.node_run_id === null) !== (row.flow_run_id === null) ||
		(row.node_run_id === null) !== (row.graph_version_id === null) ||
		(row.node_run_id === null) !== (row.graph_node_id === null) ||
		(row.node_run_id === null) !== (row.attempt === null) ||
		!((typeof row.owner_actor_id === "string" &&
			row.owner_actor_id.length > 0 &&
			row.actor_discriminator === null) ||
			(row.owner_actor_id === null &&
				row.actor_discriminator === "actor_default_ai_node" &&
				row.node_run_id !== null))
	) {
		invalid("The Turn coordinate does not match its stored owner facts.");
	}
}

const MODEL_CALL_COORDINATE_SELECT = `
	SELECT call.model_call_id, call.model_call_id AS operation_id,
	       call.call_ordinal, call.provider_id, call.model_id,
	       operation.operation_status, operation.outcome,
	       call.response_first_item_id, call.response_last_item_id,
	       turn_row.actor_id, turn_row.actor_discriminator,
	       turn_row.conversation_id, turn_row.turn_id,
	       node.flow_run_id, turn_row.node_run_id,
	       flow.graph_snapshot_id AS graph_version_id,
	       node.graph_node_id, operation.created_at, operation.updated_at,
	       operation.terminal_at,
	       (SELECT MIN(event.event_seq) FROM events event
	         WHERE event.operation_id=call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS created_event_seq,
	       (SELECT MAX(event.event_seq) FROM events event
	         WHERE event.operation_id=call.model_call_id AND event.event_type IN ('operation.starting', 'operation.running', 'operation.terminal')) AS last_event_seq
	  FROM model_calls call
	  JOIN operations operation ON operation.operation_id=call.model_call_id
	  JOIN turns turn_row ON turn_row.turn_id=call.turn_id
	  LEFT JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
	  LEFT JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id`;

export function readAuthenticatedModelCallCoordinateCandidates(
	db: SessionDbHandle,
	turnId: string,
	beforeCandidate?: () => void,
): readonly AuthenticatedModelCallCoordinateRow[] {
	const rows: AuthenticatedModelCallCoordinateRow[] = [];
	for (const row of db.sqlite.prepare(`${MODEL_CALL_COORDINATE_SELECT} WHERE call.turn_id=?
		          ORDER BY call.call_ordinal, call.model_call_id${beforeCandidate ? " LIMIT 4097" : ""}`).all(turnId) as AuthenticatedModelCallCoordinateRow[]) {
		beforeCandidate?.();
		authenticateModelCall(db, row);
		rows.push(row);
	}
	return Object.freeze(rows.map((row) => Object.freeze({ ...row })));
}

function authenticateModelCall(
	db: SessionDbHandle,
	row: AuthenticatedModelCallCoordinateRow,
): void {
	const events = db.sqlite
		.prepare(`SELECT event_seq, event_type, payload_json FROM events
		          WHERE operation_id=?
		            AND event_type IN ('operation.starting', 'operation.running', 'operation.terminal')
		          ORDER BY event_seq`)
		.all(row.operation_id) as Array<{
			event_seq: number;
			event_type: string;
			payload_json: string;
		}>;
	const expected =
		row.operation_status === "starting"
			? ["operation.starting"]
			: row.operation_status === "running"
				? ["operation.starting", "operation.running"]
				: ["operation.starting", "operation.running", "operation.terminal"];
	const terminal = events.at(-1);
	const terminalPayload = terminal ? parseRecord(terminal.payload_json) : undefined;
	const hasExactExecutionOwner =
		(typeof row.actor_id === "string" &&
			row.actor_id.length > 0 &&
			row.actor_discriminator === null) ||
		(row.actor_id === null &&
			row.actor_discriminator === "actor_default_ai_node" &&
			row.node_run_id !== null &&
			row.graph_version_id !== null &&
			row.graph_node_id !== null);
	if (
		row.model_call_id !== row.operation_id ||
		!hasExactExecutionOwner ||
		events.length !== expected.length ||
		events.some((event, index) => event.event_type !== expected[index]) ||
		events[0]?.event_seq !== row.created_event_seq ||
		terminal?.event_seq !== row.last_event_seq ||
		((row.operation_status === "finished" || row.operation_status === "crashed") &&
			(terminalPayload?.operation_status !== row.operation_status ||
				terminalPayload.outcome !== row.outcome)) ||
		(row.outcome === "success") !==
			(row.response_first_item_id !== null && row.response_last_item_id !== null)
	) {
		invalid("The ModelCall coordinate does not match its stored Operation lifecycle.");
	}
}

function parseRecord(value: string | null): Record<string, unknown> | undefined {
	if (value === null) return undefined;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function missing(message: string): never {
	throw new ModelCallCoordinateSourceAuthorityError("missing", message);
}

function ambiguous(message: string): never {
	throw new ModelCallCoordinateSourceAuthorityError("ambiguous", message);
}

function invalid(message: string): never {
	throw new ModelCallCoordinateSourceAuthorityError("invalid", message);
}
