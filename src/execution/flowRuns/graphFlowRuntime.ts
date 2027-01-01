import { assertSessionRuntimeOpen, readLatestEventSeqSync, type StorageReader } from "../../storage";
import { setTimeout as yieldToEventLoop } from "node:timers/promises";
import { prepareFlowRunContinuationStart } from "./flowContinuation";
import { selectedControlClosureGap, startableWork } from "./flowFrontier";
import { readIncomingResults } from "./nodes/nodeIncomingResults";
import {readDurableNodeAdmissionCutoff} from "./nodes/nodeAdmission";
import { readFlowRunContinuationSourceSync, waitForSessionExecution, runSessionExecutionStart, sessionExecutionTargetStoppedSync } from "../../storage";
import { isTerminalFlowRunStatus } from "../../storage";
import { nodeExceptionValue } from "./nodes/nodeException";
import { readCommandQueueStateSync } from "../../storage";
import { applyIdleConversationQueuedSends } from "../../storage";
import {
	type JsonValue,
} from "../../core";
import {
	type GraphEdge,
	type GraphNode,
	type GraphDefinition,
	graphExecutionPlan,
	visibleVariablesForNode,
} from "../../graph";
import {
	createGuardRunner,
} from "../../guards";
import {
	type PolicyDecision,
	checkToolAllowed,
	checkTypeScriptBindingAllowed,
	checkVariableAccessAllowed,
	resolveNodeAbilityPolicy,
	type NodeAbilityPolicyResolver,
} from "../../abilityPolicy";
import {
	completeNodeWithoutResult,
	publishNodeResult,
	publishOutputNode,
	rejectQueuedFlowRun,
	startFlowRun,
	terminalizeFlowRun,
} from "../../storage";
import { failBranchNode, failRuntimeException, reconcileFlowRunWaiting } from "../../storage";
import type { CommandRecord } from "../../storage";
import {
	settleFlowRunPaused,
} from "../../storage";
import type { SessionDbHandle } from "../../storage";
import {
	executeAINode,
	notifyAINodeLaneProgress,
	prepareAINode,
} from "./nodes/aiNodeExecution";
import type {
	FlowRunAdmission,
	FlowRunAdmissionInput,
} from "./flowRunAdmission";
import {
	applyNormalizedFlowRunCommand,
	createFlowRunAdmission,
	parseStoredGraphPayload,
} from "./flowRunAdmission";
import { DEFAULT_RUNTIME_LIMITS } from "../constants";
import { flowRunClock } from "./flowClock";
import { TERMINAL_TURN_STATUSES_SQL } from "../terminalStatusSets";
import { readScopedFlowRunVariableValues } from "./nodes/flowVariableValues";
import {
	FlowRunStoppedError,
} from "./flowRunCancellation";
import { readDescendantFailure } from "./flowFailureReadiness";
import { readNodeResultOwner } from "./nodes/nodeFactReaders";
import {
	commitNodeAdmissionInTx,
	evaluateNodeAdmission,
	needsGuardRepairAdmission,
	nextNodeAttempt,
	readNodeAttempt,
	readDurableNodeAdmission,
	readDurableNodeAdmissionTypedViews,
} from "./nodes/nodeAdmission";
import { checkNodeWorkAdmissionSync, parkNodeWorkInTx, readFlowRunWorkProtectionSync } from "../../storage";
import { runFlowRunExecutionStartTransaction } from "../../storage";
import {
	typeScriptGuardExecutor,
} from "./nodes/guardRuntime";
import {
	admitReadyNodeRunAtBoundary,
	createReadyNodeRunAtBoundary,
	startReadyNodeRunAtBoundary,
} from "./nodes/nodeStartBoundaries";
import {
	executeDirectToolNode,
} from "./nodes/directToolNodeExecution";
import type {
	KickFlowRunRuntimeInput,
	KickFlowRunRuntimeResult,
	SchedulerStepResult,
	StartGraphVersionRunInput,
	StartGraphVersionRunResult,
} from "../types";
import { isExecutionIntentionalYieldError } from "../types";
import type { RuntimeDeps, NodeExecutionInput } from "./nodes/nodeExecutionInput";
import { configuredVariableNames, readFlowRun } from "./flowRunReaders";
import { executeDecisionNode } from "./nodes/decisionNodeExecution";
import { withNodeDirectories } from "../../typescriptExecution";
import { prepareNodeArtifacts, reconcileQueuedNodeArtifacts } from "./nodes/nodeArtifactView";
import { nodeRunScratchScopeKey } from "../../tools";
import { executeTypeScriptNode } from "./nodes/typescriptNodeExecution";
import { executeInputNode } from "./nodes/inputNodeExecution";

export type FlowRunRuntime = {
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
	kick(input: KickFlowRunRuntimeInput): Promise<KickFlowRunRuntimeResult>;
	wakeActivePass(): void;
	notifyControl(flowRunId: string): void;
};

type PreparedNodeAdmission =
	| { kind: "resumed"; policy: ReturnType<typeof resolvePolicy> }
	| {
			kind: "evaluated";
			policy: ReturnType<typeof resolvePolicy>;
			admission: Awaited<ReturnType<typeof evaluateNodeAdmission>>;
	  }
	| { kind: "failed"; error: JsonValue };

/**
 * The sole ordinary current-process Graph/Flow composition. It serializes one
 * execution per Flow in memory while every durable decision remains fenced by
 * the normalized 25-table fact owners.
 */
/** The non-running Flow statuses the top of the run loop waits on or returns for (terminal ones aside). */
const LOOP_HANDLED_FLOW_STATUSES: ReadonlySet<string> = new Set(["queued", "pausing", "paused", "waiting_input", "waiting_agent", "waiting_tool"]);
const TERMINAL_NODE_RUN_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

