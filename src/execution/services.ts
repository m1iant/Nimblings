import { createTeammateTurnLane } from "./agents/teammateTurnLane";
import { createNodeConversationInterruptCleanup } from "./flowRuns/nodes/nodeConversationInterrupt";
import type { AgentModelRuntime } from "./agents/agentRuntime";
import { wakeModelRetries } from "../model";
import type { TeammateRegistry } from "../config";
import { createSessionImageResolver } from "../storage";
import type { EffectiveAbilityPolicy } from "../core";
import {
	type AINodeTurnRunner,
	type AINodeTurnRunnerConfig,
	createAINodeTurnRunner,
} from "../turnLoop";
import type {
	ModelCallPersistenceDecorator,
	ModelProviderAdapter,
	ModelProviderRef,
} from "../model";
import {
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	readFlowRunExecutionFenceSync,
	type StorageModelCallPersistenceInput,
	settleFlowRunPaused,
} from "../storage";
import {
	createToolInvocationService,
	createToolRegistry,
	type ToolInvocationService,
} from "../tools";
import { continueAINodeAfterTurn } from "./flowRuns/nodes/aiNodeContinue";
import { submitAINodeUserMessage } from "./flowRuns/nodes/aiNodeMessage";
import {
	type AgentLoadedSkillFragmentProvider,
	type AgentSkillCandidateProvider,
	createAgentAdmissionRegistry,
	createAgentRuntime,
} from "./agents/agentRuntime";
import { createAgentAdmissionRecovery } from "./agents/agentRecovery";
import { createFullAutoAbilityPolicy, resolveNodeAbilityPolicy } from "../abilityPolicy";
import { notifyAINodeLaneProgress } from "./flowRuns/nodes/aiNodeExecution";
import { type AgentSpawnAdmission, createAgentSpawnBatchExecutor } from "./agents/agentSpawn";
import {
	createFlowRunAncestryModelCallPersistence,
	createFlowRunAncestryModelStreamSink,
	createFlowRunAncestryToolInvocationPersistence,
} from "./flowRuns/flowExecutionBoundaries";
import {
	type FlowRunRuntime,
	createFlowRunRuntime,
} from "./flowRuns/graphFlowRuntime";
import {
	answerInputRequest,
	cancelFlowRun,
	interruptConversation,
	pauseFlowRun,
	recoveryCancel,
	recoveryRestart,
	restartFlowRun,
	resumeFlowRun,
} from "./control/executionCommands";
import {
	createInMemoryFlowRunModelCancellationRegistry,
	type FlowRunModelCancellationRegistry,
} from "./flowRuns/flowRunCancellation";
import {
	type CreateRuntimeToolInvocationServiceInput,
	createRuntimeToolCapabilityManifest,
} from "./agents/runtimeToolInvocation";
import {
	cleanupManagedShellProcesses,
	cleanupManagedShellProcessesForFlowRun,
	observeLostManagedShellProcesses,
	observeNaturalExitedShellProcesses,
} from "./control/shellCleanup";
import type {
	DrainSchedulerResult,
	ExecutionControlService,
	FlowRunService,
	FlowRunScheduler,
	ExecutionServicesDeps,
	ShellProcessCleanupService,
	KickFlowRunRuntimeInput,
} from "./types";

export function createFlowRunService(
	ignoredRuntimeDeps: ExecutionServicesDeps,
	runtime: FlowRunRuntime,
): FlowRunService {
	return {
		startGraphVersionRun(input) {
			return runtime.startExactFlowRun(input);
		},
		startSelectedFlowRun(input) {
			return runtime.startSelectedFlowRun(input);
		},
	};
}

export function createFlowRunScheduler(
	runtimeDeps: ExecutionServicesDeps,
	runtime: FlowRunRuntime,
): FlowRunScheduler {
	return {
		wakeActivePass: runtime.wakeActivePass,
		async kick(input) {
			const result = await runtime.kick(input);
			if (
				result.result.kind === "terminal" &&
				(result.result.status === "succeeded" ||
					result.result.status === "failed")
			) {
				await cleanupManagedShellProcessesForFlowRun(runtimeDeps, {
					flowRunId: input.flowRunId,
					reason: "flow_terminal",
				});
			}
			return result;
		},
	};
}

