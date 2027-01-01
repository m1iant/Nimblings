import { describe, expect, it, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, JsonValue } from "../../../../../core";
import { createAINodeExecutionServices } from "../../../../../execution";
import { prepareFlowRunContinuationStart } from "../../../../../execution/flowRuns/flowContinuation";
import {
	evaluateGraphPromptFootprint,
	NODE_TASKS_INLINE_BUDGET_CHARS,
} from "../../../../../execution/flowRuns/nodes/aiNodeExecution";
import {
	parseGraphSource,
	type AuthoredGraphRevision,
} from "../../../../../graph";
import type { AdapterStreamInput, ModelRequest, ModelStreamEvent } from "../../../../../model";
import { createGraphRevisionService } from "../../../../../server";
import type {
	GraphPreviewRecord,
	GraphPreviewStore,
} from "../../../../../server/bootstrap/contextTypes";
import {
	ensureCaptainActorConversation,
	openSessionDb,
	readFlowRunInheritedExtraIdsSync,
	readFlowRunSubgraphVisits,
	readGraphSnapshotSync,
	readInheritedNodeRunFactsSync,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	createForegroundRealShellToolHandlers,
	createScratchDirectoryManager,
} from "../../../../../tools";
import { createDeterministicIdSource } from "../../../../support";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { assertAsyncStoreSound } from "../../../../support/fixtures/storage/asyncInvariantAssert.support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { buildSessionTree } from "../../../../../webUI/sessions/sessionTree";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};
const requester = {
	kind: "captain_tool" as const,
	captain_conversation_id: "conv_captain",
	captain_turn_id: "turn_todo_1",
	tool_invocation_id: "inv_todo_1",
};

function parseYaml(yaml: string): AuthoredGraphRevision {
	const parsed = parseGraphSource(yaml);
	if (!parsed.ok) {
		throw new Error(`YAML parse failed: ${parsed.diagnostics.map((d) => d.message).join("; ")}`);
	}
	return parsed.revision;
}

function createSharedMemoryPreviewStore(): GraphPreviewStore {
	const byId = new Map<string, GraphPreviewRecord>();
	const order: GraphPreviewRecord[] = [];
	return {
		read(previewId) {
			return byId.get(previewId) ?? null;
		},
		write(preview) {
			byId.set(preview.graph_preview_id, preview);
			order.push(preview);
		},
		listByGraph(graphId) {
			return order.filter((item) => item.graph_id === graphId);
		},
		readLatestByGraph(graphId) {
			const items = order.filter((item) => item.graph_id === graphId);
			return items.at(-1) ?? null;
		},
		listBySession(sessionId) {
			return order.filter((item) => item.session_id === sessionId);
		},
		markConfirmed() {},
	};
}

type ScriptReply =
	| string
	| { tool_id: string; arguments_json: JsonObject }
	| { error: string }
	| { delayMs: number; reply: string | { tool_id: string; arguments_json: JsonObject } };

class ScriptedTodoAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(
		private readonly handler: (
			request: ModelRequest,
			ordinal: number,
		) => ScriptReply | Promise<ScriptReply>,
	) {
		super({ id: "subgraph-todo-adapter" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		let reply = await this.handler(input.request, this.requests.length);
		if (typeof reply !== "string" && "delayMs" in reply) {
			const delayed = reply;
			await new Promise((resolve) => setTimeout(resolve, delayed.delayMs));
			reply = delayed.reply;
		}
		if (typeof reply !== "string" && "error" in reply) {
			throw new Error(reply.error);
		}
		if (typeof reply === "string") {
			const call = {
				tool_call_id: `complete_${this.requests.length}`,
				tool_id: "tool:ai_node.complete",
				arguments_json: { text: reply },
			};
			yield { kind: "tool_call_completed", tool_call: call };
			yield {
				kind: "completed",
				response: { status: "completed", tool_calls: [call], stop_reason: "tool_calls" },
			};
			return;
		}
		const call = {
			tool_call_id: `call_${this.requests.length}`,
			tool_id: reply.tool_id,
			arguments_json: reply.arguments_json,
		};
		yield { kind: "tool_call_completed", tool_call: call };
		yield {
			kind: "completed",
			response: { status: "completed", tool_calls: [call], stop_reason: "tool_calls" },
		};
	}
}

let globalTodoRunCounter = 0;

async function createTodoHarness(options: {
	db?: SessionDbHandle;
	handler?: ConstructorParameters<typeof ScriptedTodoAdapter>[0];
	teammates?: ReturnType<typeof teammateDefinition>[];
	idSeed?: string;
} = {}) {
	const db = options.db ?? (await openTempSessionDb());
	ensureCaptainActorConversation(db);
	const adapter = new ScriptedTodoAdapter(options.handler ?? (() => "ok"));
	const teammates = options.teammates ?? [];
	const registry = teammates.length > 0 ? teammateRegistryFor(teammates[0]!, ...teammates.slice(1)) : undefined;
	const revisionService = createGraphRevisionService({
		db,
		projectRoot: process.cwd(),
		...(registry
			? {
					teammateResolver: {
						async resolveTeammateRef(ref) {
							return teammates.some((t) => t.id === ref.teammateId)
								? { ok: true as const, ref }
								: { ok: false as const, message: `Unknown teammate ${ref.teammateId}` };
						},
					},
				}
			: {}),
	});
	const scratchManager = createScratchDirectoryManager();
	onTestFinished(() => scratchManager.disposeAll());
	const services = createAINodeExecutionServices({
		scratchManager,
		db,
		adapter,
		ids: createDeterministicIdSource(options.idSeed ?? "sg_todo"),
		model: { provider_id: adapter.id, model_id: "test" },
		teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
		extraHandlers: createForegroundRealShellToolHandlers({ scratchManager }),
		...(registry ? { teammateRegistry: registry } : {}),
	});
	let coordCounter = 0;
	const createGraph = async (yaml: string) => {
		coordCounter += 1;
		return revisionService.create({
			revision: parseYaml(yaml),
			source_text: yaml,
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: coordCounter,
			},
			requester,
			actor,
		});
	};
	const updateGraph = async (
		graphId: string,
		base: { graph_preview_id: string; preview_hash: string },
		yaml: string,
	) => {
		return revisionService.update({
			graph_id: graphId,
			base_preview_id: base.graph_preview_id,
			base_preview_hash: base.preview_hash,
			revision: parseYaml(yaml),
			source_text: yaml,
			requester,
			actor,
		});
	};
	const runGraph = async (
		snapshotId: string,
		extra: {
			initialVariables?: Record<string, JsonValue>;
			continueFromNodeRunId?: string;
		} = {},
	) => {
		globalTodoRunCounter += 1;
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: snapshotId,
			clientCommandId: `cmd_todo_run_${globalTodoRunCounter}`,
			requestedBy: { actorId: "actor_captain" },
			...(extra.initialVariables ? { initialVariables: extra.initialVariables } : {}),
			...(extra.continueFromNodeRunId ? { continueFromNodeRunId: extra.continueFromNodeRunId } : {}),
		});
		const drained = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		await services.agentRuntime.waitForIdle();
		return { flowRunId: started.flowRunId, drained };
	};
	return { db, adapter, revisionService, services, createGraph, updateGraph, runGraph };
}