export function createFlowRunRuntime(
	deps: RuntimeDeps,
): FlowRunRuntime {
	let activeSessionExecution: Promise<KickFlowRunRuntimeResult> | undefined;
	const signals = new Map<string, Set<() => void>>();
	// The running Flow loop waits on this while nodes run, so that a kick (an
	// answer, a message, a new Run) or a control change starts what it can now.
	const progress: FlowRunProgress = { count: 0, waiters: new Set() };
	let kickedWhileActive: string | undefined;
	const wakeActivePass = () => advanceFlowRunProgress(progress);
	const now = flowRunClock(deps);
	const flowRunAdmission = createFlowRunAdmission({
		db: deps.db,
		now: deps.now,
		teammateGraphRefValidator: deps.teammateGraphRefValidator,
		teammateIdleRuntime: deps.teammateIdleRuntime,
		typescript: deps.typescript,
	});

	const runtime: FlowRunRuntime = {
		admitFlowRun(input) {
			return flowRunAdmission.admitFlowRun(input);
		},

		applyFlowRunCommand(commandId) {
			return flowRunAdmission.applyFlowRunCommand(commandId);
		},

		startExactFlowRun(input) {
			return flowRunAdmission.startExactFlowRun(input);
		},

		startSelectedFlowRun(input) {
			return flowRunAdmission.startSelectedFlowRun(input);
		},

		async kick(input) {
			if (activeSessionExecution) {
				// The running loop picks this up now, or runs once more as it ends.
				kickedWhileActive = input.flowRunId;
				wakeActivePass();
				return snapshotKick(deps.db, input.flowRunId);
			}
			let flowRunId = input.flowRunId;
			let first: KickFlowRunRuntimeResult | undefined;
			// The caller's own Flow reports where its latest pass left it.
			let own: KickFlowRunRuntimeResult | undefined;
			for (;;) {
				const execution = runFlowRunAndQueuedGraphCommands(
					deps,
					flowRunId,
					signals,
					progress,
					now,
				);
				activeSessionExecution = execution;
				let result: KickFlowRunRuntimeResult;
				try {
					result = await execution;
				} catch (error) {
					if (activeSessionExecution === execution) activeSessionExecution = undefined;
					kickedWhileActive = undefined;
					throw error;
				}
				first ??= result;
				if (flowRunId === input.flowRunId) own = result;
				// Checked and released in one synchronous step, so no kick falls between them.
				const again = kickedWhileActive;
				kickedWhileActive = undefined;
				if (again === undefined) {
					if (activeSessionExecution === execution) activeSessionExecution = undefined;
					return own ?? first;
				}
				flowRunId = again;
			}
		},

		wakeActivePass,

		notifyControl(flowRunId) {
			for (const resolve of signals.get(flowRunId) ?? []) resolve();
			signals.delete(flowRunId);
			notifyAINodeLaneProgress(deps.db);
			wakeActivePass();
		},
	};
	return runtime;
}

/** Counts what the Flow loop waits for: an execution ending, a kick or a control change. */
type FlowRunProgress = { count: number; waiters: Set<() => void> };

function advanceFlowRunProgress(progress: FlowRunProgress): void {
	progress.count += 1;
	for (const resolve of progress.waiters) resolve();
	progress.waiters.clear();
}

async function runFlowRunAndQueuedGraphCommands(
	deps: RuntimeDeps,
	initialFlowRunId: string,
	signals: Map<string, Set<() => void>>,
	progress: FlowRunProgress,
	now: () => string,
): Promise<KickFlowRunRuntimeResult> {
	let flowRunId = initialFlowRunId;
	let initialResult: KickFlowRunRuntimeResult | undefined;
	for (;;) {
		let result: KickFlowRunRuntimeResult;
		try {
			result = await runFlowRun(deps, flowRunId, signals, progress, now);
		} catch (error) {
			if (isExecutionIntentionalYieldError(error)) throw error;
			result = settleRuntimeException(deps, flowRunId, error, now);
		}
		if (
			result.result.kind === "terminal" &&
			result.result.status === "failed"
		) {
			deps.modelCancellationRegistry?.cancelFlowRun({
				flowRunId: flowRunId,
				reason: "shutdown",
			});
		}
		initialResult ??= result;
		if (result.result.kind !== "terminal") return initialResult;
		const queuedCommandId = readQueuedGraphCommandId(deps.db);
		if (!queuedCommandId) return initialResult;
		const applied = applyNormalizedFlowRunCommand(deps, queuedCommandId, now());
		if (applied.status !== "applied" || !applied.applied_flow_run_id) {
			return initialResult;
		}
		flowRunId = applied.applied_flow_run_id;
	}
}

/**
 * Runs a Flow until it ends or everything left waits. Nodes run side by side:
 * whenever one finishes (or a kick arrives) the loop starts every node that can
 * start now, except that only one TypeScriptNode runs at a time, so each reads
 * the variables the previous one wrote.
 */
async function runFlowRun(
	deps: RuntimeDeps,
	flowRunId: string,
	signals: Map<string, Set<() => void>>,
	progress: FlowRunProgress,
	now: () => string,
): Promise<KickFlowRunRuntimeResult> {
	const inFlight = new Map<string, { node: GraphNode; done: Promise<void> }>();
	try {
		return await runFlowRunLoop(deps, flowRunId, signals, progress, now, inFlight);
	} finally {
		// Only an exception leaves work running here; a normal return has settled it.
		if (inFlight.size > 0) await Promise.allSettled([...inFlight.values()].map((execution) => execution.done));
	}
}

