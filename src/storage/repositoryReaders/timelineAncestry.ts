import type {
	StoredTimelineEvent,
	TimelineEventAncestry,
	TimelineEventSubject,
} from "./timelineTypes";
import { TimelineReadError } from "./timelineTypes";
import type { StorageTransaction, StorageReader } from "../types";

/**
 * Resolves immutable relational ownership for one normalized Event. All reads
 * stay inside the caller's fixed-S SQLite transaction; body and mutable
 * lifecycle fields deliberately do not belong to this owner.
 */
export function resolveTimelineAncestry(
	tx: StorageReader,
	subject: TimelineEventSubject,
	snapshotEventSeq: number,
): TimelineEventAncestry {
	const base = { session_id: tx.session.session_id };
	if (subject.kind === "operation") {
		return {
			...base,
			...resolveOperationAncestry(tx, subject.operation_id, snapshotEventSeq),
		};
	}
	const id = subject.subject_id;
	switch (subject.kind) {
  case "runtime_epoch": return base;
		case "flow_run":
			return { ...base, ...resolveFlowRunAncestry(tx, id, snapshotEventSeq) };
		case "node_run":
			return { ...base, ...resolveNodeAncestry(tx, id, snapshotEventSeq) };
		case "node_result": {
			const row = requiredOwnerRow<{ node_run_id: string }>(
				tx,
				"SELECT node_run_id FROM node_results WHERE node_result_id=?",
				id,
				"NodeResult",
			);
			return {
				...base,
				...resolveNodeAncestry(tx, row.node_run_id, snapshotEventSeq),
				node_result_id: id,
			};
		}
		case "output_node_emission": {
			const row = requiredOwnerRow<{ source_node_result_id: string }>(
				tx,
				`SELECT source_node_result_id FROM output_node_emissions
				 WHERE output_node_run_id=?`,
				id,
				"OutputNodeEmission",
			);
			return {
				...base,
				...resolveNodeAncestry(tx, id, snapshotEventSeq),
				node_result_id: row.source_node_result_id,
				output_node_run_id: id,
			};
		}
		case "guard_check": {
			const row = requiredOwnerRow<{ node_run_id: string }>(
				tx,
				"SELECT node_run_id FROM guard_checks WHERE guard_check_id=?",
				id,
				"GuardCheck",
			);
			return {
				...base,
				...resolveNodeAncestry(tx, row.node_run_id, snapshotEventSeq),
				guard_check_id: id,
			};
		}
		case "guard_policy_decision": {
			const row = requiredOwnerRow<{ node_run_id: string }>(
				tx,
				"SELECT node_run_id FROM guard_policy_decisions WHERE policy_decision_id=?",
				id,
				"GuardPolicyDecision",
			);
			return {
				...base,
				...resolveNodeAncestry(tx, row.node_run_id, snapshotEventSeq),
				policy_decision_id: id,
			};
		}
		case "turn":
			return { ...base, ...resolveTurnAncestry(tx, id, snapshotEventSeq) };
		case "command":
			return { ...base, ...resolveCommandAncestry(tx, id, snapshotEventSeq) };
		case "input_request":
			return {
				...base,
				...resolveInputRequestAncestry(tx, id, snapshotEventSeq),
			};
		case "graph":
			requiredOwnerRow(
				tx,
				"SELECT graph_id FROM graphs WHERE graph_id=?",
				id,
				"Graph",
			);
			return { ...base, graph_id: id };
		case "graph_snapshot": {
			const row = requiredOwnerRow<{ graph_id: string }>(
				tx,
				"SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id=?",
				id,
				"GraphSnapshot",
			);
			return { ...base, graph_id: row.graph_id, graph_snapshot_id: id };
		}
		case "conversation": {
			const row = requiredOwnerRow<{ owner_actor_id: string | null }>(
				tx,
				"SELECT owner_actor_id FROM conversations WHERE conversation_id=?",
				id,
				"Conversation",
			);
			return {
				...base,
				conversation_id: id,
				...(row.owner_actor_id ? { actor_id: row.owner_actor_id } : {}),
			};
		}
		case "conversation_item": {
			const row = requiredOwnerRow<{
				conversation_id: string;
				producer_turn_id: string | null;
			}>(
				tx,
				`SELECT conversation_id, producer_turn_id
				 FROM conversation_items WHERE item_id=?`,
				id,
				"ConversationItem",
			);
			return {
				...base,
				...(row.producer_turn_id
					? resolveTurnAncestry(tx, row.producer_turn_id, snapshotEventSeq)
					: { conversation_id: row.conversation_id }),
				item_id: id,
			};
		}
		case "actor":
			requiredOwnerRow(
				tx,
				"SELECT actor_id FROM actors WHERE actor_id=?",
				id,
				"Actor",
			);
			return { ...base, actor_id: id };
		case "artifact":
			requiredOwnerRow(
				tx,
				"SELECT artifact_id FROM artifacts WHERE artifact_id=?",
				id,
				"Artifact",
			);
			return { ...base, artifact_id: id };
	}
}