function lastResult(db: SessionDbHandle, flowRunId: string, graphNodeId: string) {
	return db.sqlite
		.prepare(
			`SELECT r.text_body, r.json_body FROM node_results r JOIN node_runs n ON n.node_run_id = r.node_run_id
			 WHERE n.flow_run_id = ? AND n.graph_node_id = ? ORDER BY n.attempt DESC LIMIT 1`,
		)
		.get(flowRunId, graphNodeId) as { text_body: string | null; json_body: string | null } | undefined;
}

describe("Subgraph isolation, continuation and recovery", () => {
	it("rejects cross-session subgraph preview references in GraphRevisionService", async () => {
		const sharedPreviewStore = createSharedMemoryPreviewStore();
		const dbSessionA = await openTempSessionDb("session_isolation_a");
		const dbSessionB = await openTempSessionDb("session_isolation_b");
		ensureCaptainActorConversation(dbSessionA);
		ensureCaptainActorConversation(dbSessionB);

		const revServiceA = createGraphRevisionService({
			db: dbSessionA,
			projectRoot: process.cwd(),
			graphPreviewStore: sharedPreviewStore,
		});
		const revServiceB = createGraphRevisionService({
			db: dbSessionB,
			projectRoot: process.cwd(),
			graphPreviewStore: sharedPreviewStore,
		});

		const childInA = await revServiceA.create({
			revision: parseYaml(`name: Secret Session A Child
execution_profile: {rerun: safe, recovery: restart, reason: Owned by Session A.}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_1:
    kind: TypeScriptNode
    label: Step
    code: |
      return "from_session_a";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_1:
  step_1 > end_1:
`),
			coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			requester,
			actor,
		});

		await expect(
			revServiceB.create({
				revision: parseYaml(`name: Cross-Session Parent B
execution_profile: {rerun: safe, recovery: restart, reason: Attempts to call Session A preview.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_a_1:
    kind: GraphCall
    label: Cross session call
    graph_preview_id: ${childInA.preview.graph_preview_id}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_a_1:
  call_a_1 > end_1:
`),
				coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
				requester,
				actor,
			}),
		).rejects.toThrow(/GRAPH_SUBGRAPH_NOT_FOUND|not found in this Session/);
	});

	it("preserves immutable expanded snapshots after source graph mutation/rename, enforces DB delete protection, and supports historical flow.restart", async () => {
		const alice = teammateDefinition("alice", "Alice");
		let askUserOnce = true;
		const h = await createTodoHarness({
			teammates: [alice],
			handler: (req) => {
				const text = req.input.map((item) => item.text).join("\n");
				if (askUserOnce) {
					askUserOnce = false;
					return {
						tool_id: "tool:user.input_request",
						arguments_json: {
							questions: [
								{
									id: "confirm",
									header: "Pause",
									question: "Pause inside v1?",
									options: [
										{ label: "Yes", description: "Wait" },
										{ label: "No", description: "Continue" },
									],
								},
							],
						},
					};
				}
				return text.includes("V1_FROZEN_MARKER") ? "ran_v1_frozen" : "ran_unexpected_v2";
			},
		});

		const childV1 = await h.createGraph(`name: Original Child V1
execution_profile: {rerun: safe, recovery: restart, reason: Child v1.}
variables:
  factor: {type: number, initial: 2}
nodes:
  start_1: {kind: StartNode, label: Start}
  ai_1:
    kind: AINode
    label: Child V1 AI
    teammate: alice
    context_mode: fresh
    initial_prompt: "V1_FROZEN_MARKER: produce v1 output."
  calc_1:
    kind: TypeScriptNode
    label: Multiply
    code: |
      return String(ctx.inputs.ai_1?.text ?? "") + ":" + String(ctx.variables.get("factor"));
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ai_1:
  ai_1 > calc_1:
  calc_1 > end_1:
`);

		const parentV1 = await h.createGraph(`name: Parent Frozen Snapshot Test
execution_profile: {rerun: safe, recovery: restart, reason: Parent pinning v1.}
variables:
  summary: {type: string, initial: ""}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_child_1:
    kind: GraphCall
    label: Call Child
    graph_preview_id: ${childV1.preview.graph_preview_id}
    prepare: |
      return { factor: 7 };
    writes_variables: [summary]
    receive: |
      ctx.variables.set("summary", String(ctx.resultText ?? ""));
      return String(ctx.resultText ?? "");
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_child_1:
  call_child_1 > end_1:
`);

		// Start Run 1 -> pauses at waiting_input inside Child V1, then cancel it so it becomes a cancelled historical Run.
		const run1 = await h.runGraph(parentV1.preview.graph_snapshot_id);
		expect(run1.drained.terminalStatus).toBeUndefined();
		const statusBeforeCancel = (
			h.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(run1.flowRunId) as { status: string }
		).status;
		expect(statusBeforeCancel).toBe("waiting_input");

		await h.services.executionControlService.cancelFlowRun({
			flowRunId: run1.flowRunId,
			clientCommandId: "cmd_cancel_v1_run",
			requestedBy: { actorId: "actor_captain" },
		});

		// Now mutate & rename the source graph to V2 with completely different prompt & schema.
		await h.updateGraph(
			childV1.graph.graph_id,
			childV1.preview,
			`name: Renamed Mutated Child V2
execution_profile: {rerun: safe, recovery: restart, reason: Child v2 mutated.}
variables:
  completely_new_var: {type: string, initial: "v2"}
nodes:
  start_1: {kind: StartNode, label: Start}
  ai_1:
    kind: AINode
    label: Child V2 AI
    teammate: alice
    context_mode: fresh
    initial_prompt: "V2_MUTATED_MARKER: completely replaced."
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ai_1:
  ai_1 > end_1:
`,
		);

		// DB integrity contract: deleting a referenced source graph or snapshot is forbidden by ON DELETE RESTRICT / append-only triggers.
		expect(() => {
			h.db.sqlite.prepare("DELETE FROM graphs WHERE graph_id=?").run(childV1.graph.graph_id);
		}).toThrow();
		expect(() => {
			h.db.sqlite.prepare("DELETE FROM graph_snapshots WHERE graph_snapshot_id=?").run(childV1.preview.graph_snapshot_id);
		}).toThrow();

		// Frozen snapshot metadata & subgraph visit projection still reference the immutable v1 snapshot name and call structure.
		const parentV1Snap = readGraphSnapshotSync(h.db, parentV1.preview.graph_snapshot_id)!;
		const frozenVisits = readFlowRunSubgraphVisits(h.db, run1.flowRunId, parentV1Snap.document.graph);
		expect(frozenVisits).toHaveLength(1);
		expect(frozenVisits[0]?.source_graph_name).toBe("Original Child V1");

		// Sidebar active-subgraph tree keeps the frozen v1 snapshot targetGraphName even after source graph rename.
		const treeItems = buildSessionTree(
			{
				session_id: h.db.session.session_id,
				session_title: "Test Session",
				active_flow_runs: [],
				graphs: [
					{
						graph_id: childV1.graph.graph_id,
						name: "Renamed Mutated Child V2",
						selected_graph_version_id: childV1.preview.graph_snapshot_id,
						variables: [],
						runs: [],
					},
					{
						graph_id: parentV1.graph.graph_id,
						name: "Parent Frozen Snapshot Test",
						selected_graph_version_id: parentV1.preview.graph_snapshot_id,
						variables: [],
						runs: [],
					},
				],
				conversations: [],
			} as unknown as Parameters<typeof buildSessionTree>[0],
			{ status: "ok", nodes: [] } as unknown as Parameters<typeof buildSessionTree>[1],
			undefined,
			undefined,
			{
				parentGraphId: parentV1.graph.graph_id,
				parentGraphVersionId: parentV1.preview.graph_snapshot_id,
				parentFlowRunId: run1.flowRunId,
				targetGraphId: childV1.graph.graph_id,
				targetGraphName: "Original Child V1",
				callPath: ["call_child_1"],
				callPathKey: "call_child_1",
				variableBindings: [{ local_name: "factor", storage_name: "sg__call_child_1__factor", type: "number" }],
				liveVariables: [{ variable_name: "sg__call_child_1__factor", variable_type: "number", value_json: "7" }],
			} as unknown as Parameters<typeof buildSessionTree>[4],
		);
		const flattenedTree: Array<{ kind?: string; subgraphScoped?: boolean; graphName?: string }> = [];
		const collectTree = (items: typeof treeItems) => {
			for (const item of items) {
				flattenedTree.push(item);
				if (item.children) collectTree(item.children);
			}
		};
		collectTree(treeItems);
		const scopedVarItem = flattenedTree.find((item) => item.kind === "graph_variable" && item.subgraphScoped);
		expect(scopedVarItem?.graphName).toBe("Original Child V1");

		// Restarting the cancelled historical Run 1 executes the FROZEN v1 expanded snapshot cleanly (not mutated v2!).
		await h.services.executionControlService.restartFlowRun({
			flowRunId: run1.flowRunId,
			clientCommandId: "cmd_restart_v1_after_source_mutation",
			requestedBy: { actorId: "actor_captain" },
		});
		const restartedRow = h.db.sqlite
			.prepare("SELECT flow_run_id FROM flow_runs WHERE flow_run_id <> ? ORDER BY rowid DESC LIMIT 1")
			.get(run1.flowRunId) as { flow_run_id: string };
		const restartedFlowRunId = restartedRow.flow_run_id;
		const drainedRestart = await h.services.drainSchedulerUntilIdle({ flowRunId: restartedFlowRunId });
		await h.services.agentRuntime.waitForIdle();
		expect(drainedRestart.terminalStatus).toBe("succeeded");

		const summaryRow = h.db.sqlite
			.prepare("SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='summary'")
			.get(restartedFlowRunId) as { value_json: string };
		expect(JSON.parse(summaryRow.value_json)).toBe("ran_v1_frozen:7");
		assertAsyncStoreSound(h.db);
	});

	it("safely reuses completed, write-isolated late parallel sibling branches on continuation and refuses unsafe reuse cases", async () => {
		const alice = teammateDefinition("alice", "Alice");
		const bob = teammateDefinition("bob", "Bob");
		let slowBranchCalls = 0;
		let failBranchAttempt = 0;

		const h = await createTodoHarness({
			teammates: [alice, bob],
			handler: async (req) => {
				const text = req.input.map((item) => item.text).join("\n");
				if (text.includes("SLOW_SUBGRAPH_BRANCH")) {
					slowBranchCalls += 1;
					// Delay slightly so ai_flaky_1 becomes ready BEFORE slow branch finishes (terminal_event_seq >= cut_event_seq!).
					return { delayMs: 80, reply: `slow_ok_${slowBranchCalls}` };
				}
				if (text.includes("FAILING_BRANCH")) {
					failBranchAttempt += 1;
					if (failBranchAttempt === 1) {
						return { error: "simulated transient failure in failing_branch" };
					}
					return "fixed_branch_ok";
				}
				return "ok";
			},
		});

		const slowChild = await h.createGraph(`name: Slow Subgraph Worker
execution_profile: {rerun: safe, recovery: restart, reason: Slow branch subgraph.}
variables:
  inner_tag: {type: string, initial: init}
nodes:
  start_1: {kind: StartNode, label: Start}
  ai_slow_1:
    kind: AINode
    label: Slow AI
    teammate: alice
    context_mode: fresh
    initial_prompt: "SLOW_SUBGRAPH_BRANCH: compute expensive result."
  pack_1:
    kind: TypeScriptNode
    label: Pack local var
    writes_variables: [inner_tag]
    code: |
      ctx.variables.set("inner_tag", "private_done");
      return String(ctx.inputs.ai_slow_1?.text ?? "") + ":" + String(ctx.variables.get("inner_tag"));
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ai_slow_1:
  ai_slow_1 > pack_1:
  pack_1 > end_1:
`);

		const makeParentYaml = (input: {
			slowChildPreviewId: string;
			slowReceiveWritesParent?: boolean;
			failBranchPrompt?: string;
		}) => `name: Parallel Reuse Parent
execution_profile: {rerun: safe, recovery: restart, reason: Parallel branch reuse.}
variables:
  base_input: {type: string, initial: "v1"}
  parent_side_effect: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: |
      return JSON.stringify({ slow: ctx.variables.get("base_input"), flaky: "go" });
  call_slow_1:
    kind: GraphCall
    label: Slow Subgraph Branch
    graph_preview_id: ${input.slowChildPreviewId}
    ${input.slowReceiveWritesParent ? `writes_variables: [parent_side_effect]\n    receive: |\n      ctx.variables.set("parent_side_effect", 42);\n      return String(ctx.resultText ?? "");` : ""}
  ai_flaky_1:
    kind: AINode
    label: Flaky Branch
    teammate: bob
    context_mode: fresh
    initial_prompt: "${input.failBranchPrompt ?? "FAILING_BRANCH: run branch."}"
  join_1:
    kind: TypeScriptNode
    label: Join
    code: |
      const flaky = ctx.inputs.flaky;
      if (flaky && typeof flaky === "object" && "status" in flaky && flaky.status === "failed") {
        throw new Error("join saw failed branch");
      }
      return JSON.stringify({ slow: ctx.inputs.slow?.text ?? "", flaky: ctx.inputs.flaky?.text ?? "" });
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_slow_1:
  fork_1 > ai_flaky_1:
  call_slow_1 > join_1: {input: slow}
  ai_flaky_1 > join_1: {input: flaky}
  join_1 > end_1:
`;

		// --- Case 3a: Safe reuse of late-completing parallel subgraph branch ---
		const parentSafe = await h.createGraph(makeParentYaml({ slowChildPreviewId: slowChild.preview.graph_preview_id }));
		const run1 = await h.runGraph(parentSafe.preview.graph_snapshot_id);
		expect(run1.drained.terminalStatus).toBe("failed");
		expect(slowBranchCalls).toBe(1);

		const failedFlaky = h.db.sqlite
			.prepare(
				`SELECT node_run_id, ready_event_seq FROM node_runs WHERE flow_run_id=? AND graph_node_id='ai_flaky_1' ORDER BY attempt DESC LIMIT 1`,
			)
			.get(run1.flowRunId) as { node_run_id: string; ready_event_seq: number };
		const slowExit = h.db.sqlite
			.prepare(
				`SELECT node.node_run_id,
				        (SELECT MAX(e.event_seq) FROM events e WHERE e.event_type='node_run.terminal' AND e.subject_id=node.node_run_id) AS terminal_seq
				 FROM node_runs node
				 WHERE node.flow_run_id=? AND node.graph_node_id LIKE 'call_slow_1__exit%' AND node.status='succeeded'`,
			)
			.get(run1.flowRunId) as { node_run_id: string; terminal_seq: number };
		// Confirm slow branch indeed finished AFTER cut_event_seq!
		expect(slowExit.terminal_seq).toBeGreaterThanOrEqual(failedFlaky.ready_event_seq);

		const snapSafe = readGraphSnapshotSync(h.db, parentSafe.preview.graph_snapshot_id)!;

		// Dry-run check: prepareFlowRunContinuationStart identifies `slow` for safe reuse!
		const prepSafe = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlaky.node_run_id,
			targetGraphId: parentSafe.graph.graph_id,
			targetGraph: snapSafe.document.graph,
		});
		expect(prepSafe.ok).toBe(true);
		if (prepSafe.ok) {
			expect(prepSafe.reused_parallel_branches).toEqual(["slow"]);
			expect(prepSafe.inherited_extra_node_run_ids).toContain(slowExit.node_run_id);
		}

		// --- Case 3d: Passing overrides touching a variable visible to slow branch refuses reuse ---
		const prepOverride = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlaky.node_run_id,
			targetGraphId: parentSafe.graph.graph_id,
			targetGraph: snapSafe.document.graph,
			overrides: { base_input: "changed_input" },
		});
		expect(prepOverride.ok).toBe(true);
		if (prepOverride.ok) {
			expect(prepOverride.reused_parallel_branches).toEqual([]);
			expect(prepOverride.inherited_extra_node_run_ids).toEqual([]);
		}

		// --- Case 3e: Changing target graph variable contract (same nodes & edges) refuses reuse ---
		const changedVarTargetGraph = {
			...snapSafe.document.graph,
			contract: {
				...snapSafe.document.graph.contract,
				variables: [
					...snapSafe.document.graph.contract.variables,
					{ name: "extra_visible", type: "string" as const, initial: "changed" },
				],
			},
		};
		const prepVarContract = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlaky.node_run_id,
			targetGraphId: parentSafe.graph.graph_id,
			targetGraph: changedVarTargetGraph,
		});
		expect(prepVarContract.ok).toBe(true);
		if (prepVarContract.ok) {
			expect(prepVarContract.reused_parallel_branches).toEqual([]);
			expect(prepVarContract.inherited_extra_node_run_ids).toEqual([]);
		}

		// Same variable name with changed type refuses reuse
		const changedTypeTargetGraph = {
			...snapSafe.document.graph,
			contract: {
				...snapSafe.document.graph.contract,
				variables: snapSafe.document.graph.contract.variables.map((v) =>
					v.name === "base_input" ? { ...v, type: "json" as const, initial: "same" } : v,
				),
			},
		};
		const prepVarType = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlaky.node_run_id,
			targetGraphId: parentSafe.graph.graph_id,
			targetGraph: changedTypeTargetGraph,
		});
		expect(prepVarType.ok).toBe(true);
		if (prepVarType.ok) {
			expect(prepVarType.reused_parallel_branches).toEqual([]);
		}

		// Same variable name & type with changed initial refuses reuse
		const changedInitialTargetGraph = {
			...snapSafe.document.graph,
			contract: {
				...snapSafe.document.graph.contract,
				variables: snapSafe.document.graph.contract.variables.map((v) =>
					v.name === "base_input" ? { ...v, initial: "different_initial" } : v,
				),
			},
		};
		const prepVarInitial = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlaky.node_run_id,
			targetGraphId: parentSafe.graph.graph_id,
			targetGraph: changedInitialTargetGraph,
		});
		expect(prepVarInitial.ok).toBe(true);
		if (prepVarInitial.ok) {
			expect(prepVarInitial.reused_parallel_branches).toEqual([]);
		}

		// --- Case 3b: Modifying the sibling subgraph in target revision refuses reuse ---
		const slowChildV2 = await h.updateGraph(
			slowChild.graph.graph_id,
			slowChild.preview,
			`name: Slow Subgraph Worker
execution_profile: {rerun: safe, recovery: restart, reason: Modified slow branch.}
variables:
  inner_tag: {type: string, initial: init}
nodes:
  start_1: {kind: StartNode, label: Start}
  ai_slow_1:
    kind: AINode
    label: Slow AI
    teammate: alice
    context_mode: fresh
    initial_prompt: "SLOW_SUBGRAPH_BRANCH_V2: changed prompt!"
  pack_1:
    kind: TypeScriptNode
    label: Pack local var
    writes_variables: [inner_tag]
    code: |
      ctx.variables.set("inner_tag", "private_done");
      return String(ctx.inputs.ai_slow_1?.text ?? "") + ":" + String(ctx.variables.get("inner_tag"));
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ai_slow_1:
  ai_slow_1 > pack_1:
  pack_1 > end_1:
`,
		);
		const parentModifiedSibling = await h.updateGraph(
			parentSafe.graph.graph_id,
			parentSafe.preview,
			makeParentYaml({ slowChildPreviewId: slowChildV2.preview.graph_preview_id }),
		);
		const snapMod = readGraphSnapshotSync(h.db, parentModifiedSibling.preview.graph_snapshot_id)!;
		const prepMod = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlaky.node_run_id,
			targetGraphId: parentSafe.graph.graph_id,
			targetGraph: snapMod.document.graph,
		});
		expect(prepMod.ok).toBe(true);
		if (prepMod.ok) {
			expect(prepMod.reused_parallel_branches).toEqual([]);
		}

		// Now actually execute the safe continuation Run 2 using parentSafe snapshot!
		const run2 = await h.runGraph(parentSafe.preview.graph_snapshot_id, {
			continueFromNodeRunId: failedFlaky.node_run_id,
		});
		expect(run2.drained.terminalStatus).toBe("succeeded");
		// Slow branch MUST NOT have been re-executed!
		expect(slowBranchCalls).toBe(1);
		const extraPersisted = readFlowRunInheritedExtraIdsSync(h.db, run2.flowRunId);
		expect(extraPersisted.has(slowExit.node_run_id)).toBe(true);
		const joinOut = lastResult(h.db, run2.flowRunId, "join_1");
		const parsedJoin = JSON.parse(joinOut?.text_body ?? "{}") as { slow: string; flaky: string };
		expect(parsedJoin.slow).toBe("slow_ok_1:private_done");
		expect(parsedJoin.flaky).toBe("fixed_branch_ok");

		// --- Case 3c: Sibling branch writing a parent Graph Variable after cut_event_seq refuses reuse ---
		failBranchAttempt = 0;
		const parentUnsafeWrite = await h.createGraph(
			makeParentYaml({ slowChildPreviewId: slowChild.preview.graph_preview_id, slowReceiveWritesParent: true }),
		);
		const runUnsafe = await h.runGraph(parentUnsafeWrite.preview.graph_snapshot_id);
		expect(runUnsafe.drained.terminalStatus).toBe("failed");
		const failedFlakyUnsafe = h.db.sqlite
			.prepare(
				`SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='ai_flaky_1' ORDER BY attempt DESC LIMIT 1`,
			)
			.get(runUnsafe.flowRunId) as { node_run_id: string };
		const snapUnsafe = readGraphSnapshotSync(h.db, parentUnsafeWrite.preview.graph_snapshot_id)!;
		const prepUnsafe = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: failedFlakyUnsafe.node_run_id,
			targetGraphId: parentUnsafeWrite.graph.graph_id,
			targetGraph: snapUnsafe.document.graph,
		});
		expect(prepUnsafe.ok).toBe(true);
		if (prepUnsafe.ok) {
			expect(prepUnsafe.reused_parallel_branches).toEqual([]);
			expect(prepUnsafe.inherited_extra_node_run_ids).toEqual([]);
		}

		// --- Case 3e: Omitted initial vs explicit `initial: null` on a json variable refuses reuse,
		// while equivalent json initial objects with reordered keys still allow reuse ---
		const jsonParent = await h.createGraph(`name: JSON Variable Contract Parent
execution_profile: {rerun: safe, recovery: restart, reason: JSON initial contract check.}
variables:
  payload_unset: {type: json}
  payload_obj: {type: json, initial: {a: 1, b: 2}}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: |
      return JSON.stringify({ slow: "v1", flaky: "go" });
  call_slow_1:
    kind: GraphCall
    label: Slow Branch
    graph_preview_id: ${slowChild.preview.graph_preview_id}
  ai_flaky_1:
    kind: AINode
    label: Flaky AI
    teammate: bob
    context_mode: fresh
    initial_prompt: "FAILING_BRANCH: run json contract branch."
  join_1:
    kind: TypeScriptNode
    label: Join
    code: |
      const flaky = ctx.inputs.flaky;
      if (flaky && typeof flaky === "object" && "status" in flaky && flaky.status === "failed") {
        throw new Error("join saw failed branch");
      }
      return "done";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_slow_1:
  fork_1 > ai_flaky_1:
  call_slow_1 > join_1: {input: slow}
  ai_flaky_1 > join_1: {input: flaky}
  join_1 > end_1:
`);
		failBranchAttempt = 0;
		const jsonRun = await h.runGraph(jsonParent.preview.graph_snapshot_id, {
			initialVariables: { payload_unset: "seed" },
		});
		expect(jsonRun.drained.terminalStatus).toBe("failed");
		const jsonFailedFlaky = h.db.sqlite
			.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='ai_flaky_1' ORDER BY attempt DESC LIMIT 1")
			.get(jsonRun.flowRunId) as { node_run_id: string };
		const jsonSnap = readGraphSnapshotSync(h.db, jsonParent.preview.graph_snapshot_id)!;

		// Switching omitted initial -> explicit null MUST refuse reuse
		const explicitNullTarget = {
			...jsonSnap.document.graph,
			contract: {
				...jsonSnap.document.graph.contract,
				variables: jsonSnap.document.graph.contract.variables.map((v) =>
					v.name === "payload_unset" ? { ...v, initial: null } : v,
				),
			},
		};
		const prepNullInitial = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: jsonFailedFlaky.node_run_id,
			targetGraphId: jsonParent.graph.graph_id,
			targetGraph: explicitNullTarget,
		});
		expect(prepNullInitial.ok).toBe(true);
		if (prepNullInitial.ok) {
			expect(prepNullInitial.reused_parallel_branches).toEqual([]);
		}

		// Reordering JSON initial object keys ({ b: 2, a: 1 }) is semantically identical -> reuse still allowed!
		const reorderedJsonTarget = {
			...jsonSnap.document.graph,
			contract: {
				...jsonSnap.document.graph.contract,
				variables: jsonSnap.document.graph.contract.variables.map((v) =>
					v.name === "payload_obj" ? { ...v, initial: { b: 2, a: 1 } } : v,
				),
			},
		};
		const prepReorderedJson = await prepareFlowRunContinuationStart({
			db: h.db,
			continueFromNodeRunId: jsonFailedFlaky.node_run_id,
			targetGraphId: jsonParent.graph.graph_id,
			targetGraph: reorderedJsonTarget,
		});
		expect(prepReorderedJson.ok).toBe(true);
		if (prepReorderedJson.ok) {
			expect(prepReorderedJson.reused_parallel_branches.length).toBeGreaterThan(0);
		}
		assertAsyncStoreSound(h.db);
	});

	it("evaluates large subgraph prompt footprint, switches heterogeneous subgraphs to cache-stable on-demand loading, and delivers active tasks per visit", async () => {
		const alice = teammateDefinition("alice", "Alice");
		const h = await createTodoHarness({
			teammates: [alice],
			handler: (req) => {
				const allText = req.input.map((i) => i.text).join("\n");
				const marker = allText.match(/UNIQUE_LARGE_SUBGRAPH_(\d+)/)?.[1] ?? "none";
				return `handled_${marker}`;
			},
		});

		// 1) Same-origin 10x reuse stays compact & inline via same-origin deduplication.
		const singleChild = await h.createGraph(`name: Repeated Child
execution_profile: {rerun: safe, recovery: restart, reason: Repeated child.}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_ai_1:
    kind: AINode
    label: Repeated AI
    teammate: alice
    context_mode: fresh
    initial_prompt: "REPEATED_TASK: ${"detail ".repeat(80)}"
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_ai_1:
  step_ai_1 > end_1:
`);
		const repeatedNodes = Array.from({ length: 10 }, (_, idx) => `  call_${idx + 1}: {kind: GraphCall, label: Call ${idx + 1}, graph_preview_id: ${singleChild.preview.graph_preview_id}}`).join("\n");
		const repeatedEdges = [
			"  start_1 > call_1:",
			...Array.from({ length: 9 }, (_, idx) => `  call_${idx + 1} > call_${idx + 2}:`),
			"  call_10 > end_1:",
		].join("\n");
		const repeatedParent = await h.createGraph(`name: Repeated Parent 10x
execution_profile: {rerun: safe, recovery: restart, reason: 10x same-origin.}
nodes:
  start_1: {kind: StartNode, label: Start}
${repeatedNodes}
  end_1: {kind: EndNode, label: End}
edges:
${repeatedEdges}
`);
		const repeatedSnap = readGraphSnapshotSync(h.db, repeatedParent.preview.graph_snapshot_id)!;
		const repeatedReport = evaluateGraphPromptFootprint({
			graph: repeatedSnap.document.graph,
			db: h.db,
			graphSnapshotId: repeatedParent.preview.graph_snapshot_id,
		});
		expect(repeatedReport).toHaveLength(1);
		expect(repeatedReport[0]).toMatchObject({
			teammateId: "alice",
			totalNodes: 10,
			dedupedNodes: 1,
			duplicateNodesSaved: 9,
			mode: "inline",
		});

		// 2) 12 heterogeneous large subgraphs sharing one Teammate exceed NODE_TASKS_INLINE_BUDGET_CHARS -> on_demand_index!
		const heteroPreviewIds: string[] = [];
		const largePadding = "Detailed specification checklist item for heterogeneous subgraph execution. ".repeat(35);
		for (let i = 1; i <= 12; i += 1) {
			const child = await h.createGraph(`name: Hetero Child ${i}
execution_profile: {rerun: safe, recovery: restart, reason: Hetero child ${i}.}
nodes:
  start_1: {kind: StartNode, label: Start}
  worker_ai_1:
    kind: AINode
    label: Worker ${i}
    teammate: alice
    context_mode: fresh
    initial_prompt: "UNIQUE_LARGE_SUBGRAPH_${i}: ${largePadding}"
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > worker_ai_1:
  worker_ai_1 > end_1:
`);
			heteroPreviewIds.push(child.preview.graph_preview_id);
		}
		// Wire first 2 heterogeneous calls sequentially and gate the remaining 10 behind a DecisionNode so execution visits 2 while the Teammate owns all 12.
		const heteroParent = await h.createGraph(`name: Heterogeneous 12-Subgraph Parent
execution_profile: {rerun: safe, recovery: restart, reason: Heterogeneous prompt sizing & on-demand execution.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_1: {kind: GraphCall, label: Call 1, graph_preview_id: ${heteroPreviewIds[0]}}
  call_2: {kind: GraphCall, label: Call 2, graph_preview_id: ${heteroPreviewIds[1]}}
  route_more_1:
    kind: DecisionNode
    label: Route
    code: |
      return "done";
${heteroPreviewIds.slice(2).map((pid, idx) => `  call_${idx + 3}: {kind: GraphCall, label: Call ${idx + 3}, graph_preview_id: ${pid}}`).join("\n")}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_1:
  call_1 > call_2:
  call_2 > route_more_1:
  route_more_1 > end_1: {case: done}
  route_more_1 > call_3: {case: more}
${heteroPreviewIds.slice(2, -1).map((_, idx) => `  call_${idx + 3} > call_${idx + 4}:`).join("\n")}
  call_12 > end_1:
`);
		const heteroSnap = readGraphSnapshotSync(h.db, heteroParent.preview.graph_snapshot_id)!;
		const heteroReport = evaluateGraphPromptFootprint({
			graph: heteroSnap.document.graph,
			db: h.db,
			graphSnapshotId: heteroParent.preview.graph_snapshot_id,
		});
		expect(heteroReport).toHaveLength(1);
		const aliceMetrics = heteroReport[0]!;
		expect(aliceMetrics.dedupedInlineChars).toBeGreaterThan(NODE_TASKS_INLINE_BUDGET_CHARS);
		expect(aliceMetrics.mode).toBe("on_demand_index");
		expect(aliceMetrics.effectivePrefixChars).toBeLessThan(aliceMetrics.dedupedInlineChars * 0.25);
		expect(aliceMetrics.totalSavingsChars).toBeGreaterThan(20_000);

		// Execute the heterogeneous graph and verify prompt-cache prefix stability + on-demand delivery!
		const run = await h.runGraph(heteroParent.preview.graph_snapshot_id);
		expect(run.drained.terminalStatus).toBe("succeeded");
		expect(h.adapter.requests).toHaveLength(2);

		const req0 = h.adapter.requests[0]!;
		const req1 = h.adapter.requests[1]!;
		const tasksBlock0 = req0.input.find((item) => item.text.includes("Index of the tasks you do"));
		const tasksBlock1 = req1.input.find((item) => item.text.includes("Index of the tasks you do"));
		expect(tasksBlock0).toBeDefined();
		expect(tasksBlock1).toBeDefined();
		// Fixed NODE_TASKS_PROMPT prefix stays byte-for-byte IDENTICAL across visits (zero cache-prefix churn)!
		expect(tasksBlock0!.text).toBe(tasksBlock1!.text);
		// Unvisited large prompts are NOT stuffed into the shared prefix.
		expect(tasksBlock0!.text).not.toContain(largePadding);

		// Visit 1 delivers Subgraph 1's full prompt on demand; Visit 2 delivers Subgraph 2's full prompt on demand.
		const visit0Text = req0.input.map((i) => i.text).join("\n");
		const visit1Text = req1.input.map((i) => i.text).join("\n");
		const trimmedPadding = largePadding.trim();
		expect(visit0Text).toContain("## Active task instructions (call_1__worker_ai_1)");
		expect(visit0Text).toContain("UNIQUE_LARGE_SUBGRAPH_1: " + trimmedPadding);
		expect(visit0Text).not.toContain("## Active task instructions (call_2__worker_ai_1)");
		expect(visit0Text).not.toContain("UNIQUE_LARGE_SUBGRAPH_2: " + trimmedPadding);
		expect(visit1Text).toContain("## Active task instructions (call_2__worker_ai_1)");
		expect(visit1Text).toContain("UNIQUE_LARGE_SUBGRAPH_2: " + trimmedPadding);

		// Only 1 aiNodeTasks item stored in conversation_items (never rewritten between visits!).
		const storedTasksCount = h.db.sqlite
			.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.context_kind')='aiNodeTasks'")
			.get() as { n: number };
		expect(storedTasksCount.n).toBe(1);
	});

	it("cancels a subgraph cleanly while parked in waiting_input", async () => {
		const alice = teammateDefinition("alice", "Alice");
		const h = await createTodoHarness({
			teammates: [alice],
			handler: () => ({
				tool_id: "tool:user.input_request",
				arguments_json: {
					questions: [
						{
							id: "approval",
							header: "Approve",
							question: "Approve subgraph step?",
							options: [
								{ label: "Approve", description: "Proceed" },
								{ label: "Reject", description: "Stop" },
							],
						},
					],
				},
			}),
		});

		const child = await h.createGraph(`name: Waiting Input Child
execution_profile: {rerun: safe, recovery: restart, reason: Child asking user.}
nodes:
  start_1: {kind: StartNode, label: Start}
  ask_1:
    kind: AINode
    label: Ask User
    teammate: alice
    context_mode: fresh
    initial_prompt: "Ask the user for approval."
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ask_1:
  ask_1 > end_1:
`);
		const parent = await h.createGraph(`name: Parent Waiting Input Cancel
execution_profile: {rerun: safe, recovery: restart, reason: Cancel waiting_input subgraph.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_ask_1: {kind: GraphCall, label: Call Ask, graph_preview_id: ${child.preview.graph_preview_id}}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_ask_1:
  call_ask_1 > end_1:
`);

		const started = await h.runGraph(parent.preview.graph_snapshot_id);
		expect(started.drained.terminalStatus).toBeUndefined();
		const flowBefore = h.db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(started.flowRunId) as { status: string };
		expect(flowBefore.status).toBe("waiting_input");

		const openRequestsBefore = h.db.sqlite
			.prepare("SELECT status FROM input_requests")
			.all() as Array<{ status: string }>;
		expect(openRequestsBefore.map((r) => r.status)).toEqual(["pending"]);

		await h.services.executionControlService.cancelFlowRun({
			flowRunId: started.flowRunId,
			clientCommandId: "cmd_cancel_waiting_input",
			requestedBy: { actorId: "actor_captain" },
		});

		const flowAfter = h.db.sqlite
			.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?")
			.get(started.flowRunId) as { status: string };
		expect(flowAfter.status).toBe("cancelled");
		const openRequestsAfter = h.db.sqlite
			.prepare("SELECT status FROM input_requests")
			.all() as Array<{ status: string }>;
		expect(openRequestsAfter.every((r) => r.status === "cancelled")).toBe(true);
		const innerNodeStatus = h.db.sqlite
			.prepare("SELECT status FROM node_runs WHERE flow_run_id=? AND graph_node_id='call_ask_1__ask_1'")
			.get(started.flowRunId) as { status: string };
		expect(innerNodeStatus.status).toBe("cancelled");
		assertAsyncStoreSound(h.db);
	});

	it("survives physical SQLite DB close/reopen with scoped variables, subgraph visits, and preserves visitOrdinal on continuation", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "nimblings-sg-reopen-"));
		onTestFinished(() => rmSync(tempRoot, { recursive: true, force: true }));
		const sessionId = "sg_physical_reopen_session";

		const alice = teammateDefinition("alice", "Alice");
		let visitOrdinalsSeen: number[] = [];
		let failSecondRound = true;
		const handler = (req: ModelRequest): ScriptReply => {
			const text = req.input.map((i) => i.text).join("\n");
			const matches = [...text.matchAll(/visit #(\d+)/g)];
			const latestVisit = matches.at(-1)?.[1];
			if (latestVisit) visitOrdinalsSeen.push(Number(latestVisit));
			if (visitOrdinalsSeen.length === 2 && failSecondRound) {
				failSecondRound = false;
				return { error: "fail round 2 before reopen" };
			}
			return `ok_visit_${latestVisit ?? "unknown"}`;
		};

		// Phase 1: open physical SQLite DB, run 2-round loop calling subgraph, fail on round 2 inner AINode, then CLOSE DB.
		const opened1 = await openSessionDb({ project_root: tempRoot, session_id: sessionId });
		const h1 = await createTodoHarness({ db: opened1.db, teammates: [alice], handler });
		const child = await h1.createGraph(`name: Reopenable Child
execution_profile: {rerun: safe, recovery: restart, reason: Reopen test child.}
variables:
  run_counter: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  ai_step_1:
    kind: AINode
    label: Reopenable AI
    teammate: alice
    context_mode: fresh
    initial_prompt: "Process subgraph round."
  bump_1:
    kind: TypeScriptNode
    label: Bump counter
    writes_variables: [run_counter]
    code: |
      const n = Number(ctx.variables.get("run_counter") ?? 0) + 1;
      ctx.variables.set("run_counter", n);
      return String(ctx.inputs.ai_step_1?.text ?? "") + "#" + String(n);
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ai_step_1:
  ai_step_1 > bump_1:
  bump_1 > end_1:
`);
		const parent = await h1.createGraph(`name: Reopenable Loop Parent
execution_profile: {rerun: safe, recovery: restart, reason: Loop parent across DB reopen.}
variables:
  round: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_loop_1:
    kind: GraphCall
    label: Call Child
    graph_preview_id: ${child.preview.graph_preview_id}
    variable_scope: run
    writes_variables: [round]
    receive: |
      const r = Number(ctx.variables.get("round") ?? 0) + 1;
      ctx.variables.set("round", r);
      return String(ctx.resultText ?? "");
  check_done_1:
    kind: DecisionNode
    label: Done after 2 rounds
    code: |
      return Number(ctx.variables.get("round") ?? 0) >= 2 ? "done" : "again";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_loop_1:
  call_loop_1 > check_done_1:
  check_done_1 > call_loop_1: {case: again}
  check_done_1 > end_1: {case: done}
`);
		const run1 = await h1.runGraph(parent.preview.graph_snapshot_id);
		expect(run1.drained.terminalStatus).toBe("failed");
		const failedRound2Ai = h1.db.sqlite
			.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='call_loop_1__ai_step_1' AND status='failed' ORDER BY attempt DESC LIMIT 1")
			.get(run1.flowRunId) as { node_run_id: string };
		const parentSnapshotId = parent.preview.graph_snapshot_id;

		// Physically close SQLite handle!
		opened1.db.close();

		// Phase 2: physically reopen SQLite file from disk and continue from round 2's failed inner AINode!
		const opened2 = await openSessionDb({ project_root: tempRoot, session_id: sessionId, create_if_missing: false });
		onTestFinished(() => opened2.db.close());
		const parentSnap2 = readGraphSnapshotSync(opened2.db, parentSnapshotId)!;
		const visitsAfterReopen = readFlowRunSubgraphVisits(opened2.db, run1.flowRunId, parentSnap2.document.graph);
		expect(visitsAfterReopen).toHaveLength(2);
		expect(visitsAfterReopen[0]?.status).toBe("succeeded");

		const h2 = await createTodoHarness({ db: opened2.db, teammates: [alice], handler, idSeed: "sg_todo_reopen" });
		visitOrdinalsSeen = [];
		const run2 = await h2.runGraph(parentSnapshotId, {
			continueFromNodeRunId: failedRound2Ai.node_run_id,
		});
		expect(run2.drained.terminalStatus).toBe("succeeded");
		// Inherited SubgraphEnter attempts from Run 1 (round 1 + round 2) MUST yield visit #2 (NOT reset to #1)!
		expect(visitOrdinalsSeen).toEqual([2]);
		const inheritedFacts = readInheritedNodeRunFactsSync(opened2.db, run2.flowRunId);
		expect(inheritedFacts.filter((f) => f.graph_node_id.startsWith("call_loop_1__enter")).length).toBe(2);
		const finalRound = opened2.db.sqlite
			.prepare("SELECT value_json FROM flow_variables WHERE flow_run_id=? AND variable_name='round'")
			.get(run2.flowRunId) as { value_json: string };
		expect(JSON.parse(finalRound.value_json)).toBe(2);
		const finalExit = lastResult(opened2.db, run2.flowRunId, "call_loop_1__exit");
		expect(finalExit?.text_body).toBe("ok_visit_2#2");
		assertAsyncStoreSound(opened2.db);
	});

	it("allocates unique task headings when a subgraph node precedes a colliding root node or spans two revisions", async () => {
		const alice = teammateDefinition("alice", "Alice");
		const h = await createTodoHarness({ teammates: [alice] });
		const childV1 = await h.createGraph(`name: Reviewer Subgraph
execution_profile: {rerun: safe, recovery: restart, reason: Reviewer v1.}
nodes:
  start_1: {kind: StartNode, label: Start}
  review_1:
    kind: AINode
    label: Inner Review V1
    teammate: alice
    context_mode: fresh
    initial_prompt: "INNER_REVIEW_V1"
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > review_1:
  review_1 > end_1:
`);
		const childV2 = await h.updateGraph(
			childV1.graph.graph_id,
			childV1.preview,
			`name: Reviewer Subgraph
execution_profile: {rerun: safe, recovery: restart, reason: Reviewer v2.}
nodes:
  start_1: {kind: StartNode, label: Start}
  review_1:
    kind: AINode
    label: Inner Review V2
    teammate: alice
    context_mode: fresh
    initial_prompt: "INNER_REVIEW_V2"
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > review_1:
  review_1 > end_1:
`,
		);
		// Subgraph calls appear BEFORE the root node `review_1` to exercise root heading pre-reservation!
		const parent = await h.createGraph(`name: Colliding Headings Parent
execution_profile: {rerun: safe, recovery: restart, reason: Heading collision regression.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_v1_1:
    kind: GraphCall
    label: Call V1
    graph_preview_id: ${childV1.preview.graph_preview_id}
  call_v2_1:
    kind: GraphCall
    label: Call V2
    graph_preview_id: ${childV2.preview.graph_preview_id}
  review_1:
    kind: AINode
    label: Root Review
    teammate: alice
    context_mode: fresh
    initial_prompt: "OUTER_ROOT_REVIEW"
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_v1_1:
  call_v1_1 > call_v2_1:
  call_v2_1 > review_1:
  review_1 > end_1:
`);
		const run = await h.runGraph(parent.preview.graph_snapshot_id);
		expect(run.drained.terminalStatus).toBe("succeeded");
		const firstReq = h.adapter.requests[0]!;
		const tasksBlock = firstReq.input.find((item) => item.text.includes("INNER_REVIEW_V1") && item.text.includes("OUTER_ROOT_REVIEW"));
		expect(tasksBlock).toBeDefined();
		const headings = [...(tasksBlock?.text.matchAll(/^##\s+(.+)$/gm) ?? [])].map((m) =>
			m[1]!.split(" — ")[0]!.trim(),
		);
		expect(headings.length).toBe(3);
		expect(new Set(headings).size).toBe(3);
		// Root node keeps its exact `review_1` heading, while both subgraph revisions get distinct disambiguated headings.
		expect(headings).toContain("review_1");
		expect(headings.filter((hName) => hName === "review_1")).toHaveLength(1);
	});
});
