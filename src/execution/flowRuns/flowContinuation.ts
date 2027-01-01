/**
 * Starting a Run that continues an ended Run of the same Graph from one of its
 * attempts. The new Run inherits the parent's successful attempts that ended
 * before that attempt became ready (see `readInheritedNodeRuns`); this module
 * checks that the chosen Graph revision can continue from there and computes
 * the variables the new Run starts with.
 *
 * A Run records the variables it started with and each TypeScriptNode
 * execution records its writes, so the parent's variables at the point are its
 * start values with the writes made before the point applied in order. A Run
 * recorded before writes were kept is restored from its final values when no
 * TypeScriptNode wrote after the point; only otherwise are its TypeScriptNodes
 * rerun. Each rerun must reproduce the stored result text and incoming results
 * and the whole rerun must end with the stored variables, or the continuation
 * is refused (code that read the time or random numbers usually fails these
 * checks); a recomputed continuation says so (`restored_from`).
 */
import type { JsonValue, JsonObject } from "../../core";
import {
	graphExecutionPlan,
	projectVariableSnapshotForNode,
	resolveStorageVariableName,
	visibleVariablesForNode,
	type GraphNode,
	type GraphDefinition,
} from "../../graph";
import {
	findEnclosingSubgraphEnterNodeRun,
	graphValueMatchesType,
	readFlowRunContinuationSourceSync,
	stableJson,
	type ContinuationVariableSource,
	validateFlowRunInitialVariables,
	type SessionDbHandle,
	type StorageReader,
} from "../../storage";
import { isTerminalFlowRunStatus } from "../../storage";
import {
	createTypeScriptExecutionService,
	type TypeScriptExecutionService,
} from "../../typescriptExecution";
import {
	readNodeRuns,
	runnableNodesFromRuns,
	type NodeRunSnapshot,
} from "./flowFrontier";
import { configuredVariableNames } from "./flowRunReaders";
import { readFlowRunVariableValues } from "./nodes/flowVariableValues";
import { incomingHandoffValue, readIncomingResults } from "./nodes/nodeIncomingResults";
import { parseStoredGraphPayload } from "./flowRunAdmission";
import { typeScriptInputsWithTypedViews } from "./nodes/guardRuntime";
import {
	readDurableNodeAdmissionCutoff,
	readDurableNodeAdmissionTypedViews,
} from "./nodes/nodeAdmission";

export type FlowRunContinuationPoint = {
	parent_flow_run_id: string;
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	cut_event_seq: number;
	parent_graph_id: string;
};

type FlowRunContinuationStart =
	| {
			ok: true;
			point: FlowRunContinuationPoint;
			/** Every variable the new Run starts with a value for. */
			variables: Record<string, JsonValue>;
			/** Names whose value came from the parent rather than given or declared. */
			restored: string[];
			/** How the parent's values at the point were obtained. */
			restored_from: ContinuationVariableSource;
			/** Nodes that can start first once the Run begins. */
			first_nodes: string[];
			/** Late-completing parallel sibling NodeRuns safely reused beyond `cut_event_seq`. */
			inherited_extra_node_run_ids: string[];
			/** Parallel sibling branch names reused by this continuation. */
			reused_parallel_branches: string[];
	  }
	| FlowRunContinuationRefusal;

type FlowRunContinuationRefusal = {
	ok: false;
	code: "flow_continuation_invalid" | "flow_continuation_replay_mismatch" | "flow_initial_variables_invalid";
	message: string;
	/** When continuing mid-subgraph is structurally incompatible, the nearest safe SubgraphEnter node_run_id. */
	recommended_continue_from_node_run_id?: string;
};

type ParentRun = {
	flow_run_id: string;
	status: string;
	graph: GraphDefinition;
};


/** Reads and checks a continuation point without computing variables. */
export function readFlowRunContinuationPoint(
	db: { sqlite: SessionDbHandle["sqlite"] },
	nodeRunId: string,
): { ok: true; point: FlowRunContinuationPoint; parent: ParentRun } | FlowRunContinuationRefusal {
	const row = db.sqlite
		.prepare(`
			SELECT node.flow_run_id, node.graph_node_id, node.attempt, node.ready_event_seq,
			       flow.status, snapshot.graph_id, snapshot.graph_json
			FROM node_runs node
			JOIN flow_runs flow ON flow.flow_run_id=node.flow_run_id
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id=flow.graph_snapshot_id
			WHERE node.node_run_id=?
		`)
		.get(nodeRunId) as
		| {
				flow_run_id: string;
				graph_node_id: string;
				attempt: number;
				ready_event_seq: number | null;
				status: string;
				graph_id: string;
				graph_json: string;
		  }
		| undefined;
	if (!row) {
		return { ok: false, code: "flow_continuation_invalid", message: `NodeRun ${nodeRunId} does not exist in this Session.` };
	}
	if (!isTerminalFlowRunStatus(row.status)) {
		return {
			ok: false,
			code: "flow_continuation_invalid",
			message: `FlowRun ${row.flow_run_id} is ${row.status}. Only an ended Run can be continued; stop it first.`,
		};
	}
	if (row.ready_event_seq === null) {
		return { ok: false, code: "flow_continuation_invalid", message: `NodeRun ${nodeRunId} never became ready, so it has no point to continue from.` };
	}
	return {
		ok: true,
		point: {
			parent_flow_run_id: row.flow_run_id,
			node_run_id: nodeRunId,
			graph_node_id: row.graph_node_id,
			attempt: row.attempt,
			cut_event_seq: row.ready_event_seq,
			parent_graph_id: row.graph_id,
		},
		parent: {
			flow_run_id: row.flow_run_id,
			status: row.status,
			graph: parseStoredGraphPayload(row.graph_json),
		},
	};
}

