import { readCaptainFlowRunAdmissionBlock, type StorageReader } from "../../storage";
import type { JsonValue } from "../../core";
import { flowTeammatesBusyDetailsSchema, type FlowTeammatesBusyDetails } from "../../core";
import type { GraphDefinition } from "../../graph";
import { forkCaptainCoordinateForGraphSnapshot } from "../../turnLoop";
import {
	FLOW_TEAMMATES_BUSY_CODE,
	parseGraphSnapshot,
	validateFlowRunInitialVariables,
} from "../../storage";
import {
	applyQueuedCommand,
	type CommandRecord,
	submitCommand,
} from "../../storage";
import type { SessionDbHandle, StorageTransaction } from "../../storage";
import type { TypeScriptExecutionService } from "../../typescriptExecution";
import { flowRunClock } from "./flowClock";
import { TERMINAL_TURN_STATUSES_SQL } from "../terminalStatusSets";
import { prepareFlowRunContinuationStart, readFlowRunContinuationPoint } from "./flowContinuation";
import type {
	TeammateGraphRefAdmissionResult,
	ExecutionServicesDeps,
	GraphVersionRunAdmissionRejection,
	StartGraphVersionRunInput,
	StartGraphVersionRunResult,
} from "../types";

export type FlowRunAdmissionInput = {
	clientCommandId: string;
	graphId: string;
	graphSnapshotId?: string;
	/** Declared-variable overrides for the new Run; checked against the bound Snapshot when the Command is applied. */
	initialVariables?: Record<string, JsonValue>;
	/** An attempt of an ended Run of this Graph that the new Run continues from. */
	continueFromNodeRunId?: string;
	/** Who asks. A Captain tool call (it names its Turn) is refused for busy Teammates when it is made; the user's Run button queues. */
	requestedBy?: StartGraphVersionRunInput["requestedBy"];
};

export type FlowRunAdmission =
	| { kind: "accepted" | "idempotent"; command: CommandRecord }
	| { kind: "conflict"; commandId: string }
	| { kind: "rejected"; code: string; message: string };

type TeammateAdmissionFailure = Exclude<
	TeammateGraphRefAdmissionResult,
	{ ok: true }
>;

type FlowRunAdmissionDeps = Pick<
	ExecutionServicesDeps,
	"db" | "now" | "teammateGraphRefValidator" | "teammateIdleRuntime"
> & { typescript?: TypeScriptExecutionService };

type FlowRunAdmissionService = {
	admitFlowRun(input: FlowRunAdmissionInput): FlowRunAdmission;
	applyFlowRunCommand(commandId: string): CommandRecord;
	startExactFlowRun(
		input: StartGraphVersionRunInput,
	): Promise<StartGraphVersionRunResult>;
	startSelectedFlowRun(input: {
		graphId: string;
		clientCommandId: string;
		requestedBy?: StartGraphVersionRunInput["requestedBy"];
		initialVariables?: Record<string, JsonValue>;
		continueFromNodeRunId?: string;
		beforeAdmission?: () => void;
	}): Promise<StartGraphVersionRunResult>;
};

type StoredGraphSnapshot = {
	graph_id: string;
	graph_snapshot_id: string;
	graph_json: string;
};

/**
 * Owns graph-run Command admission for the Fresh graph Snapshot contract.
 * Exact Snapshot runs may await the current Teammate resolver before their
 * queued Command becomes an atomically failed or applied fact.
 */