async function runFlowRunLoop(
	deps: RuntimeDeps,
	flowRunId: string,
	signals: Map<string, Set<() => void>>,
	progress: FlowRunProgress,
	now: () => string,
	inFlight: Map<string, { node: GraphNode; done: Promise<void> }>,
): Promise<KickFlowRunRuntimeResult> {
	// An unexpected error in one execution stops the others' Teammate lanes; an
	// intentional runtime yield is rethrown once every execution has settled.
	let runFailure: unknown;
	let yieldError: unknown;
	const settleInFlight = async () => {
		await Promise.allSettled([...inFlight.values()].map((execution) => execution.done));
		if (yieldError !== undefined) throw yieldError;
	};
	// What happened since this round of the loop began (an execution ended, a
	// kick or a control change) counts even if it came during an awaited step.
	let roundMark = progress.count;
	const waitForProgress = async () => {
		if (progress.count === roundMark) {
			let resolveWake: () => void = () => undefined;
			const woken = new Promise<void>((resolve) => {
				resolveWake = resolve;
				progress.waiters.add(resolve);
			});
			try {
				await Promise.race([woken, ...[...inFlight.values()].map((execution) => execution.done)]);
			} finally {
				progress.waiters.delete(resolveWake);
			}
		}
		if (yieldError !== undefined) await settleInFlight();
	};
	// Work already running is not startable again.
	const startableNow = (graph: GraphDefinition) =>
		startableWork(deps.db, flowRunId, graph).filter(({ next, resumed }) =>
			!inFlight.has(resumed?.node_run_id ?? "") &&
			![...inFlight.values()].some((execution) => execution.node.graph_node_id === next.graph_node_id));
	let flowRun = readFlowRun(deps.db, flowRunId);
	if (!flowRun) throw new Error(`FlowRun not found: ${flowRunId}`);
	for (;;) {
		roundMark = progress.count;
		reconcileQueuedNodeArtifacts(deps.db, flowRunId, now(), deps.scratchManager);
		// A queued message to an idle AINode Conversation either continues a
		// node waiting after a plain reply or becomes direct chat for the agent
		// runtime to answer.
		if (applyIdleConversationQueuedSends(deps.db, { ids: deps.ids, now: now() }).length > 0) {
			void deps.agentRuntime?.drainReadyTurns().catch(() => undefined);
		}
		await waitForSessionExecution(deps.db, { stopped: () => sessionExecutionTargetStoppedSync(deps.db, { flow_run_id: flowRunId }) });
		flowRun = readFlowRun(deps.db, flowRunId);
		if (!flowRun) throw new Error(`FlowRun not found: ${flowRunId}`);
		if (
			inFlight.size > 0 &&
			(isTerminalFlowRunStatus(flowRun.status) || ["paused", "pausing"].includes(flowRun.status))
		) {
			await settleInFlight();
			continue;
		}
		if (isTerminalFlowRunStatus(flowRun.status)) {
			return kickResult(flowRunId, {
				kind: "terminal",
				flowRunId: flowRunId,
				status: flowRun.status,
			});
		}
		if ((flowRun.status === "paused" || flowRun.status === "pausing") && readFlowRunWorkProtectionSync(deps.db,flowRunId,deps.runtimeLimits?.maxNodeRunsPerFlowRun)) return snapshotKick(deps.db,flowRunId);
		if (flowRun.status === "queued") {
			const queuedGraph = parseStoredGraphPayload(
				flowRun.graph_json,
			);
			// A continued Run starts with its parent's variables at the continuation
			// point, recomputed here because that runs TypeScript outside the transaction.
			let continuation: Parameters<typeof startFlowRun>[3];
			const source = readFlowRunContinuationSourceSync(deps.db, flowRunId);
			if (source) {
				const prepared = await prepareContinuationForQueuedFlowRun(deps, flowRunId, source.node_run_id, queuedGraph);
				if (!prepared.ok) {
					try {
						await runSessionExecutionStart(deps.db, () => rejectQueuedFlowRun(deps.db, flowRunId, now(), { code: prepared.code, message: prepared.message }), { stopped: () => sessionExecutionTargetStoppedSync(deps.db, { flow_run_id: flowRunId }) });
					} catch (error) {
						const current = readFlowRun(deps.db, flowRunId);
						if (!current || (!isTerminalFlowRunStatus(current.status) && current.status !== "paused")) throw error;
					}
					continue;
				}
				continuation = {
					variables: prepared.variables,
					restored_from: prepared.restored_from,
					...(prepared.inherited_extra_node_run_ids.length > 0
						? { inherited_extra_node_run_ids: prepared.inherited_extra_node_run_ids }
						: {}),
				};
			}
			try {
				await runSessionExecutionStart(deps.db, () => startFlowRun(deps.db, flowRunId, now(), continuation), { stopped: () => sessionExecutionTargetStoppedSync(deps.db, { flow_run_id: flowRunId }) });
			} catch (error) {
				const current = readFlowRun(deps.db, flowRunId);
				if (
					!current ||
					(!isTerminalFlowRunStatus(current.status) &&
						current.status !== "paused" &&
						current.status !== "pausing")
				) {
					throw error;
				}
			}
			continue;
		}
		if (flowRun.status === "waiting_agent" && deps.agentRuntime) {
			for (const turnId of readWaitingAgentParentTurnIds(deps.db, flowRunId)) {
				// A fenced child may ignore provider abort. A control wake must let the
				// scheduler reread durable ownership without waiting for that provider.
				let wakeDependency!: () => void;
				const changed = new Promise<void>(resolve => { wakeDependency = resolve; progress.waiters.add(resolve); });
				try {
					await Promise.race([deps.agentRuntime.drainParentDependencies(turnId), changed]);
				} finally { progress.waiters.delete(wakeDependency); }
			}
			const recomposed = readFlowRun(deps.db, flowRunId);
			if (recomposed?.status === "running") continue;
		}
		// A node waiting on its own foreground tool (a ShellNode's command, an AINode Turn's foreground call) leaves the Flow
		// `waiting_tool`: it waits like the other two, or the loop would come straight back here without ever yielding to timers or IO.
		if (flowRun.status === "waiting_input" || flowRun.status === "waiting_agent" || flowRun.status === "waiting_tool") {
			// Another branch may still have a node to start while this one waits.
			if (startableNow(parseStoredGraphPayload(flowRun.graph_json)).length === 0) {
				if (inFlight.size === 0) return snapshotKick(deps.db, flowRunId);
				await waitForProgress();
				continue;
			}
			reconcileFlowRunWaiting(deps.db, flowRunId, true, now());
			continue;
		}
		await executionCheckpoint(deps, flowRunId, signals, now);
		flowRun = readFlowRun(deps.db, flowRunId);
		if (flowRun?.status !== "running") {
			// The top of the loop waits on or returns for these. Any other status must not come straight back to the top: with no
			// branch there to wait on it, the loop would only yield to microtasks and starve every timer and IO callback, the one that
			// would change the status included. Wait for an execution of this loop to make progress, or, with none, hand the Flow back.
			if (!flowRun || isTerminalFlowRunStatus(flowRun.status) || LOOP_HANDLED_FLOW_STATUSES.has(flowRun.status)) continue;
			if (inFlight.size === 0) return snapshotKick(deps.db, flowRunId);
			await waitForProgress();
			continue;
		}

		const graph = parseStoredGraphPayload(
			flowRun.graph_json,
		);
		const descendantFailure = readDescendantFailure(
			deps.db,
			flowRunId,
			new Set(graphExecutionPlan(graph).sections.byBranchNode.keys()),
		);
		if (descendantFailure) {
			// The Flow ends only once nothing of it still runs.
			if (inFlight.size > 0) {
				await settleInFlight();
				continue;
			}
			terminalizeFlowRun(deps.db, {
				flow_run_id: flowRunId,
				failed_node_run_id: descendantFailure.node_run_id,
				status: "failed",
				failure: {
					kind: `descendant_${descendantFailure.status}`,
					where: descendantFailure.graph_node_id,
					message: `Node ${descendantFailure.graph_node_id} (${descendantFailure.node_run_id}) ended as ${descendantFailure.status}, so the Flow failed.`,
				},
				terminal_at: now(),
			});
			continue;
		}
		let typeScriptBusy = [...inFlight.values()].some((execution) => execution.node.kind === "TypeScriptNode");
		const candidates = startableNow(graph).filter(({ next }) => {
			if (next.kind !== "TypeScriptNode") return true;
			if (typeScriptBusy) return false;
			typeScriptBusy = true;
			return true;
		});
		if (candidates.length === 0) {
			if (inFlight.size > 0) {
				await waitForProgress();
				continue;
			}
			const incomplete = deps.db.sqlite
				.prepare(`
					SELECT 1 FROM node_runs WHERE flow_run_id=?
					  AND status NOT IN ('succeeded','failed','cancelled','interrupted')
					LIMIT 1
				`)
				.get(flowRunId);
			if (incomplete) {
				// The remaining branches may all wait now; report what they wait on.
				reconcileFlowRunWaiting(deps.db, flowRunId, false, now());
				return snapshotKick(deps.db, flowRunId);
			}
			const closureGap = selectedControlClosureGap(deps.db, flowRunId, graph);
			if (closureGap) {
				terminalizeFlowRun(deps.db, {
					flow_run_id: flowRunId,
					status: "failed",
					failure: { kind: "closure_incomplete", where: closureGap.where, message: closureGap.message },
					terminal_at: now(),
				});
				continue;
			}
			terminalizeFlowRun(deps.db, {
				flow_run_id: flowRunId,
				status: "succeeded",
				terminal_at: now(),
			});
			continue;
		}

		const executions: Parameters<typeof executeNode>[0][] = [];
		const branchNodes = graphExecutionPlan(graph).sections.byBranchNode;
		for (const { next, resumed } of candidates) {
			if (readFlowRun(deps.db, flowRunId)?.status !== "running") break;

			const protection=checkNodeWorkAdmissionSync(deps.db,{flow_run_id:flowRunId,graph_node_id:next.graph_node_id,node_run_id:resumed?.node_run_id,max_flow_entries:deps.runtimeLimits?.maxNodeRunsPerFlowRun});
			if(protection){
				if(resumed)runFlowRunExecutionStartTransaction(deps.db,flowRunId,tx=>parkNodeWorkInTx(tx,{...protection,node_run_id:resumed.node_run_id},flowRunId,now()));
				else await createReadyNodeRunAtBoundary({deps,flowRunId: flowRunId,graphNodeId:next.graph_node_id,now,checkpoint:()=>executionCheckpoint(deps,flowRunId,signals,now),
					prepareAdmission:async()=>({value:protection}),commitAdmission:(tx,value,nodeRunId,at)=>parkNodeWorkInTx(tx,{...value,node_run_id:nodeRunId},flowRunId,at)});
				await settleInFlight();
				return snapshotKick(deps.db,flowRunId);
			}

			let created: { node_run_id: string; attempt: number } | undefined;
			try {
				let incoming = readIncomingResults(deps.db, flowRunId, graph, next);
				const admissionBoundary = {
					deps,
					flowRunId: flowRunId,
					now,
					checkpoint: () =>
						executionCheckpoint(deps, flowRunId, signals, now),
					prepareAdmission: async (
						nodeRunId: string,
					): Promise<{ value: PreparedNodeAdmission; isCurrent:()=>boolean }> => {
						incoming=readIncomingResults(deps.db,flowRunId,graph,next);
						const stamp=JSON.stringify(incoming);
						const isCurrent=()=>JSON.stringify(readIncomingResults(deps.db,flowRunId,graph,next))===stamp;
						try {
							const policy = resolvePolicy(
								deps,
								flowRunId,
								nodeRunId,
								next,
								now,
							);
							const admission = await evaluateNodeAdmission({
								nodeRunId,
								node: next,
								incoming,
								decision: policyDecisionForNode(
									deps,
									flowRunId,
									nodeRunId,
									next,
									graph,
									policy,
								),
								effectivePolicyId: policy.effectivePolicy.id,
								guard: deps.guard ?? createGuardRunner(),
								executeTypeScriptGuard: typeScriptGuardExecutor({
									deps,
									flowRunId: flowRunId,
									nodeRunId,
									attempt: resumed
										? readNodeAttempt(deps.db, nodeRunId)
										: nextNodeAttempt(
												deps.db,
												flowRunId,
												next.graph_node_id,
											),
									node: next,
									graph,
									effectivePolicy: policy.effectivePolicy,
								}),
							});
							return { value: { kind: "evaluated", policy, admission },isCurrent };
						} catch (error) {
							if (
								error instanceof FlowRunStoppedError ||
								isExecutionIntentionalYieldError(error)
							)
								throw error;
							return {
								isCurrent,
								value: {
									kind: "failed",
									error: nodeExceptionValue(error, {
										node_run_id: nodeRunId,
										graph_node_id: next.graph_node_id,
									}),
								},
							};
						}
					},
					commitAdmission: (
						tx: Parameters<typeof commitNodeAdmissionInTx>[0],
						prepared: PreparedNodeAdmission,
						nodeRunId: string,
						settledAt: string,
					) => {
						if (prepared.kind === "resumed")
							throw new Error(`ready_node_admission_resumed: ${nodeRunId}`);
						commitNodeAdmissionInTx(tx, {
							flowRunId: flowRunId,
							nodeRunId,
							targetGraphNodeId: next.graph_node_id,
							prepared,
							maxNodeRuns: deps.runtimeLimits?.maxNodeRunsPerFlowRun ?? DEFAULT_RUNTIME_LIMITS.maxNodeRunsPerFlowRun,
							maxRepairAttempts:
								deps.runtimeLimits?.maxRepairAttemptsPerNode ??
								DEFAULT_RUNTIME_LIMITS.maxRepairAttemptsPerNode,
							ids: deps.ids,
							settledAt,
							inParallelBranch: graphExecutionPlan(graph).sections.byBranchNode.has(next.graph_node_id),
						});
					},
				};
				const nodeRun = resumed
					? {
							node_run_id: resumed.node_run_id,
							admission: needsGuardRepairAdmission(
								deps.db,
								resumed.node_run_id,
							)
								? await admitReadyNodeRunAtBoundary({
										...admissionBoundary,
										nodeRunId: resumed.node_run_id,
									})
								: {
										kind: "resumed" as const,
										policy: resolvePolicy(
											deps,
											flowRunId,
											resumed.node_run_id,
											next,
											now,
										),
									},
						}
					: await createReadyNodeRunAtBoundary({
							...admissionBoundary,
							graphNodeId: next.graph_node_id,
						});
				created = {
					node_run_id: nodeRun.node_run_id,
					attempt: readNodeAttempt(deps.db, nodeRun.node_run_id),
				};
				const prepared = nodeRun.admission;
				if (!prepared) {
					throw new Error(
						`node_admission_policy_missing: ${created.node_run_id}`,
					);
				}
				if (prepared.kind === "failed") continue;
				const policy = prepared.policy;
				const admitted =
					prepared.kind === "resumed"
						? resumed?.status === "running" ||
							readDurableNodeAdmission({
								db: deps.db,
								nodeRunId: created.node_run_id,
								node: next,
								decision: policyDecisionForNode(
									deps,
									flowRunId,
									created.node_run_id,
									next,
									graph,
									policy,
								),
							})
						: prepared.kind === "evaluated" && prepared.admission.admitted;
				if (!admitted) {
					break;
				}
				if (prepared.kind === "resumed") incoming = readIncomingResults(deps.db, flowRunId, graph, next, readDurableNodeAdmissionCutoff(deps.db, created.node_run_id));
				const typedViews =
					prepared.kind === "resumed"
						? readDurableNodeAdmissionTypedViews(deps.db, created.node_run_id)
						: prepared.kind === "evaluated"
							? prepared.admission.typedViews
							: [];


				const execution: Parameters<typeof executeNode>[0] = {
					deps,
					flowRunId: flowRunId,
					graphSnapshotId: flowRun.graph_snapshot_id,
					nodeRunId: created.node_run_id,
					attempt: created.attempt,
					node: next,
					graph,
					incoming,
					typedViews,
					effectivePolicy: policy.effectivePolicy,
					signals,
					now,
					teammateLaneCheckpoint: async () => {
						if (runFailure) throw runFailure;
						await executionCheckpoint(deps, flowRunId, signals, now);
					},
				};
				executions.push(execution);
			} catch (error) {
				settleNodeExecutionError(
					deps,
					flowRunId,
					created?.node_run_id,
					error,
					now,
					next.graph_node_id,
					branchNodes.has(next.graph_node_id),
				);
			}
		}
		// An admission failure parks unstarted work. Admission can also queue a Guard
		// repair Turn on a Teammate after this frontier was chosen, so only work that
		// can still take its Teammate starts now; the rest stays ready for the next.
		const stillStartable = new Set(startableWork(deps.db, flowRunId, graph).flatMap(({ resumed }) => resumed ? [resumed.node_run_id] : []));
		const admitted = executions.filter((execution) =>
			execution.node.kind !== "AINode" || !execution.node.teammate_ref || stillStartable.has(execution.nodeRunId));
		// For an admitted frontier, start Nodes and register all Turn owners before any lane can drain.
		const runnable: typeof executions = [];
		for (const execution of admitted) {
			try {
				const status = (deps.db.sqlite.prepare("SELECT status FROM node_runs WHERE node_run_id=?").get(execution.nodeRunId) as {status: string}).status;
				if (status === "ready") {
					if(!await startReadyNodeRunAtBoundary({deps, flowRunId: flowRunId, nodeRunId: execution.nodeRunId, now, checkpoint: () => executionCheckpoint(deps, flowRunId, signals, now)})){
						await settleInFlight();
						return snapshotKick(deps.db,flowRunId);
					}
				}
				await executionCheckpoint(deps, flowRunId, signals, now);
				if (execution.node.kind === "AINode")
					await prepareAINode({db: deps.db, ids: deps.ids, flowRunId: flowRunId, nodeRunId: execution.nodeRunId, incoming: execution.incoming, now}, execution.node);
				runnable.push(execution);
			} catch (error) {
				settleNodeExecutionError(deps, flowRunId, execution.nodeRunId, error, now, execution.node.graph_node_id, branchNodes.has(execution.node.graph_node_id));
			}
		}
		for (const execution of runnable) {
			// Registered before it starts: an execution that settles at once still leaves the set.
			const entry = { node: execution.node as GraphNode, done: Promise.resolve() };
			inFlight.set(execution.nodeRunId, entry);
			entry.done = (async () => {
				let beforeExecution: number | undefined;
				try {
					beforeExecution = readLatestEventSeqSync(deps.db);
				} catch { /* The host may have closed the DB; fairness is best effort. */ }
				try {
					if (runFailure) throw runFailure;
					const unbind = prepareNodeArtifacts(execution);
					try {
						const scope = deps.scratchManager?.lookupScope(
							nodeRunScratchScopeKey(execution.nodeRunId),
						);
						if (scope?.runDir && execution.node.kind === "TypeScriptNode") {
							await withNodeDirectories(scope.runDir, scope.scratchDir, () =>
								executeNode(execution),
							);
						} else await executeNode(execution);
					} finally {
						unbind();
					}
				} catch (error) {
					// A failure inside a parallel branch ends that branch; anything else stops every lane.
					const inBranch = branchNodes.has(execution.node.graph_node_id) &&
						!isExecutionIntentionalYieldError(error) && !(error instanceof FlowRunStoppedError);
					if (!inBranch && !(error instanceof FlowRunStoppedError)) runFailure ??= error;
					try {
						settleNodeExecutionError(
							deps,
							flowRunId,
							execution.nodeRunId,
							error,
							now,
							execution.node.graph_node_id,
							inBranch,
						);
					} catch (yielded) {
						yieldError ??= yielded;
					}
				} finally {
					// A defensive early return is not durable progress. Keep this
					// execution owned while timers/IO get a chance to settle the state
					// it waits on, instead of repeatedly draining only microtasks.
					let unchanged = false;
					try {
						unchanged = beforeExecution !== undefined && readLatestEventSeqSync(deps.db) === beforeExecution;
					} catch { /* Preserve the execution outcome and always release inFlight. */ }
					if (unchanged) await yieldToEventLoop(0);
					if (deps.scratchManager) {
						try {
							const row = deps.db.sqlite
								.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
								.get(execution.nodeRunId) as { status: string } | undefined;
							if (row && TERMINAL_NODE_RUN_STATUSES.has(row.status)) {
								deps.scratchManager.endScope(
									nodeRunScratchScopeKey(execution.nodeRunId),
								);
							}
						} catch {
							// Best effort: DB may be closing; Session close runs disposeAll().
						}
					}
					inFlight.delete(execution.nodeRunId);
					notifyAINodeLaneProgress(deps.db);
					advanceFlowRunProgress(progress);
					// A sibling still waiting at a pause checkpoint retries settling the pause.
					deps.modelCancellationRegistry?.retryPauseSettle({ flowRunId: flowRunId });
					for (const resolve of signals.get(flowRunId) ?? []) resolve();
					signals.delete(flowRunId);
				}
			})();
		}
		if (inFlight.size > 0) await waitForProgress();
	}
}