/** Adds immutable identities carried by strict normalized payloads. */
export function resolveTimelineEventLocators(
	tx: StorageReader,
	event: Omit<StoredTimelineEvent, "ancestry">,
	ancestry: TimelineEventAncestry,
): Omit<TimelineEventAncestry, "session_id"> {
	if (
		event.event_type === "graph.created" ||
		event.event_type === "graph.snapshot_selected"
	) {
		const graphSnapshotId = requiredString(
			event.payload[
				event.event_type === "graph.created"
					? "selected_snapshot_id"
					: "graph_snapshot_id"
			],
			"GraphSnapshot locator",
		);
		const snapshot = requiredOwnerRow<{ graph_id: string }>(
			tx,
			"SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id=?",
			graphSnapshotId,
			"GraphSnapshot",
		);
		if (snapshot.graph_id !== ancestry.graph_id) {
			throw ownerMismatch(
				`GraphSnapshot ${graphSnapshotId} does not belong to Graph ${ancestry.graph_id}.`,
			);
		}
		return { graph_snapshot_id: graphSnapshotId };
	}
	if (event.event_type === "turn.interrupted_retried") {
		const retryTurnId = requiredString(
			event.payload.retry_turn_id,
			"retry Turn locator",
		);
		const retry = requiredOwnerRow<{
			conversation_id: string;
			retry_of_turn_id: string | null;
		}>(
			tx,
			"SELECT conversation_id, retry_of_turn_id FROM turns WHERE turn_id=?",
			retryTurnId,
			"Retry Turn",
		);
		if (
			retry.retry_of_turn_id !== ancestry.turn_id ||
			retry.conversation_id !== ancestry.conversation_id
		) {
			throw ownerMismatch(
				`Retry Turn ${retryTurnId} does not continue interrupted Turn ${ancestry.turn_id}.`,
			);
		}
		return { result_turn_id: retryTurnId };
	}
	if (event.event_type === "conversation_item.artifact_linked") {
		const artifactLinkId = event.payload.artifact_link_id;
		if (!Number.isSafeInteger(artifactLinkId) || Number(artifactLinkId) <= 0) {
			throw contractError(
				"Event artifact link locator must be a positive integer.",
			);
		}
		const link = requiredOwnerRow<{
			artifact_id: string;
			conversation_item_id: string | null;
			role: string;
		}>(
			tx,
			`SELECT artifact_id, conversation_item_id, role
			 FROM artifact_links WHERE artifact_link_id=?`,
			Number(artifactLinkId),
			"ArtifactLink",
		);
		if (link.conversation_item_id !== ancestry.item_id) {
			throw ownerMismatch(
				`ArtifactLink ${artifactLinkId} does not belong to ConversationItem ${ancestry.item_id}.`,
			);
		}
		return {
			artifact_link_id: Number(artifactLinkId),
			artifact_id: link.artifact_id,
			artifact_role: link.role,
		};
	}
	return {};
}

export function requireFlowRunAtSnapshot(
	tx: StorageReader,
	flowRunId: string,
	snapshotEventSeq: number,
): void {
	try {
		resolveFlowRunAncestry(tx, flowRunId, snapshotEventSeq);
	} catch (error) {
		if (
			error instanceof TimelineReadError &&
			(error.code === "timeline_event_owner_missing" ||
				error.code === "timeline_flow_run_not_found")
		) {
			throw new TimelineReadError(
				"timeline_flow_run_not_found",
				error.message,
			);
		}
		throw error;
	}
}

