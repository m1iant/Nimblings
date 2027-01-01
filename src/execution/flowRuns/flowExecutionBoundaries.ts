import type {
	ModelCallPersistence,
	ModelCallPersistenceEvent,
	ModelStreamSink,
} from "../../model";
import {
	appendStorageModelCallPersistenceEventInTx,
	appendStorageToolInvocationPersistenceEventInTx,
	resumeAINodeTurnExecutionInTx,
	runFlowRunExecutionStartTransaction,
	type SessionDbHandle,
	type StorageTransaction,
	type StorageReader,
} from "../../storage";
import { isTerminalFlowRunStatus, isTerminalNodeStatus } from "../../storage";
import type {
	ToolInvocationPersistence,
	ToolInvocationPersistenceEvent,
} from "../../tools";
import {
	FlowRunStoppedError,
	type FlowRunModelCancellationRegistry,
} from "./flowRunCancellation";
import type { FlowRunExecutionStartBoundary, ExecutionServicesDeps } from "../types";
import { waitForSessionExecution, sessionExecutionTargetStoppedSync } from "../../storage";

type FlowRunExecutionProvenance = {
	flow_run_id?: string;
	node_run_id?: string;
	turn_id?: string;
};

const PUBLICATION_WRITE_ATTEMPTS = 3;

export function createFlowRunAncestryModelCallPersistence(input: {
	db: SessionDbHandle;
	base: ModelCallPersistence;
	now?: () => string;
	registry: FlowRunModelCancellationRegistry;
	beforeStart?: ExecutionServicesDeps["beforeFlowExecutionStart"];
	afterStart?: ExecutionServicesDeps["afterFlowExecutionStart"];
	/** Nonthrowing notification after a Flow-owned model call reached its terminal row. */
	afterTerminal?: (flowRunId: string) => void;
}): ModelCallPersistence {
	return {
		resolveModelSelection: input.base.resolveModelSelection?.bind(input.base),
		allocateIds: (request) => input.base.allocateIds(request),
		writeArtifact: (request) => input.base.writeArtifact(request),
		appendEvent: async (event) => {
			if (!completeFlowRunCoordinate(event.provenance)) {
				await input.base.appendEvent(event);
				return;
			}
			if (event.event_type === "model.model_call.started") {
				await appendFlowRunScopedExecutionStart({
					db: input.db,
					registry: input.registry,
					boundary: "model_call",
					provenance: event.provenance,
					beforeStart: input.beforeStart,
					afterStart: input.afterStart,
					append: (tx) => {
						resumeTurnForStartInTx(tx, event.provenance, input.now?.());
						appendStorageModelCallPersistenceEventInTx(
							tx,
							event,
							input.now?.(),
						);
					},
				});
				return;
			}
			await appendFlowRunPublicationWithRetry(input.db, event, (tx) =>
				appendStorageModelCallPersistenceEventInTx(tx, event, input.now?.()),
			);
			if (
				input.afterTerminal &&
				(event.event_type === "model.model_call.completed" ||
					event.event_type === "model.model_call.failed" ||
					event.event_type === "model.model_call.cancelled" ||
					event.event_type === "model.model_call.interrupted")
			) {
				try {
					input.afterTerminal(event.provenance.flow_run_id as string);
				} catch (error) {
					console.error("[nimblings] Model call terminal notification failed:", error);
				}
			}
		},
	};
}