function settleNodeExecutionError(
	deps: RuntimeDeps,
	flowRunId: string,
	nodeRunId: string | undefined,
	error: unknown,
	now: () => string,
	graphNodeId: string,
	/** The node runs inside a parallel branch: its failure ends only that branch. */
	inBranch = false,
): void {
	assertSessionRuntimeOpen(deps.db);
	if (isExecutionIntentionalYieldError(error)) throw error;
	const current = readFlowRun(deps.db, flowRunId);
	if (current && isTerminalFlowRunStatus(current.status)) return;
	if (error instanceof FlowRunStoppedError) return;
	if (inBranch && nodeRunId) {
		const failed = failBranchNode(deps.db, {
			flow_run_id: flowRunId,
			node_run_id: nodeRunId,
			error: nodeExceptionValue(error, { graph_node_id: graphNodeId, node_run_id: nodeRunId }),
			terminal_at: now(),
		});
		if ("turn_ids" in failed) deps.agentRuntime?.abortFencedTurns(failed.turn_ids);
		return;
	}
	failRuntimeException(deps.db, {
		flow_run_id: flowRunId,
		where: `node_execution:${graphNodeId}`,
		...(nodeRunId ? { node_run_id: nodeRunId } : {}),
		error: nodeExceptionValue(error, {
			graph_node_id: graphNodeId,
			...(nodeRunId ? { node_run_id: nodeRunId } : {}),
		}),
		terminal_at: now(),
	});
}