export function createExecutionControlService(
	deps: ExecutionServicesDeps,
	runtime: FlowRunRuntime,
): ExecutionControlService {
	const nodeInterruptCleanup = createNodeConversationInterruptCleanup(deps, flowRunId => {
		runtime.notifyControl(flowRunId);
		void runtime.kick({ flowRunId: flowRunId }).catch(error => console.error("[nimblings] Node Interrupt reconciliation failed", error));
	});
	/** What cancelling a Flow does to the live runtime: abort its model calls, then end the Shell commands it owns. */
	const abortCancelledFlowRun = async (flowRunId: string): Promise<void> => {
		deps.modelCancellationRegistry?.cancelFlowRun({ flowRunId: flowRunId, reason: "cancelled" });
		const cleanup = await cleanupManagedShellProcesses(deps, { flowRunId: flowRunId, reason: "flow_terminal" });
		if ((cleanup.failures?.length ?? 0) > 0) {
			throw new Error(`Flow cancellation retained ${cleanup.failures?.length ?? 0} live cleanup owner(s).`);
		}
	};
	return {
		async pauseFlowRun(input) {
			const result = await pauseFlowRun(deps, input);
			if (controlApplied(result.status)) {
				const fence = deps.db.transaction(tx => readFlowRunExecutionFenceSync(tx, input.flowRunId));
				const pauseEventId = fence.kind === "pause_pending" || fence.kind === "paused" ? fence.pauseEventId : undefined;
				deps.modelCancellationRegistry?.requestPause({
					flowRunId: input.flowRunId,
					pauseEventId,
					onQuiescent: () =>
						settlePausedFlowRunAtSafeBoundary(deps, input.flowRunId),
				});
				// With no in-flight node work the storage writer already settled paused;
				// its quiescent callback has no pausing transition left to perform.
				if (fence.kind === "paused") void deps.agentRuntime?.drainReadyTurns().catch(error => {
					console.error("[nimblings] Direct chat dispatch after Flow pause failed:", error);
				});
			}
			runtime.notifyControl(input.flowRunId);
			wakeModelRetries({session_id:deps.db.session.session_id,flow_run_id:input.flowRunId},"checkpoint");
			return result;
		},
		async resumeFlowRun(input) {

			const pauseEventId = currentPauseEventId(deps, input.flowRunId);
			const result = await resumeFlowRun(deps, input);
			if (controlApplied(result.status)) {
				deps.modelCancellationRegistry?.continueFlowRun({
					flowRunId: input.flowRunId,
					pauseEventId,
				});
			}
			runtime.notifyControl(input.flowRunId);
			return result;
		},
		async cancelFlowRun(input) {
			const { endedTurnIds, ...result } = await cancelFlowRun(deps, input);
			try {
				if (controlApplied(result.status)) {
					// The children a node spawned in the foreground are this runtime's drains, not the Flow's model calls: abort them too.
					if (endedTurnIds?.length) deps.agentRuntime?.abortFencedTurns(endedTurnIds);
					await abortCancelledFlowRun(input.flowRunId);
				}
			} finally {
				runtime.notifyControl(input.flowRunId);
				// The stopped nodes' Teammates have left their rooms: input owed to them (a notice held while the node
				// waited) may start now, as after a Pause. A Flow waiting for the user has no running loop to do it.
				if (controlApplied(result.status)) void deps.agentRuntime?.drainReadyTurns().catch((error) => {
					console.error("[nimblings] Direct chat dispatch after Flow stop failed:", error);
				});
			}
			return result;
		},
		/** The runtime half of a Flow's cancellation, for a cancellation committed elsewhere (a Session-wide Stop or Kill). */
		async abortCancelledFlowRun(input) {
			try {
				await abortCancelledFlowRun(input.flowRunId);
			} finally {
				runtime.notifyControl(input.flowRunId);
			}
		},
		async answerInputRequest(input) {
			const result = await answerInputRequest(deps, input);
			if (controlApplied(result.status)) {
				runtime.notifyControl(result.flowRunId);
			}
			return result;
		},
		async submitAINodeUserMessage(input) {
			const result = await submitAINodeUserMessage(deps, input);
			const flowRunId = result.runtimeWakeFlowRunId ??
				(result.nodeRunId && controlApplied(result.status) ? result.flowRunId : undefined);
			if (flowRunId) runtime.notifyControl(flowRunId);
			return result;
		},
		continueAINodeAfterTurn(input) {
			return continueAINodeAfterTurn(deps, input);
		},
		async recoveryRestart(input) {
			const result = await recoveryRestart(deps, input);
			if (controlApplied(result.status)) runtime.notifyControl(input.flowRunId);
			return result;
		},
		async restartFlowRun(input) {
			const result = await restartFlowRun(deps, input);
			if (controlApplied(result.status)) runtime.notifyControl(input.flowRunId);
			return result;
		},
		async interruptConversation(input) {
			const result = await interruptConversation(deps, input);
			const interrupted = result.interruptedTurn;
			if (controlApplied(result.status) && interrupted) {
				if (interrupted.flowRunId && interrupted.nodeRunId) {
					nodeInterruptCleanup.start(result.commandId);
					wakeModelRetries({ session_id: deps.db.session.session_id, flow_run_id: interrupted.flowRunId }, "checkpoint");
				} else {
					// Every Turn the Interrupt ended, the children it waited for included (they are this runtime's drains).
					deps.agentRuntime?.abortFencedTurns(interrupted.endedTurnIds ?? [interrupted.turnId]);
				}
			}
			const { interruptedTurn: ignoredInterruptedTurn, ...plain } = result;
			return plain;
		},
		async recoveryCancel(input) {
			const result = await recoveryCancel(deps, input);
			if (controlApplied(result.status)) runtime.notifyControl(input.flowRunId);
			return result;
		},
	};
}

