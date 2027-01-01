import { assertSessionRuntimeOpen, readToolResultInputVisibility, stableJson, type StorageReader } from "../../../storage";
import { readNodeConversationInterruptSync, nodeInterruptedTaskFrameSql } from "../../../storage";
import { readNodeTurnInterruptOpening } from "../../control/turnInterruptOpening";
import { applyContextCheckpointToOwningHistory } from "../../context/contextCheckpointHistory";
import { commitContextCheckpoint, contextCheckpointHistoryItem } from "../../../turnLoop";
import { parseReasoningItemBody, readConversationContextLedger, readLatestAINodeTasks, readLatestResponseIds, storeAINodeTasks, turnKeepsHistorySql } from "../../../storage";
import { countTurnModelCalls, countTurnToolInvocations, nextUnusedModelCallId, isTerminalFlowRunStatus } from "../../../storage";
import {
	readTurnInterruptByOldTurnSync,
	readTurnInterruptByReplacementTurnSync,
} from "../../../storage";
import { TurnSteerContinuationRequiredError, aiNodeResultNodeValue, resolveWorkCountLimit, workCountLimitReached } from "../../../core";
import { readFlowRunContinuationSourceSync, readInheritedNodeRunFactsSync, readPendingTurnSteersSync } from "../../../storage";
import { prepareAINodeModelRequest, readConversationResultHandoffs } from "./aiNodeModelHistory";
import { readUnsettledToolCalls } from "../../agents/unsettledToolCalls";
import type { ToolResultFollowupSnapshot } from "../../../modelContext";
import { canListTeammatePeers, readTurnTeammateCatalog } from "../../context/teammateCatalog";
import { baselineContextVersions, rebaseTurnContext, settleTurnContext } from "../../context/conversationContext";
import { AI_NODE_NO_MESSAGE_TEXT, NODE_TASKS_PROMPT } from "../../../prompts";
import {
	runSessionExecutionStart,
	waitForSessionExecution,
	sessionExecutionTargetStoppedSync,
} from "../../../storage";
import { nodeExceptionValue } from "./nodeException";
import type { IncomingResult } from "../../../graph";
import { type AINodeInputDiagnostic, resolveAINodeIncomingText } from "./aiNodeIncoming";
import type { TeammateDefinition } from "../../../config";
import type { AINodeTurnRunner } from "../../../turnLoop";
import { readForkCaptainContextForGraphSnapshot } from "../../../turnLoop";
import type { EffectiveAbilityPolicy } from "../../../core";
import { type GraphNode, type GraphDefinition, graphExecutionPlan } from "../../../graph";
import type { GuardRunner } from "../../../guards";
import type { OwningActorHistoryItem } from "../../../modelContext";
import {
	historicalItemText,
	historicalItemContent,
	readTurnHistoryItems,
} from "../../agents/teammateHistory";
import { modelFinalText, type ModelCancellationToken, type ModelResponse } from "../../../model";
import {
	AINodeConversationBusyError,
	captureAINodeInputReferences,
	completeAINodeTurn,
	createAINodeTurn,
	failAINodeGuardAttempt,
	resumeAINodeTurnExecution,
} from "../../../storage";
import { createGuardRepairAttemptInTx } from "../../../storage";
import { failBranchNode, failRuntimeException } from "../../../storage";
import { completeTurnWithAssistantOutput } from "../../../storage";
import { readLatestDurableModelResponse } from "../../../storage";
import {
	startNodeRun,
} from "../../../storage";
import type { SessionDbHandle } from "../../../storage";
import { newStorageId } from "../../../storage";
import type { TypeScriptExecutionService } from "../../../typescriptExecution";
import {
	type AgentRuntime,
	readToolResultFollowups,
} from "../../agents/agentRuntime";
import {
	teammateInference,
	resolveCurrentTeammateExecutionPolicy,
} from "../../agents/teammateExecutionPolicy";
import {
	FlowRunStoppedError,
	type FlowRunModelCancellationRegistry,
} from "../flowRunCancellation";
import { evaluateOutputGuard, guardFactRecorder } from "./guardRuntime";
import type {
	LoadedSkillFragmentProvider,
	ExecutionLimits,
	SkillCandidateProvider,
} from "../../types";
import {
	isExecutionIntentionalYieldError,
} from "../../types";

type AINodeExecutionInput = {
	db: SessionDbHandle;
	ids?: { next(prefix: string): string };
	aiNodeTurnRunner: AINodeTurnRunner;
	agentRuntime?: AgentRuntime;
	modelCancellationRegistry?: FlowRunModelCancellationRegistry;
	skillCandidateProvider?: SkillCandidateProvider;
	loadedSkillFragmentProvider?: LoadedSkillFragmentProvider;
	guard?: GuardRunner;
	typescript?: TypeScriptExecutionService;
	runtimeLimits?: Partial<ExecutionLimits>;
	flowRunId: string;
	graphSnapshotId: string;
	graph: GraphDefinition;
	nodeRunId: string;
	attempt: number;
	incoming: readonly IncomingResult[];
	effectivePolicy: EffectiveAbilityPolicy;
	/** The node's policy without its own ability_request; it decides which tools a Teammate node lists. */
	toolListPolicy?: EffectiveAbilityPolicy;
	now: () => string;
	/** Current frontier/control fence, checked again after a lane wake. */
	teammateLaneCheckpoint?: () => Promise<void>;
};

type LaneProgress = { revision: number; waiters: Set<() => void> };
const laneProgress = new WeakMap<SessionDbHandle, LaneProgress>();

function currentLaneProgress(db: SessionDbHandle): LaneProgress {
	let progress = laneProgress.get(db);
	if (!progress) {
		progress = { revision: 0, waiters: new Set() };
		laneProgress.set(db, progress);
	}
	return progress;
}

/** Wake current-process Graph continuations after a durable dependency/control boundary. */
export function notifyAINodeLaneProgress(db: SessionDbHandle): void {
	const progress = currentLaneProgress(db);
	progress.revision += 1;
	for (const wake of [...progress.waiters]) wake();
}

function waitForLaneProgress(
	db: SessionDbHandle,
	revision: number,
): Promise<void> {
	const progress = currentLaneProgress(db);
	if (progress.revision !== revision) return Promise.resolve();
	return new Promise((resolve) => {
		const wake = () => {
			progress.waiters.delete(wake);
			resolve();
		};
		progress.waiters.add(wake);
		if (progress.revision !== revision) wake();
	});
}

/** Applies one exact ordinary AINode Conversation head for this active Flow. */
/** The incoming execution edges did not hand this AINode exactly one usable string. */
class AINodeIncomingInputError extends Error {
	readonly code = "ai_node_input_invalid";
	constructor(readonly diagnostics: readonly AINodeInputDiagnostic[]) {
		super(diagnostics.map((diagnostic) => diagnostic.message).join(" "));
		this.name = "AINodeIncomingInputError";
	}
}

/**
 * Owns the current-process AINode execution boundary, including Teammate
 * lane acquisition, dependency re-entry, and the terminal recovery handoff.
 */
