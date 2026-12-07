import { runFlowRunExecutionStartTransaction } from "../../../storage";
import { isTerminalFlowRunStatus } from "../../../storage";
import {
	createReadyNodeRunForFlowRunExecution,
	settleFlowRunPausedWithParkedReadyNode,
	startReadyNodeRunForFlowRunExecution,
} from "../../../storage";
import type { StorageTransaction } from "../../../storage";
import { newStorageId } from "../../../storage";
import type { ExecutionServicesDeps } from "../../types";
import { enterNodeExecutionInTx } from "../../../storage";

type NodeStartBoundaryDeps = Pick<
	ExecutionServicesDeps,
	"db" | "ids" | "beforeFlowExecutionStart" | "afterFlowExecutionStart" | "runtimeLimits"
>;

export async function createReadyNodeRunAtBoundary<T>(input: {
	deps: NodeStartBoundaryDeps;
	flowRunId: string;
	graphNodeId: string;
	now: () => string;
	checkpoint: () => Promise<void>;
	prepareAdmission?: (
		nodeRunId: string,
	) => Promise<{ value: T; isCurrent?: (tx: StorageTransaction) => boolean }>;
	commitAdmission?: (
		tx: StorageTransaction,
		value: T,
		nodeRunId: string,
		createdAt: string,
	) => void;
}): Promise<{ node_run_id: string; admission?: T }> {
	const nodeRunId = input.deps.ids?.next("node") ?? newStorageId("node");
	let admission:
		| {
				value: T;
				isCurrent?: (tx: StorageTransaction) => boolean;
		  }
		| undefined;
	for (;;) {
		await input.deps.beforeFlowExecutionStart?.({
			kind: "node_run_ready",
			flowRunId: input.flowRunId,
			nodeRunId,
		});
		await input.checkpoint();
		admission ??= await input.prepareAdmission?.(nodeRunId);
		const createdAt = input.now();
		const result = runFlowRunExecutionStartTransaction(
			input.deps.db,
			input.flowRunId,
			(tx) => {
				if (admission?.isCurrent && !admission.isCurrent(tx)) return undefined;
				const created = createReadyNodeRunForFlowRunExecution(tx, {
					node_run_id: nodeRunId,
					flow_run_id: input.flowRunId,
					graph_node_id: input.graphNodeId,
					created_at: createdAt,
				});
				if (admission) {
					input.commitAdmission?.(tx, admission.value, nodeRunId, createdAt);
				}
				return created;
			},
		);
		if (result.kind === "started") {
			if (!result.value) {
				admission = undefined;
				continue;
			}
			await input.deps.afterFlowExecutionStart?.({
				kind: "node_run_ready",
				flowRunId: input.flowRunId,
				nodeRunId,
			});
			return { ...result.value, admission: admission?.value };
		}
		await input.checkpoint();
	}
}

export async function startReadyNodeRunAtBoundary(input: {
	deps: NodeStartBoundaryDeps;
	flowRunId: string;
	nodeRunId: string;
	now: () => string;
	checkpoint: () => Promise<void>;
}): Promise<boolean> {
	for (;;) {
		await input.deps.beforeFlowExecutionStart?.({
			kind: "node_run_running",
			flowRunId: input.flowRunId,
			nodeRunId: input.nodeRunId,
		});
		const startedAt = input.now();
		const result = runFlowRunExecutionStartTransaction(
			input.deps.db,
			input.flowRunId,
			(tx) => {
				const node=tx.sqlite.prepare("SELECT graph_node_id FROM node_runs WHERE node_run_id=? AND flow_run_id=? AND status='ready'").get(input.nodeRunId,input.flowRunId) as {graph_node_id:string}|undefined;
				if(!node)throw new Error(`node_start_fenced: ${input.nodeRunId}`);
				if(!enterNodeExecutionInTx(tx,{flow_run_id:input.flowRunId,graph_node_id:node.graph_node_id,node_run_id:input.nodeRunId,max_flow_entries:input.deps.runtimeLimits?.maxNodeRunsPerFlowRun,at:startedAt}))return false;
				startReadyNodeRunForFlowRunExecution(tx, input.nodeRunId, startedAt);
				return true;
			},
		);
		if (result.kind === "started") {
			if(!result.value)return false;
			await input.deps.afterFlowExecutionStart?.({
				kind: "node_run_running",
				flowRunId: input.flowRunId,
				nodeRunId: input.nodeRunId,
			});
			return true;
		}
		if (result.fence.kind === "pause_pending") {
			settleParkedReadyPause(input);
		}
		await input.checkpoint();
	}
}

/** Commits admission for an existing Guard-repair attempt under the normal Flow fence. */
export async function admitReadyNodeRunAtBoundary<T>(input: {
	deps: NodeStartBoundaryDeps;
	flowRunId: string;
	nodeRunId: string;
	now: () => string;
	checkpoint: () => Promise<void>;
	prepareAdmission: (
		nodeRunId: string,
	) => Promise<{ value: T; isCurrent?: (tx: StorageTransaction) => boolean }>;
	commitAdmission: (
		tx: StorageTransaction,
		value: T,
		nodeRunId: string,
		at: string,
	) => void;
}): Promise<T> {
	let prepared:
		| { value: T; isCurrent?: (tx: StorageTransaction) => boolean }
		| undefined;
	for (;;) {
		await input.deps.beforeFlowExecutionStart?.({
			kind: "node_run_ready",
			flowRunId: input.flowRunId,
			nodeRunId: input.nodeRunId,
		});
		await input.checkpoint();
		prepared ??= await input.prepareAdmission(input.nodeRunId);
		const value = prepared.value;
		const at = input.now();
		const result = runFlowRunExecutionStartTransaction(
			input.deps.db,
			input.flowRunId,
			(tx) => {
				if (prepared?.isCurrent && !prepared.isCurrent(tx)) return false;
				input.commitAdmission(tx, value, input.nodeRunId, at);
				return true;
			},
		);
		if (result.kind === "started") {
			if (!result.value) {
				prepared = undefined;
				continue;
			}
			await input.deps.afterFlowExecutionStart?.({
				kind: "node_run_ready",
				flowRunId: input.flowRunId,
				nodeRunId: input.nodeRunId,
			});
			return value;
		}
		if (result.fence.kind === "pause_pending") settleParkedReadyPause(input);
		await input.checkpoint();
	}
}

function settleParkedReadyPause(input: {
	deps: NodeStartBoundaryDeps;
	flowRunId: string;
	nodeRunId: string;
	now: () => string;
}): void {
	try {
		settleFlowRunPausedWithParkedReadyNode(
			input.deps.db,
			input.flowRunId,
			input.nodeRunId,
			input.now(),
		);
	} catch (error) {
		const current = input.deps.db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(input.flowRunId) as { status: string } | undefined;
		if (
			current?.status === "paused" ||
			isTerminalFlowRunStatus(current?.status ?? "")
		) {
			return;
		}
		throw error;
	}
}
