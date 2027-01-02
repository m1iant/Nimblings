import { lookupWorkspaceStoragePaths } from "../../config";
import { nodeUserInterruptBoundarySql } from "../flowRuns/flowReopenPolicy";
import { readOpenNodeConversationInterruptsSync } from "../flowRuns/nodeConversationInterrupt";
import { holdReopenedQueuesInTx, readLatestEndedRuntimeCutsSync, readRuntimeTurnCutSync } from "./sessionRuntimeLifecycle";
import { markReopenedNodeInterruptsInTx } from "../flowRuns/nodeConversationInterrupt";
import { pruneStagedInputUploads } from "../commands/inputUploadStaging";
import { readdirSync, lstatSync, rmSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { shellBackgroundCallSql, type JsonValue } from "../../core";
import {
	terminalizeOperation,
} from "../operations/operationWriter";
import {
	completeModelCallInTx,
} from "../operations/modelCallWriter";
import {
	completeToolInvocationInTx,
} from "../operations/toolInvocationWriter";
import {
	recomposeExecutionDependenciesInTx,
	namedAgentTurnHasExactRetryBoundaryInTx,
	pauseFlowRunAtSafeBoundaryInTx,
	settleFlowRunPauseWithParkedReadyNodesInTx,
} from "./executionDependencyFactOwner";
import { settleManagedShellInTx } from "../operations/executionArtifactFactOwner";
import { insertEventInTx } from "../eventInsert";
import { isNamedAgentTurnSync, namedAgentTurnSql } from "../conversations/namedAgentTurn";
import { TURN_STOPPED_BY_HOST_RESTART } from "../conversations/turnTerminalDiagnostics";
import { readOpenDetachedShellCalls } from "../operations/toolDetachmentFactOwner";
import { readReopenFlowRunItem, readReopenHoldItem, readReopenNodeItem, readReopenOwedNoticeItems,
	readReopenQuestionItem, readReopenTurnItem, readReopenUnknownItem } from "../reopening/reopenReportFacts";
import type { FrozenReopenReportItem } from "../reopening/reopenReportSchemas";
import type { SessionDbHandle, StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";

const TERMINAL_TURN_STATUSES = new Set([
	"completed",
	"failed",
	"cancelled",
	"interrupted",
]);
const TERMINAL_FLOW_STATUSES = new Set([
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
]);

export type StartupRecoveryResult = {
	observedAt: string;
	crashedOperationIds: string[];
	interruptedTurnIds: string[];
	interruptedNodeRunIds: string[];
	interruptedFlowRunIds: string[];
	captainTurnIds: string[];
	agentTurnIds: string[];
	flowRunIds: string[];
	waitingInputRequestIds: string[];
	removedArtifactStagingPaths: string[];
	/** Observation only; populated for the product startup report, never scheduling authority. */
	reopenReportItems?: FrozenReopenReportItem[];
};

/**
 * Fresh Session startup recovery. This is intentionally idempotent and owns
 * no durable runtime identity: the operating-system lifetime lock serializes
 * the one startup pass for an open Session.
 */
export function recoverSessionStartup(input: {
	db: SessionDbHandle;
	now?: () => string;
	observeReopenReport?: boolean;
}): StartupRecoveryResult {
	const observedAt = input.now?.() ?? new Date().toISOString();
	const recovered = immediate(input.db, (tx) =>
		recoverFactsInTx(tx, observedAt, input.observeReopenReport),
	);
	const removedArtifactStagingPaths = [...cleanupArtifactStagingFiles(input.db), ...pruneStagedInputUploads(input.db)];
	return { observedAt, ...recovered, removedArtifactStagingPaths };
}

function recoverFactsInTx(
	tx: StorageTransaction,
	at: string,
	observeReopenReport = false,
): Omit<
	StartupRecoveryResult,
	"observedAt" | "removedArtifactStagingPaths"
> {
	const epochCut = tx.sqlite.prepare(`SELECT epoch.epoch_id,cut.event_seq,cut.payload_json FROM session_runtime_epochs epoch
 JOIN events cut ON cut.event_seq=COALESCE(epoch.close_started_event_seq,epoch.ended_event_seq)
 WHERE epoch.ended_event_seq IS NOT NULL ORDER BY epoch.opened_event_seq DESC LIMIT 1`).get() as
		{epoch_id: string; event_seq: number; payload_json: string} | undefined;
	const sampledNodeIds: string[] = epochCut ? JSON.parse(epochCut.payload_json).node_run_ids : [];
	const cutNodes = new Set(sampledNodeIds);
	// Freeze the exact latest Interrupt before unknown-operation settlement changes any owner rows.
	const userInterrupts = readOpenNodeConversationInterruptsSync(tx, { includePausedPrepared: true });
	const userTurns = new Set(userInterrupts.flatMap(fact => fact.turn_ids));
	const userOperations = new Set(userInterrupts.flatMap(fact => fact.operations.map(op => op.operation_id)));
	const userNodes = new Set((tx.sqlite.prepare(`SELECT n.node_run_id FROM node_runs n WHERE ${nodeUserInterruptBoundarySql("n.node_run_id")}`).all() as { node_run_id: string }[]).map(row => row.node_run_id));
	const crashedOperationIds = new Set<string>();
	const interruptedTurnIds = new Set<string>();
	const interruptedNodeRunIds = new Set<string>();
	const interruptedFlowRunIds = new Set<string>();
	const turnsToInterrupt = new Set<string>();
	// Epoch membership was frozen before shutdown/Kill cleanup. Fence every still-live
	// sampled named owner and background round, including a gap with no active operation.
	const sampledTurns = readLatestEndedRuntimeCutsSync(tx);
	for (const row of sampledTurns) {
		if (tx.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=? AND status NOT IN ('completed','failed','cancelled','interrupted')").get(row.turn_id)
			&& (isNamedAgentTurnSync(tx, row.turn_id) || readAgentSpawnAncestor(tx, row.turn_id)?.mode === "background")) turnsToInterrupt.add(row.turn_id);
	}


	const reattachable = new Set([
		...readReattachableCaptainFlowRuns(tx).filter(run => !readRuntimeTurnCutSync(tx, run.turn_id)).map((run) => run.tool_invocation_id),
		// A shell call the user moved to the background whose result was not stored yet is settled once as moved by the host after
		// startup (settleDetachedShellCalls), never crashed here.
		...readOpenDetachedShellCalls(tx).map((call) => call.tool_invocation_id),
	]);
	const unsettled = readUnsettledOperations(tx);
	for (const operation of unsettled) {
		if (operation.input_request_status === "pending") continue;
		if (operation.agent_child_turn_id) continue;
		// An admitted Captain graph.run keeps waiting on its exact Command and Flow;
		// the host re-attaches that wait after startup and hands back one result.
		if (reattachable.has(operation.operation_id)) continue;
		crashOperationUnknownInTx(tx, operation, at);
		crashedOperationIds.add(operation.operation_id);
		// A background command belongs to no Turn, so its loss takes down none: not Captain's, not a Teammate's direct chat, not a task a
		// Teammate works on for whoever delegated it. Such a Turn is carried on by a call recovery kept open, or continued by startup
		// recovery itself (readRecoverableCaptainTurnIds, readRecoverableAgentTurnIds), or interrupted by other foreground work of its own
		// that crashed (that operation adds the Turn itself). Only the background command is spared this way, no other operation.
		if (operation.background_process === 1) continue;
		if (userOperations.has(operation.operation_id) || (operation.turn_id && userTurns.has(operation.turn_id))) continue;
		if (operation.turn_id && (!operation.node_run_id || cutNodes.has(operation.node_run_id))) turnsToInterrupt.add(operation.turn_id);
	}

	// A child Agent whose external work became unknown cannot leave its source
	// AgentSpawn Tool and parent Turn waiting forever. Walk the durable spawn
	// lineage outward: every nonterminal spawn becomes the same exact unknown
	// boundary and every owning parent is fenced as an ancestor.
	for (const childTurnId of turnsToInterrupt) {
		const ancestor = readAgentSpawnAncestor(tx, childTurnId);
		// A background spawn's call already ended and its caller does not wait: the
		// child alone is interrupted, and its caller later receives that as a notice.
		if (!ancestor || ancestor.mode === "background" || userTurns.has(ancestor.parent_turn_id)) continue;
		const spawnOperation = readUnsettledOperations(tx).find(
			(operation) => operation.operation_id === ancestor.agent_spawn_id,
		);
		if (spawnOperation) {
			crashOperationUnknownInTx(tx, spawnOperation, at);
			crashedOperationIds.add(spawnOperation.operation_id);
		}
		turnsToInterrupt.add(ancestor.parent_turn_id);
	}

	// A host fence ends only its sampled attempt. Sibling questions, completed branches
	// and user-Interrupt cleanup closures keep their own identities and owner facts.
	const retryMembers = new Map<string, string[]>();
	for (const nodeId of sampledNodeIds) {
		if (userNodes.has(nodeId)) continue;
		const node = tx.sqlite.prepare(`SELECT n.flow_run_id,n.status FROM node_runs n JOIN flow_runs f ON f.flow_run_id=n.flow_run_id
 WHERE n.node_run_id=? AND f.status NOT IN ('succeeded','failed','cancelled','interrupted')`).get(nodeId) as {flow_run_id: string; status: string} | undefined;
		if (!node || ["succeeded","failed","cancelled","interrupted"].includes(node.status)) continue;
		const turns = tx.sqlite.prepare("SELECT turn_id FROM turns WHERE node_run_id=? AND status NOT IN ('completed','failed','cancelled','interrupted') ORDER BY turn_ordinal").all(nodeId) as {turn_id: string}[];
		for (const turn of turns) interruptStandaloneTurnInTx(tx, turn.turn_id, at, { crashedOperationIds, interruptedTurnIds });
		tx.sqlite.prepare("UPDATE node_runs SET status='interrupted',error_json=NULL,terminal_at=? WHERE node_run_id=?").run(at,nodeId);
		insertEventInTx(tx, {event_type:"node_run.terminal",subject_kind:"node_run",subject_id:nodeId,occurred_at:at,
			...(epochCut ? {caused_by_event_seq:epochCut.event_seq} : {}),payload:{status:"interrupted"}});
		interruptedNodeRunIds.add(nodeId);
		if (epochCut) retryMembers.set(node.flow_run_id, [...(retryMembers.get(node.flow_run_id) ?? []),nodeId]);
	}
	for (const turnId of turnsToInterrupt) {
		if (!userTurns.has(turnId)) interruptStandaloneTurnInTx(tx, turnId, at, { crashedOperationIds, interruptedTurnIds });
	}

	// Recompose only the surviving wait owners. waiting_input remains pending;
	// settled Agent/Tool children create a new durable ready boundary.
	const survivingTurns = tx.sqlite
		.prepare(`
			SELECT turn_id FROM turns
			WHERE status IN ('waiting_input','waiting_agent','waiting_tool')
			ORDER BY ready_event_seq, turn_id
		`)
		.all() as Array<{ turn_id: string }>;
	for (const turn of survivingTurns) {
		recomposeExecutionDependenciesInTx(tx, { turn_id: turn.turn_id }, at);
	}
	markReopenedNodeInterruptsInTx(tx, at);
	pauseReopenedFlowRunsInTx(tx, at, epochCut, retryMembers, interruptedFlowRunIds);
	// Some close owners already fenced the Turn; its immutable terminal remains.
	for (const row of sampledTurns) {
		if (tx.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=? AND status='interrupted'").get(row.turn_id)) recordRetryableBoundaryInTx(tx, row.turn_id, at);
	}
	const heldCommandIds = holdReopenedQueuesInTx(tx, at);
	const waitingInputRequestIds = (tx.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending' ORDER BY input_request_id").all() as { input_request_id: string }[]).map(row => row.input_request_id);
	let reopenReportItems: FrozenReopenReportItem[] | undefined;
	if (observeReopenReport) {
		const turns = new Set([...interruptedTurnIds, ...sampledTurns.map(row => row.turn_id)]);
		reopenReportItems = [
			...[...turns].map(id => readReopenTurnItem(tx, id)),
			...[...interruptedNodeRunIds].map(id => readReopenNodeItem(tx, id)),
			...[...interruptedFlowRunIds].map(id => readReopenFlowRunItem(tx, id)),
			...heldCommandIds.map(id => readReopenHoldItem(tx, id)),
			...[...crashedOperationIds].map(id => readReopenUnknownItem(tx, id)),
			...waitingInputRequestIds.map(id => readReopenQuestionItem(tx, id)),
		].filter((item): item is FrozenReopenReportItem => Boolean(item));
		const spawns = new Set(reopenReportItems.flatMap(item => item.ids.agent_spawn_id ? [item.ids.agent_spawn_id] : []));
		reopenReportItems.push(...readReopenOwedNoticeItems(tx).filter(item =>
			(item.ids.operation_id && crashedOperationIds.has(item.ids.operation_id)) ||
			(item.ids.agent_spawn_id && spawns.has(item.ids.agent_spawn_id))));
	}

	return {
		crashedOperationIds: [...crashedOperationIds].sort(),
		interruptedTurnIds: [...interruptedTurnIds].sort(),
		interruptedNodeRunIds: [...interruptedNodeRunIds].sort(),
		interruptedFlowRunIds: [...interruptedFlowRunIds].sort(),
		captainTurnIds: readRecoverableCaptainTurnIds(tx),
		agentTurnIds: readRecoverableAgentTurnIds(tx),
		// Reopening grants no Flow scheduling authority; only the user's Continue does.
		flowRunIds: [],
		waitingInputRequestIds,
		...(reopenReportItems ? { reopenReportItems } : {}),
	};
}

export type ReattachableCaptainFlowRun = {
	tool_invocation_id: string;
	turn_id: string;
	graph_id: string;
	/** graph.run: the admitted Run Command names the exact Flow. */
	tool_id: "tool:graph.run";
	command_id: string;
};

/**
 * Captain graph.run calls whose Run Command was durably admitted (queued or
 * applied) while the call and its Captain Turn are still unsettled. The Command
 * names the exact Flow, so a restart can keep waiting instead of guessing.
 */
export function readReattachableCaptainFlowRuns(source: {
	sqlite: StorageTransaction["sqlite"];
}): ReattachableCaptainFlowRun[] {
	const runs = source.sqlite
		.prepare(`
			SELECT 'tool:graph.run' AS tool_id, tool.tool_invocation_id, captain_turn.turn_id, command.command_id,
			       command.target_graph_id AS graph_id, operation.created_at
			FROM tool_invocations tool
			JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns captain_turn ON captain_turn.turn_id=call.turn_id
			JOIN actors actor ON actor.actor_id=captain_turn.actor_id AND actor.actor_kind='captain'
			JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
			JOIN commands command ON command.command_type='graph.run'
			  AND command.client_command_id='captain_run_' || captain_turn.turn_id || '_' || call.model_call_id || '_' || json_extract(source.json_body,'$.model_tool_call_id')
			WHERE tool.tool_id='tool:graph.run'
			  AND operation.operation_status IN ('starting','running')
			  AND captain_turn.status NOT IN ('completed','failed','cancelled','interrupted')
			  AND command.target_graph_id IS NOT NULL
		`)
		.all() as Array<ReattachableCaptainFlowRun & { created_at: string }>;
	return runs
		.sort((left, right) => left.created_at.localeCompare(right.created_at) || left.tool_invocation_id.localeCompare(right.tool_invocation_id))
		.map(({ created_at: ignoredCreated, ...run }) => run);
}

function readAgentSpawnAncestor(
	tx: StorageReader,
	childTurnId: string,
): { agent_spawn_id: string; parent_turn_id: string; mode: "foreground" | "background" } | undefined {
	return tx.sqlite
		.prepare(`
			SELECT spawn.agent_spawn_id, parent.turn_id AS parent_turn_id, spawn.mode
			FROM agent_spawns spawn
			JOIN tool_invocations tool
			  ON tool.tool_invocation_id=spawn.agent_spawn_id
			JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
			JOIN turns parent ON parent.turn_id=call.turn_id
			WHERE spawn.child_turn_id=?
		`)
		.get(childTurnId) as
		| { agent_spawn_id: string; parent_turn_id: string; mode: "foreground" | "background" }
		| undefined;
}

type UnsettledOperation = {
	operation_id: string;
	operation_kind: "model" | "tool" | "typescript" | "shell";
	turn_id: string | null;
	node_run_id: string | null;
	flow_run_id: string | null;
	input_request_status: string | null;
	agent_child_turn_id: string | null;
	/** A shell process whose starting call asked for a background command (or was moved to the background): it belongs to no Turn. */
	background_process: number;
};

function readUnsettledOperations(tx: StorageReader): UnsettledOperation[] {
	return tx.sqlite
		.prepare(`
			SELECT operation.operation_id, operation.operation_kind,
			       COALESCE(model_turn.turn_id, direct_turn.turn_id, shell_turn.turn_id)
			         AS turn_id,
			       COALESCE(model_turn.node_run_id, direct_turn.node_run_id,
			         tool.direct_node_run_id, execution.node_run_id,
			         shell_turn.node_run_id) AS node_run_id,
			       COALESCE(model_node.flow_run_id, direct_node.flow_run_id,
			         tool_node.flow_run_id, execution_node.flow_run_id,
			         shell_node.flow_run_id) AS flow_run_id,
			       request.status AS input_request_status,
			       spawn.child_turn_id AS agent_child_turn_id,
			       CASE WHEN shell.process_ref IS NOT NULL AND ${shellBackgroundCallSql("origin_call", "origin_tool")} THEN 1 ELSE 0 END AS background_process
			FROM operations operation
			LEFT JOIN model_calls call ON call.model_call_id=operation.operation_id
			LEFT JOIN turns model_turn ON model_turn.turn_id=call.turn_id
			LEFT JOIN node_runs model_node ON model_node.node_run_id=model_turn.node_run_id
			LEFT JOIN tool_invocations tool
			  ON tool.tool_invocation_id=operation.operation_id
			LEFT JOIN model_calls source_call
			  ON source_call.model_call_id=tool.source_model_call_id
			LEFT JOIN turns direct_turn
			  ON direct_turn.turn_id=COALESCE(source_call.turn_id, tool.direct_turn_id)
			LEFT JOIN node_runs direct_node ON direct_node.node_run_id=direct_turn.node_run_id
			LEFT JOIN node_runs tool_node ON tool_node.node_run_id=tool.direct_node_run_id
			LEFT JOIN input_requests request
			  ON request.input_request_id=tool.tool_invocation_id
			LEFT JOIN agent_spawns spawn ON spawn.agent_spawn_id=tool.tool_invocation_id
			LEFT JOIN typescript_executions execution
			  ON execution.typescript_execution_id=operation.operation_id
			LEFT JOIN node_runs execution_node
			  ON execution_node.node_run_id=execution.node_run_id
			LEFT JOIN shell_processes shell ON shell.process_ref=operation.operation_id
			LEFT JOIN tool_invocations origin_tool
			  ON origin_tool.tool_invocation_id=shell.origin_tool_invocation_id
			LEFT JOIN conversation_items origin_call ON origin_call.item_id=origin_tool.source_tool_call_item_id
			LEFT JOIN model_calls shell_call
			  ON shell_call.model_call_id=origin_tool.source_model_call_id
			LEFT JOIN turns shell_turn
			  ON shell_turn.turn_id=COALESCE(shell_call.turn_id, origin_tool.direct_turn_id)
			LEFT JOIN node_runs shell_node ON shell_node.node_run_id=COALESCE(
			  shell_turn.node_run_id, origin_tool.direct_node_run_id
			)
			WHERE operation.operation_status IN ('starting','running')
			ORDER BY operation.created_at, operation.operation_id
		`)
		.all() as UnsettledOperation[];
}

function crashOperationUnknownInTx(
	tx: StorageTransaction,
	operation: UnsettledOperation,
	at: string,
): void {
	const diagnostics = isUnadmittedCaptainFlowRun(tx, operation.operation_id)
		? captainFlowRunNotAdmitted(operation.operation_id)
		: operation.operation_kind === "tool" && movedToBackgroundBy(tx, operation.operation_id)
			? movedCallLost(operation.operation_id, movedToBackgroundBy(tx, operation.operation_id) as "user" | "handback")
			: recoveryUnknown(operation.operation_id);
	if (operation.operation_kind === "model") {
		completeModelCallInTx(tx, {
			model_call_id: operation.operation_id,
			outcome: "unknown",
			operation_status: "crashed",
			error: diagnostics,
			stop_reason: "unknown",
			terminal_at: at,
		});
		return;
	}
	if (operation.operation_kind === "tool") {
		completeToolInvocationInTx(tx, {
			tool_invocation_id: operation.operation_id,
			outcome: "unknown",
			operation_status: "crashed",
			error: diagnostics,
			detail: diagnostics,
			terminal_at: at,
		});
		return;
	}
	if (operation.operation_kind === "shell") {
		settleManagedShellInTx(tx, {
			process_ref: operation.operation_id,
			outcome: "unknown",
			diagnostics,
			terminal_at: at,
		});
		return;
	}
	const changed = tx.sqlite
		.prepare(`
			UPDATE typescript_executions SET diagnostics_json=?
			WHERE typescript_execution_id=? AND diagnostics_json IS NULL
		`)
		.run(stableJson(diagnostics), operation.operation_id);
	if (changed.changes !== 1) {
		throw new Error(
			`typescript_recovery_fenced: ${operation.operation_id}`,
		);
	}
	terminalizeOperation(tx, operation.operation_id, "unknown", at, "crashed");
}

function interruptStandaloneTurnInTx(
	tx: StorageTransaction,
	turnId: string,
	at: string,
	result: {
		crashedOperationIds: Set<string>;
		interruptedTurnIds: Set<string>;
	},
): void {
	const turn = tx.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | undefined;
	if (!turn || TERMINAL_TURN_STATUSES.has(turn.status)) return;
	for (const operation of readUnsettledOperations(tx).filter(
		(item) => item.turn_id === turnId,
	)) {
		if (operation.input_request_status === "pending") {
			cancelPendingInputForRecoveryInTx(tx, operation.operation_id, at);
			continue;
		}
		if (operation.agent_child_turn_id) {
			interruptStandaloneTurnInTx(tx, operation.agent_child_turn_id, at, result);
		}
		crashOperationUnknownInTx(tx, operation, at);
		result.crashedOperationIds.add(operation.operation_id);
	}
	interruptTurnRowInTx(tx, turnId, at);
	result.interruptedTurnIds.add(turnId);
}

function cancelPendingInputForRecoveryInTx(
	tx: StorageTransaction,
	inputRequestId: string,
	at: string,
): void {
	const diagnostics: JsonValue = {
		code: "process_loss_interrupted",
		message:
			"The process exited while this Tool was waiting for user input; the request was cancelled without an external result.",
		retryable: false,
		operation_id: inputRequestId,
	};
	completeToolInvocationInTx(tx, {
		tool_invocation_id: inputRequestId,
		outcome: "interrupted",
		error: diagnostics,
		terminal_at: at,
	});
	const cancelled = tx.sqlite
		.prepare(
			"UPDATE input_requests SET status='cancelled' WHERE input_request_id=? AND status='pending'",
		)
		.run(inputRequestId);
	if (cancelled.changes !== 1) {
		throw new Error(`input_request_recovery_fenced: ${inputRequestId}`);
	}
	insertEventInTx(tx, {
		event_type: "input_request.cancelled",
		subject_kind: "input_request",
		subject_id: inputRequestId,
		occurred_at: at,
		payload: {},
	});
}

function interruptTurnRowInTx(
	tx: StorageTransaction,
	turnId: string,
	at: string,
): void {
	const row = tx.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(turnId) as { status: string } | undefined;
	if (!row || TERMINAL_TURN_STATUSES.has(row.status)) return;
	const settled = tx.sqlite
		.prepare(`
			UPDATE turns SET status='interrupted', terminal_at=MAX(?,created_at,COALESCE(started_at,created_at))
			WHERE turn_id=?
			  AND status NOT IN ('completed','failed','cancelled','interrupted')
			RETURNING terminal_at
		`)
		.get(at, turnId) as { terminal_at: string } | undefined;
	if (!settled) {
		throw new Error(`turn_recovery_fenced: ${turnId}`);
	}
	insertEventInTx(tx, {
		event_type: "turn.terminal",
		subject_kind: "turn",
		subject_id: turnId,
		occurred_at: settled.terminal_at,
		payload: { status: "interrupted", stopped_by: TURN_STOPPED_BY_HOST_RESTART },
	});
	recordRetryableBoundaryInTx(tx, turnId, settled.terminal_at);
}

function recordRetryableBoundaryInTx(tx: StorageTransaction, turnId: string, at: string): void {
	const existing = tx.sqlite.prepare("SELECT 1 FROM events WHERE event_type='turn.interrupted_retryable' AND subject_kind='turn' AND subject_id=?").get(turnId);
	if (existing || !isNamedAgentTurnSync(tx, turnId) || !turnClosureIsRetryable(tx, turnId)) return;
	const cut = readRuntimeTurnCutSync(tx, turnId);
	insertEventInTx(tx, {
		event_type: "turn.interrupted_retryable", subject_kind: "turn", subject_id: turnId, occurred_at: at,
		...(cut ? { caused_by_event_seq: cut.event_seq } : {}),
		payload: cut ? { epoch_id: cut.epoch_id, boundary_kind: cut.boundary_kind } : {},
	});
}

function turnClosureIsRetryable(
	tx: StorageReader,
	turnId: string,
): boolean {
	return namedAgentTurnHasExactRetryBoundaryInTx(tx, turnId);
}

function readRecoverableCaptainTurnIds(tx: StorageReader): string[] {
	return (
		tx.sqlite
			.prepare(`
				SELECT turn_row.turn_id FROM commands command
				JOIN turns turn_row ON turn_row.turn_id=command.applied_turn_id
				JOIN actors actor ON actor.actor_id=turn_row.actor_id
				WHERE command.command_type IN (
				  'captain.send_message','turn.retry_interrupted','steer.retarget_as_queue','turn.interrupt_and_run'
				)
				  AND command.status='applied' AND actor.actor_kind='captain'
				  AND turn_row.status IN ('queued','running')
				ORDER BY turn_row.ready_event_seq, turn_row.turn_id
			`)
			.all() as Array<{ turn_id: string }>
	).map((row) => row.turn_id);
}

function readRecoverableAgentTurnIds(tx: StorageReader): string[] {
	return (
		tx.sqlite
			.prepare(`
				SELECT child.turn_id FROM turns child
				JOIN actors child_actor ON child_actor.actor_id=child.actor_id
				WHERE child.status IN ('queued','running')
				  AND (
				    EXISTS (SELECT 1 FROM agent_spawns spawn WHERE spawn.child_turn_id=child.turn_id)
				    -- A Teammate's direct chat Turn (Captain's are continued through readRecoverableCaptainTurnIds).
				    OR (child_actor.actor_kind='teammate' AND ${namedAgentTurnSql("child", "child_actor")})
				  )
				ORDER BY child.ready_event_seq, child.turn_id
			`)
			.all() as Array<{ turn_id: string }>
	).map((row) => row.turn_id);
}

/**
 * After a reopen nothing goes on by itself. Recovery above ends work with an
 * unknown outcome; every surviving Flow parks here, including completed and
 * user-interrupted node replies. Continue restores the same waiting boundary.
 */
function pauseReopenedFlowRunsInTx(tx: StorageTransaction, at: string,
	cut?: {epoch_id: string; event_seq: number}, members = new Map<string,string[]>(), collected?: Set<string>): void {
	const flowRuns = tx.sqlite.prepare(`
		SELECT flow.flow_run_id, flow.status FROM flow_runs flow
		WHERE flow.status IN ('queued','running','waiting_input','waiting_agent','waiting_tool','pausing')
		ORDER BY flow.created_at, flow.flow_run_id
	`).all() as Array<{ flow_run_id: string; status: string }>;
	for (const flowRun of flowRuns) {
		tx.sqlite.exec("SAVEPOINT startup_flow_pause");
		try {
			if (!cut) throw new Error(`flow_host_reopen_epoch_required: ${flowRun.flow_run_id}`);
			const reason = { reason: "host_reopen" as const, epoch_id:cut.epoch_id, retry_node_run_ids: members.get(flowRun.flow_run_id) ?? [] };
			if (flowRun.status === "pausing" && reason.retry_node_run_ids.length > 0)
				insertEventInTx(tx, {event_type:"flow_run.pausing",subject_kind:"flow_run",subject_id:flowRun.flow_run_id,occurred_at:at,
					...(cut ? {caused_by_event_seq:cut.event_seq} : {}),payload:reason});
			const paused = flowRun.status === "pausing" ? "pausing" : pauseFlowRunAtSafeBoundaryInTx(tx, flowRun.flow_run_id, at, reason, cut?.event_seq).status;
			if (paused === "pausing") settleFlowRunPauseWithParkedReadyNodesInTx(tx, flowRun.flow_run_id, at);
			if (tx.sqlite.prepare(`SELECT 1 FROM flow_runs f JOIN events e ON e.subject_kind='flow_run' AND e.subject_id=f.flow_run_id
			 WHERE f.flow_run_id=? AND f.status='paused' AND e.event_type='flow_run.paused'
			 AND json_extract(e.payload_json,'$.reason')='host_reopen' AND json_extract(e.payload_json,'$.epoch_id')=?`).get(flowRun.flow_run_id, cut.epoch_id)) collected?.add(flowRun.flow_run_id);
		} catch (error) {
			if (!(error instanceof Error) || (
				error.message !== `flow_pause_fenced: ${flowRun.flow_run_id}` &&
				error.message !== `flow_pause_not_safe: ${flowRun.flow_run_id}`
			)) throw error;
			// Keep this Flow retryable without undoing recovery or another Flow's pause.
			tx.sqlite.exec("ROLLBACK TO SAVEPOINT startup_flow_pause");
			console.warn(`Startup recovery could not pause Flow ${flowRun.flow_run_id}: ${error.message}`);
		} finally {
			tx.sqlite.exec("RELEASE SAVEPOINT startup_flow_pause");
		}
	}
}

/** Who moved a call to the background (the user's button or the caller's handback time), or undefined when it was not moved. */
function movedToBackgroundBy(tx: StorageReader, toolInvocationId: string): "user" | "handback" | undefined {
	const row = tx.sqlite.prepare("SELECT detached_by FROM tool_invocation_detachments WHERE tool_invocation_id=?").get(toolInvocationId) as { detached_by: "user" | "handback" } | null | undefined;
	return row?.detached_by;
}

/** A call the user moved to the background whose Turn recovery ends: say what is true of it, not the generic process-loss text. */
function movedCallLost(operationId: string, by: "user" | "handback"): JsonValue {
	return {
		code: "moved_call_lost_on_restart",
		message: (by === "handback"
			? "You set handback_seconds; the command was handed back to the background, but the host restarted before it was tracked."
			: "The user moved this call to the background, but the host restarted before its result was stored.")
			+ " It is no longer tracked: the process may still be running or may have ended, and no end notice will come. Nothing was rerun. Check its effects (files, output) before running it again.",
		retryable: false,
		operation_id: operationId,
	};
}

function recoveryUnknown(operationId: string): JsonValue {
	return {
		code: "process_loss_unknown",
		message:
			"The process exited before a trustworthy terminal result was stored; the external outcome is unknown and was not retried.",
		retryable: false,
		operation_id: operationId,
	};
}

function isUnadmittedCaptainFlowRun(
	tx: StorageReader,
	operationId: string,
): boolean {
	return Boolean(
		tx.sqlite
			.prepare(`
				SELECT 1 FROM tool_invocations tool
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id
				JOIN turns captain_turn ON captain_turn.turn_id=call.turn_id
				JOIN actors actor ON actor.actor_id=captain_turn.actor_id AND actor.actor_kind='captain'
				JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
				WHERE tool.tool_invocation_id=? AND tool.tool_id='tool:graph.run'
				  AND NOT EXISTS (
				    SELECT 1 FROM commands command WHERE command.command_type='graph.run'
				      AND command.client_command_id='captain_run_' || captain_turn.turn_id || '_' || call.model_call_id || '_' || json_extract(source.json_body,'$.model_tool_call_id')
				  )
			`)
			.get(operationId),
	);
}

/** Only a Captain graph.run whose Run Command never committed reaches this crash. */
function captainFlowRunNotAdmitted(operationId: string): JsonValue {
	return {
		code: "captain_graph_run_not_admitted",
		message:
			"The host restarted before this FlowRun was admitted. This call did not start a Flow and did not execute any Graph node. The Turn that made this call was interrupted by the restart and does not continue; its earlier work is kept. The Graph can be run again.",
		retryable: false,
		operation_id: operationId,
	};
}

function cleanupArtifactStagingFiles(db: StorageReader): string[] {
	const root = lookupWorkspaceStoragePaths(db.session.project_root)?.sessionArtifactsDir(db.session.session_id);
	if (!root) return [];
	const removed: string[] = [];
	for (const path of walkArtifactFiles(root)) {
		const name = basename(path);
		if (!/^[^/]+\.artifact\.\d+\.[0-9a-f-]{36}\.tmp$/u.test(name)) {
			continue;
		}
		const referenced = db.sqlite
			.prepare("SELECT 1 FROM artifacts WHERE storage_path=?")
			.get(path);
		if (referenced) continue;
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.isSymbolicLink()) continue;
		try {
			rmSync(path, { force: true });
			removed.push(path);
		} catch (error) {
			console.error("[nimblings] Failed to clean unreferenced artifact staging file after startup recovery", path, error);
		}
	}
	return removed.sort();
}

function walkArtifactFiles(root: string): string[] {
	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(root);
	} catch (error) {
		if (isMissing(error)) return [];
		throw error;
	}
	if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
	const files: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const path = join(root, entry.name);
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) files.push(...walkArtifactFiles(path));
		else if (entry.isFile()) files.push(path);
	}
	return files;
}