export async function prepareAINode(
	input: Pick<
		AINodeExecutionInput,
		"db" | "flowRunId" | "nodeRunId" | "ids" | "incoming" | "now"
	>,
	node: Extract<GraphNode, { kind: "AINode" }>,
): Promise<AINodeTurnRow> {
	let turn = readAINodeTurn(input.db, input.nodeRunId);
	if (!turn) {
		// This visit's message: the one non-empty string the execution path handed over. The node's
		// fixed task is in the conversation's node tasks; the fixed task is not repeated as a visit message.
		const incomingText = resolveAINodeIncomingText(input.incoming);
		if (incomingText.diagnostics.length > 0) {
			throw new AINodeIncomingInputError(incomingText.diagnostics);
		}
		const captainActor = !node.teammate_ref ? input.db.sqlite.prepare(`SELECT actor_id FROM actors
			WHERE actor_kind='captain' AND lifecycle='active' ORDER BY created_at, actor_id LIMIT 1`).get() as { actor_id: string } | undefined : undefined;
		const created = await runSessionExecutionStart(
			input.db,
			() =>
				createAINodeTurn(input.db, {
					node_run_id: input.nodeRunId,
					prompt: incomingText.text ?? AI_NODE_NO_MESSAGE_TEXT,
					...(node.teammate_ref
						? {
								teammate_id: node.teammate_ref.teammateId,
								actor_id: nextRuntimeId(input, "actor"),
							}
						: captainActor ? { parent_actor_id: captainActor.actor_id, actor_id: nextRuntimeId(input, "actor") } : {}),
					conversation_id: nextRuntimeId(input, "conversation"),
					input_item_id: nextRuntimeId(input, "item"),
					turn_id: nextRuntimeId(input, "turn"),
					created_at: input.now(),
				}),
			{
				stopped: () =>
					sessionExecutionTargetStoppedSync(input.db, {
						flow_run_id: input.flowRunId,
					}),
			},
		);
		turn = {
			turn_id: created.turn_id,
			actor_id: created.actor_id ?? null,
			conversation_id: created.conversation_id,
			status: created.status,
			execution_teammate_id: node.teammate_ref?.teammateId ?? null,
		};
	}
	return turn;
}

/**
 * Character budget for inlining every task prompt of a shared Teammate into the
 * fixed `NODE_TASKS_PROMPT` prefix. Above this threshold (e.g. a Teammate serving
 * many heterogeneous subgraphs), `NODE_TASKS_PROMPT` stays a fixed, cache-stable
 * compact index while each visit delivers the active node's full prompt and schema
 * on demand in `AI_NODE_VISIT_PROMPT`.
 */
export const NODE_TASKS_INLINE_BUDGET_CHARS = 24_000;

export type TeammatePromptFootprint = {
	teammateId: string;
	totalNodes: number;
	dedupedNodes: number;
	duplicateNodesSaved: number;
	rawInlineChars: number;
	dedupedInlineChars: number;
	effectivePrefixChars: number;
	effectivePrefixTokensEstimate: number;
	mode: "inline" | "on_demand_index";
	maxOnDemandVisitChars: number;
	maxOnDemandVisitTokensEstimate: number;
	totalSavingsChars: number;
};

type BuiltAINodeTasks = {
	title: string;
	text: string;
	onDemand: boolean;
	metrics: {
		totalNodes: number;
		dedupedNodes: number;
		rawInlineChars: number;
		dedupedInlineChars: number;
		maxSingleTaskChars: number;
	};
};

function estimatePromptTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

function buildAINodeTasksForNodes(input: {
	nodes: readonly Extract<GraphNode, { kind: "AINode" }>[];
	db?: SessionDbHandle;
	graphSnapshotId?: string;
	inlineBudgetChars?: number;
	includeRawMetrics?: boolean;
}): BuiltAINodeTasks {
	const inlineBudgetChars = input.inlineBudgetChars ?? NODE_TASKS_INLINE_BUDGET_CHARS;
	const dedupedNodes: Array<{
		graphNodeId: string;
		label?: string;
		task: string;
		dataSchema?: Extract<GraphNode, { kind: "AINode" }>["config"]["data_schema"];
	}> = [];
	const headingBySubgraphKey = new Map<string, string>();
	const usedHeadings = new Set<string>(
		input.nodes
			.filter((candidate) => !candidate.subgraph_origin)
			.map((candidate) => candidate.graph_node_id),
	);
	const taskHeadingByExpandedId = new Map<string, string>();
	const allocateUniqueHeading = (preferred: string, fallback: string): string => {
		if (!usedHeadings.has(preferred)) return preferred;
		if (!usedHeadings.has(fallback)) return fallback;
		let suffix = 2;
		while (usedHeadings.has(`${fallback}#${suffix}`)) suffix += 1;
		return `${fallback}#${suffix}`;
	};
	for (const candidate of input.nodes) {
		const origin = candidate.subgraph_origin;
		if (!origin) {
			dedupedNodes.push({
				graphNodeId: candidate.graph_node_id,
				...(candidate.label ? { label: candidate.label } : {}),
				task: candidate.config.initial_prompt,
				...(candidate.config.data_schema !== undefined ? { dataSchema: candidate.config.data_schema } : {}),
			});
			usedHeadings.add(candidate.graph_node_id);
			taskHeadingByExpandedId.set(candidate.graph_node_id, candidate.graph_node_id);
			continue;
		}
		const dedupKey = `${origin.source_snapshot_id}::${origin.source_node_id}::${candidate.config.initial_prompt}::${candidate.config.data_schema === undefined ? "" : stableJson(candidate.config.data_schema)}`;
		const existingHeading = headingBySubgraphKey.get(dedupKey);
		if (existingHeading !== undefined) {
			taskHeadingByExpandedId.set(candidate.graph_node_id, existingHeading);
			continue;
		}
		const canonicalHeading = allocateUniqueHeading(
			origin.source_node_id,
			`${origin.source_graph_name}::${origin.source_node_id}`,
		);
		headingBySubgraphKey.set(dedupKey, canonicalHeading);
		usedHeadings.add(canonicalHeading);
		taskHeadingByExpandedId.set(candidate.graph_node_id, canonicalHeading);
		dedupedNodes.push({
			graphNodeId: canonicalHeading,
			...(candidate.label ? { label: candidate.label } : {}),
			task: candidate.config.initial_prompt,
			...(candidate.config.data_schema !== undefined ? { dataSchema: candidate.config.data_schema } : {}),
		});
	}

	const forkCaptainByOrigin = new Map<string, string[]>();
	const dbHandle = input.db;
	if (dbHandle && input.graphSnapshotId) {
		for (const candidate of input.nodes) {
			if (candidate.config.context_mode !== "fork_captain") continue;
			const originSnapshotId = candidate.subgraph_origin?.source_snapshot_id ?? input.graphSnapshotId;
			const heading = taskHeadingByExpandedId.get(candidate.graph_node_id) ?? candidate.graph_node_id;
			const list = forkCaptainByOrigin.get(originSnapshotId) ?? [];
			if (!list.includes(heading)) list.push(heading);
			forkCaptainByOrigin.set(originSnapshotId, list);
		}
	}
	const selectedCaptainHistories = dbHandle
		? [...forkCaptainByOrigin.entries()].map(([originSnapshotId, graphNodeIds]) => ({
				graphNodeIds,
				text: readForkCaptainContextForGraphSnapshot(dbHandle, originSnapshotId),
			}))
		: [];
	const captainProps = selectedCaptainHistories.length === 1
		? { selectedCaptainHistory: selectedCaptainHistories[0] }
		: selectedCaptainHistories.length > 1
			? { selectedCaptainHistories }
			: {};

	const dedupedTasksOnly = NODE_TASKS_PROMPT({ nodes: dedupedNodes });
	const useOnDemand = dedupedNodes.length > 1 && dedupedTasksOnly.text.length > inlineBudgetChars;
	const chosen = useOnDemand
		? NODE_TASKS_PROMPT({ nodes: dedupedNodes, ...captainProps, compactIndex: true })
		: selectedCaptainHistories.length === 0
			? dedupedTasksOnly
			: NODE_TASKS_PROMPT({ nodes: dedupedNodes, ...captainProps });
	let rawInlineChars = chosen.text.length;
	let dedupedInlineChars = chosen.text.length;
	let maxSingleTaskChars = 0;
	if (input.includeRawMetrics) {
		const rawInlinePrompt = NODE_TASKS_PROMPT({
			nodes: input.nodes.map((candidate) => ({
				graphNodeId: candidate.graph_node_id,
				...(candidate.label ? { label: candidate.label } : {}),
				task: candidate.config.initial_prompt,
				...(candidate.config.data_schema !== undefined ? { dataSchema: candidate.config.data_schema } : {}),
			})),
			...captainProps,
		});
		rawInlineChars = rawInlinePrompt.text.length;
		dedupedInlineChars = useOnDemand
			? NODE_TASKS_PROMPT({ nodes: dedupedNodes, ...captainProps }).text.length
			: chosen.text.length;
		maxSingleTaskChars = dedupedNodes.reduce((max, entry) => {
			const schemaLen = entry.dataSchema !== undefined ? JSON.stringify(entry.dataSchema).length + 80 : 0;
			return Math.max(max, entry.task.length + schemaLen);
		}, 0);
	}
	return {
		title: chosen.title,
		text: chosen.text,
		onDemand: useOnDemand,
		metrics: {
			totalNodes: input.nodes.length,
			dedupedNodes: dedupedNodes.length,
			rawInlineChars,
			dedupedInlineChars,
			maxSingleTaskChars,
		},
	};
}