export function createFlowRunAdmission(
	deps: FlowRunAdmissionDeps,
): FlowRunAdmissionService {
	const now = flowRunClock(deps);
	const service: FlowRunAdmissionService = {
		admitFlowRun(input) {
			const result = submitCommand(deps.db, {
				client_command_id: input.clientCommandId,
				command_type: "graph.run",
				graph_id: input.graphId,
				graph_snapshot_id: input.graphSnapshotId,
				...(input.initialVariables !== undefined
					? { initial_variables: input.initialVariables }
					: {}),
				...(input.continueFromNodeRunId !== undefined
					? { continue_from_node_run_id: input.continueFromNodeRunId }
					: {}),
				now: now(),
			});
			if (result.kind === "conflict") {
				return { kind: "conflict", commandId: result.existing_command_id };
			}
			if (result.kind === "rejected") return result;
			return { kind: result.kind, command: result.command };
		},

		applyFlowRunCommand(commandId) {
			return applyNormalizedFlowRunCommand(deps, commandId, now());
		},

		async startExactFlowRun(input) {
			input.beforeAdmission?.();
			const snapshot = readSnapshotOwner(deps.db, input.graphVersionId);
			if (!snapshot || (input.graphId && input.graphId !== snapshot.graph_id)) {
				return rejectedStart(
					input.clientCommandId,
					input.graphVersionId,
					"graph_snapshot_not_owned",
					`GraphSnapshot ${input.graphVersionId} does not belong to the requested Graph.`,
				);
			}
			const teammateAdmission = await validateTeammateAdmission(
				deps,
				snapshot,
			);
			input.beforeAdmission?.();
			if (captainRunAdmissionStopped(deps, input)) return rejectedStart(input.clientCommandId, input.graphVersionId,
				"captain_turn_stopped", "The owning Captain Turn stopped before FlowRun admission.");
			const continuation = await checkContinuation(deps, input, snapshot);
			input.beforeAdmission?.();
			if (continuation) return rejectedStart(input.clientCommandId, input.graphVersionId, continuation.code, continuation.message);
			// Recomputing a continuation awaits; a Captain Stop during it still wins.
			if (captainRunAdmissionStopped(deps, input)) return rejectedStart(input.clientCommandId, input.graphVersionId,
				"captain_turn_stopped", "The owning Captain Turn stopped before FlowRun admission.");
			return admitAndApply(
				service,
				deps,
				{
					clientCommandId: input.clientCommandId,
					graphId: snapshot.graph_id,
					graphSnapshotId: input.graphVersionId,
					initialVariables: input.initialVariables,
					continueFromNodeRunId: input.continueFromNodeRunId,
					requestedBy: input.requestedBy,
				},
				teammateAdmission,
				now,
			);
		},

		async startSelectedFlowRun(input) {
			input.beforeAdmission?.();
			if (captainRunAdmissionStopped(deps, input)) return rejectedStart(input.clientCommandId, "",
				"captain_turn_stopped", "The owning Captain Turn stopped before FlowRun admission.");
			if (selectedGraphIsUnconfirmed(deps.db, input.graphId)) return rejectedStart(input.clientCommandId, "",
				"graph_stale", "This Graph has no confirmed selection. Run its exact current draft or an explicit saved revision.");
			const selected = readSelectedSnapshot(deps.db, input.graphId);
			if (input.continueFromNodeRunId !== undefined) {
				if (!selected) return rejectedStart(input.clientCommandId, "", "graph_stale", "Graph no longer exists.");
				const continuation = await checkContinuation(deps, input, selected);
				input.beforeAdmission?.();
				if (continuation) return rejectedStart(input.clientCommandId, selected.graph_snapshot_id, continuation.code, continuation.message);
				if (captainRunAdmissionStopped(deps, input)) return rejectedStart(input.clientCommandId, "",
					"captain_turn_stopped", "The owning Captain Turn stopped before FlowRun admission.");
			}
			const teammateAdmission = selected
				? await validateTeammateAdmission(deps, selected)
				: undefined;
			input.beforeAdmission?.();
			if (captainRunAdmissionStopped(deps, input)) return rejectedStart(input.clientCommandId, selected?.graph_snapshot_id ?? "",
				"captain_turn_stopped", "The owning Captain Turn stopped before FlowRun admission.");
			return admitAndApply(
				service,
				deps,
				{
					clientCommandId: input.clientCommandId,
					graphId: input.graphId,
					initialVariables: input.initialVariables,
					continueFromNodeRunId: input.continueFromNodeRunId,
					requestedBy: input.requestedBy,
				},
				teammateAdmission,
				now,
			);
		},
	};
	return service;
}

