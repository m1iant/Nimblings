import type { CommandRecord, SessionDbHandle, StorageReader } from "../../storage";
import { readFlowRunRuntimeBoundary } from "../../storage";
import type { ExecutionControlCommandResult, FlowRunStatus } from "../types";

type FlowRunControlTarget = Pick<
	ExecutionControlCommandResult,
	"flowRunId" | "targetStatus" | "latestEventSeq"
>;

/** Resolves a control response from the Command's durable applied coordinates. */
export function flowRunControlTarget(
	db: StorageReader,
	command: CommandRecord,
	fallbackFlowRunId: string,
): FlowRunControlTarget {
	const flowRunId =
		command.applied_flow_run_id ??
		flowRunForAppliedTurn(db, command.applied_turn_id) ??
		command.target_flow_run_id ??
		fallbackFlowRunId;
	if (!flowRunId) return { flowRunId: "" };
	const boundary = readFlowRunRuntimeBoundary(db, flowRunId);
	if (!boundary) {
		throw new Error(
			`control_command_applied_flow_missing: ${command.command_id}; flow_run_id=${flowRunId}`,
		);
	}
	if (!isFlowRunStatus(boundary.status)) {
		throw new Error(
			`control_command_flow_status_invalid: ${flowRunId}; status=${boundary.status}`,
		);
	}
	return {
		flowRunId: boundary.flowRunId,
		targetStatus: boundary.status,
		latestEventSeq: boundary.latestEventSeq,
	};
}

function flowRunForAppliedTurn(
	db: StorageReader,
	turnId: string | null,
): string | undefined {
	if (!turnId) return undefined;
	return (
		db.sqlite
			.prepare(`
				SELECT node.flow_run_id FROM turns turn_row
				JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				WHERE turn_row.turn_id=?
			`)
			.get(turnId) as { flow_run_id: string } | undefined
	)?.flow_run_id;
}

function isFlowRunStatus(value: string): value is FlowRunStatus {
	return [
		"queued",
		"running",
		"pausing",
		"paused",
		"waiting_input",
		"waiting_interaction",
		"waiting_agent",
		"waiting_tool",
		"succeeded",
		"failed",
		"cancelled",
		"interrupted",
	].includes(value);
}