/**
 * Evaluate prompt footprint and on-demand index savings across all Teammate groups
 * in an expanded Graph (for large heterogeneous subgraph sizing and regression tests).
 */
export function evaluateGraphPromptFootprint(input: {
	graph: GraphDefinition;
	db?: SessionDbHandle;
	graphSnapshotId?: string;
	inlineBudgetChars?: number;
}): TeammatePromptFootprint[] {
	const groups = new Map<string, Extract<GraphNode, { kind: "AINode" }>[]>();
	for (const node of input.graph.nodes) {
		if (node.kind !== "AINode") continue;
		const key = node.teammate_ref?.teammateId ?? `standalone:${node.graph_node_id}`;
		const list = groups.get(key) ?? [];
		list.push(node);
		groups.set(key, list);
	}
	const results: TeammatePromptFootprint[] = [];
	for (const [teammateId, nodes] of groups) {
		const built = buildAINodeTasksForNodes({
			nodes,
			db: input.db,
			graphSnapshotId: input.graphSnapshotId,
			inlineBudgetChars: input.inlineBudgetChars,
			includeRawMetrics: true,
		});
		const maxOnDemandVisitChars = built.onDemand ? built.metrics.maxSingleTaskChars : 0;
		results.push({
			teammateId,
			totalNodes: built.metrics.totalNodes,
			dedupedNodes: built.metrics.dedupedNodes,
			duplicateNodesSaved: built.metrics.totalNodes - built.metrics.dedupedNodes,
			rawInlineChars: built.metrics.rawInlineChars,
			dedupedInlineChars: built.metrics.dedupedInlineChars,
			effectivePrefixChars: built.text.length,
			effectivePrefixTokensEstimate: estimatePromptTokens(built.text.length),
			mode: built.onDemand ? "on_demand_index" : "inline",
			maxOnDemandVisitChars,
			maxOnDemandVisitTokensEstimate: estimatePromptTokens(maxOnDemandVisitChars),
			totalSavingsChars: Math.max(0, built.metrics.rawInlineChars - built.text.length),
		});
	}
	return results;
}

/**
 * The node tasks this AINode's conversation serves in the run's Graph: every AINode of the same Teammate
 * (a Teammate moves between them without its node tasks changing), or this node alone without a Teammate.
 */
function aiNodeTasks(
	input: Pick<AINodeExecutionInput, "db" | "graph" | "graphSnapshotId">,
	node: Extract<GraphNode, { kind: "AINode" }>,
): { title: string; text: string; onDemand: boolean } {
	const teammateId = node.teammate_ref?.teammateId;
	const nodes = teammateId
		? input.graph.nodes.filter((candidate): candidate is Extract<GraphNode, { kind: "AINode" }> =>
			candidate.kind === "AINode" && candidate.teammate_ref?.teammateId === teammateId)
		: [node];
	const built = buildAINodeTasksForNodes({
		nodes,
		db: input.db,
		graphSnapshotId: input.graphSnapshotId,
	});
	return { title: built.title, text: built.text, onDemand: built.onDemand };
}

function subgraphVisitForNode(
	input: Pick<AINodeExecutionInput, "db" | "flowRunId" | "graph">,
	node: Extract<GraphNode, { kind: "AINode" }>,
): import("../../../modelContext").AINodeVisitSnapshot["subgraphVisit"] | undefined {
	const origin = node.subgraph_origin;
	if (!origin) return undefined;
	const callPathKey = origin.call_path.join("/");
	const enterNode = input.graph.nodes.find(
		(candidate) =>
			candidate.subgraph_boundary?.role === "enter" &&
			candidate.subgraph_boundary.call_site_id === origin.call_site_id &&
			candidate.subgraph_boundary.call_path.join("/") === callPathKey,
	);
	let visitOrdinal = 1;
	if (enterNode) {
		const inheritedCount = readInheritedNodeRunFactsSync(input.db, input.flowRunId).filter(
			(run) => run.graph_node_id === enterNode.graph_node_id && run.status === "succeeded",
		).length;
		const ownRow = input.db.sqlite.prepare(
			`SELECT COUNT(*) AS cnt FROM node_runs WHERE flow_run_id=? AND graph_node_id=? AND status='succeeded'`,
		).get(input.flowRunId, enterNode.graph_node_id) as { cnt: number } | undefined;
		const total = inheritedCount + (ownRow?.cnt ?? 0);
		if (total > 0) visitOrdinal = total;
	}
	return {
		callPath: origin.call_path,
		sourceGraphName: origin.source_graph_name,
		sourcePreviewId: origin.source_preview_id,
		sourceNodeId: origin.source_node_id,
		visitOrdinal,
	};
}

/**
 * A Turn after an earlier one of the same NodeRun continues that visit (the user answered the node, or replaced
 * its Turn), as long as the earlier Turn stays in the history with its visit line; otherwise this Turn opens it.
 */
function turnContinuesVisit(db: StorageReader, turnId: string): boolean {
	return Boolean(db.sqlite.prepare(`
		SELECT 1 FROM turns earlier JOIN turns current ON current.turn_id=?
		WHERE earlier.node_run_id=current.node_run_id AND earlier.turn_ordinal<current.turn_ordinal
		  AND earlier.status IN ('completed','failed','cancelled','interrupted') AND (${turnKeepsHistorySql("earlier")} OR ${nodeInterruptedTaskFrameSql("earlier", "current")}) LIMIT 1
	`).get(turnId));
}

/**
 * A settled AINode failure ends the Flow, except inside a parallel branch,
 * where it ends only that branch and the branch's join reads it.
 */