function resolveFlowRunAncestry(
	tx: StorageReader,
	flowRunId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	const row = requiredOwnerRow<{
		graph_snapshot_id: string;
		graph_id: string;
	}>(
		tx,
		`SELECT flow.graph_snapshot_id, snapshot.graph_id
		 FROM flow_runs flow
		 JOIN graph_snapshots snapshot
		   ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
		 WHERE flow.flow_run_id=?`,
		flowRunId,
		"FlowRun",
	);
	const created = tx.sqlite
		.prepare(
			`SELECT 1 AS found FROM events
			 WHERE event_type='flow_run.created' AND subject_kind='flow_run'
			   AND subject_id=? AND event_seq<=? LIMIT 1`,
		)
		.get(flowRunId, snapshotEventSeq);
	if (created == null) {
		throw new TimelineReadError(
			"timeline_event_owner_missing",
			`FlowRun did not exist at snapshot ${snapshotEventSeq}: ${flowRunId}`,
		);
	}
	return {
		graph_id: row.graph_id,
		graph_snapshot_id: row.graph_snapshot_id,
		flow_run_id: flowRunId,
	};
}

function resolveNodeAncestry(
	tx: StorageReader,
	nodeRunId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	const row = requiredOwnerRow<{
		flow_run_id: string;
		graph_node_id: string;
		attempt: number;
	}>(
		tx,
		"SELECT flow_run_id, graph_node_id, attempt FROM node_runs WHERE node_run_id=?",
		nodeRunId,
		"NodeRun",
	);
	return {
		...resolveFlowRunAncestry(tx, row.flow_run_id, snapshotEventSeq),
		node_run_id: nodeRunId,
		graph_node_id: row.graph_node_id,
		node_attempt: row.attempt,
	};
}

function resolveTurnAncestry(
	tx: StorageReader,
	turnId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	const row = requiredOwnerRow<{
		conversation_id: string;
		actor_id: string | null;
		node_run_id: string | null;
	}>(
		tx,
		"SELECT conversation_id, actor_id, node_run_id FROM turns WHERE turn_id=?",
		turnId,
		"Turn",
	);
	return {
		...(row.node_run_id
			? resolveNodeAncestry(tx, row.node_run_id, snapshotEventSeq)
			: {}),
		conversation_id: row.conversation_id,
		turn_id: turnId,
		...(row.actor_id ? { actor_id: row.actor_id } : {}),
	};
}

function resolveInputRequestAncestry(
	tx: StorageReader,
	inputRequestId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	requiredOwnerRow(
		tx,
		"SELECT input_request_id FROM input_requests WHERE input_request_id=?",
		inputRequestId,
		"InputRequest",
	);
	return {
		...resolveToolInvocationAncestry(tx, inputRequestId, snapshotEventSeq),
		input_request_id: inputRequestId,
		operation_id: inputRequestId,
	};
}