/**
 * A continuation is checked in full, including recomputing the parent's
 * variables, before its Command exists, so the caller sees why it cannot
 * continue; the Command's preflight repeats the cheap checks when it applies.
 */
async function checkContinuation(
	deps: FlowRunAdmissionDeps,
	input: { clientCommandId: string; continueFromNodeRunId?: string; initialVariables?: Record<string, JsonValue> },
	snapshot: StoredGraphSnapshot,
): Promise<{ code: "flow_continuation_invalid" | "flow_continuation_replay_mismatch" | "flow_initial_variables_invalid"; message: string } | undefined> {
	if (input.continueFromNodeRunId === undefined) return undefined;
	const applied = deps.db.sqlite
		.prepare("SELECT 1 FROM commands WHERE client_command_id=? AND status='applied'")
		.get(input.clientCommandId);
	if (applied) return undefined;
	const prepared = await prepareFlowRunContinuationStart({
		db: deps.db,
		typescript: deps.typescript,
		continueFromNodeRunId: input.continueFromNodeRunId,
		targetGraphId: snapshot.graph_id,
		targetGraph: parseStoredGraphPayload(snapshot.graph_json),
		overrides: input.initialVariables,
	});
	return prepared.ok ? undefined : { code: prepared.code, message: prepared.message };
}

function readSelectedSnapshot(db: StorageReader, graphId: string): StoredGraphSnapshot | undefined {
	return db.sqlite
		.prepare(`
			SELECT graph.graph_id, snapshot.graph_snapshot_id, snapshot.graph_json
			FROM graphs graph JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=graph.selected_snapshot_id AND snapshot.graph_id=graph.graph_id
			WHERE graph.graph_id=?
		`)
		.get(graphId) as StoredGraphSnapshot | undefined;
}

/** Only a real Captain tool's exact command lineage gains this cancellation fence. */
function captainRunAdmissionStopped(
	deps: FlowRunAdmissionDeps,
	input: { clientCommandId: string; requestedBy?: StartGraphVersionRunInput["requestedBy"] },
): boolean {
	if (!input.requestedBy?.turnId) return false;
	return Boolean(deps.db.sqlite.prepare(`
		SELECT 1 FROM turns captain_turn JOIN actors actor ON actor.actor_id=captain_turn.actor_id AND actor.actor_kind='captain'
		JOIN model_calls call ON call.turn_id=captain_turn.turn_id
		JOIN tool_invocations tool ON tool.source_model_call_id=call.model_call_id AND tool.tool_id='tool:graph.run'
		JOIN conversation_items source ON source.item_id=tool.source_tool_call_item_id
		WHERE captain_turn.turn_id=? AND actor.actor_id=? AND captain_turn.status IN ${TERMINAL_TURN_STATUSES_SQL}
		  AND ?='captain_run_' || captain_turn.turn_id || '_' || call.model_call_id || '_' || json_extract(source.json_body,'$.model_tool_call_id')
		  AND NOT EXISTS (SELECT 1 FROM commands WHERE client_command_id=? AND status='applied')
	`).get(input.requestedBy.turnId, input.requestedBy.actorId, input.clientCommandId, input.clientCommandId));
}

export function applyNormalizedFlowRunCommand(
	deps: FlowRunAdmissionDeps,
	commandId: string,
	at: string,
	teammateAdmission?: TeammateAdmissionFailure,
): CommandRecord {
	return applyQueuedCommand(deps.db, commandId, {}, at, {
		teammateIdleRuntime: deps.teammateIdleRuntime,
		flowRunPreflight(tx, command) {
			const graphPreflight = flowRunPreflight(tx, command);
			return graphPreflight.ok
				? (teammateAdmission ?? { ok: true })
				: graphPreflight;
		},
	});
}