function failAINode(
	input: AINodeExecutionInput,
	node: Extract<GraphNode, { kind: "AINode" }>,
	failure: Parameters<typeof failRuntimeException>[1],
): void {
	if (graphExecutionPlan(input.graph).sections.byBranchNode.has(node.graph_node_id)) {
		const failed = failBranchNode(input.db, { ...failure, node_run_id: input.nodeRunId });
		if ("turn_ids" in failed) input.agentRuntime?.abortFencedTurns(failed.turn_ids);
		return;
	}
	failRuntimeException(input.db, { where: `aiNode:${node.graph_node_id}`, ...failure });
}

export async function executeAINode(
	input: AINodeExecutionInput,
	node: Extract<GraphNode, { kind: "AINode" }>,
): Promise<void> {
	let turn = await prepareAINode(input, node);

	const replacement = readTurnInterruptByReplacementTurnSync(
		input.db,
		turn.turn_id,
	);
	if (
		replacement &&
		!["prepared", "not_required"].includes(replacement.cleanup.status)
	)
		return;
	let ownedCancellationScope:
		| { flowRunId: string; nodeRunId: string; turnId: string }
		| undefined;
	const lane = input.agentRuntime?.teammateLane;
	let teammate: TeammateDefinition | undefined;
	try {
		if (turn.execution_teammate_id) {
			if (!lane) {
				throw new Error(
					`teammate_lane_unavailable: actor_id=${turn.actor_id ?? "none"}; node_run_id=${input.nodeRunId}; teammate_id=${turn.execution_teammate_id}`,
				);
			}
			const acquired = await acquireAINodeLane(input, turn.turn_id, lane);
			teammate = acquired.teammate;
			turn = { ...turn, status: "running" };
		} else if (turn.status === "queued") {
			const queuedTurnId = turn.turn_id;
			try {
				await runSessionExecutionStart(
					input.db,
					() =>
						resumeAINodeTurnExecution(input.db, {
							node_run_id: input.nodeRunId,
							turn_id: queuedTurnId,
							resumed_at: input.now(),
						}),
					{
						stopped: () =>
							sessionExecutionTargetStoppedSync(input.db, {
								turn_id: queuedTurnId,
								flow_run_id: input.flowRunId,
							}),
					},
				);
			} catch (error) {
				// The Conversation is busy with a direct chat Turn; the node Turn stays
				// queued and the Agent runtime wakes this Flow when the chat settles.
				if (error instanceof AINodeConversationBusyError) return;
				throw error;
			}
			turn = { ...turn, status: "running" };
		}

		const cancellationScope = {
			flowRunId: input.flowRunId,
			nodeRunId: input.nodeRunId,
			turnId: turn.turn_id,
		};
		ownedCancellationScope = cancellationScope;
		const executingTurnId = turn.turn_id;
		const teammateEffectivePolicy = resolveCurrentTeammateExecutionPolicy({
			parentPolicy: input.effectivePolicy,
			teammate: teammate,
			actorId: turn.actor_id ?? input.nodeRunId,
			turnId: executingTurnId,
			now: input.now,
		});
		const teammateToolListPolicy = input.toolListPolicy
			? resolveCurrentTeammateExecutionPolicy({
					parentPolicy: input.toolListPolicy,
					teammate: teammate,
					actorId: turn.actor_id ?? input.nodeRunId,
					turnId: executingTurnId,
					now: input.now,
				})
			: undefined;
		const peerOwnerId = teammate?.id;
		const listsPeers = peerOwnerId !== undefined && canListTeammatePeers(teammateToolListPolicy ?? teammateEffectivePolicy);
		const teammateCatalog = listsPeers
			? await readTurnTeammateCatalog(input.db, turn.conversation_id, executingTurnId,
				() => lane?.listProjectTeammates?.(), peerOwnerId)
			: undefined;
		const runtimeLimits = aiNodeRuntimeLimits(
			input.runtimeLimits,
			teammate?.maxTurns,
		);
		// A recovered plain reply and a live reply use exactly the same budget boundary.
		// Completion is accepted only by the caller below, after the runner's schema check and the output Guard.
		const modelCallLimit = resolveWorkCountLimit(runtimeLimits?.maxModelCallsPerTurn);
		const canSettleReplyAtModelLimit = (response: ModelResponse, completionAccepted = false): boolean =>
			modelCallLimit !== null && workCountLimitReached(countTurnModelCalls(input.db, executingTurnId), modelCallLimit) &&
			response.status === "completed" && (completionAccepted || (!(response.tool_calls?.length) && Boolean(modelFinalText(response))));
		const nodeTasks = aiNodeTasks(input, node);
		const subgraphVisit = subgraphVisitForNode(input, node);
		const continuesVisit = turnContinuesVisit(input.db, turn.turn_id);
		const executionNode = node;
		const skillProviderContext = {
			node: executionNode,
			flowRunId: input.flowRunId,
			graphVersionId: input.graphSnapshotId,
			graphNodeId: node.graph_node_id,
			nodeRunId: input.nodeRunId,
			attempt: input.attempt,
			incomingResults: input.incoming,
			effectivePolicy: teammateEffectivePolicy,
			now: input.now,
		};
		// Candidates are listed like tools: under the Teammate's policy, so a narrower node does not change the list.
		const skillCandidates =
			await input.skillCandidateProvider?.({ ...skillProviderContext, effectivePolicy: teammateToolListPolicy ?? teammateEffectivePolicy });
		if (aiNodeTurnWasStopped(input, executingTurnId)) return;
		// Loaded Skills too: the request shows the same ones in every node.
		const loadedSkillFragments = await input.loadedSkillFragmentProvider?.({
			...skillProviderContext,
			effectivePolicy: teammateToolListPolicy ?? teammateEffectivePolicy,
			actorId: turn.actor_id ?? undefined,
			conversationId: turn.conversation_id,
			turnId: executingTurnId,
		});
		if (aiNodeTurnWasStopped(input, executingTurnId)) return;
		const latestDurableCandidate = readLatestDurableModelResponse(
			input.db,
			executingTurnId,
		);
		// A reply that was still streaming when the user interrupted this
		// conversation (or sent a message "now") is a late reply: the node Turn
		// was paused before it landed, so Continue asks the model again instead
		// of replaying it.
		const latestDurableResponse =
			latestDurableCandidate &&
			!modelCallOutlivedConversationInterrupt(
				input.db,
				executingTurnId,
				latestDurableCandidate.modelCallId,
			)
				? latestDurableCandidate
				: undefined;
		const recoveredModelResponse =
			latestDurableResponse &&
			((latestDurableResponse.toolCalls.length === 0 &&
				(!readPendingTurnSteersSync(input.db, executingTurnId).length || canSettleReplyAtModelLimit(latestDurableResponse.response))) ||
				latestDurableResponse.pendingToolCalls.length > 0)
				? {
						modelCallId: latestDurableResponse.modelCallId,
						response: latestDurableResponse.response,
						pendingToolCalls: latestDurableResponse.pendingToolCalls,
					}
				: undefined;
		const modelCallId =
			recoveredModelResponse?.modelCallId ??
			nextUnusedAINodeModelCallId(input, executingTurnId);
		let result: Awaited<ReturnType<AINodeTurnRunner["runAINodeTurn"]>>;
		const modelCancellation =
			input.modelCancellationRegistry?.tokenForAINodeTurn(cancellationScope);
		const toolCancellation =
			input.modelCancellationRegistry?.toolTokenForAINodeTurn(
				cancellationScope,
			);
		{
			if (turn.execution_teammate_id) {
				captureAINodeInputReferences(input.db, {
					turn_id: executingTurnId,
					node_run_id: input.nodeRunId,
					inputs: input.incoming.map((incoming) => ({
						source_node_id: incoming.sourceNodeId,
						edge_id: incoming.edgeId,
						...(incoming.inputName ? { input_name: incoming.inputName } : {}),
						node_result_id: incoming.nodeResultId,
					})),
					created_at: input.now(),
				});
			}
			const aiNodeExecutionCheckpoint = async () => {
				await waitForSessionExecution(input.db, {
					stopped: () =>
						sessionExecutionTargetStoppedSync(input.db, {
							turn_id: executingTurnId,
							flow_run_id: input.flowRunId,
						}),
					onPark: () => lane?.release(executingTurnId),
				});
				if (["paused", "pausing"].includes(readFlowRunStatus(input.db, input.flowRunId) ?? "")) lane?.release(executingTurnId);
				await input.modelCancellationRegistry?.checkpointAINodeTurn(
					cancellationScope,
				);
				const flowRunStatus = readFlowRunStatus(input.db, input.flowRunId);
				if (!flowRunStatus || isTerminalFlowRunStatus(flowRunStatus)) {
					throw new FlowRunStoppedError();
				}
				if (
					[
						"running",
						"waiting_input",
						"waiting_agent",
						"waiting_tool",
					].includes(flowRunStatus)
				) {
					await reenterAINodeAfterSettledDependency({
						input,
						turnId: executingTurnId,
						teammateLane: lane,
					});
				}
			};
			const turnPromise = input.aiNodeTurnRunner.runAINodeTurn({
				node: executionNode,
				context: {
					sessionId: input.db.session.session_id,
					flowRunId: input.flowRunId,
					graphVersionId: input.graphSnapshotId,
					graphNodeId: node.graph_node_id,
					nodeRunId: input.nodeRunId,
					nodeTasks: { title: nodeTasks.title, text: nodeTasks.text },
					pendingNodeTasks: () => {
						if (readLatestAINodeTasks(input.db, turn.conversation_id)?.text === nodeTasks.text) return undefined;
						return { commit: () => { storeAINodeTasks(input.db, { conversation_id: turn.conversation_id, turn_id: executingTurnId, title: nodeTasks.title, text: nodeTasks.text }); } };
					},
					...(continuesVisit ? { continuesVisit } : {}),
					readResultHandoffs: () => readConversationResultHandoffs(input.db, executingTurnId),
					teammateCatalog,
					listsTeammatePeers: listsPeers,
					settleTurnContext: (current) => settleTurnContext(input.db, { conversationId: turn.conversation_id, turnId: executingTurnId, current }),
					readContextBaseline: () => baselineContextVersions(input.db, turn.conversation_id),
					...continuedFromForFirstTurn(input.db, input.flowRunId, turn.conversation_id, executingTurnId),
					...(subgraphVisit ? { subgraphVisit } : {}),
					...(nodeTasks.onDemand
						? {
								onDemandTask: {
									task: node.config.initial_prompt,
									...(node.config.data_schema !== undefined ? { dataSchema: node.config.data_schema } : {}),
								},
							}
						: {}),
					actorId: turn.actor_id ?? undefined,
					conversationId: turn.conversation_id,
					turnId: executingTurnId,
					modelCallId,
					operationId: modelCallId,
					modelCancellation,
					toolCancellation,
					executionCheckpoint: async () => aiNodeExecutionCheckpoint(),
					priorToolResultFollowups: readToolResultFollowups(
						input.db,
						turn.turn_id,
					).map((followup) => followup.snapshot),
					prepareModelRequest: (request) =>
						prepareAINodeModelRequest(
							input.db,
							executingTurnId,
							request,
							readNodeTurnInterruptOpening(input.db, executingTurnId),
						),
					readLatestResponseIds: () => readLatestResponseIds(input.db, turn.conversation_id),
					readUnseenToolResultItems: (history) => readToolResultInputVisibility(input.db, turn.conversation_id, history).unseen,
					recoveredModelResponse,
					initialModelCallCount: countTurnModelCalls(input.db, executingTurnId),
					initialToolInvocationCount: countTurnToolInvocations(
						input.db,
						executingTurnId,
					),
					readContextLedger: () => readConversationContextLedger(input.db, turn.conversation_id),
					persistContextCheckpoint: (checkpoint) => {
						// Later requests open with the project instructions and definition the model has by now; the new
						// baseline commits with the checkpoint that covers the earlier change messages.
						const created = commitContextCheckpoint(input.db, () => ({
							conversation_id: turn.conversation_id,
							turn_id: executingTurnId,
							model_call_id: checkpoint.modelCallId,
							checkpoint_text: checkpoint.checkpointText,
							source_item_ids: checkpoint.sourceItemIds,
							source_tokens: checkpoint.sourceTokens,
							retained_item_ids: checkpoint.retainedItemIds,
							...(checkpoint.coveredResultIds?.length ? { covered_result_ids: checkpoint.coveredResultIds } : {}),
							created_at: input.now(),
						}), () => { rebaseTurnContext(input.db, { conversationId: turn.conversation_id, turnId: executingTurnId }); });
						return contextCheckpointHistoryItem({
							turnId: executingTurnId,
							itemId: created.item_id,
							checkpointText: checkpoint.checkpointText,
						});
					},
					owningActorHistory: applyContextCheckpointToOwningHistory(
						input.db,
						turn.conversation_id,
						executingTurnId,
						readAINodeOwningActorHistory(
							input.db,
							input.flowRunId,
							input.nodeRunId,
							turn.conversation_id,
							executingTurnId,
						),
					),
					effectivePolicy: teammateEffectivePolicy,
					...(teammateToolListPolicy ? { toolListPolicy: teammateToolListPolicy } : {}),
					...(runtimeLimits ? { runtimeLimits } : {}),
					...(skillCandidates && skillCandidates.length > 0
						? { skillCandidates }
						: {}),
					...(loadedSkillFragments && loadedSkillFragments.length > 0
						? { loadedSkillFragments }
						: {}),
					...(teammate
						? {
								actorDefinition: {
									actorKind: "teammate" as const,
									displayName: teammate.name,
									text: teammate.prompt,
								},
								...(teammate.model && teammate.model !== "inherit"
									? {
											model: {
												provider_id: readBoundModelProviderId(input),
												model_id: teammate.model,
											},
										}
									: {}),
								...(teammateInference(teammate)
									? { inference: teammateInference(teammate) }
									: {}),
							}
						: {}),
					now: input.now,
				},
			});
			const outcome = await awaitAINodeTurnOrDurableStop(
				input,
				{
					flowRunId: input.flowRunId,
					nodeRunId: input.nodeRunId,
					turnId: executingTurnId,
				},
				turnPromise,
				modelCancellation,
			);
			if (outcome.kind === "durably_stopped") {
				lane?.forget(executingTurnId);
				return;
			}
			if (outcome.kind === "rejected") throw outcome.error;
			result = outcome.result;
		}

		assertSessionRuntimeOpen(input.db);
		if (
			aiNodeTurnWasStopped(input, turn.turn_id) ||
			isTerminalFlowRunStatus(readFlowRunStatus(input.db, input.flowRunId) ?? "")
		) {
			lane?.forget(turn.turn_id);
			return;
		}
		if (result.kind === "completed") {
			await reenterAINodeAfterSettledDependency({
				input,
				turnId: turn.turn_id,
				teammateLane: lane,
			});
			if (aiNodeTurnWasStopped(input, turn.turn_id)) return;
			const guardOutcome = await awaitAINodeTurnOrDurableStop(
				input,
				cancellationScope,
				evaluateOutputGuard({
					deps: {
						db: input.db,
						ids: input.ids,
						guard: input.guard,
						typescript: input.typescript,
						runtimeLimits: input.runtimeLimits,
					},
					flowRunId: input.flowRunId,
					nodeRunId: input.nodeRunId,
					attempt: input.attempt,
					node,
					graph: input.graph,
					incoming: input.incoming,
					candidateResultText: result.resultText,
					candidateResultValue: aiNodeResultNodeValue(result.result).value,
					effectivePolicy: teammateEffectivePolicy,
				}),
				modelCancellation,
			);
			if (guardOutcome.kind === "durably_stopped") {
				lane?.forget(turn.turn_id);
				return;
			}
			if (guardOutcome.kind === "rejected") throw guardOutcome.error;
			assertSessionRuntimeOpen(input.db);
			if (aiNodeTurnWasStopped(input, turn.turn_id)) return;
			const guard = guardOutcome.result;
			if (!guard.ok) {
				const error = {
					guard_id: "output_guard",
					message:
						guard.result.reason ??
						"AINode OutputGuard rejected the candidate.",
				};
				const recordGuard = guardFactRecorder(guard.fact);
				if (guard.repairPlan && guard.repairPrompt) {
					failAINodeGuardAttempt(input.db, {
						turn_id: turn.turn_id,
						node_run_id: input.nodeRunId,
						error,
						terminal_at: input.now(),
						record_guard_facts: recordGuard,
						continue_with_repair: (tx, at) => {
							createGuardRepairAttemptInTx(tx, {
								flow_run_id: input.flowRunId,
								plan: guard.repairPlan as NonNullable<typeof guard.repairPlan>,
								prompt: guard.repairPrompt as string,
								node_run_id: nextRuntimeId(input, "node"),
								input_item_id: nextRuntimeId(input, "item"),
								turn_id: nextRuntimeId(input, "turn"),
								created_at: at,
							});
						},
					});
				} else {
					// No repair budget is left: the node and its Flow (inside a parallel
					// branch, only that branch) fail. The user restarts the Flow; there
					// is no separate recovery state.
					failAINode(input, node, {
						flow_run_id: input.flowRunId,
						node_run_id: input.nodeRunId,
						turn_id: turn.turn_id,
						error,
						terminal_at: input.now(),
						before_terminal: recordGuard,
					});
				}
				lane?.forget(turn.turn_id);
				return;
			}
			const passedGuardFact = guard.fact;
			completeAINodeTurn(input.db, {
				turn_id: turn.turn_id,
				node_run_id: input.nodeRunId,
				result: result.result,
				...(canSettleReplyAtModelLimit(result.modelResponse, true) ? { steer_budget_exhausted: true as const } : {}),
				terminal_at: input.now(),
				...(passedGuardFact
					? {
							record_guard_facts: guardFactRecorder(passedGuardFact),
						}
					: {}),
			});
			lane?.forget(turn.turn_id);
			return;
		}
		if (result.kind === "failed") {
			await reenterAINodeAfterSettledDependency({
				input,
				turnId: turn.turn_id,
				teammateLane: lane,
			});
			if (aiNodeTurnWasStopped(input, turn.turn_id)) return;
			failAINode(input, node, {
				flow_run_id: input.flowRunId,
				node_run_id: input.nodeRunId,
				turn_id: turn.turn_id,
				error: { diagnostics: result.diagnostics },
				terminal_at: input.now(),
			});
			lane?.forget(turn.turn_id);
			return;
		}
		if (result.kind === "waiting_interaction") {
			await reenterAINodeAfterSettledDependency({
				input,
				turnId: turn.turn_id,
				teammateLane: lane,
			});
			if (aiNodeTurnWasStopped(input, turn.turn_id)) return;
			const modelCallId = result.sourceRef.model_call_id;
			if (!modelCallId) {
				throw new Error(
					`ainode_plain_text_model_call_missing: ${turn.turn_id}`,
				);
			}
			completeTurnWithAssistantOutput(input.db, {
				turn_id: turn.turn_id,
				status: "completed",
				...(canSettleReplyAtModelLimit(result.modelResponse) ? { steer_budget_exhausted: true as const } : {}),
				assistant: {
					conversation_id: turn.conversation_id,
					model_call_id: modelCallId,
					text: result.assistantText,
				},
				terminal_at: input.now(),
			});
			lane?.forget(turn.turn_id);
			return;
		}
		lane?.release(turn.turn_id);
		if (result.kind === "waiting_agent") {
			const dependency = await awaitAINodeTurnOrDurableStop(input, cancellationScope,
				Promise.resolve(input.agentRuntime?.drainParentDependencies(turn.turn_id)), modelCancellation);
			if (dependency.kind === "durably_stopped") { lane?.forget(turn.turn_id); return; }
			if (dependency.kind === "rejected") throw dependency.error;
			const resumed = readAINodeTurn(input.db, input.nodeRunId);
			if (resumed?.turn_id === turn.turn_id && resumed.status === "queued") {
				// This frontier still owns the direct parent continuation. Returning
				// here would leave a sibling waiting behind this ready FIFO head.
				await reenterAINodeAfterSettledDependency({
					input,
					turnId: turn.turn_id,
					teammateLane: lane,
				});
				await executeAINode(input, node);
			}
		}
	} catch (error) {
		assertSessionRuntimeOpen(input.db);
		lane?.release(turn.turn_id);
		if (error instanceof AINodeConversationBusyError) return;
		if (aiNodeTurnWasStopped(input, turn.turn_id)) {
			lane?.forget(turn.turn_id);
			return;
		}
		if (error instanceof TurnSteerContinuationRequiredError) {
			if (ownedCancellationScope)
				input.modelCancellationRegistry?.releaseAINodeTurn(
					ownedCancellationScope,
				);
			ownedCancellationScope = undefined;
			return executeAINode(input, node);
		}
		if (isExecutionIntentionalYieldError(error)) throw error;
		const current = readAINodeTurn(input.db, input.nodeRunId);
		if (
			current &&
			current.turn_id === turn.turn_id &&
			!isTerminalFlowRunStatus(readFlowRunStatus(input.db, input.flowRunId) ?? "")
		) {
			failAINode(input, node, {
				flow_run_id: input.flowRunId,
				node_run_id: input.nodeRunId,
				turn_id: current.turn_id,
				error: nodeExceptionValue(error, {
					node_run_id: input.nodeRunId,
					graph_node_id: node.graph_node_id,
				}),
				terminal_at: input.now(),
			});
			lane?.forget(current.turn_id);
			return;
		}
		throw error;
	} finally {
		if (ownedCancellationScope)
			input.modelCancellationRegistry?.releaseAINodeTurn(
				ownedCancellationScope,
			);
		notifyAINodeLaneProgress(input.db);
		// Direct chat messages that arrived while this node held the Conversation
		// become Turns now that it has let go.
		void input.agentRuntime?.drainReadyTurns().catch((error) => {
			console.error("[nimblings] Direct chat dispatch after AINode Turn failed:", error);
		});
	}
}

