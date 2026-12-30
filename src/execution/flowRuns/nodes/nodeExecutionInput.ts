import type { AINodeTurnRunner } from "../../../turnLoop";
import type { GraphNode, GraphDefinition, IncomingResult } from "../../../graph";
import type { GuardTypedView } from "../../../guards";
import type { NodeAbilityPolicyResolver } from "../../../abilityPolicy";
import type { ToolInvocationService } from "../../../tools";
import type { AgentRuntime } from "../../agents/agentRuntime";
import type { FlowRunModelCancellationRegistry } from "../flowRunCancellation";
import type { ExecutionServicesDeps } from "../../types";

export type RuntimeDeps = Pick<
	ExecutionServicesDeps,
	| "db"
	| "ids"
	| "now"
	| "guard"
	| "policyResolver"
	| "typescript"
	| "runtimeLimits"
	| "teammateGraphRefValidator"
	| "teammateIdleRuntime"
	| "skillCandidateProvider"
	| "loadedSkillFragmentProvider"
	| "beforeFlowExecutionStart"
	| "afterFlowExecutionStart"
	| "scratchManager"
> & {
	aiNodeTurnRunner: AINodeTurnRunner;
	toolInvocationService: ToolInvocationService;
	agentRuntime?: AgentRuntime;
	modelCancellationRegistry?: FlowRunModelCancellationRegistry;
};

/** What the scheduler hands one node execution. */
export type NodeExecutionInput = {
	deps: RuntimeDeps;
	flowRunId: string;
	graphSnapshotId: string;
	nodeRunId: string;
	attempt: number;
	node: GraphNode;
	graph: GraphDefinition;
	incoming: IncomingResult[];
	typedViews: GuardTypedView[];
	effectivePolicy: ReturnType<
		NodeAbilityPolicyResolver
	>["effectivePolicy"];
	signals: Map<string, Set<() => void>>;
	now: () => string;
	teammateLaneCheckpoint?: () => Promise<void>;
};