async function admitAndApply(
	service: Pick<FlowRunAdmissionService, "admitFlowRun">,
	deps: FlowRunAdmissionDeps,
	input: FlowRunAdmissionInput,
	teammateAdmission: TeammateAdmissionFailure | undefined,
	now: () => string,
): Promise<StartGraphVersionRunResult> {
	// A Captain call is answered now: a Session pause, a held queue or the active Flow's wait would otherwise accept it as
	// "queued" and promise a result that a later refusal can never deliver (that refusal creates no FlowRun to report).
	// The same check still runs in the transaction that creates the FlowRun.
	if (captainCallFirstSight(deps, input)) {
		const snapshotId = input.graphSnapshotId ?? readSelectedSnapshot(deps.db, input.graphId)?.graph_snapshot_id;
		const blocked = readCaptainFlowRunAdmissionBlock(deps.db, snapshotId, deps.teammateIdleRuntime);
		if (blocked?.code === "active_flow_run_exists") return {
			commandId: input.clientCommandId, flowRunId: "", graphVersionId: input.graphSnapshotId ?? "", status: "rejected",
			rejection: { ok: false, ...blocked },
		};
		if (blocked) return rejectedStart(input.clientCommandId, input.graphSnapshotId ?? "", blocked.code, blocked.message);
	}
	const admitted = service.admitFlowRun(input);
	if (admitted.kind === "rejected") {
		// The storage's own code goes out as it is (a paused Session, a Kill under way, a stale selector, a Run already queued).
		return rejectedStart(input.clientCommandId, input.graphSnapshotId ?? "", passedOnRejectionCode(admitted.code), admitted.message);
	}
	if (admitted.kind === "conflict") {
		return {
			commandId: admitted.commandId,
			flowRunId: "",
			graphVersionId: input.graphSnapshotId ?? "",
			status: "command_conflict",
		};
	}
	const applied = applyNormalizedFlowRunCommand(
		deps,
		admitted.command.command_id,
		now(),
		teammateAdmission,
	);
	if (applied.status === "failed") {
		return rejectedAppliedFlowRun(
			applied,
			input.graphSnapshotId ?? "",
			teammateAdmission,
		);
	}
	if (applied.status === "cancelled") return rejectedStart(
		applied.command_id, input.graphSnapshotId ?? "", "graph_run_cancelled",
		"This queued FlowRun was cancelled. Submit a new Run to execute it.",
	);
	return {
		commandId: applied.command_id,
		flowRunId: applied.applied_flow_run_id ?? "",
		graphVersionId:
			input.graphSnapshotId ?? applied.target_graph_snapshot_id ?? "",
		status:
			applied.status === "applied"
				? admitted.kind === "idempotent"
					? "already_applied"
					: "accepted"
				: "retry_same",
	};
}

/** True for a Captain tool call seen for the first time: the user's Run is not refused up front, and the same Command sent again was judged when it was first accepted. */
function captainCallFirstSight(
	deps: FlowRunAdmissionDeps,
	input: FlowRunAdmissionInput,
): boolean {
	if (!input.requestedBy?.turnId) return false;
	return !deps.db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id=?").get(input.clientCommandId);
}