/** The model call started before an interruption of this Turn's conversation and finished after it. */
function modelCallOutlivedConversationInterrupt(
	db: StorageReader,
	turnId: string,
	modelCallId: string,
): boolean {
	return Boolean(
		db.sqlite
			.prepare(`
				SELECT 1 FROM commands command
				JOIN events applied ON applied.subject_kind='command'
				  AND applied.subject_id=command.command_id AND applied.event_type='command.applied'
				JOIN events started ON started.operation_id=? AND started.event_type='operation.starting'
				JOIN events finished ON finished.operation_id=? AND finished.event_type='operation.terminal'
				WHERE command.target_turn_id=? AND command.status='applied'
				  AND command.command_type IN ('conversation.interrupt','turn.interrupt_and_run','queue.item.run_now')
				  AND started.event_seq < applied.event_seq AND applied.event_seq < finished.event_seq
				LIMIT 1
			`)
			.get(modelCallId, modelCallId, turnId),
	);
}

function aiNodeTurnWasStopped(input: Pick<AINodeExecutionInput, "flowRunId" | "nodeRunId"> & { db: StorageReader }, turnId: string): boolean {
	const fact = readNodeConversationInterruptSync(input.db, turnId);
	return (fact?.flow_run_id === input.flowRunId && fact.node_run_id === input.nodeRunId) || aiNodeTurnWasReplaced(input, turnId);
}