function resolveCommandAncestry(
	tx: StorageReader,
	commandId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	const row = requiredOwnerRow<CommandOwnerRow>(
		tx,
		`SELECT command_id, target_graph_id, target_graph_snapshot_id,
		        target_conversation_id, target_turn_id, target_flow_run_id,
		        target_input_request_id,
		        applied_turn_id, applied_flow_run_id
		 FROM commands WHERE command_id=?`,
		commandId,
		"Command",
	);
	const targetCandidates: Array<Omit<TimelineEventAncestry, "session_id">> = [];
	if (row.target_flow_run_id) {
		targetCandidates.push(
			resolveFlowRunAncestry(tx, row.target_flow_run_id, snapshotEventSeq),
		);
	}
	if (row.target_input_request_id) {
		targetCandidates.push(
			resolveInputRequestAncestry(
				tx,
				row.target_input_request_id,
				snapshotEventSeq,
			),
		);
	}
	if (row.target_turn_id) {
		targetCandidates.push(
			resolveTurnAncestry(tx, row.target_turn_id, snapshotEventSeq),
		);
	}
	const appliedAtSnapshot = commandAppliedAtSnapshot(
		tx,
		commandId,
		snapshotEventSeq,
	);
	const resultCandidates: Array<Omit<TimelineEventAncestry, "session_id">> = [];
	if (appliedAtSnapshot && row.applied_flow_run_id) {
		resultCandidates.push(
			resolveFlowRunAncestry(tx, row.applied_flow_run_id, snapshotEventSeq),
		);
	}
	if (appliedAtSnapshot && row.applied_turn_id) {
		resultCandidates.push(
			resolveTurnAncestry(tx, row.applied_turn_id, snapshotEventSeq),
		);
	}
	const targetAncestry = mergeAncestries(
		targetCandidates,
		`Command ${commandId} target`,
	);
	const resultAncestry = mergeAncestries(
		resultCandidates,
		`Command ${commandId} result`,
	);
	// A control/recovery Command belongs to the owner it operates on. Commands
	// without such a target (FlowRun and ordinary message admission) belong to
	// the fresh owner they create once command.applied is inside S.
	const selected =
		targetCandidates.length > 0 ? targetAncestry : resultAncestry;
	if (
		row.target_graph_id &&
		selected.graph_id &&
		row.target_graph_id !== selected.graph_id
	) {
		throw ownerMismatch(
			`Command ${commandId} points at contradictory Graph owners.`,
		);
	}
	if (
		row.target_graph_snapshot_id &&
		selected.graph_snapshot_id &&
		row.target_graph_snapshot_id !== selected.graph_snapshot_id
	) {
		throw ownerMismatch(
			`Command ${commandId} points at contradictory GraphSnapshot owners.`,
		);
	}
	if (
		row.target_conversation_id &&
		selected.conversation_id &&
		row.target_conversation_id !== selected.conversation_id
	) {
		throw ownerMismatch(
			`Command ${commandId} points at contradictory Conversation owners.`,
		);
	}
	return {
		...selected,
		...(row.target_graph_id ? { graph_id: row.target_graph_id } : {}),
		...(row.target_graph_snapshot_id
			? { graph_snapshot_id: row.target_graph_snapshot_id }
			: {}),
		...(row.target_conversation_id
			? { conversation_id: row.target_conversation_id }
			: {}),
		...(appliedAtSnapshot && row.applied_turn_id
			? { result_turn_id: row.applied_turn_id }
			: {}),
		...(appliedAtSnapshot && row.applied_flow_run_id
			? { result_flow_run_id: row.applied_flow_run_id }
			: {}),
		command_id: commandId,
	};
}

function resolveOperationAncestry(
	tx: StorageReader,
	operationId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	const operation = requiredOwnerRow<{
		operation_kind: "model" | "tool" | "typescript" | "shell";
	}>(
		tx,
		"SELECT operation_kind FROM operations WHERE operation_id=?",
		operationId,
		"Operation",
	);
	let ancestry: Omit<TimelineEventAncestry, "session_id">;
	if (operation.operation_kind === "model") {
		const row = requiredOwnerRow<{ turn_id: string }>(
			tx,
			"SELECT turn_id FROM model_calls WHERE model_call_id=?",
			operationId,
			"ModelCall",
		);
		ancestry = resolveTurnAncestry(tx, row.turn_id, snapshotEventSeq);
	} else if (operation.operation_kind === "tool") {
		ancestry = resolveToolInvocationAncestry(
			tx,
			operationId,
			snapshotEventSeq,
		);
		if (
			tx.sqlite
				.prepare(
					`SELECT 1 AS found
					 FROM input_requests request
					 WHERE request.input_request_id=?
					   AND EXISTS (
					     SELECT 1 FROM events created
					     WHERE created.event_type='input_request.created'
					       AND created.subject_kind='input_request'
					       AND created.subject_id=request.input_request_id
					       AND created.event_seq<=?
					   )`,
				)
				.get(operationId, snapshotEventSeq) != null
		) {
			ancestry = { ...ancestry, input_request_id: operationId };
		}
	} else if (operation.operation_kind === "typescript") {
		const row = requiredOwnerRow<{ node_run_id: string }>(
			tx,
			`SELECT node_run_id FROM typescript_executions
			 WHERE typescript_execution_id=?`,
			operationId,
			"TypeScriptExecution",
		);
		ancestry = resolveNodeAncestry(tx, row.node_run_id, snapshotEventSeq);
	} else if (operation.operation_kind === "shell") {
		const row = requiredOwnerRow<{ origin_tool_invocation_id: string }>(
			tx,
			"SELECT origin_tool_invocation_id FROM shell_processes WHERE process_ref=?",
			operationId,
			"ShellProcess",
		);
		ancestry = resolveToolInvocationAncestry(
			tx,
			row.origin_tool_invocation_id,
			snapshotEventSeq,
		);
	} else {
		throw ownerMismatch(`Operation ${operationId} has an unsupported kind.`);
	}
	return {
		...ancestry,
		operation_id: operationId,
		operation_kind: operation.operation_kind,
	};
}