export function createFlowRunAncestryToolInvocationPersistence(input: {
	db: SessionDbHandle;
	base: ToolInvocationPersistence;
	now?: () => string;
	registry: FlowRunModelCancellationRegistry;
	beforeStart?: ExecutionServicesDeps["beforeFlowExecutionStart"];
	afterStart?: ExecutionServicesDeps["afterFlowExecutionStart"];
	/** Nonthrowing notification after a managed launcher transaction commits. */
	onManagedShellStarted?: (launchingToolInvocationId: string) => void;
}): ToolInvocationPersistence {
	return {
		supportsDeferredCompletion:
			input.base.supportsDeferredCompletion === true ? true : undefined,
		allocateIds: (request) => input.base.allocateIds(request),
		writeArtifact: input.base.writeArtifact
			? (request) =>
					input.base.writeArtifact?.(request) as Promise<string> | string
			: undefined,
		attachments: input.base.attachments,
		readArtifact: input.base.readArtifact
			? (artifactId) => input.base.readArtifact?.(artifactId) ?? null
			: undefined,
		appendEvent: async (event) => {
			if (!completeFlowRunCoordinate(event.provenance)) {
				await input.base.appendEvent(event);
				notifyManagedShellStarted(event, input.onManagedShellStarted);
				return;
			}
			if (event.event_type === "tools.tool_invocation.started") {
				await appendFlowRunScopedExecutionStart({
					db: input.db,
					registry: input.registry,
					boundary: "tool_invocation",
					provenance: event.provenance,
					beforeStart: input.beforeStart,
					afterStart: input.afterStart,
					append: (tx) => {
						resumeTurnForStartInTx(tx, event.provenance, input.now?.());
						appendStorageToolInvocationPersistenceEventInTx(
							tx,
							event,
							input.now?.(),
						);
					},
				});
				return;
			}
			await appendFlowRunPublicationWithRetry(input.db, event, (tx) =>
				appendStorageToolInvocationPersistenceEventInTx(
					tx,
					event,
					input.now?.(),
				),
			);
			notifyManagedShellStarted(event, input.onManagedShellStarted);
		},
	};
}

function notifyManagedShellStarted(
	event: ToolInvocationPersistenceEvent,
	notify: ((launchingToolInvocationId: string) => void) | undefined,
): void {
	const result = event.result?.structured;
	if (
		event.event_type === "tools.tool_invocation.completed" &&
		event.result?.ok === true &&
		result &&
		typeof result === "object" &&
		!Array.isArray(result) &&
		result.mode === "background" &&
		typeof result.process_ref === "string"
	)
		notify?.(event.tool_invocation_id);
}

export function createFlowRunAncestryModelStreamSink(
	db: SessionDbHandle,
	base: ModelStreamSink | undefined,
): ModelStreamSink | undefined {
	if (!base) return undefined;
	return {
		contentDelta: base.contentDelta
			? (delta) => {
					if (!flowRunAncestryAcceptsPublication(db, delta.target)) return;
					return base.contentDelta?.(delta);
				}
			: undefined,
		toolCallStarted: base.toolCallStarted
			? (activity) => {
					if (!flowRunAncestryAcceptsPublication(db, activity.target)) return;
					return base.toolCallStarted?.(activity);
				}
			: undefined,
	};
}

function flowRunAncestryAcceptsPublication(
	db: SessionDbHandle,
	provenance: FlowRunExecutionProvenance | undefined,
): boolean {
	if (!completeFlowRunCoordinate(provenance)) return true;
	return db.transaction((tx) =>
		flowRunAncestryAcceptsPublicationInTx(tx, provenance),
	);
}

function flowRunAncestryAcceptsPublicationInTx(
	tx: StorageReader,
	provenance: FlowRunExecutionProvenance,
): boolean {
	if (!completeFlowRunCoordinate(provenance)) return true;
	const row = tx.sqlite
		.prepare(`
			SELECT flow.status AS flow_status, node.status AS node_status,
			       turn_row.status AS turn_status
			FROM flow_runs flow JOIN node_runs node
			  ON node.flow_run_id=flow.flow_run_id
			LEFT JOIN turns turn_row ON turn_row.turn_id=?
			WHERE flow.flow_run_id=? AND node.node_run_id=?
			  AND (? IS NULL OR turn_row.node_run_id=node.node_run_id)
		`)
		.get(
			provenance.turn_id ?? null,
			provenance.flow_run_id,
			provenance.node_run_id,
			provenance.turn_id ?? null,
		) as
		| { flow_status: string; node_status: string; turn_status: string | null }
		| undefined;
	if (!row) return false;
	return (
		!isTerminalFlowRunStatus(row.flow_status) &&
		!isTerminalNodeStatus(row.node_status) &&
		(row.turn_status === null || !terminalTurnStatus(row.turn_status))
	);
}