function aiNodeTurnWasReplaced(
	input: Pick<AINodeExecutionInput, "flowRunId" | "nodeRunId"> & { db: StorageReader },
	turnId: string,
): boolean {
	const transition = readTurnInterruptByOldTurnSync(input.db, turnId);
	if (
		transition?.node_run_id !== input.nodeRunId ||
		transition.flow_run_id !== input.flowRunId ||
		transition.old_turn_id !== turnId
	)
		return false;
	// "Send now" inside a node's room replaces the node Turn with one bound to
	// the same NodeRun, which carries the user's message and continues the node.
	const replacement = input.db.sqlite
		.prepare("SELECT node_run_id FROM turns WHERE turn_id=?")
		.get(transition.replacement_turn_id) as { node_run_id: string | null } | undefined;
	return replacement?.node_run_id === input.nodeRunId;
}

type AINodeTurnAwaitOutcome<T> =
	| {
			kind: "resolved";
			result: T;
	  }
	| { kind: "rejected"; error: unknown }
	| { kind: "durably_stopped" };

async function awaitAINodeTurnOrDurableStop<T>(
	input: AINodeExecutionInput,
	scope: { flowRunId: string; nodeRunId: string; turnId: string },
	turnPromise: Promise<T>,
	cancellation: ModelCancellationToken | undefined,
): Promise<AINodeTurnAwaitOutcome<T>> {
	const observedTurn = turnPromise.then<
		AINodeTurnAwaitOutcome<T>,
		AINodeTurnAwaitOutcome<T>
	>(
		(result) => ({ kind: "resolved", result }),
		(error) => ({ kind: "rejected", error }),
	);
	const outcome = await Promise.race([
		observedTurn,
		waitForAINodeDurableStop(input.db, scope, cancellation),
	]);
	if (outcome.kind === "durably_stopped") {
		// The durable fence owns truth. Keep an uncooperative late provider/Tool
		// observed while releasing current-process runtime ownership immediately.
		void observedTurn.then(() => undefined);
	}
	return outcome;
}

