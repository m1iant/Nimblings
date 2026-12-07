import { displayRunStatus } from "../../core";
import type { GraphDefinition } from "../../graph";
import type { FlowRunRow, NodeRunRow } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { FlowRunNodeLifecycleStepDTO } from "./flowRunPresentationContracts";
import { materializeUserVisibleToolText } from "../operations/toolDetailMaterialization";

type LifecycleFact = {
	node_run_id: string;
	event_seq: number;
	event_type: string;
	occurred_at: string;
	status: string | null;
	guard_id: string | null;
	selected_edge_id: string | null;
};

/**
 * One query for the selected FlowRun and its immutable Snapshot. Subject joins
 * preserve exact attempt ownership without fetching a timeline per NodeRun.
 * Only compact lifecycle fields cross this seam; bodies remain in detail DTOs.
 */
export function readFlowRunNodeLifecycles(
	context: AppServerContext,
	input: { flow: FlowRunRow; graph: GraphDefinition; runs: NodeRunRow[] },
): Map<string, FlowRunNodeLifecycleStepDTO[]> {
	const facts = context.db.sqlite
		.prepare(`
		WITH selected_nodes AS (
			SELECT node.node_run_id FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			WHERE flow.flow_run_id=? AND flow.graph_snapshot_id=?
		), owners AS (
			SELECT node_run_id, 'node_run' AS subject_kind, node_run_id AS subject_id,
				NULL AS guard_id, NULL AS outcome, NULL AS selected_edge_id
			FROM selected_nodes
			UNION ALL
			SELECT guard.node_run_id, 'guard_check', guard.guard_check_id,
				guard.guard_id, guard.outcome, NULL
			FROM guard_checks guard JOIN selected_nodes node USING (node_run_id)
			UNION ALL
			SELECT node.node_run_id, 'input_request', request.input_request_id,
				NULL, NULL, NULL
			FROM input_requests request
			JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
			LEFT JOIN turns direct_turn ON direct_turn.turn_id=tool.direct_turn_id
			LEFT JOIN model_calls source_call ON source_call.model_call_id=tool.source_model_call_id
			LEFT JOIN turns source_turn ON source_turn.turn_id=source_call.turn_id
			JOIN selected_nodes node ON node.node_run_id=COALESCE(
				tool.direct_node_run_id,direct_turn.node_run_id,source_turn.node_run_id)
			UNION ALL
			SELECT result.node_run_id, 'node_result', result.node_result_id,
				NULL, NULL, json_extract(result.json_body, '$.selected_edge_id')
			FROM node_results result JOIN selected_nodes node USING (node_run_id)
			WHERE result.value_kind='json'
		)
		SELECT owner.node_run_id, event.event_seq, event.event_type, event.occurred_at,
			CASE event.event_type
				WHEN 'node_run.ready' THEN 'ready'
				WHEN 'node_run.running' THEN 'running'
				WHEN 'node_run.waiting' THEN json_extract(event.payload_json, '$.status')
				WHEN 'node_run.terminal' THEN json_extract(event.payload_json, '$.status')
				WHEN 'guard_check.recorded' THEN owner.outcome
				WHEN 'input_request.created' THEN 'pending'
				WHEN 'input_request.answered' THEN 'answered'
				WHEN 'input_request.cancelled' THEN 'cancelled'
				WHEN 'node_result.published' THEN 'selected'
			END AS status,
			owner.guard_id, owner.selected_edge_id
		FROM owners owner JOIN events event
			ON event.subject_kind=owner.subject_kind AND event.subject_id=owner.subject_id
		WHERE event.event_type IN (
			'node_run.ready','node_run.running','node_run.waiting','node_run.terminal',
			'guard_check.recorded','input_request.created','input_request.answered',
			'input_request.cancelled','node_result.published'
		)
		ORDER BY event.event_seq
	`)
		.all(
			input.flow.flow_run_id,
			input.flow.graph_version_id,
		) as LifecycleFact[];
	const runs = new Map(input.runs.map((run) => [run.node_run_id, run]));
	const nodes = new Map(
		input.graph.nodes.map((node) => [node.graph_node_id, node]),
	);
	const edges = new Map(input.graph.edges.map((edge) => [edge.edge_id, edge]));
	const rejectedAdmissions = new Set(
		facts
			.filter(
				(fact) =>
					fact.event_type === "guard_check.recorded" &&
					fact.status === "failed" &&
					(fact.guard_id === "input_guard" ||
						fact.guard_id === "incoming_contract"),
			)
			.map((fact) => fact.node_run_id),
	);
	const lifecycles = new Map<string, FlowRunNodeLifecycleStepDTO[]>();
	for (const fact of facts) {
		const run = runs.get(fact.node_run_id);
		if (!run || !fact.status) continue;
		let kind: FlowRunNodeLifecycleStepDTO["kind"] = "status";
		let label = statusLabel(fact.status);
		if (fact.event_type === "guard_check.recorded") {
			kind = "guard";
			label = `${guardLabel(fact.guard_id)} ${fact.status}`;
		} else if (fact.event_type.startsWith("input_request.")) {
			kind = "input";
			label =
				fact.status === "pending" ? "Input requested" : `Input ${fact.status}`;
		} else if (fact.event_type === "node_result.published") {
			if (
				nodes.get(run.graph_node_id)?.kind !== "DecisionNode" ||
				typeof fact.selected_edge_id !== "string"
			)
				continue;
			kind = "branch";
			const edge = edges.get(fact.selected_edge_id);
			const target = edge && nodes.get(edge.to.graph_node_id);
			const name =
				target &&
				materializeUserVisibleToolText(target.label ?? target.kind)
					.text;
			label = name
				? `Selected ${name.slice(0, 160)}${name.length > 160 ? "…" : ""}`
				: "Branch selected";
		} else if (
			fact.status === "running" &&
			rejectedAdmissions.has(run.node_run_id)
		) {
			// Rejected admission records running to satisfy the NodeRun contract;
			// it never dispatches the body. Keep the exact status but qualify its label.
			label = "Running · input check";
		}
		const steps = lifecycles.get(run.node_run_id) ?? [];
		steps.push({
			id: `event:${fact.event_seq}`,
			kind,
			status: fact.status,
			label,
			occurred_at: fact.occurred_at,
			event_seq: fact.event_seq,
			...(fact.guard_id ? { guard_id: fact.guard_id } : {}),
		});
		lifecycles.set(run.node_run_id, steps);
	}
	for (const [nodeRunId, steps] of lifecycles) lifecycles.set(nodeRunId, foldRunningSteps(steps));
	for (const run of input.runs) {
		if (!lifecycles.has(run.node_run_id))
			lifecycles.set(run.node_run_id, currentNodeLifecycle(run));
	}
	return lifecycles;
}