/**
 * The attempts a Run continuing from `point` inherits: the parent's own and
 * inherited successful attempts that ended before the point.
 */
function inheritedRunsAtPoint(
	db: StorageReader,
	point: FlowRunContinuationPoint,
): NodeRunSnapshot[] {
	return readNodeRuns(db, point.parent_flow_run_id).filter(
		(run) =>
			run.status === "succeeded" &&
			run.terminal_event_seq !== null &&
			run.terminal_event_seq < point.cut_event_seq,
	);
}

/**
 * Checks that `targetGraph` (a revision of the parent's Graph) can continue
 * from the point and computes its start variables: the given overrides, else
 * the parent's value at the point when it fits the declared type, else the
 * declared initial value.
 */
export async function prepareFlowRunContinuationStart(input: {
	db: StorageReader;
	typescript?: TypeScriptExecutionService;
	continueFromNodeRunId: string;
	targetGraphId: string;
	targetGraph: GraphDefinition;
	overrides?: Record<string, JsonValue>;
}): Promise<FlowRunContinuationStart> {
	const read = readFlowRunContinuationPoint(input.db, input.continueFromNodeRunId);
	if (!read.ok) return read;
	const { point } = read;
	if (point.parent_graph_id !== input.targetGraphId) {
		return {
			ok: false,
			code: "flow_continuation_invalid",
			message: `NodeRun ${point.node_run_id} belongs to a Run of Graph ${point.parent_graph_id}; continue it with a revision of that Graph.`,
		};
	}
	const baseInheritedRuns = inheritedRunsAtPoint(input.db, point);
	const parallelReuse = selectSafeParallelBranchReuse({
		db: input.db,
		parent: read.parent,
		targetGraph: input.targetGraph,
		point,
		baseInheritedRuns,
		overrides: input.overrides,
	});
	const inheritedRuns = [...baseInheritedRuns, ...parallelReuse.extraRuns];
	const subgraphIncompatibility = checkSubgraphContinuationCompatibility({
		db: input.db,
		parent: read.parent,
		targetGraph: input.targetGraph,
		point,
		inheritedRuns,
	});
	if (subgraphIncompatibility) return subgraphIncompatibility;
	if (!input.targetGraph.nodes.some((node) => node.graph_node_id === point.graph_node_id)) {
		return {
			ok: false,
			code: "flow_continuation_invalid",
			message: `Node ${point.graph_node_id} is not in the chosen Graph revision, so the Run cannot continue from it.`,
		};
	}
	const firstNodes = runnableNodesFromRuns(input.targetGraph, inheritedRuns);
	if (firstNodes.length === 0) {
		const enclosingEnter = findEnclosingSubgraphEnterNodeRun(
			input.db,
			read.parent.flow_run_id,
			read.parent.graph,
			point.graph_node_id,
			point.cut_event_seq,
		);
		return {
			ok: false,
			code: "flow_continuation_invalid",
			message: `No node of the chosen Graph revision could start after continuing from ${point.graph_node_id} attempt ${point.attempt}: the predecessors it needs did not succeed before that point, or a Decision before it chose an edge this revision no longer has.${enclosingEnter ? ` Restart this subgraph visit safely from SubgraphEnter ${enclosingEnter.node_run_id} (${enclosingEnter.call_site_id}).` : ""}`,
			...(enclosingEnter ? { recommended_continue_from_node_run_id: enclosingEnter.node_run_id } : {}),
		};
	}
	try {
		validateFlowRunInitialVariables(input.targetGraph, input.overrides);
	} catch (error) {
		return {
			ok: false,
			code: "flow_initial_variables_invalid",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	// Values given for every variable need nothing from the parent, so a Run
	// whose TypeScript cannot be recomputed can still be continued.
	const overridesAll = input.targetGraph.contract.variables.every(
		(declaration) => input.overrides !== undefined && Object.hasOwn(input.overrides, declaration.name),
	);
	let atPoint: Restoration;
	try {
		atPoint = overridesAll
			? { variables: {}, source: "records" }
			: await restoreVariablesAt(
					input.db,
					input.typescript ?? createTypeScriptExecutionService(),
					read.parent,
					point.cut_event_seq,
				);
	} catch (error) {
		return {
			ok: false,
			code: "flow_continuation_replay_mismatch",
			message: `${error instanceof Error ? error.message : String(error)} Give every variable explicitly with initial_variables to continue anyway.`,
		};
	}
	const variables: Record<string, JsonValue> = {};
	const restored: string[] = [];
	for (const declaration of input.targetGraph.contract.variables) {
		if (input.overrides && Object.hasOwn(input.overrides, declaration.name)) {
			variables[declaration.name] = input.overrides[declaration.name]!;
		} else if (Object.hasOwn(atPoint.variables, declaration.name)) {
			const value = atPoint.variables[declaration.name]!;
			if (!graphValueMatchesType(declaration.type, value)) {
				return {
					ok: false,
					code: "flow_continuation_invalid",
					message: `Variable ${declaration.name} is a ${declaration.type} in the chosen revision but held a different type at the continuation point; give its value in initial_variables.`,
				};
			}
			variables[declaration.name] = value;
			restored.push(declaration.name);
		} else if (declaration.initial !== undefined) {
			variables[declaration.name] = declaration.initial;
		}
	}
	try {
		validateFlowRunInitialVariables(input.targetGraph, variables, { allowScopedVariables: true });
	} catch (error) {
		return {
			ok: false,
			code: "flow_initial_variables_invalid",
			message: error instanceof Error ? error.message : String(error),
		};
	}
	return {
		ok: true,
		point,
		variables,
		restored,
		restored_from: atPoint.source,
		first_nodes: firstNodes.map((node) => node.graph_node_id),
		inherited_extra_node_run_ids: parallelReuse.extraRuns.map((run) => run.node_run_id),
		reused_parallel_branches: parallelReuse.reusedBranches,
	};
}

function branchEdgeSignature(graph: GraphDefinition, nodeIds: ReadonlySet<string>): string {
	const touching = graph.edges
		.filter((edge) => nodeIds.has(edge.from.graph_node_id) || nodeIds.has(edge.to.graph_node_id))
		.map((edge) => ({
			from: edge.from.graph_node_id,
			to: edge.to.graph_node_id,
			kind: edge.kind,
			condition: edge.condition ?? null,
			input_name: edge.input_name ?? null,
		}))
		.sort((a, b) => stableJson(a).localeCompare(stableJson(b)));
	return stableJson(touching);
}

/**
 * Safely reuse sibling parallel branches that completed cleanly after `point.cut_event_seq`
 * in the same fork round, provided:
 * 1. The sibling branch topology and node configs are identical in `targetGraph`;
 * 2. No explicit override touches any variable visible to that sibling branch;
 * 3. Every late-completing TypeScriptNode in the sibling branch recorded its writes and
 *    wrote ONLY variables strictly private to that branch (zero writes to parent/shared vars);
 * 4. No non-sibling node wrote any variable visible to the sibling branch between
 *    `cut_event_seq` and the sibling branch's completion;
 * 5. Including those attempts keeps the continuation point runnable without prematurely
 *    triggering the join.
 */
function selectSafeParallelBranchReuse(input: {
	db: StorageReader;
	parent: ParentRun;
	targetGraph: GraphDefinition;
	point: FlowRunContinuationPoint;
	baseInheritedRuns: readonly NodeRunSnapshot[];
	overrides?: Record<string, JsonValue>;
}): { extraRuns: NodeRunSnapshot[]; reusedBranches: string[] } {
	const parentSections = graphExecutionPlan(input.parent.graph).sections;
	const pointHit = parentSections.byBranchNode.get(input.point.graph_node_id);
	if (!pointHit) return { extraRuns: [], reusedBranches: [] };
	const { section: pointSection, branch: pointBranch } = pointHit;
	const targetSections = graphExecutionPlan(input.targetGraph).sections;
	const targetSection = targetSections.byFork.get(pointSection.forkId);
	if (!targetSection || targetSection.joinId !== pointSection.joinId) return { extraRuns: [], reusedBranches: [] };

	const forkRun = input.baseInheritedRuns
		.filter((run) => run.graph_node_id === pointSection.forkId && run.status === "succeeded" && run.terminal_event_seq !== null)
		.reduce<NodeRunSnapshot | undefined>((latest, run) => (!latest || run.attempt > latest.attempt ? run : latest), undefined);
	if (!forkRun || forkRun.terminal_event_seq === null) return { extraRuns: [], reusedBranches: [] };
	const forkSeq = forkRun.terminal_event_seq;

	const allParentRuns = readNodeRuns(input.db, input.parent.flow_run_id);
	const nextForkSeq = allParentRuns
		.filter((run) => run.graph_node_id === pointSection.forkId && (run.ready_event_seq ?? 0) > forkSeq)
		.reduce((min, run) => Math.min(min, run.ready_event_seq ?? Infinity), Infinity);
	const hasGraphLoop = graphExecutionPlan(input.parent.graph).loopBackEdgeIds.size > 0;
	const allTsAttempts = readTypeScriptAttempts(input.db, input.parent);
	const tsAttemptByNodeRunId = new Map(allTsAttempts.map((attempt) => [attempt.node_run_id, attempt] as const));
	const parentNodeById = new Map(input.parent.graph.nodes.map((node) => [node.graph_node_id, node] as const));
	const targetNodeById = new Map(input.targetGraph.nodes.map((node) => [node.graph_node_id, node] as const));
	const overrideKeys = new Set(Object.keys(input.overrides ?? {}));

	const extraRuns: NodeRunSnapshot[] = [];
	const reusedBranches: string[] = [];

	for (const siblingBranch of pointSection.branches) {
		if (siblingBranch.name === pointBranch.name) continue;
		const targetSibling = targetSection.branches.find((branch) => branch.name === siblingBranch.name);
		if (!targetSibling) continue;
		if (
			targetSibling.entryNodeId !== siblingBranch.entryNodeId ||
			targetSibling.exitNodeId !== siblingBranch.exitNodeId ||
			targetSibling.nodeIds.size !== siblingBranch.nodeIds.size
		) {
			continue;
		}
		let identicalNodes = true;
		for (const nodeId of siblingBranch.nodeIds) {
			if (!targetSibling.nodeIds.has(nodeId)) {
				identicalNodes = false;
				break;
			}
			const parentNode = parentNodeById.get(nodeId);
			const targetNode = targetNodeById.get(nodeId);
			if (!parentNode || !targetNode || stableJson(parentNode) !== stableJson(targetNode)) {
				identicalNodes = false;
				break;
			}
		}
		if (!identicalNodes) continue;
		if (branchEdgeSignature(input.parent.graph, siblingBranch.nodeIds) !== branchEdgeSignature(input.targetGraph, targetSibling.nodeIds)) {
			continue;
		}

		// Compare effective visible variable contracts between parent and target graphs
		// so a sibling branch is never reused when variable declarations, types, defaults,
		// or default visibility changed in the target revision.
		const branchVariableContract = (graph: GraphDefinition, nodeIds: ReadonlySet<string>): string => {
			const entries = [...nodeIds].sort().map((nodeId) => {
				const node = graph.nodes.find((candidate) => candidate.graph_node_id === nodeId);
				const visible = node
					? visibleVariablesForNode(node, graph.contract.variables)
							.map((variable) => ({
								localName: variable.localName,
								storageName: variable.storageName,
								type: variable.type,
								hasInitial: variable.initial !== undefined,
								...(variable.initial !== undefined ? { initial: variable.initial } : {}),
							}))
							.sort((a, b) => a.storageName.localeCompare(b.storageName))
					: [];
				return { nodeId, visible };
			});
			return stableJson(entries);
		};
		if (
			branchVariableContract(input.parent.graph, siblingBranch.nodeIds) !==
			branchVariableContract(input.targetGraph, targetSibling.nodeIds)
		) {
			continue;
		}

		// Compute variable visibility inside vs outside the sibling branch.
		const siblingVisibleVars = new Set<string>();
		const outsideVisibleVars = new Set<string>();
		for (const node of input.parent.graph.nodes) {
			const targetSet = siblingBranch.nodeIds.has(node.graph_node_id) ? siblingVisibleVars : outsideVisibleVars;
			for (const variable of visibleVariablesForNode(node, input.parent.graph.contract.variables)) {
				targetSet.add(variable.storageName);
			}
		}
		let overrideTouchesSibling = false;
		for (const key of overrideKeys) {
			if (siblingVisibleVars.has(key)) {
				overrideTouchesSibling = true;
				break;
			}
		}
		if (overrideTouchesSibling) continue;

		// Verify the sibling branch completed cleanly during this exact fork round (strictly before any next loop round).
		const roundRuns = allParentRuns.filter(
			(run) =>
				siblingBranch.nodeIds.has(run.graph_node_id) &&
				(run.ready_event_seq ?? 0) > forkSeq &&
				(run.ready_event_seq ?? 0) < nextForkSeq,
		);
		if (roundRuns.length === 0) continue;
		const latestRoundByNode = new Map<string, NodeRunSnapshot>();
		for (const run of roundRuns) {
			const prev = latestRoundByNode.get(run.graph_node_id);
			if (!prev || run.attempt > prev.attempt) latestRoundByNode.set(run.graph_node_id, run);
		}
		const exitRun = latestRoundByNode.get(siblingBranch.exitNodeId);
		if (exitRun?.status !== "succeeded" || exitRun.terminal_event_seq === null || exitRun.terminal_event_seq >= nextForkSeq) {
			continue;
		}
		if (
			[...latestRoundByNode.values()].some(
				(run) => run.status !== "succeeded" || run.terminal_event_seq === null || run.terminal_event_seq >= nextForkSeq,
			)
		) {
			continue;
		}
		const lateSucceededRuns = roundRuns.filter(
			(run) =>
				run.status === "succeeded" &&
				run.terminal_event_seq !== null &&
				run.terminal_event_seq >= input.point.cut_event_seq &&
				run.terminal_event_seq < nextForkSeq,
		);
		if (lateSucceededRuns.length === 0) continue;

		// In a looped parallel section, a `variable_scope: run` subgraph's internal writes persist into later rounds,
		// so reusing a late branch without replaying those writes would drop them for future rounds.
		const runScopedStorageVarsInSibling = new Set<string>();
		if (hasGraphLoop) {
			for (const nodeId of siblingBranch.nodeIds) {
				const node = parentNodeById.get(nodeId);
				if (node?.subgraph_boundary?.role === "enter" && node.subgraph_boundary.variable_scope_mode === "run") {
					for (const targetVar of node.subgraph_boundary.target_variables) {
						runScopedStorageVarsInSibling.add(targetVar.storage_name);
					}
				}
			}
		}

		// Verify no late-completing sibling node wrote any variable visible outside this branch (or persisted across loop rounds).
		let hasUnsafeWrite = false;
		for (const run of lateSucceededRuns) {
			const node = parentNodeById.get(run.graph_node_id);
			if (node?.kind !== "TypeScriptNode") continue;
			const attempt = tsAttemptByNodeRunId.get(run.node_run_id);
			if (!attempt || attempt.variable_writes_json === null) {
				hasUnsafeWrite = true;
				break;
			}
			const writes = JSON.parse(attempt.variable_writes_json) as Array<{ name: string; value?: JsonValue; unset?: true }>;
			if (writes.some((write) => outsideVisibleVars.has(write.name) || runScopedStorageVarsInSibling.has(write.name))) {
				hasUnsafeWrite = true;
				break;
			}
		}
		if (hasUnsafeWrite) continue;

		// Verify no non-sibling node wrote any variable visible to this sibling after cut_event_seq.
		const siblingMaxTerminalSeq = lateSucceededRuns.reduce(
			(max, run) => Math.max(max, run.terminal_event_seq ?? 0),
			0,
		);
		let hasCrossBranchDependency = false;
		for (const attempt of allTsAttempts) {
			if (siblingBranch.nodeIds.has(attempt.graph_node_id)) continue;
			if (attempt.terminal_event_seq < input.point.cut_event_seq || attempt.terminal_event_seq >= siblingMaxTerminalSeq) {
				continue;
			}
			if (attempt.variable_writes_json === null) {
				hasCrossBranchDependency = true;
				break;
			}
			const writes = JSON.parse(attempt.variable_writes_json) as Array<{ name: string; value?: JsonValue; unset?: true }>;
			if (writes.some((write) => siblingVisibleVars.has(write.name))) {
				hasCrossBranchDependency = true;
				break;
			}
		}
		if (hasCrossBranchDependency) continue;

		extraRuns.push(...lateSucceededRuns);
		reusedBranches.push(siblingBranch.name);
	}

	if (extraRuns.length === 0) return { extraRuns: [], reusedBranches: [] };
	const runnableAfterReuse = runnableNodesFromRuns(input.targetGraph, [...input.baseInheritedRuns, ...extraRuns]);
	if (
		!runnableAfterReuse.some((node) => node.graph_node_id === input.point.graph_node_id) ||
		runnableAfterReuse.some((node) => node.graph_node_id === targetSection.joinId)
	) {
		return { extraRuns: [], reusedBranches: [] };
	}
	return { extraRuns, reusedBranches };
}

type Restoration = { variables: JsonObject; source: ContinuationVariableSource };

type TypeScriptAttempt = {
	node_run_id: string;
	graph_node_id: string;
	attempt: number;
	terminal_event_seq: number;
	text_body: string | null;
	input_json: string;
	variable_writes_json: string | null;
};

/** Variables the parent held when the Event at `cutEventSeq` happened. */
async function restoreVariablesAt(
	db: StorageReader,
	typescript: TypeScriptExecutionService,
	parent: ParentRun,
	cutEventSeq: number,
): Promise<Restoration> {
	const attempts = readTypeScriptAttempts(db, parent);
	const recordedStart = readRecordedStart(db, parent.flow_run_id);
	if (recordedStart && attempts.every((attempt) => attempt.variable_writes_json !== null)) {
		const replay = await replayRunVariables(db, typescript, parent, attempts, recordedStart);
		return { variables: valuesAt(replay, cutEventSeq), source: "records" };
	}
	// Recorded before writes were kept: nothing wrote after the point, so the
	// values the parent ended with are the values it held there.
	if (attempts.every((attempt) => attempt.terminal_event_seq < cutEventSeq)) {
		return { variables: readFlowRunVariableValues(db, parent.flow_run_id), source: "final_values" };
	}
	const replay = await replayRunVariables(db, typescript, parent, attempts, recordedStart);
	return { variables: valuesAt(replay, cutEventSeq), source: replay.recomputed ? "recomputation" : "records" };
}

function valuesAt(replay: VariableReplay, cutEventSeq: number): JsonObject {
	let atCut = replay.start;
	for (const step of replay.steps) {
		if (step.terminal_event_seq < cutEventSeq) atCut = step.after;
	}
	return atCut;
}

type VariableReplay = {
	start: JsonObject;
	steps: Array<{ terminal_event_seq: number; after: JsonObject }>;
	recomputed: boolean;
};

function readTypeScriptAttempts(db: StorageReader, run: ParentRun): TypeScriptAttempt[] {
	const typeScriptNodeIds = new Set(run.graph.nodes.filter((node) => node.kind === "TypeScriptNode").map((node) => node.graph_node_id));
	return (db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.attempt,
			       (SELECT MAX(event.event_seq) FROM events event
			         WHERE event.event_type='node_run.terminal' AND event.subject_kind='node_run'
			           AND event.subject_id=node.node_run_id) AS terminal_event_seq,
			       result.text_body, execution.input_json, execution.variable_writes_json
			FROM node_runs node
			JOIN node_results result ON result.node_run_id=node.node_run_id
			JOIN typescript_executions execution ON execution.node_run_id=node.node_run_id
			WHERE node.flow_run_id=? AND node.status='succeeded'
			ORDER BY terminal_event_seq
		`)
		.all(run.flow_run_id) as TypeScriptAttempt[]).filter((attempt) => typeScriptNodeIds.has(attempt.graph_node_id));
}

function readRecordedStart(db: StorageReader, flowRunId: string): JsonObject | undefined {
	const row = db.sqlite
		.prepare("SELECT start_variables_json FROM flow_runs WHERE flow_run_id=?")
		.get(flowRunId) as { start_variables_json: string | null } | undefined;
	return row?.start_variables_json ? (JSON.parse(row.start_variables_json) as JsonObject) : undefined;
}

/**
 * Applies a Run's TypeScriptNode writes in order from its start values: the
 * recorded writes where kept, otherwise by rerunning the attempt and checking
 * the rerun against what the Run recorded.
 */
async function replayRunVariables(
	db: StorageReader,
	typescript: TypeScriptExecutionService,
	run: ParentRun,
	attempts: readonly TypeScriptAttempt[],
	recordedStart: JsonObject | undefined,
): Promise<VariableReplay> {
	let recomputed = false;
	const start = recordedStart ?? await runStartVariables(db, typescript, run, () => { recomputed = true; });
	const typeScriptNodes = new Map(
		run.graph.nodes
			.filter((node): node is Extract<GraphNode, { kind: "TypeScriptNode" }> => node.kind === "TypeScriptNode")
			.map((node) => [node.graph_node_id, node]),
	);
	let variables: Record<string, JsonValue> = { ...start };
	const steps: VariableReplay["steps"] = [];
	for (const attempt of attempts) {
		if (attempt.variable_writes_json !== null) {
			variables = { ...variables };
			for (const write of JSON.parse(attempt.variable_writes_json) as Array<{ name: string; value?: JsonValue; unset?: true }>) {
				if (write.unset) delete variables[write.name];
				else variables[write.name] = asStored(write.value as JsonValue);
			}
			steps.push({ terminal_event_seq: attempt.terminal_event_seq, after: variables });
			continue;
		}
		recomputed = true;
		const node = typeScriptNodes.get(attempt.graph_node_id)!;
		const label = `${attempt.graph_node_id} attempt ${attempt.attempt} of Run ${run.flow_run_id}`;
		const incoming = readIncomingResults(
			db,
			run.flow_run_id,
			run.graph,
			node,
			readDurableNodeAdmissionCutoff(db, attempt.node_run_id),
		);
		const recordedIds = (JSON.parse(attempt.input_json) as { incoming_result_ids?: string[] }).incoming_result_ids ?? [];
		if (stableJson(recordedIds) !== stableJson(incoming.map((item) => item.nodeResultId))) {
			throw new Error(`Recomputing variables stopped at ${label}: its incoming results could not be rebuilt as recorded.`);
		}
		const visible = visibleVariablesForNode(node, run.graph.contract.variables);
		const readable = new Set(configuredVariableNames(node.config.reads_variables, visible.map((v) => ({ name: v.localName, type: v.type }))));
		const snapshot = projectVariableSnapshotForNode(node, variables, readable);
		const outcome = await typescript.runTypeScriptNode({
			code: node.config.code ?? "",
			operationRef: {
				typescriptExecutionId: `continuation_replay_${attempt.node_run_id}`,
				operationId: `continuation_replay_${attempt.node_run_id}`,
			},
			compileBindings: {
				variables: visible.map(({ localName, type }) => ({ name: localName, type })),
				readableVariables: node.config.reads_variables,
				writableVariables: node.config.writes_variables,
			},
			handoffText: incoming.at(-1)?.resultText,
			handoffValue: incomingHandoffValue(incoming),
			inputs: typeScriptInputsWithTypedViews(incoming, readDurableNodeAdmissionTypedViews(db, attempt.node_run_id)),
			variableSnapshot: snapshot,
		});
		if (outcome.kind !== "succeeded") {
			throw new Error(`Recomputing variables stopped at ${label}: rerunning its code did not succeed this time.`);
		}
		if (outcome.resultText !== (attempt.text_body ?? "")) {
			throw new Error(`Recomputing variables stopped at ${label}: rerunning its code produced a different result than recorded, so its code depends on something besides its inputs and variables.`);
		}
		variables = { ...variables };
		for (const write of outcome.requestedVariableWrites) {
			const storageName = resolveStorageVariableName(node, write.name) ?? write.name;
			variables[storageName] = asStored(write.value);
		}
		steps.push({ terminal_event_seq: attempt.terminal_event_seq, after: variables });
	}
	const stored = readFlowRunVariableValues(db, run.flow_run_id);
	if (stableJson(stored) !== stableJson(variables)) {
		const differing = [...new Set([...Object.keys(stored), ...Object.keys(variables)])]
			.filter((name) => stableJson(stored[name] ?? null) !== stableJson(variables[name] ?? null));
		throw new Error(`Restoring the variables of Run ${run.flow_run_id} did not end with its recorded values (${differing.join(", ")}).`);
	}
	return { start, steps, recomputed };
}

/** The start values of a Run recorded before start values were kept, derived the way it was started. */
async function runStartVariables(
	db: StorageReader,
	typescript: TypeScriptExecutionService,
	run: ParentRun,
	onRecomputed: () => void,
): Promise<JsonObject> {
	const creating = db.sqlite
		.prepare("SELECT initial_variables_json FROM commands WHERE applied_flow_run_id=?")
		.get(run.flow_run_id) as { initial_variables_json: string | null } | undefined;
	const overrides = creating?.initial_variables_json == null
		? undefined
		: (JSON.parse(creating.initial_variables_json) as Record<string, JsonValue>);
	const source = readFlowRunContinuationSourceSync(db, run.flow_run_id);
	if (source) {
		const graphId = (db.sqlite
			.prepare(`
				SELECT snapshot.graph_id FROM flow_runs flow JOIN graph_snapshots snapshot
				  ON snapshot.graph_snapshot_id=flow.graph_snapshot_id WHERE flow.flow_run_id=?
			`)
			.get(run.flow_run_id) as { graph_id: string }).graph_id;
		const prepared = await prepareFlowRunContinuationStart({
			db,
			typescript,
			continueFromNodeRunId: source.node_run_id,
			targetGraphId: graphId,
			targetGraph: run.graph,
			overrides,
		});
		if (!prepared.ok) throw new Error(prepared.message);
		if (prepared.restored_from === "recomputation") onRecomputed();
		return Object.fromEntries(Object.entries(prepared.variables).map(([name, value]) => [name, asStored(value)]));
	}
	const variables: Record<string, JsonValue> = {};
	for (const declaration of run.graph.contract.variables) {
		const value = overrides && Object.hasOwn(overrides, declaration.name)
			? overrides[declaration.name]
			: declaration.initial;
		if (value !== undefined) variables[declaration.name] = asStored(value);
	}
	return variables;
}

/**
 * A variable as the next reader gets it: stored as stable JSON (sorted keys)
 * and parsed again, so code that serializes it sees the recorded key order.
 */
function asStored(value: JsonValue): JsonValue {
	return JSON.parse(stableJson(value)) as JsonValue;
}

/**
 * Check whether continuing mid-subgraph from `point` onto a (possibly updated)
 * `targetGraph` is structurally sound. If the updated subgraph deleted/renamed
 * the continuation node, inserted a new required upstream node before it, or
 * added a new uninitialized scoped variable that `prepare` must populate,
 * refuse with the nearest safe `SubgraphEnter` node_run_id so earlier rounds
 * are still preserved.
 */
export function checkSubgraphContinuationCompatibility(input: {
	db: StorageReader;
	parent: ParentRun;
	targetGraph: GraphDefinition;
	point: FlowRunContinuationPoint;
	inheritedRuns: readonly NodeRunSnapshot[];
}): FlowRunContinuationRefusal | undefined {
	const parentNode = input.parent.graph.nodes.find((node) => node.graph_node_id === input.point.graph_node_id);
	const origin = parentNode?.subgraph_origin;
	if (!origin) return undefined;
	const enclosingEnter = findEnclosingSubgraphEnterNodeRun(
		input.db,
		input.parent.flow_run_id,
		input.parent.graph,
		input.point.graph_node_id,
		input.point.cut_event_seq,
	);
	const recommend = enclosingEnter
		? ` Restart this subgraph visit safely from SubgraphEnter ${enclosingEnter.node_run_id} (${enclosingEnter.call_site_id}) to keep all earlier rounds.`
		: "";
	const targetNode = input.targetGraph.nodes.find((node) => node.graph_node_id === input.point.graph_node_id);
	if (!targetNode) {
		return {
			ok: false,
			code: "flow_continuation_invalid",
			message: `Subgraph node ${origin.source_node_id} (${input.point.graph_node_id}) in ${origin.source_graph_name} via ${origin.call_path.join(" > ")} was removed or renamed in the updated Graph revision.${recommend}`,
			...(enclosingEnter ? { recommended_continue_from_node_run_id: enclosingEnter.node_run_id } : {}),
		};
	}
	const callPathKey = origin.call_path.join("/");
	const targetEnter = input.targetGraph.nodes.find(
		(node) =>
			node.subgraph_boundary?.role === "enter" &&
			node.subgraph_boundary.call_site_id === origin.call_site_id &&
			node.subgraph_boundary.call_path.join("/") === callPathKey,
	);
	const parentEnter = input.parent.graph.nodes.find(
		(node) =>
			node.subgraph_boundary?.role === "enter" &&
			node.subgraph_boundary.call_site_id === origin.call_site_id &&
			node.subgraph_boundary.call_path.join("/") === callPathKey,
	);
	const targetBoundary = targetEnter?.subgraph_boundary;
	const parentBoundary = parentEnter?.subgraph_boundary;
	if (targetBoundary?.role === "enter" && targetBoundary.target_variables) {
		const parentVarsByStorage = new Map(
			(parentBoundary?.role === "enter" ? parentBoundary.target_variables ?? [] : []).map((v) => [v.storage_name, v] as const),
		);
		const missingUninitialized = targetBoundary.target_variables.filter(
			(variable) => !parentVarsByStorage.has(variable.storage_name) && variable.initial === undefined,
		);
		if (missingUninitialized.length > 0) {
			return {
				ok: false,
				code: "flow_continuation_invalid",
				message: `Updated subgraph ${origin.source_graph_name} via ${origin.call_path.join(" > ")} added required variable(s) without defaults (${missingUninitialized.map((v) => v.local_name).join(", ")}) that must be initialized by SubgraphEnter.${recommend}`,
				...(enclosingEnter ? { recommended_continue_from_node_run_id: enclosingEnter.node_run_id } : {}),
			};
		}
		const changedType = targetBoundary.target_variables.filter((variable) => {
			const previous = parentVarsByStorage.get(variable.storage_name);
			return previous !== undefined && previous.type !== variable.type;
		});
		if (changedType.length > 0) {
			return {
				ok: false,
				code: "flow_continuation_invalid",
				message: `Updated subgraph ${origin.source_graph_name} via ${origin.call_path.join(" > ")} changed the type of variable(s) (${changedType.map((v) => v.local_name).join(", ")}) that must be re-initialized by SubgraphEnter.${recommend}`,
				...(enclosingEnter ? { recommended_continue_from_node_run_id: enclosingEnter.node_run_id } : {}),
			};
		}
	}
	// Check whether any direct non-loop predecessor of targetNode inside the same call site
	// is a newly inserted node (absent from the parent snapshot) that never ran before point.
	const parentNodeIds = new Set(input.parent.graph.nodes.map((node) => node.graph_node_id));
	const succeededBeforePoint = new Set(input.inheritedRuns.map((run) => run.graph_node_id));
	const targetNodeById = new Map(input.targetGraph.nodes.map((node) => [node.graph_node_id, node] as const));
	const incomingEdges = input.targetGraph.edges.filter((edge) => edge.to.graph_node_id === targetNode.graph_node_id);
	const newMissingUpstream = incomingEdges
		.map((edge) => targetNodeById.get(edge.from.graph_node_id))
		.filter((pred): pred is GraphNode =>
			Boolean(
				pred &&
					pred.subgraph_origin &&
					pred.subgraph_origin.call_path.join("/") === callPathKey &&
					!parentNodeIds.has(pred.graph_node_id) &&
					!succeededBeforePoint.has(pred.graph_node_id),
			),
		);
	if (newMissingUpstream.length > 0) {
		return {
			ok: false,
			code: "flow_continuation_invalid",
			message: `Updated subgraph ${origin.source_graph_name} via ${origin.call_path.join(" > ")} inserted new upstream node(s) (${newMissingUpstream.map((n) => n.subgraph_origin?.source_node_id ?? n.graph_node_id).join(", ")}) before ${origin.source_node_id} that did not run before this continuation point.${recommend}`,
			...(enclosingEnter ? { recommended_continue_from_node_run_id: enclosingEnter.node_run_id } : {}),
		};
	}
	return undefined;
}