async function executeNode(input: NodeExecutionInput): Promise<void> {
	const { deps, node } = input;
	if (node.kind === "StartNode" || node.kind === "EndNode") {
		completeNodeWithoutResult(deps.db, input.nodeRunId, input.now());
		return;
	}
	if (node.kind === "OutputNode") {
		const source = input.incoming.at(-1);
		if (!source) throw new Error("OutputNode requires one producer result.");
		if (node.config.subgraph_return) {
			publishNodeResult(deps.db, {
				node_run_id: input.nodeRunId,
				value: source.value,
				created_at: input.now(),
			});
			return;
		}
		publishOutputNode(deps.db, {
			output_node_run_id: input.nodeRunId,
			producer_node_run_id: readNodeResultOwner(
				deps.db,
				source.nodeResultId,
			),
			source_node_result_id: source.nodeResultId,
			created_at: input.now(),
		});
		return;
	}
	if (node.kind === "AINode") {
		await executeAINode(
			{
				db: input.deps.db,
				ids: input.deps.ids,
				aiNodeTurnRunner: input.deps.aiNodeTurnRunner,
				agentRuntime: input.deps.agentRuntime,
				modelCancellationRegistry: input.deps.modelCancellationRegistry,
				skillCandidateProvider: input.deps.skillCandidateProvider,
				loadedSkillFragmentProvider: input.deps.loadedSkillFragmentProvider,
				guard: input.deps.guard,
				typescript: input.deps.typescript,
				runtimeLimits: input.deps.runtimeLimits,
				flowRunId: input.flowRunId,
				graphSnapshotId: input.graphSnapshotId,
				graph: input.graph,
				nodeRunId: input.nodeRunId,
				attempt: input.attempt,
				incoming: input.incoming,
				effectivePolicy: input.effectivePolicy,
				// The request lists the default tools whatever the node allows; the node's own ability_request applies
				// only when a tool is called (Captain writes any narrower limit into the node's task).
				...(node.ability_request
					? { toolListPolicy: resolvePolicy(deps, input.flowRunId, input.nodeRunId, { ...node, ability_request: undefined }, input.now).effectivePolicy }
					: {}),
				now: input.now,
				teammateLaneCheckpoint: input.teammateLaneCheckpoint,
			},
			node,
		);
		return;
	}
	if (node.kind === "DecisionNode") {
		await executeDecisionNode(input, node);
		return;
	}
	if (node.kind === "TypeScriptNode") {
		await executeTypeScriptNode(input, node);
		return;
	}
	if (node.kind === "InputNode") {
		await executeInputNode(input, node);
		return;
	}
	if (node.kind === "ToolNode" || node.kind === "ShellNode") {
		await executeDirectToolNode({
			...input,
			...(node.kind === "ShellNode" && node.config.reads_variables?.length
				? { shellVariables: readScopedFlowRunVariableValues(input.deps.db, input.flowRunId, node, new Set(node.config.reads_variables)) }
				: {}),
		}, node);
		return;
	}
	throw new Error("Node kind is outside the normalized runtime.");
}

