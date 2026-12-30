import {
	type GraphDiagnostic,
	type GraphDiagnosticCode,
	graphError,
	summarizeGraphDiagnostics,
	type GraphValidationSummary,
} from "../definition/diagnostics";
import { orderGraphDiagnostics } from "./diagnosticOrder";
import { validateGraphSoundness } from "./soundness";
import { validateLoopLabels } from "./loopLabelRules";
import { parallelStructure } from "../structure/parallelSections";
import { parseDraftGraphStrict } from "../definition/schema";
import type { DraftGraph, GraphTeammateRef } from "../definition/types";
import { validateAINodeCompletionAbility, validateContract, validateShellNodeAuthoring, validateToolPatternAuthoring, validateVariableReferences } from "./nodeConfigRules";
import { validateGuardConfiguration } from "./guardRules";
import { validateGraphTopology } from "./topologyRules";
import type { SubgraphResolutionCapability } from "../subgraph/expand";

export type GraphActorKind =
	| "captain"
	| "user"
	| "runtime"
	| "ordinary"
	| "teammate"
	| "nimbling"
	| "system";

export type GraphActorContext = {
	actor_id: string;
	actor_kind: GraphActorKind;
	captain_capability?: boolean;
};

export type TeammateResolutionContext = {
	projectRoot: string;
};

export type TeammateResolutionResult =
	| { ok: true; ref: GraphTeammateRef }
	| { ok: false; message?: string };

export type TeammateResolutionCapability = {
	resolveTeammateRef: (
		ref: GraphTeammateRef,
		context: TeammateResolutionContext,
	) => Promise<TeammateResolutionResult>;
};

export type GraphValidationDeps = {
	teammateResolver?: TeammateResolutionCapability;
	subgraphResolver?: SubgraphResolutionCapability;
};

export type ValidateDraftGraphInput = {
	draft: unknown;
	actor: GraphActorContext;
	projectRoot: string;
};

export type ValidateDraftGraphResult =
	| {
			ok: true;
			draft: DraftGraph;
			diagnostics: GraphDiagnostic[];
			summary: GraphValidationSummary;
	  }
	| {
			ok: false;
			diagnostics: GraphDiagnostic[];
			summary: GraphValidationSummary;
	  };

export async function validateDraftGraph(
	input: ValidateDraftGraphInput,
	deps: GraphValidationDeps = {},
): Promise<ValidateDraftGraphResult> {
	const parsed = parseDraftGraphStrict(input.draft);
	const diagnostics = [...parsed.diagnostics];

	if (!parsed.ok) {
		return fail(diagnostics);
	}

	const draft = parsed.value;
	diagnostics.push(...validateActor(input));
	const behavioral = validateGraphBehavior(draft).diagnostics;
	diagnostics.push(...behavioral);
	if (!behavioral.some((diagnostic) => FLOW_PREREQUISITE_CODES.has(diagnostic.code))) {
		diagnostics.push(...validateGraphSoundness(draft));
		diagnostics.push(...parallelStructure(draft).diagnostics);
		diagnostics.push(...validateLoopLabels(draft));
	}
	diagnostics.push(...validateShellNodeAuthoring(draft));
	diagnostics.push(...validateToolPatternAuthoring(draft));
	diagnostics.push(...validateTeammateResolverRequirement(draft, deps));

	const ordered = orderGraphDiagnostics(diagnostics, draft);
	const summary = summarizeGraphDiagnostics(ordered);
	if (!summary.eligible_for_compile) {
		return { ok: false, diagnostics: ordered, summary };
	}

	return { ok: true, draft, diagnostics: ordered, summary };
}

/**
 * Analyze block and parallel structure once node IDs, endpoints and cycles are
 * well formed. Execution rebuilds the same plan; invalid structure has no
 * fallback interpretation.
 */
const FLOW_PREREQUISITE_CODES = new Set<GraphDiagnosticCode>([
	"GRAPH_START_END_COUNT",
	"GRAPH_ENDPOINT_NOT_FOUND",
	"GRAPH_DUPLICATE_NODE_ID",
	"GRAPH_DUPLICATE_EDGE_ID",
	"GRAPH_SELF_LOOP",
	"GRAPH_UNBOUNDED_LOOP",
]);

/**
 * The deterministic behavioral/logical Graph pipeline shared by draft compile
 * and resolved GraphSnapshot admission. Actor authority and external
 * Teammate resolution are deliberately entry-point concerns, not Graph
 * behavior, so a resolved payload can be validated without resource lookup.
 */
export function validateGraphBehavior(draft: DraftGraph): {
	diagnostics: GraphDiagnostic[];
	summary: ReturnType<typeof summarizeGraphDiagnostics>;
} {
	const diagnostics = [
		...validateContract(draft),
		...validateAINodeCompletionAbility(draft),
		...validateGraphTopology(draft),
		...validateVariableReferences(draft),
		...validateGuardConfiguration(draft),
	];
	return { diagnostics, summary: summarizeGraphDiagnostics(diagnostics) };
}

function fail(diagnostics: GraphDiagnostic[]): ValidateDraftGraphResult {
	return {
		ok: false,
		diagnostics,
		summary: summarizeGraphDiagnostics(diagnostics),
	};
}

function validateActor(input: ValidateDraftGraphInput): GraphDiagnostic[] {
	if (
		input.actor.captain_capability ||
		input.actor.actor_kind === "captain" ||
		input.actor.actor_kind === "user" ||
		input.actor.actor_kind === "system"
	) {
		return [];
	}

	return [
		graphError(
			"GRAPH_CAPTAIN_ONLY",
			"$.actor",
			"Only Captain, system, or user actors with graph authoring capability can compile a GraphVersion",
			{
				details: {
					actor_id: input.actor.actor_id,
					actor_kind: input.actor.actor_kind,
				},
			},
		),
	];
}

function validateTeammateResolverRequirement(
	draft: DraftGraph,
	deps: GraphValidationDeps,
): GraphDiagnostic[] {
	if (draft.contract.teammate_refs.length === 0 || deps.teammateResolver) {
		return [];
	}
	return [
		graphError(
			"GRAPH_TEAMMATE_RESOLVER_REQUIRED",
			"$.contract.teammate_refs",
			"Graph teammate references require a teammate resolver before compile",
		),
	];
}