function controlApplied(status: string): boolean {
	return status === "completed" || status === "already_applied";
}

function currentPauseEventId(
	deps: ExecutionServicesDeps,
	flowRunId: string,
): string | undefined {
	const fence = deps.db.transaction((tx) =>
		readFlowRunExecutionFenceSync(tx, flowRunId),
	);
	return fence.kind === "pause_pending" || fence.kind === "paused"
		? fence.pauseEventId
		: undefined;
}

function settlePausedFlowRunAtSafeBoundary(
	deps: ExecutionServicesDeps,
	flowRunId: string,
): void {
	const flowRun = deps.db.sqlite
		.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { status: string } | undefined;
	if (flowRun?.status !== "pausing") return;
	try {
		settleFlowRunPaused(
			deps.db,
			flowRunId,
			deps.now?.() ?? new Date().toISOString(),
		);
		// The paused node Turn has let go of its Teammate: direct chat queued
		// behind it (for example a "send now" replacement) may run now.
		void deps.agentRuntime?.drainReadyTurns().catch((error) => {
			console.error("[nimblings] Direct chat dispatch after Flow pause failed:", error);
		});
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("flow_pause_not_safe:")
		) {
			return;
		}
		throw error;
	}
}

export function createExecutionServices(deps: ExecutionServicesDeps): {
	flowRunService: FlowRunService;
	flowRuntimeService: FlowRunScheduler;
	executionControlService: ExecutionControlService;
	shellProcessCleanupService: ShellProcessCleanupService;
	modelCancellationRegistry: FlowRunModelCancellationRegistry;
	graphFlowRuntime: FlowRunRuntime;
	drainSchedulerUntilIdle(
		input: KickFlowRunRuntimeInput & { maxSteps?: number },
	): Promise<DrainSchedulerResult>;
} {
	const resolvedDeps: ExecutionServicesDeps = {
		...deps,
		modelCancellationRegistry:
			deps.modelCancellationRegistry ??
			createInMemoryFlowRunModelCancellationRegistry(),
	};
	if (!resolvedDeps.aiNodeTurnRunner || !resolvedDeps.toolInvocationService) {
		throw new Error(
			"Normalized Graph/Flow composition requires AINode and Tool services.",
		);
	}
	const flowRunRuntime = createFlowRunRuntime({
		db: resolvedDeps.db,
		ids: resolvedDeps.ids,
		now: resolvedDeps.now,
		guard: resolvedDeps.guard,
		policyResolver: resolvedDeps.policyResolver,
		typescript: resolvedDeps.typescript,
		runtimeLimits: resolvedDeps.runtimeLimits,
		teammateGraphRefValidator: resolvedDeps.teammateGraphRefValidator,
		teammateIdleRuntime: resolvedDeps.teammateIdleRuntime,
		skillCandidateProvider: resolvedDeps.skillCandidateProvider,
		loadedSkillFragmentProvider: resolvedDeps.loadedSkillFragmentProvider,
		beforeFlowExecutionStart: resolvedDeps.beforeFlowExecutionStart,
		afterFlowExecutionStart: resolvedDeps.afterFlowExecutionStart,
		scratchManager: resolvedDeps.scratchManager,
		modelCancellationRegistry: resolvedDeps.modelCancellationRegistry,
		aiNodeTurnRunner: resolvedDeps.aiNodeTurnRunner,
		toolInvocationService: resolvedDeps.toolInvocationService,
		agentRuntime: resolvedDeps.agentRuntime,
	});
	const flowRunScheduler = createFlowRunScheduler(
		resolvedDeps,
		flowRunRuntime,
	);
	return {
		flowRunService: createFlowRunService(resolvedDeps, flowRunRuntime),
		flowRuntimeService: flowRunScheduler,
		executionControlService: createExecutionControlService(
			resolvedDeps,
			flowRunRuntime,
		),
		graphFlowRuntime: flowRunRuntime,
		modelCancellationRegistry:
			resolvedDeps.modelCancellationRegistry as FlowRunModelCancellationRegistry,
		shellProcessCleanupService:
			createShellProcessCleanupService(resolvedDeps),
		async drainSchedulerUntilIdle(input) {
			const kicked = await flowRunScheduler.kick(input);
			return {
				flowRunId: input.flowRunId,
				steps: [kicked.result],
				...(kicked.result.kind === "terminal"
					? { terminalStatus: kicked.result.status }
					: {}),
			};
		},
	};
}