function resolveToolInvocationAncestry(
	tx: StorageReader,
	toolInvocationId: string,
	snapshotEventSeq: number,
): Omit<TimelineEventAncestry, "session_id"> {
	const row = requiredOwnerRow<{
		source_model_call_id: string | null;
		direct_turn_id: string | null;
		direct_node_run_id: string | null;
	}>(
		tx,
		`SELECT source_model_call_id, direct_turn_id, direct_node_run_id
		 FROM tool_invocations WHERE tool_invocation_id=?`,
		toolInvocationId,
		"ToolInvocation",
	);
	if (row.direct_node_run_id) {
		return resolveNodeAncestry(tx, row.direct_node_run_id, snapshotEventSeq);
	}
	if (row.direct_turn_id) {
		return resolveTurnAncestry(tx, row.direct_turn_id, snapshotEventSeq);
	}
	if (row.source_model_call_id) {
		const model = requiredOwnerRow<{ turn_id: string }>(
			tx,
			"SELECT turn_id FROM model_calls WHERE model_call_id=?",
			row.source_model_call_id,
			"ModelCall",
		);
		return resolveTurnAncestry(tx, model.turn_id, snapshotEventSeq);
	}
	throw ownerMismatch(`ToolInvocation ${toolInvocationId} has no owner.`);
}

function commandAppliedAtSnapshot(
	tx: StorageReader,
	commandId: string,
	snapshotEventSeq: number,
): boolean {
	return (
		tx.sqlite
			.prepare(
				`SELECT 1 AS found FROM events
				 WHERE event_type='command.applied' AND subject_kind='command'
				   AND subject_id=? AND event_seq<=? LIMIT 1`,
			)
			.get(commandId, snapshotEventSeq) != null
	);
}

function requiredOwnerRow<T>(
	tx: StorageReader,
	sql: string,
	id: string | number,
	label: string,
): T {
	const row = tx.sqlite.prepare(sql).get(id) as T | null | undefined;
	if (row == null) {
		throw new TimelineReadError(
			"timeline_event_owner_missing",
			`${label} owner not found: ${id}`,
		);
	}
	return row;
}

function mergeAncestries(
	candidates: Array<Omit<TimelineEventAncestry, "session_id">>,
	label: string,
): Omit<TimelineEventAncestry, "session_id"> {
	const result: Record<string, string | number> = {};
	for (const candidate of candidates) {
		for (const [key, value] of Object.entries(candidate)) {
			if (value === undefined) continue;
			if (result[key] !== undefined && result[key] !== value) {
				throw ownerMismatch(
					`${label} resolves to contradictory ${key} owners.`,
				);
			}
			result[key] = value;
		}
	}
	return result;
}

function requiredString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw contractError(`Event ${label} must be a non-empty string.`);
	}
	return value;
}

function contractError(message: string): TimelineReadError {
	return new TimelineReadError("timeline_event_contract_invalid", message);
}

function ownerMismatch(message: string): TimelineReadError {
	return new TimelineReadError("timeline_event_owner_mismatch", message);
}

type CommandOwnerRow = {
	command_id: string;
	target_graph_id: string | null;
	target_graph_snapshot_id: string | null;
	target_conversation_id: string | null;
	target_turn_id: string | null;
	target_flow_run_id: string | null;
	target_input_request_id: string | null;
	applied_turn_id: string | null;
	applied_flow_run_id: string | null;
};