function policyDecisionForNode(
	deps: RuntimeDeps,
	flowRunId: string,
	nodeRunId: string,
	node: GraphNode,
	graph: GraphDefinition,
	policy: ReturnType<NodeAbilityPolicyResolver>,
): PolicyDecision {
	const context = {
		effectivePolicy: policy.effectivePolicy,
		flowRunId: flowRunId,
		nodeRunId,
		graphNodeId: node.graph_node_id,
	};
	if (node.kind === "AINode") {
		const toolId = "tool:ai_node.complete";
		return checkToolAllowed(
			toolId,
			{ ...context, surface: "model_tool_call" },
			{ runtimeAvailable: Boolean(deps.toolInvocationService.getSpec(toolId)) },
		);
	}
	if (node.kind === "TypeScriptNode") {
		const visibleDecls = visibleVariablesForNode(node, graph.contract.variables).map(
			({ localName, type }) => ({ name: localName, type }),
		);
		const readNames = configuredVariableNames(
			node.config.reads_variables,
			visibleDecls,
		);
		const writeNames =
			node.subgraph_boundary?.role === "enter"
				? []
				: node.subgraph_boundary?.role === "exit" && !node.subgraph_boundary.has_receive
					? []
					: configuredVariableNames(
							node.config.writes_variables,
							visibleDecls,
						);
		return combinedTypeScriptPolicyDecision(context, {
			readNames,
			writeNames,
		});
	}
	if (node.kind === "DecisionNode") {
		const visibleDecls = visibleVariablesForNode(node, graph.contract.variables);
		return combinedTypeScriptPolicyDecision(context, {
			readNames: visibleDecls.map((variable) => variable.localName),
			writeNames: [],
		});
	}
	return (
		policy.decisions[0] ?? {
			allowed: true as const,
			policyId: policy.effectivePolicy.id,
			reasonCode: "full_auto_allowed" as const,
		}
	);
}

