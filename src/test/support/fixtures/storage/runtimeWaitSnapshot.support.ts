import type { AgentRuntime } from "../../../../execution";
import { readSessionExecutionStateSync, type SessionDbHandle } from "../../../../storage";

type TurnFact = {
	turn_id: string; conversation_id: string; actor_id: string | null;
	parent_turn_id: string | null; node_run_id: string | null;
	execution_teammate_id: string | null; status: string; turn_ordinal: number;
};

/** Metadata only, from the test-owned DB and an existing read-only runtime seam. */
export function readRuntimeWaitSnapshot(input: {
	db: SessionDbHandle;
	agents?: Pick<AgentRuntime, "holdsChildTurn">;
	flowRunId?: string;
	lastModelRequest?: () => unknown;
}) {
	const { db } = input;
	const turns = db.sqlite.prepare(`SELECT turn_id, conversation_id, actor_id, parent_turn_id,
		node_run_id, execution_teammate_id, status, turn_ordinal FROM turns
		ORDER BY conversation_id, turn_ordinal`).all() as TurnFact[];
	const heldTurns = input.agents?.holdsChildTurn
		? turns.filter(turn => input.agents!.holdsChildTurn!(turn.turn_id)) : null;
	const modelCalls = db.sqlite.prepare(`SELECT model.model_call_id, model.turn_id, model.call_ordinal,
		model.provider_id, model.model_id, model.stop_reason, operation.operation_status,
		operation.outcome, operation.created_at FROM model_calls model
		JOIN operations operation ON operation.operation_id=model.model_call_id
		ORDER BY operation.created_at, model.turn_id, model.call_ordinal`).all();
	const toolPhases = db.sqlite.prepare(`SELECT tool.tool_invocation_id, tool.tool_id,
		COALESCE(tool.direct_turn_id, model.turn_id) AS turn_id,
		tool.direct_node_run_id AS node_run_id, tool.source_model_call_id,
		operation.operation_status, operation.outcome, operation.created_at FROM tool_invocations tool
		JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
		LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
		ORDER BY operation.created_at, tool.tool_invocation_id`).all();
	const nodes = db.sqlite.prepare(`SELECT node_run_id, flow_run_id, graph_node_id, attempt, status
		FROM node_runs ORDER BY created_at, node_run_id`).all() as Array<{ status: string }>;
	return {
		sessionId: db.session.session_id,
		database: db.session.db_path,
		sessionExecution: readSessionExecutionStateSync(db),
		flowRunId: input.flowRunId ?? null,
		flowRuns: db.sqlite.prepare("SELECT flow_run_id, status FROM flow_runs ORDER BY created_at, flow_run_id").all(),
		activeDrains: {
			count: null,
			unavailable: "Private activeDrains Map has no read-only interface; heldTurns includes registered admission, not just active drains.",
			heldTurnCount: heldTurns?.length ?? null,
			heldTurns,
		},
		turns,
		lastModelRequest: input.lastModelRequest?.() ?? {
			source: "Persisted model-call metadata; full provider request is not exposed by this harness.",
			call: modelCalls.at(-1) ?? null,
		},
		modelCalls,
		toolPhases,
		typeScriptPhases: db.sqlite.prepare(`SELECT execution.typescript_execution_id, execution.node_run_id,
			operation.operation_status, operation.outcome FROM typescript_executions execution
			JOIN operations operation ON operation.operation_id=execution.typescript_execution_id
			ORDER BY operation.created_at, execution.typescript_execution_id`).all(),
		inFlight: {
			count: null,
			unavailable: "Private Flow inFlight Map has no read-only interface; unsettledNodes are durable facts, not the Map.",
			unsettledNodes: nodes.filter(node => !["succeeded", "failed", "cancelled", "interrupted"].includes(node.status)),
		},
		nodes,
		operations: db.sqlite.prepare(`SELECT operation_id, operation_kind, operation_status, outcome
			FROM operations ORDER BY created_at, operation_id`).all(),
	};
}