/**
 * One attempt's stretch of work is one Running step: after the first running, the internal waits
 * (tool, spawned Agent, FlowRun) and the `ready` the NodeRun passes through after each of them
 * are part of it. Waiting for the user, a pause or the
 * end closes the stretch; the next running starts a new one. Guard, input and branch steps stay.
 */
export function foldRunningSteps(steps: FlowRunNodeLifecycleStepDTO[]): FlowRunNodeLifecycleStepDTO[] {
	const folded: FlowRunNodeLifecycleStepDTO[] = [];
	let started = false;
	let running = false;
	for (const step of steps) {
		if (step.kind !== "status") {
			folded.push(step);
			continue;
		}
		const shown = displayRunStatus(step.status, { started });
		if (step.status === "running") started = true;
		if (shown !== "running") {
			running = false;
			folded.push(step);
			continue;
		}
		if (running) continue;
		running = true;
		folded.push(step.status === "running" ? step : { ...step, status: "running", label: "Running" });
	}
	return folded;
}

/** A row without history proves its current state, never hypothetical stages. */
export function currentNodeLifecycle(
	run: NodeRunRow,
): FlowRunNodeLifecycleStepDTO[] {
	const status = displayRunStatus(run.status, { started: Boolean(run.started_at) });
	return [
		{
			id: `node:${run.node_run_id}:status`,
			kind: "status",
			status,
			label: statusLabel(status),
			...(run.terminal_at ? { occurred_at: run.terminal_at } : {}),
		},
	];
}

function statusLabel(status: string): string {
	// A tool call, a spawned Agent or a FlowRun is the node's own work: people see Running.
	if (displayRunStatus(status) === "running") return "Running";
	return status.charAt(0).toUpperCase() + status.slice(1).replaceAll("_", " ");
}

function guardLabel(guardId: string | null): string {
	switch (guardId) {
		case "incoming_contract":
			return "Incoming contract";
		case "input_guard":
			return "Input guard";
		case "output_guard":
			return "Output guard";
		default:
			return "Guard";
	}
}
