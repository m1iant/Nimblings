import { nowIso } from "../../../../core";
import { insertEventInTx } from "../../../../storage/eventInsert";
import { assertFlowRunClosureSettledInTx } from "../../../../storage/sessions/executionDependencyFactOwner";
import type { SessionDbHandle, StorageTransaction } from "../../../../storage/types";
import { nowIso as storageNowIso } from "../../../../storage/utils";
import { requireOne } from "../../../../storage/writeChecks";

/**
 * Ends a FlowRun `interrupted` once nothing under it is still running: the state a restarted host or a runtime
 * exception leaves behind, without staging either. It writes the same facts as `terminalizeFlowRun` below, which
 * ends a settled Flow `succeeded` or `failed`: the Flow row and one `flow_run.terminal` Event.
 * `graph-run-terminal-fixture.test.ts` keeps the two in step.
 */
export function interruptSettledFlowRun(
	db: SessionDbHandle,
	input: { flow_run_id: string; terminal_at?: string },
): void {
	db.transaction((tx) => {
		assertFlowRunClosureSettledInTx(tx, input.flow_run_id);
		const at = input.terminal_at ?? nowIso();
		const changed = tx.sqlite
			.prepare(`
				UPDATE flow_runs SET status='interrupted', terminal_at=?
				WHERE flow_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')
			`)
			.run(at, input.flow_run_id);
		if (changed.changes !== 1) throw new Error(`flow_terminal_fenced: ${input.flow_run_id}`);
		insertEventInTx(tx, {
			event_type: "flow_run.terminal",
			subject_kind: "flow_run",
			subject_id: input.flow_run_id,
			occurred_at: at,
			payload: { status: "interrupted" },
		});
	});
}

/**
 * Ends a settled FlowRun `succeeded` or `failed`: the Flow row and one `flow_run.terminal` Event. Production has
 * no caller (the Graph execution owner ends Flows through its own closure rules); tests use it to stage ended
 * Flows. Moved here unchanged from `src/storage/flowRuns/flowRunWriter.ts`.
 */
export function terminalizeFlowRun(
	db: SessionDbHandle,
	input: {
		flow_run_id: string;
		status: "succeeded" | "failed";
		terminal_at?: string;
	},
): void {
	db.transaction((tx) => {
		assertFlowRunClosureSettledInTx(tx, input.flow_run_id);
		terminalizeSettledFlowRunInTx(tx, input);
	});
}

function terminalizeSettledFlowRunInTx(
	tx: StorageTransaction,
	input: {
		flow_run_id: string;
		status: "succeeded" | "failed";
		terminal_at?: string;
	},
): void {
	const at = input.terminal_at ?? storageNowIso();
	const changed = tx.sqlite
		.prepare(`
				UPDATE flow_runs SET status=?, terminal_at=?
				WHERE flow_run_id=? AND status NOT IN ('succeeded','failed','cancelled','interrupted')
			`)
		.run(input.status, at, input.flow_run_id);
	requireOne(changed.changes, `flow_terminal_fenced: ${input.flow_run_id}`);
	insertEventInTx(tx, {
		event_type: "flow_run.terminal",
		subject_kind: "flow_run",
		subject_id: input.flow_run_id,
		occurred_at: at,
		payload: { status: input.status },
	});
}