function combinedTypeScriptPolicyDecision(
	context: {
		effectivePolicy: ReturnType<
			NodeAbilityPolicyResolver
		>["effectivePolicy"];
		flowRunId: string;
		nodeRunId: string;
		graphNodeId: string;
	},
	variables: { readNames: readonly string[]; writeNames: readonly string[] },
): PolicyDecision {
	const policyContext = { ...context, surface: "typescript" as const };
	const checks: PolicyDecision[] = [
		checkTypeScriptBindingAllowed(
			{ binding: "inputs" },
			policyContext,
		),
	];
	if (variables.readNames.length > 0) {
		checks.push(
			checkTypeScriptBindingAllowed(
				{ binding: "variables.read" },
				policyContext,
			),
		);
		for (const variableName of variables.readNames) {
			checks.push(
				checkVariableAccessAllowed(
					{ action: "read", variableName },
					{ ...context, surface: "flow_variable" },
				),
			);
		}
	}
	if (variables.writeNames.length > 0) {
		checks.push(
			checkTypeScriptBindingAllowed(
				{ binding: "variables.write" },
				policyContext,
			),
		);
		for (const variableName of variables.writeNames) {
			checks.push(
				checkVariableAccessAllowed(
					{ action: "write", variableName },
					{ ...context, surface: "flow_variable" },
				),
			);
		}
	}
	checks.push(
		checkTypeScriptBindingAllowed({ binding: "logs" }, policyContext),
	);
	const denied = checks.find(
		(decision): decision is Extract<PolicyDecision, { allowed: false }> =>
			!decision.allowed,
	);
	if (denied) return denied;
	const final = checks.at(-1) as Extract<PolicyDecision, { allowed: true }>;
	return {
		allowed: true,
		policyId: final.policyId,
		reasonCode: final.reasonCode,
		evidence: {
			capability_checks: checks.map((decision) => ({
				reason_code: decision.reasonCode,
				...(decision.evidence ?? {}),
			})),
		},
	};
}

function resolvePolicy(
	deps: RuntimeDeps,
	flowRunId: string,
	nodeRunId: string,
	node: GraphNode,
	now: () => string,
) {
	return (deps.policyResolver ?? resolveNodeAbilityPolicy)({
		...(node.inherited_ability_requests?.length
			? { inheritedGuardPolicies: node.inherited_ability_requests }
			: {}),
		nodeGuardPolicy: node.ability_request,
		nodeKind: node.kind,
		graphNodeId: node.graph_node_id,
		flowRunId: flowRunId,
		nodeRunId,
		now,
	});
}