function waitForAINodeDurableStop(
	db: StorageReader,
	scope: { flowRunId: string; nodeRunId: string; turnId: string },
	cancellation: ModelCancellationToken | undefined,
): Promise<
	Extract<
		AINodeTurnAwaitOutcome<unknown>,
		{ kind: "durably_stopped" }
	>
> {
	return new Promise((resolve) => {
		if (!cancellation) return;
		const observeCancellation = () => {
			try {
				if (aiNodeTurnWasDurablyStopped(db, scope)) {
					resolve({ kind: "durably_stopped" });
				}
			} catch {
				// Cancellation listeners must not turn a failed observation into a
				// second runtime failure; the durable executor remains authoritative.
			}
		};
		if (cancellation.aborted) observeCancellation();
		cancellation.onAbort(observeCancellation);
	});
}

function aiNodeTurnWasDurablyStopped(
	db: StorageReader,
	scope: { flowRunId: string; nodeRunId: string; turnId: string },
): boolean {
	const row = db.sqlite
		.prepare(
			`SELECT flow.status AS flow_status, node.status AS node_status,
			        turn.status AS turn_status
			 FROM flow_runs flow
			 JOIN node_runs node ON node.flow_run_id=flow.flow_run_id
			 JOIN turns turn ON turn.node_run_id=node.node_run_id
			 WHERE flow.flow_run_id=? AND node.node_run_id=? AND turn.turn_id=?`,
		)
		.get(scope.flowRunId, scope.nodeRunId, scope.turnId) as
		| { flow_status: string; node_status: string; turn_status: string }
		| undefined;
	if (!row) return false;
	if (
		row.turn_status === "interrupted" &&
		aiNodeTurnWasStopped(
			{ db, flowRunId: scope.flowRunId, nodeRunId: scope.nodeRunId },
			scope.turnId,
		)
	)
		return true;
	// A paused Turn is parked, not finished: the durable rows own the truth and
	// Continue brings the same Turn back, so the current process just lets go.
	if (
		(row.turn_status === "pausing" || row.turn_status === "paused") &&
		(row.flow_status === "pausing" || row.flow_status === "paused")
	)
		return true;
	return (
		(row.flow_status === "cancelled" || row.flow_status === "interrupted") &&
		row.node_status === row.flow_status &&
		row.turn_status === row.flow_status
	);
}

async function reenterAINodeAfterSettledDependency(input: {
	input: AINodeExecutionInput;
	turnId: string;
	teammateLane: AgentRuntime["teammateLane"] | undefined;
}): Promise<void> {
	const turn = readAINodeTurn(input.input.db, input.input.nodeRunId);
	if (!turn || turn.turn_id !== input.turnId || turn.status === "running")
		return;
	if (turn.status !== "queued") return;
	await runSessionExecutionStart(
		input.input.db,
		() => {
			if (readNodeStatus(input.input.db, input.input.nodeRunId) === "ready") {
				startNodeRun(input.input.db, input.input.nodeRunId, input.input.now());
			}
			if (!turn.execution_teammate_id) {
				resumeAINodeTurnExecution(input.input.db, {
					node_run_id: input.input.nodeRunId,
					turn_id: input.turnId,
					resumed_at: input.input.now(),
				});
			}
		},
		{
			stopped: () =>
				sessionExecutionTargetStoppedSync(input.input.db, {
					turn_id: input.turnId,
					flow_run_id: input.input.flowRunId,
				}),
			onPark: () => input.teammateLane?.release(input.turnId),
		},
	);
	if (!turn.execution_teammate_id) return;
	if (!input.teammateLane) {
		throw new Error(
			`teammate_lane_unavailable: actor_id=${turn.actor_id ?? "none"}; node_run_id=${input.input.nodeRunId}; teammate_id=${turn.execution_teammate_id}`,
		);
	}
	input.teammateLane.release(input.turnId);
	notifyAINodeLaneProgress(input.input.db);
	await acquireAINodeLane(input.input, input.turnId, input.teammateLane);
}