export function createShellProcessCleanupService(
	deps: ExecutionServicesDeps,
): ShellProcessCleanupService {
	return {
		cleanupManagedProcesses(input) {
			return cleanupManagedShellProcesses(deps, input);
		},
		observeNaturalExitedProcesses(input) {
			return observeNaturalExitedShellProcesses(deps, input.snapshots);
		},
		observeLostManagedProcesses(input) {
			return observeLostManagedShellProcesses(deps, input.processRefs);
		},
	};
}

type StorageToolInvocationIds =
	CreateRuntimeToolInvocationServiceInput["toolInvocationIds"];

type ExecutionServiceDependencies = Pick<
	ExecutionServicesDeps,
	| "db"
	| "ids"
	| "now"
	| "typescript"
	| "guard"
	| "policyResolver"
	| "skillCandidateProvider"
	| "loadedSkillFragmentProvider"
	| "teammateGraphRefValidator"
	| "teammateRegistry"
	| "shellProcessController"
	| "teammateIdleRuntime"
	| "mcpRuntimeCleanupService"
	| "modelCancellationRegistry"
	| "onNodeInterruptCleanupObserved"
	| "runtimeLimits"
	| "beforeFlowExecutionStart"
	| "afterFlowExecutionStart"
	| "scratchManager"
>;