async function executionCheckpoint(
	deps: RuntimeDeps,
	flowRunId: string,
	signals: Map<string, Set<() => void>>,
	now: () => string,
): Promise<void> {
	const db = deps.db;
	for (;;) {
		await waitForSessionExecution(db, { stopped: () => sessionExecutionTargetStoppedSync(db, { flow_run_id: flowRunId }) });
		const flowRun = readFlowRun(db, flowRunId);
		if (!flowRun || isTerminalFlowRunStatus(flowRun.status)) {
			throw new Error(`flow_execution_stopped: ${flowRunId}`);
		}
		if (flowRun.status === "queued") return;
		if (
			["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(
				flowRun.status,
			)
		)
			return;
		if (flowRun.status === "pausing") {
			try {
				settleFlowRunPaused(db, flowRunId, now());
				// A paused node Turn has let go of its Teammate: queued direct chat
				// (for example a "send now" replacement) may run while the Flow waits.
				void deps.agentRuntime?.drainReadyTurns().catch((error) => {
					console.error("[nimblings] Direct chat dispatch after Flow pause failed:", error);
				});
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.startsWith("flow_pause_not_safe:")
				) {
					throw error;
				}
			}
		}
		await waitForControl(db, signals, flowRunId);
	}
}

function waitForControl(
	db: StorageReader,
	signals: Map<string, Set<() => void>>,
	flowRunId: string,
): Promise<void> {
	return new Promise((resolve) => {
		const waiters = signals.get(flowRunId) ?? new Set<() => void>();
		const release = () => {
			waiters.delete(release);
			if (waiters.size === 0) signals.delete(flowRunId);
			resolve();
		};
		waiters.add(release);
		signals.set(flowRunId, waiters);
		// Register first, then re-read. This closes the resume/stop race
		// between the checkpoint's preceding status read and waiter install.
		const status = readFlowRun(db, flowRunId)?.status;
		if (
			!status ||
			["running", "waiting_input", "waiting_agent", "waiting_tool"].includes(
				status,
			) ||
			isTerminalFlowRunStatus(status)
		)
			release();
	});
}

function readWaitingAgentParentTurnIds(
	db: StorageReader,
	flowRunId: string,
): string[] {
	return (
		db.sqlite
			.prepare(`
				SELECT turn_row.turn_id FROM turns turn_row
				JOIN node_runs node ON node.node_run_id=turn_row.node_run_id
				WHERE node.flow_run_id=? AND turn_row.status='waiting_agent'
				ORDER BY turn_row.created_at, turn_row.turn_id
			`)
			.all(flowRunId) as Array<{ turn_id: string }>
	).map((row) => row.turn_id);
}

function settleRuntimeException(
	deps: RuntimeDeps,
	flowRunId: string,
	error: unknown,
	now: () => string,
): KickFlowRunRuntimeResult {
	const flowRun = readFlowRun(deps.db, flowRunId);
	if (!flowRun) throw error;
	if (isTerminalFlowRunStatus(flowRun.status)) return snapshotKick(deps.db, flowRunId);
	const detail = nodeExceptionValue(error);
	const nodeRunId =
		detail &&
		typeof detail === "object" &&
		!Array.isArray(detail) &&
		typeof detail.node_run_id === "string"
			? detail.node_run_id
			: undefined;
	const turn = nodeRunId
		? (deps.db.sqlite
				.prepare(`
		SELECT turn_id FROM turns WHERE node_run_id=?
		 AND status NOT IN ${TERMINAL_TURN_STATUSES_SQL}
		 ORDER BY turn_ordinal DESC LIMIT 1
	`)
				.get(nodeRunId) as { turn_id: string } | undefined)
		: undefined;
	try {
		failRuntimeException(deps.db, {
			flow_run_id: flowRunId,
			...(nodeRunId ? { node_run_id: nodeRunId } : {}),
			...(turn ? { turn_id: turn.turn_id } : {}),
			where: "flow_loop",
			error: detail,
			terminal_at: now(),
		});
	} catch (settlementError) {
		throw new Error(
			`runtime_exception=${error instanceof Error ? error.message : String(error)}; settlement_exception=${settlementError instanceof Error ? settlementError.message : String(settlementError)}`,
			{ cause: error },
		);
	}
	return snapshotKick(deps.db, flowRunId);
}

async function prepareContinuationForQueuedFlowRun(
	deps: RuntimeDeps,
	flowRunId: string,
	continueFromNodeRunId: string,
	graph: GraphDefinition,
) {
	const row = deps.db.sqlite
		.prepare(`
			SELECT snapshot.graph_id, command.initial_variables_json
			FROM flow_runs flow JOIN graph_snapshots snapshot
			  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			LEFT JOIN commands command ON command.applied_flow_run_id=flow.flow_run_id
			WHERE flow.flow_run_id=?
		`)
		.get(flowRunId) as { graph_id: string; initial_variables_json: string | null };
	return prepareFlowRunContinuationStart({
		db: deps.db,
		typescript: deps.typescript,
		continueFromNodeRunId,
		targetGraphId: row.graph_id,
		targetGraph: graph,
		overrides: row.initial_variables_json == null
			? undefined
			: (JSON.parse(row.initial_variables_json) as Record<string, JsonValue>),
	});
}

function readQueuedGraphCommandId(db: StorageReader): string | undefined {
	return readCommandQueueStateSync(db, "session:flow").automatic_head_command_id;
}

function snapshotKick(
	db: StorageReader,
	flowRunId: string,
): KickFlowRunRuntimeResult {
	const flowRun = readFlowRun(db, flowRunId);
	if (!flowRun) throw new Error(`FlowRun not found: ${flowRunId}`);
	if (isTerminalFlowRunStatus(flowRun.status)) {
		return kickResult(flowRunId, {
			kind: "terminal",
			flowRunId: flowRunId,
			status: flowRun.status,
		});
	}
	if (flowRun.status === "paused" || flowRun.status === "pausing") {
		return kickResult(flowRunId, {
			kind: "blocked",
			flowRunId: flowRunId,
			reason: "paused",
		});
	}
	if (flowRun.status === "waiting_input" || flowRun.status === "waiting_agent") {
		return kickResult(flowRunId, {
			kind: "blocked",
			flowRunId: flowRunId,
			reason: flowRun.status,
		});
	}
	return kickResult(flowRunId, { kind: "idle", flowRunId: flowRunId });
}

function kickResult(
	flowRunId: string,
	result: SchedulerStepResult,
): KickFlowRunRuntimeResult {
	return { flowRunId: flowRunId, result };
}