async function acquireAINodeLane(
	input: AINodeExecutionInput,
	turnId: string,
	lane: AgentRuntime["teammateLane"],
) {
	for (;;) {
		const revision = currentLaneProgress(input.db).revision;
		await input.teammateLaneCheckpoint?.();
		const turn = readAINodeTurn(input.db, input.nodeRunId);
		if (!turn || turn.turn_id !== turnId) throw new FlowRunStoppedError();
		const acquire = () =>
			turn.status === "running" ? lane.recover(turnId) : lane.acquire(turnId);
		let acquired = await acquire();
		if (acquired.kind === "acquired") return acquired;
		await input.agentRuntime?.drainReadyTurns();
		acquired = await acquire();
		if (acquired.kind === "acquired") return acquired;
		// A direct Graph AINode is not an agent_spawns row. Keep its current
		// continuation parked until the durable lane owner releases or wakes.
		await waitForLaneProgress(input.db, revision);
	}
}

type AINodeTurnRow = {
	turn_id: string;
	actor_id: string | null;
	conversation_id: string;
	execution_teammate_id: string | null;
	status: string;
};

function readAINodeTurn(
	db: StorageReader,
	nodeRunId: string,
): AINodeTurnRow | undefined {
	return db.sqlite
		.prepare(`
			SELECT turn_row.turn_id, turn_row.actor_id, turn_row.conversation_id,
			       turn_row.execution_teammate_id, turn_row.status
			FROM turns turn_row
			WHERE turn_row.node_run_id=?
			  AND turn_row.status NOT IN ('completed','failed','cancelled','interrupted')
			ORDER BY turn_row.turn_ordinal DESC LIMIT 1
		`)
		.get(nodeRunId) as AINodeTurnRow | undefined;
}

function readAINodeOwningActorHistory(
	db: StorageReader,
	flowRunId: string,
	nodeRunId: string,
	conversationId: string,
	currentTurnId: string,
): OwningActorHistoryItem[] {
	const turns = db.sqlite
		.prepare(`
		SELECT turn.turn_id, turn.input_item_id, turn.terminal_at, turn.node_run_id, ${turnKeepsHistorySql("turn")} AS regular_history
		FROM turns turn JOIN turns current ON current.turn_id=?
		JOIN conversation_items input_item ON input_item.item_id=turn.input_item_id
		WHERE turn.conversation_id=?
		  AND (turn.turn_id=current.turn_id OR (turn.status IN
		    ('completed','failed','cancelled','interrupted') AND (${turnKeepsHistorySql("turn")} OR ${nodeInterruptedTaskFrameSql("turn", "current")})))
		ORDER BY input_item.item_ordinal
	`)
		.all(currentTurnId, conversationId) as Array<{
		turn_id: string;
		input_item_id: string;
		terminal_at: string | null;
		node_run_id: string | null;
		regular_history: number;
	}>;
	const seenInputs = new Set<string>();
	const history: OwningActorHistoryItem[] = [];
	for (const turn of turns) {
		const followups = new Map<string, ToolResultFollowupSnapshot>([...readToolResultFollowups(db, turn.turn_id).map((row) => [row.resultItemId, row.snapshot] as const), ...readUnsettledToolCalls(db, turn.turn_id).map((row) => [row.resultItemId, row.snapshot] as const)]);
		for (const item of readTurnHistoryItems(
			db,
			turn.turn_id,
			turn.input_item_id,
		)) {
			if (turn.turn_id !== currentTurnId && !turn.regular_history && item.item_id !== turn.input_item_id) continue;
			if (item.item_id === turn.input_item_id) {
				if (seenInputs.has(item.item_id)) continue;
				seenInputs.add(item.item_id);
			}
			if (item.item_kind === "tool_result" && turn.turn_id === currentTurnId)
				continue;
			const reasoning = item.item_kind === "system" ? parseReasoningItemBody(item.json_body) : undefined;
			if (reasoning) {
				history.push({ turnId: turn.turn_id, role: "assistant", text: "", reasoning, itemId: item.item_id,
					completedAt: turn.terminal_at ?? undefined, flowRunId: flowRunId, nodeRunId: turn.node_run_id ?? nodeRunId });
				continue;
			}
			const text = historicalItemText(db, item);
			const content = historicalItemContent(db, item);
			if (!text && !content?.length) continue;
			history.push({
				turnId: turn.turn_id,
				role:
					item.item_kind === "assistant_output" ||
					item.item_kind === "result_handoff"
						? "assistant"
						: item.item_kind === "tool_result"
							? "tool"
							: item.item_kind === "system"
								? "system"
								: "user",
				text: text ?? "",
				...(item.item_kind === "assistant_output" && item.message_phase ? { message_phase: item.message_phase } : {}),
				itemId: item.item_id,
				...(content ? { content } : {}),
				...(followups.has(item.item_id) ? { toolResult: followups.get(item.item_id) } : {}),
				completedAt: turn.terminal_at ?? undefined,
				flowRunId: flowRunId,
				nodeRunId: turn.node_run_id ?? nodeRunId,
			});
		}
	}
	return history;
}

function nextRuntimeId(
	input: Pick<AINodeExecutionInput, "ids">,
	prefix: string,
): string {
	return input.ids?.next(prefix) ?? newStorageId(prefix);
}

function nextUnusedAINodeModelCallId(
	input: Pick<AINodeExecutionInput, "db" | "ids">,
	turnId: string,
): string {
	const candidate = nextRuntimeId(input, "model_call");
	return nextUnusedModelCallId(input.db, candidate, () => countTurnModelCalls(input.db, turnId));
}

function aiNodeRuntimeLimits(
	configured: Partial<ExecutionLimits> | undefined,
	teammateMaxTurns: number | null | undefined,
): Partial<ExecutionLimits> | undefined {
	const limits = configured ? { ...configured } : {};
	if (teammateMaxTurns !== null && teammateMaxTurns !== undefined) {
		limits.maxModelCallsPerTurn = Math.min(
			limits.maxModelCallsPerTurn ?? teammateMaxTurns,
			teammateMaxTurns,
		);
	}
	return Object.keys(limits).length > 0 ? limits : undefined;
}

function readBoundModelProviderId(
	input: Pick<AINodeExecutionInput, "agentRuntime">,
): string {
	const providerId = input.agentRuntime?.model.provider_id;
	if (!providerId) throw new Error("teammate_model_provider_unavailable");
	return providerId;
}

function readFlowRunStatus(
	db: StorageReader,
	flowRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(flowRunId) as { status: string } | undefined
	)?.status;
}

function readNodeStatus(
	db: StorageReader,
	nodeRunId: string,
): string | undefined {
	return (
		db.sqlite
			.prepare("SELECT status FROM node_runs WHERE node_run_id=?")
			.get(nodeRunId) as { status: string } | undefined
	)?.status;
}


/**
 * A Conversation's first node Turn in a continued Run is told once where the
 * Run picks up; later Turns of the same Run already show it in their history.
 */
function continuedFromForFirstTurn(
	db: StorageReader,
	flowRunId: string,
	conversationId: string,
	turnId: string,
): { continuedFrom?: { flowRunId: string; graphNodeId: string; attempt: number } } {
	const source = readFlowRunContinuationSourceSync(db, flowRunId);
	if (!source) return {};
	const earlier = db.sqlite
		.prepare(`
			SELECT 1 FROM turns earlier JOIN node_runs node ON node.node_run_id=earlier.node_run_id
			JOIN turns current ON current.turn_id=?
			WHERE earlier.conversation_id=? AND node.flow_run_id=?
			  AND earlier.turn_ordinal < current.turn_ordinal
			LIMIT 1
		`)
		.get(turnId, conversationId, flowRunId);
	if (earlier) return {};
	return {
		continuedFrom: {
			flowRunId: source.parent_flow_run_id,
			graphNodeId: source.graph_node_id,
			attempt: source.attempt,
		},
	};
}