export type CreateAINodeExecutionServicesInput =
	ExecutionServiceDependencies & {
		model: ModelProviderRef;
		adapter: ModelProviderAdapter;
		inference?: AINodeTurnRunnerConfig["inference"];
		agent?: AgentModelRuntime;
		nimbling?: AgentModelRuntime;
		teammateRegistry?: TeammateRegistry;
		/** A background spawn's child round ended; the host delivers its result to a Captain caller whose Turn has ended. */
		onAgentSpawnNoticeReady?: (childTurnId: string) => void;
		agentSpawnIds?: CreateRuntimeToolInvocationServiceInput["agentIds"];
		toolInvocationIds?: StorageToolInvocationIds;
		modelCallIds?: StorageModelCallPersistenceInput["ids"];
		persistProviderDebugPayloads?: AINodeTurnRunnerConfig["persistProviderDebugPayloads"];
		modelRetry?: AINodeTurnRunnerConfig["modelRetry"];
		/** Settings/remote per-model limit overrides shared by AINode and Agent requests. */
		modelLimits?: AINodeTurnRunnerConfig["modelLimits"];
		aiNodeRecordingRequestMatchKey?: AINodeTurnRunnerConfig["recordingRequestMatchKey"];
		extraHandlers?: CreateRuntimeToolInvocationServiceInput["extraHandlers"];
		extraCapabilities?: CreateRuntimeToolInvocationServiceInput["extraCapabilities"];
		onManagedShellStarted?: (launchingToolInvocationId: string) => void;
		modelStreamSink?: AINodeTurnRunnerConfig["modelStreamSink"];
		baseInstructions?: AINodeTurnRunnerConfig["baseInstructions"];
		sessionProjectContext?: AINodeTurnRunnerConfig["sessionProjectContext"];
		sessionProjectContextProvider?: AINodeTurnRunnerConfig["sessionProjectContextProvider"];
		modelCallPersistenceDecorator?: ModelCallPersistenceDecorator;
		agentSkillCandidateProvider?: AgentSkillCandidateProvider;
		agentLoadedSkillFragmentProvider?: AgentLoadedSkillFragmentProvider;
		captainEffectivePolicy?: EffectiveAbilityPolicy;
	};

export type AINodeExecutionServices = ReturnType<
	typeof createExecutionServices
> & {
	aiNodeTurnRunner: AINodeTurnRunner;
	toolInvocationService: ToolInvocationService;
	agentRuntime: ReturnType<typeof createAgentRuntime>;
	toolRuntimeManifest: ReturnType<
		typeof createRuntimeToolCapabilityManifest
	>["manifest"];
	model: ModelProviderRef;
};