async function appendFlowRunScopedExecutionStart(input: {
	db: SessionDbHandle;
	registry: FlowRunModelCancellationRegistry;
	boundary: Extract<
		FlowRunExecutionStartBoundary,
		"model_call" | "tool_invocation"
	>;
	provenance: FlowRunExecutionProvenance;
	beforeStart?: ExecutionServicesDeps["beforeFlowExecutionStart"];
	afterStart?: ExecutionServicesDeps["afterFlowExecutionStart"];
	append(tx: StorageTransaction): void;
}): Promise<void> {
	const flowRunId = input.provenance.flow_run_id;
	const nodeRunId = input.provenance.node_run_id;
	if (!flowRunId || !nodeRunId) {
		input.db.transaction(input.append);
		return;
	}
	for (;;) {
		await input.beforeStart?.({
			kind: input.boundary,
			flowRunId: flowRunId,
			nodeRunId,
			turnId: input.provenance.turn_id,
		});
		const result = runFlowRunExecutionStartTransaction(
			input.db,
			flowRunId,
			input.append,
		);
		if (result.kind === "started") {
			await input.afterStart?.({
				kind: input.boundary,
				flowRunId: flowRunId,
				nodeRunId,
				turnId: input.provenance.turn_id,
			});
			return;
		}
		const pauseEventId =
			result.fence.kind === "session_paused" ? undefined :
			result.fence.kind === "pause_pending" || result.fence.kind === "paused"
				? result.fence.pauseEventId
				: undefined;
		if (result.fence.kind === "session_paused") {
			await waitForSessionExecution(input.db, {
				stopped: () => sessionExecutionTargetStoppedSync(input.db, input.provenance),
			});
			if (sessionExecutionTargetStoppedSync(input.db, input.provenance)) throw new FlowRunStoppedError();
			continue;
		}
		if (!pauseEventId) throw new FlowRunStoppedError();
		input.registry.requestPause({ flowRunId: flowRunId, pauseEventId });
		if (input.provenance.turn_id) {
			await input.registry.checkpointAINodeTurn({
				flowRunId: flowRunId,
				nodeRunId,
				turnId: input.provenance.turn_id,
			});
		} else {
			await input.registry.checkpointNodeRunTool({ flowRunId: flowRunId, nodeRunId });
		}
	}
}

function resumeTurnForStartInTx(
	tx: StorageTransaction,
	provenance: FlowRunExecutionProvenance,
	resumedAt: string | undefined,
): void {
	if (!provenance.node_run_id || !provenance.turn_id) return;
	resumeAINodeTurnExecutionInTx(tx, {
		node_run_id: provenance.node_run_id,
		turn_id: provenance.turn_id,
		resumed_at: resumedAt,
	});
}

async function appendFlowRunPublicationWithRetry(
	db: SessionDbHandle,
	event: ModelCallPersistenceEvent | ToolInvocationPersistenceEvent,
	append: (tx: StorageTransaction) => void,
): Promise<void> {
	for (let attempt = 1; attempt <= PUBLICATION_WRITE_ATTEMPTS; attempt += 1) {
		try {
			if (!db.transactionImmediate) {
				throw new Error(
					"Flow publication persistence requires BEGIN IMMEDIATE authority.",
				);
			}
			db.transactionImmediate((tx) => {
				const operation = tx.sqlite
					.prepare(
						"SELECT operation_status FROM operations WHERE operation_id=?",
					)
					.get(event.operation_id) as { operation_status: string } | undefined;
				if (
					!operation ||
					(event.event_type !== "model.model_call.retry_state" && ["finished", "crashed"].includes(operation.operation_status))
				) {
					return;
				}
				if (!flowRunAncestryAcceptsPublicationInTx(tx, event.provenance)) {
					return;
				}
				append(tx);
			});
			return;
		} catch (error) {
			if (attempt === PUBLICATION_WRITE_ATTEMPTS || !retryableSqliteWrite(error)) {
				throw error;
			}
			await new Promise<void>((resolve) => setTimeout(resolve, attempt * 5));
		}
	}
}

function completeFlowRunCoordinate(
	value: FlowRunExecutionProvenance | undefined,
): value is FlowRunExecutionProvenance & {
	flow_run_id: string;
	node_run_id: string;
} {
	return Boolean(value?.flow_run_id && value.node_run_id);
}


function terminalTurnStatus(status: string): boolean {
	return ["completed", "failed", "cancelled", "interrupted"].includes(status);
}

function retryableSqliteWrite(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /SQLITE_(BUSY|LOCKED)|database is (busy|locked)/i.test(message);
}
