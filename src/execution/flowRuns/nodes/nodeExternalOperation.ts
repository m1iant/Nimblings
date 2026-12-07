import type { SessionDbHandle, StorageReader } from "../../../storage";
import type { ToolCancellationToken } from "../../../tools";

type NodeExternalOperationOutcome<T> =
	| { kind: "completed"; value: T }
	| { kind: "durably_stopped" };

/**
 * Releases normalized Flow ownership when a direct Tool/Shell handler ignores
 * cancellation. The Command transaction has already fenced FlowRun, NodeRun,
 * and Operation facts before the cancellation token is aborted; an eventual
 * handler result remains observed but cannot publish through that durable
 * terminal fence.
 */
export async function awaitNodeExternalOperationOrDurableStop<T>(input: {
	db: StorageReader;
	flowRunId: string;
	nodeRunId: string;
	operation: Promise<T>;
	cancellation: ToolCancellationToken | undefined;
}): Promise<NodeExternalOperationOutcome<T>> {
	const observed = input.operation.then<
		| { kind: "completed"; value: T }
		| { kind: "rejected"; error: unknown },
		| { kind: "completed"; value: T }
		| { kind: "rejected"; error: unknown }
	>(
		(value) => ({ kind: "completed", value }),
		(error) => ({ kind: "rejected", error }),
	);
	const outcome = await Promise.race([
		observed,
		waitForNodeDurableStop(input),
	]);
	if (outcome.kind === "durably_stopped") {
		// Observe an uncooperative late completion/rejection while releasing the
		// current-process Flow executor immediately.
		void observed.then(() => undefined);
		return outcome;
	}
	if (outcome.kind === "rejected") throw outcome.error;
	return outcome;
}

function waitForNodeDurableStop(input: {
	db: StorageReader;
	flowRunId: string;
	nodeRunId: string;
	cancellation: ToolCancellationToken | undefined;
}): Promise<{ kind: "durably_stopped" }> {
	return new Promise((resolve) => {
		if (!input.cancellation) return;
		const observeCancellation = () => {
			try {
				if (nodeWasDurablyStopped(input)) {
					resolve({ kind: "durably_stopped" });
				}
			} catch {
				// Cancellation listeners cannot become a second runtime failure. The
				// durable Command transaction remains authoritative.
			}
		};
		if (input.cancellation.aborted) observeCancellation();
		input.cancellation.onAbort?.(observeCancellation);
	});
}

function nodeWasDurablyStopped(input: {
	db: StorageReader;
	flowRunId: string;
	nodeRunId: string;
}): boolean {
	const row = input.db.sqlite
		.prepare(`
			SELECT flow.status AS flow_status, node.status AS node_status
			FROM flow_runs flow JOIN node_runs node
			  ON node.flow_run_id=flow.flow_run_id
			WHERE flow.flow_run_id=? AND node.node_run_id=?
		`)
		.get(input.flowRunId, input.nodeRunId) as
		| { flow_status: string; node_status: string }
		| undefined;
	if (!row) return false;
	return (
		(row.flow_status === "cancelled" || row.flow_status === "interrupted") &&
		row.node_status === row.flow_status
	);
}