export function createAINodeExecutionServices(
	input: CreateAINodeExecutionServicesInput,
): AINodeExecutionServices {
	const modelCancellationRegistry =
		input.modelCancellationRegistry ??
		createInMemoryFlowRunModelCancellationRegistry();
	const agentAdmissionRegistry =
		createAgentAdmissionRegistry();
	// Set once the Agent runtime exists. A background child is nobody's dependency: it starts here, on its own.
	let startNotifyChild: ((childTurnId: string) => void) | undefined;
	const admitSpawn = (admission: AgentSpawnAdmission) => {
		agentAdmissionRegistry.register(admission);
		if (admission.mode === "background") startNotifyChild?.(admission.childTurnId);
	};
	const toolRuntimeInput: CreateRuntimeToolInvocationServiceInput = {
		db: input.db,
		teammateRegistry: input.teammateRegistry,
		now: input.now,
		agentIds: input.agentSpawnIds ?? input.ids,
		toolInvocationIds: input.toolInvocationIds ?? input.ids,
		extraHandlers: input.extraHandlers,
		extraCapabilities: input.extraCapabilities,
		onAgentSpawnAdmitted: admitSpawn,
	};
	const toolRuntimeBuild =
		createRuntimeToolCapabilityManifest(toolRuntimeInput);
	const toolInvocationService = createToolInvocationService({
		scratchManager: input.scratchManager,
		registry: createToolRegistry(toolRuntimeBuild.handlers, {
			runtime_capability_id_by_tool_id:
				toolRuntimeBuild.manifest.runtime_capability_id_by_tool_id,
		}),
		persistence: createFlowRunAncestryToolInvocationPersistence({
			db: input.db,
			base: createStorageToolInvocationPersistence({
				db: input.db,
				ids: input.toolInvocationIds ?? input.ids,
				now: input.now,
			}),
			now: input.now,
			registry: modelCancellationRegistry,
			beforeStart: input.beforeFlowExecutionStart,
			afterStart: async (boundary) => {
				if (boundary.kind === "tool_invocation" && boundary.turnId) {
					const turn = input.db.sqlite
						.prepare("SELECT status FROM turns WHERE turn_id=?")
						.get(boundary.turnId) as { status: string } | undefined;
					if (turn?.status.startsWith("waiting_")) {
						agentRuntime.teammateLane.release(boundary.turnId);
						notifyAINodeLaneProgress(input.db);
					}
				}
				await input.afterFlowExecutionStart?.(boundary);
			},
			onManagedShellStarted: input.onManagedShellStarted,
		}),
		atomicModelToolCallBatchExecutor: createAgentSpawnBatchExecutor({
			db: input.db,
			teammateRegistry: input.teammateRegistry,
			projectRoot: input.db.session.project_root,
			now: input.now,
			ids: input.agentSpawnIds ?? input.ids,
			onAdmitted: admitSpawn,
		}),
	});
	let afterModelCallTerminal: ((flowRunId: string) => void) | undefined;
	const durableModelPersistence = createFlowRunAncestryModelCallPersistence({
		afterTerminal: (flowRunId) => afterModelCallTerminal?.(flowRunId),
		db: input.db,
		base: createStorageModelCallPersistence({
			db: input.db,
			ids: input.modelCallIds ?? input.ids,
			now: input.now,
		}),
		now: input.now,
		registry: modelCancellationRegistry,
		beforeStart: input.beforeFlowExecutionStart,
		afterStart: input.afterFlowExecutionStart,
	});
	const modelPersistence = input.modelCallPersistenceDecorator
		? input.modelCallPersistenceDecorator(durableModelPersistence)
		: durableModelPersistence;
	const aiNodeTurnRunner = createAINodeTurnRunner({
		model: input.model,
		modelLimits: input.modelLimits,
		inference: input.inference,
		teammateModel: input.agent?.model,
		teammateInference: input.agent ? input.agent.inference : input.inference,
		teammateAdapter: input.agent?.adapter,
		adapter: input.adapter,
		persistence: modelPersistence,
		imageResolver: createSessionImageResolver(input.db),
		persistProviderDebugPayloads: input.persistProviderDebugPayloads,
		modelRetry: input.modelRetry,
		recordingRequestMatchKey: input.aiNodeRecordingRequestMatchKey,
		toolInvocationService,
		modelStreamSink: createFlowRunAncestryModelStreamSink(
			input.db,
			input.modelStreamSink,
		),
		baseInstructions: input.baseInstructions,
		sessionProjectContext: input.sessionProjectContext,
		projectRoot: input.db.session.project_root,
		sessionProjectContextProvider: input.sessionProjectContextProvider,
	});
	// Set once the Flow services exist: a settled direct chat wakes the Flow whose node Turn waited behind it.
	let wakeFlowRunAfterDirectChat: ((flowRunId: string) => void) | undefined;
	const agentRuntime = createAgentRuntime({
		persistProviderDebugPayloads: input.persistProviderDebugPayloads,
		wakeFlow: (flowRunId) => wakeFlowRunAfterDirectChat?.(flowRunId),
		onTurnSettled: () => notifyAINodeLaneProgress(input.db),
		onAgentSpawnNoticeReady: input.onAgentSpawnNoticeReady,
		db: input.db,
		modelRetry: input.modelRetry,
		modelLimits: input.modelLimits,
		model: input.agent?.model ?? input.model,
		adapter: input.agent?.adapter ?? input.adapter,
		inference: input.agent ? input.agent.inference : input.inference,
		nimbling: input.nimbling,
		modelPersistence,
		toolInvocationService,
		teammateLane: createTeammateTurnLane({
			db: input.db,
			teammateRegistry: input.teammateRegistry,
			projectRoot: input.db.session.project_root,
			now: input.now,
		}),
		admissionRegistry: agentAdmissionRegistry,
		// Direct chat with a Teammate or nimbling has no spawn behind it, so its
		// admission is always recovered from the durable rows; the Session's
		// Captain policy is the parent policy when no node owns the Conversation.
		recoverAdmission: createAgentAdmissionRecovery({
			db: input.db,
			captainEffectivePolicy:
				input.captainEffectivePolicy ?? defaultSessionChatPolicy(input.now),
			teammateRegistry: input.teammateRegistry,
			projectRoot: input.db.session.project_root,
			policyResolver: input.policyResolver,
			now: input.now,
		}),
		now: input.now,
		baseInstructions: input.baseInstructions,
		sessionProjectContext: input.sessionProjectContext,
		sessionProjectContextProvider: input.sessionProjectContextProvider,
		skillCandidateProvider: input.agentSkillCandidateProvider,
		loadedSkillFragmentProvider: input.agentLoadedSkillFragmentProvider,
		policyResolver: input.policyResolver,
		scratchManager: input.scratchManager,
	});
	const executionServices = createExecutionServices({
		...input,
		modelCancellationRegistry,
		aiNodeTurnRunner: aiNodeTurnRunner,
		toolInvocationService,
		agentRuntime,
		loadedSkillFragmentProvider: input.loadedSkillFragmentProvider,
	});
	// A model call that ends after its Turn was paused (a late reply that the
	// runner discarded) is the last in-flight operation of that pause: settle the
	// Flow to `paused` now and let queued direct chat run.
	afterModelCallTerminal = (flowRunId) => {
		const flowRun = input.db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string } | undefined;
		if (flowRun?.status !== "pausing") return;
		try {
			settleFlowRunPaused(input.db, flowRunId, input.now?.() ?? new Date().toISOString());
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("flow_pause_not_safe:")) return;
			throw error;
		}
		void agentRuntime.drainReadyTurns().catch((error) => {
			console.error("[nimblings] Direct chat dispatch after Flow pause failed:", error);
		});
	};
	startNotifyChild = (childTurnId) => {
		// After the spawn call's own transaction: the child Turn is queued and its admission registered.
		queueMicrotask(() => {
			void Promise.resolve().then(() => agentRuntime.drainTurn(childTurnId)).catch((error: unknown) => {
				// A Session that closed meanwhile restarts the child from its durable queued Turn.
				if (!(error instanceof Error && /database is closed/u.test(error.message)))
					console.error("[nimblings] Notify Agent spawn did not start:", error);
			});
		});
	};
	wakeFlowRunAfterDirectChat = (flowRunId) => {
		void executionServices.flowRuntimeService.kick({ flowRunId: flowRunId }).catch((error) => {
			console.error("[nimblings] Flow wake after direct chat failed:", error);
		});
	};
	return {
		...executionServices,
		aiNodeTurnRunner: aiNodeTurnRunner,
		toolInvocationService,
		agentRuntime,
		toolRuntimeManifest: toolRuntimeBuild.manifest,
		model: input.model,
	};
}

/** The parent policy of Session-level chat when the host supplied no Captain policy. */
function defaultSessionChatPolicy(now?: () => string): EffectiveAbilityPolicy {
	return resolveNodeAbilityPolicy({
		projectPolicy: createFullAutoAbilityPolicy({
			id: "policy_session_chat",
			sourceRef: "session_chat_default",
		}),
		nodeKind: "AINode",
		graphNodeId: "session_chat",
		actorId: "actor_captain",
		now: now ?? (() => new Date().toISOString()),
	}).effectivePolicy;
}