function isMissing(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ENOENT"
	);
}

function immediate<T>(
	db: SessionDbHandle,
	work: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error("Fresh startup recovery requires BEGIN IMMEDIATE authority.");
	}
	return db.transactionImmediate(work);
}

/** Run once per workspace, including when no published Session remains to open. */
export function cleanupOrphanDraftHelpers(projectRoot: string, now = Date.now()) {
	const counts = { sidecars: 0, deliveryFiles: 0, deliveryDirectories: 0 };
	const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
	const expired = (mtimeMs: number) => now - mtimeMs > 24 * 60 * 60 * 1000;
	function scan(dir: string, visit: (name: string, path: string) => void) {
		if (!stat(dir)?.isDirectory()) return;
		for (const name of readdirSync(dir)) {
			try {
				visit(name, join(dir, name));
			} catch {
				// Another host may own, remove, or change an entry during recovery.
			}
		}
	}
	function pruneRecord(path: string) {
		const file = stat(path);
		if (file?.isFile() && file.nlink === 1 && expired(file.mtimeMs)) {
			unlinkSync(path);
			counts.deliveryFiles++;
		}
	}
	try {
		const paths = lookupWorkspaceStoragePaths(projectRoot);
		if (!paths || !stat(dirname(paths.workspaceDir))?.isDirectory() ||
			!stat(paths.workspaceDir)?.isDirectory() || !stat(paths.sessionsDir)?.isDirectory()) return counts;
		scan(paths.sessionsDir, (name, path) => {
			const match = /^(.+\.sqlite)\.(?:model-selection|deleted-artifacts|archived-items)\.json$/.exec(name);
			if (!match) return;
			const db = join(paths.sessionsDir, match[1]);
			const file = stat(path);
			if (!file?.isFile() || file.nlink !== 1 || stat(db) || stat(db + ".lock")) return;
			unlinkSync(path);
			counts.sidecars++;
		});
		scan(join(paths.sessionsDir, ".draft-delivery"), (_, path) => {
			const entry = stat(path);
			if (!entry?.isDirectory()) return pruneRecord(path);
			// A retry can update a record without changing its parent directory's mtime.
			scan(path, (_, record) => pruneRecord(record));
			if (expired(entry.mtimeMs) && !readdirSync(path).length) {
				rmdirSync(path);
				counts.deliveryDirectories++;
			}
		});
	} catch {
		// Missing or inaccessible workspace storage must not prevent startup.
	}
	return counts;
}