function flowRunPreflight(
	tx: StorageReader,
	command: CommandRecord,
): { ok: true } | { ok: false; code: string; message: string } {
	if (!command.target_graph_snapshot_id && command.target_graph_id && selectedGraphIsUnconfirmed(tx, command.target_graph_id)) {
		return { ok: false, code: "graph_stale", message: "The queued FlowRun has no confirmed Snapshot selection." };
	}
	const snapshot = tx.sqlite
		.prepare(`
			SELECT snapshot.graph_snapshot_id, snapshot.graph_json
			FROM graphs graph JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=COALESCE(?, graph.selected_snapshot_id)
			 AND snapshot.graph_id=graph.graph_id
			WHERE graph.graph_id=?
		`)
		.get(command.target_graph_snapshot_id, command.target_graph_id) as
		| { graph_snapshot_id: string; graph_json: string }
		| undefined;
	if (!snapshot) {
		return {
			ok: false,
			code: "graph_stale",
			message: "GraphSnapshot became unavailable before queued application.",
		};
	}
	const graph = parseStoredGraphPayload(
		snapshot.graph_json,
	);
	if (command.initial_variables_json != null) {
		try {
			validateFlowRunInitialVariables(
				graph,
				JSON.parse(command.initial_variables_json) as Record<string, JsonValue>,
			);
		} catch (error) {
			return {
				ok: false,
				code: "flow_initial_variables_invalid",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}
	if (command.continue_from_node_run_id) {
		const point = readFlowRunContinuationPoint(tx, command.continue_from_node_run_id);
		if (!point.ok) return point;
		if (point.point.parent_graph_id !== command.target_graph_id) {
			return { ok: false, code: "flow_continuation_invalid", message: "The continuation point belongs to a Run of another Graph." };
		}
		if (!graph.nodes.some((node) => node.graph_node_id === point.point.graph_node_id)) {
			return { ok: false, code: "flow_continuation_invalid", message: `Node ${point.point.graph_node_id} is not in the chosen Graph revision.` };
		}
	}
	const forkCaptainOriginSnapshotIds = new Set(
		graph.nodes
			.filter((node): node is Extract<typeof node, { kind: "AINode" }> => node.kind === "AINode" && node.config.context_mode === "fork_captain")
			.map((node) => node.subgraph_origin?.source_snapshot_id ?? snapshot.graph_snapshot_id),
	);
	const forkCaptainOriginMissing = [...forkCaptainOriginSnapshotIds].some(
		(originSnapshotId) => !forkCaptainCoordinateForGraphSnapshot(tx, originSnapshotId),
	);
	return forkCaptainOriginMissing
		? {
				ok: false,
				code: "graph_capability_unsupported",
				message: "fork_captain AINode requires a durable Captain authoring origin for this Graph revision.",
			}
		: { ok: true };
}

/** The first authored Snapshot's required structural pointer is not user selection. */
function selectedGraphIsUnconfirmed(tx: StorageReader, graphId: string): boolean {
	return Boolean(tx.sqlite.prepare(`
		SELECT 1 FROM graphs graph JOIN graph_snapshots snapshot
		  ON snapshot.graph_snapshot_id=graph.selected_snapshot_id AND snapshot.graph_id=graph.graph_id
		WHERE graph.graph_id=? AND json_type(snapshot.graph_json, '$.authoring')='object'
		  AND NOT EXISTS (SELECT 1 FROM events selection WHERE selection.event_type='graph.snapshot_selected'
		    AND selection.subject_kind='graph' AND selection.subject_id=graph.graph_id
		    AND json_extract(selection.payload_json, '$.graph_snapshot_id')=snapshot.graph_snapshot_id)
	`).get(graphId));
}

async function validateTeammateAdmission(
	deps: FlowRunAdmissionDeps,
	snapshot: StoredGraphSnapshot,
): Promise<TeammateAdmissionFailure | undefined> {
	const validator = deps.teammateGraphRefValidator;
	if (!validator) return undefined;
	const graph = parseStoredGraphPayload(
		snapshot.graph_json,
	);
	const result = await validator({
		graphVersionId: snapshot.graph_snapshot_id,
		graph,
	});
	return result.ok ? undefined : result;
}

function rejectedAppliedFlowRun(
	command: CommandRecord,
	graphSnapshotId: string,
	teammateAdmission: TeammateAdmissionFailure | undefined,
): StartGraphVersionRunResult {
	let message = "The graph.run request was rejected before FlowRun creation.";
	let details: FlowTeammatesBusyDetails | undefined;
	if (command.failure_json) {
		try {
			const failure = JSON.parse(command.failure_json) as { message?: unknown; details?: unknown };
			if (typeof failure.message === "string") message = failure.message;
			const parsed = flowTeammatesBusyDetailsSchema.safeParse(failure.details);
			if (command.failure_code === FLOW_TEAMMATES_BUSY_CODE && parsed.success) details = parsed.data;
		} catch {
			// Retain the stable fallback if a damaged database cannot decode it.
		}
	}
	if (command.failure_code === "teammate_refs_missing") {
		return {
			commandId: command.command_id,
			flowRunId: "",
			graphVersionId: graphSnapshotId,
			status: "rejected",
			rejection: {
				ok: false,
				code: "teammate_refs_missing",
				message,
				issues:
					teammateAdmission?.code === "teammate_refs_missing"
						? teammateAdmission.issues
						: [],
			},
		};
	}
	return {
		commandId: command.command_id,
		flowRunId: "",
		graphVersionId: graphSnapshotId,
		status: "rejected",
		rejection: {
			ok: false,
			// The stored failure code as it is (invalid variables or continuation point, a stale selector, an unsupported capability, busy Teammates).
			code: passedOnRejectionCode(command.failure_code ?? "graph_stale"),
			message,
			...(details ? {details} : {}),
		},
	};
}

/**
 * The codes the storage can refuse a new graph.run with on this path (`sessionExecutionAdmissionRejection` and the graph.run target
 * check of `validateAdmissionTarget`). A test compares this list with what the storage really writes, so a new code is noticed.
 */
export const FLOW_RUN_STORAGE_REJECTION_CODES = ["session_kill_in_progress", "session_execution_paused", "graph_stale", "queued_graph_run_exists"] as const;

type PassedOnRejectionCode = Extract<StartGraphVersionRunResult, { status: "rejected" }>["rejection"] extends infer R
	? R extends { code: infer C } ? Exclude<C, "graph_snapshot_not_owned" | "active_flow_run_exists" | "teammate_refs_missing"> : never : never;

/**
 * A storage refusal or a stored application failure, passed on with its own code. The known codes are listed in the result type; a
 * code nobody listed yet is passed on as it is too, never rewritten (it used to become "graph_stale") and never thrown.
 */
function passedOnRejectionCode(code: string): PassedOnRejectionCode {
	return code as PassedOnRejectionCode;
}

function rejectedStart(
	clientCommandId: string,
	graphVersionId: string,
	code:
		| "graph_snapshot_not_owned"
		| "graph_stale"
		| "captain_turn_stopped"
		| "graph_run_cancelled"
		| "queued_graph_run_exists"
		| "session_execution_paused"
		| "graph_capability_unsupported"
		| typeof FLOW_TEAMMATES_BUSY_CODE
		| "session_paused"
		| "session_kill_in_progress"
		| "flow_queue_held"
		| "flow_queue_pending"
		| "flow_continuation_invalid"
		| "flow_continuation_replay_mismatch"
		| "flow_initial_variables_invalid",
	message: string,
): StartGraphVersionRunResult {
	return {
		commandId: clientCommandId,
		flowRunId: "",
		graphVersionId,
		status: "rejected",
		rejection: { ok: false, code, message },
	};
}

function readSnapshotOwner(
	db: StorageReader,
	snapshotId: string,
): StoredGraphSnapshot | undefined {
	return db.sqlite
		.prepare(`
			SELECT graph_id, graph_snapshot_id, graph_json
			FROM graph_snapshots WHERE graph_snapshot_id=?
		`)
		.get(snapshotId) as StoredGraphSnapshot | undefined;
}

export function parseStoredGraphPayload(

	graphJson: string,
): GraphDefinition {
	let parsed: unknown;
	try {
		parsed = JSON.parse(graphJson);
	} catch {
		throw new Error("stored_graph_snapshot_json_invalid");
	}
	return parseGraphSnapshot(parsed).graph;
}
