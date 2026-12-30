import { describe, expect, it, onTestFinished } from "vitest";
import { createAINodeExecutionServices } from "../../../../../execution";
import { prepareFlowRunContinuationStart } from "../../../../../execution/flowRuns/flowContinuation";
import {
	parseGraphSource,
	type AuthoredGraphRevision,
	type GraphDefinition,
} from "../../../../../graph";
import { createGraphRevisionService } from "../../../../../server";
import {
	createScratchDirectoryManager,
	createForegroundRealShellToolHandlers,
} from "../../../../../tools";
import { readIntrospectionGraph } from "../../../../../server/graphs/introspectionGraphRead";
import {
	ensureCaptainActorConversation,
	readFlowRunSubgraphVisits,
	readGraphSnapshotSync,
} from "../../../../../storage";
import { createDeterministicIdSource } from "../../../../support";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import type { JsonObject, JsonValue } from "../../../../../core";
import type { AdapterStreamInput, ModelRequest, ModelStreamEvent } from "../../../../../model";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};
const requester = {
	kind: "captain_tool" as const,
	captain_conversation_id: "conv_captain",
	captain_turn_id: "turn_test_1",
	tool_invocation_id: "inv_test_1",
};

function parseYaml(yaml: string): AuthoredGraphRevision {
	const parsed = parseGraphSource(yaml);
	if (!parsed.ok) {
		throw new Error(`YAML parse failed: ${parsed.diagnostics.map((d) => d.message).join("; ")}`);
	}
	return parsed.revision;
}

class ScriptedModelAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(
		private readonly handler: (
			request: ModelRequest,
			ordinal: number,
		) => string | { tool_id: string; arguments_json: JsonObject },
	) {
		super({ id: "subgraph-test-adapter" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const reply = this.handler(input.request, this.requests.length);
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

async function createSubgraphTestHarness(options: {
	handler?: ConstructorParameters<typeof ScriptedModelAdapter>[0];
	teammates?: ReturnType<typeof teammateDefinition>[];
} = {}) {
	const db = await openTempSessionDb();
	ensureCaptainActorConversation(db);
	const adapter = new ScriptedModelAdapter(options.handler ?? (() => "ok"));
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
		ids: createDeterministicIdSource("sg_rt"),
		model: { provider_id: adapter.id, model_id: "test" },
		teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
		extraHandlers: createForegroundRealShellToolHandlers({ scratchManager }),
		...(registry ? { teammateRegistry: registry } : {}),
	});
	let coordCounter = 0;
	let runCounter = 0;
	const createGraph = async (yaml: string) => {
		coordCounter += 1;
		const revision = parseYaml(yaml);
		return revisionService.create({
			revision,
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
		const revision = parseYaml(yaml);
		return revisionService.update({
			graph_id: graphId,
			base_preview_id: base.graph_preview_id,
			base_preview_hash: base.preview_hash,
			revision,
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
		runCounter += 1;
		const started = await services.flowRunService.startGraphVersionRun({
			graphVersionId: snapshotId,
			clientCommandId: `cmd_run_${runCounter}`,
			requestedBy: { actorId: "actor_captain" },
			...(extra.initialVariables ? { initialVariables: extra.initialVariables } : {}),
			...(extra.continueFromNodeRunId ? { continueFromNodeRunId: extra.continueFromNodeRunId } : {}),
		});
		const drained = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
		await services.agentRuntime.waitForIdle();
		return { flowRunId: started.flowRunId, drained };
	};
	return {
		scratchManager,
		db,
		adapter,
		revisionService,
		services,
		createGraph,
		updateGraph,
		runGraph,
	};
}

function lastResultText(db: Awaited<ReturnType<typeof openTempSessionDb>>, flowRunId: string, graphNodeId: string) {
	const row = db.sqlite
		.prepare(
			`SELECT r.text_body, r.json_body FROM node_results r JOIN node_runs n ON n.node_run_id = r.node_run_id
			 WHERE n.flow_run_id = ? AND n.graph_node_id = ? ORDER BY n.attempt DESC LIMIT 1`,
		)
		.get(flowRunId, graphNodeId) as { text_body: string | null; json_body: string | null } | undefined;
	return row;
}

describe("Subgraph runtime isolation, looping, OutputNode isolation, Prompt dedup, continuation, and introspection", () => {
	it("isolates parent and child variables across TS + Shell + Decision + AINode, resets on visit scope, preserves on run scope, and isolates OutputNode", async () => {
		const reviewer = teammateDefinition("reviewer", "Reviewer");
		const h = await createSubgraphTestHarness({
			teammates: [reviewer],
			handler: (req) => {
				// First call reads subgraph variable via tool or completes directly with observed frame.
				const text = req.input.map((i) => i.text).join("\n");
				return `reviewer_seen:${text.includes("SUBGRAPH VISIT CONTEXT") ? "frame_ok" : "no_frame"}`;
			},
		});

		// Subgraph declares `count` (same name as parent!), `item`, and `accum` (no initial!), uses TS + Shell + OutputNode + AINode!
		const childYaml = `name: Worker Subgraph
execution_profile: {rerun: safe, recovery: restart, reason: Isolated worker.}
variables:
  count: {type: number, initial: 100}
  item: {type: string, initial: "none"}
  accum: {type: number}
nodes:
  start_1: {kind: StartNode, label: Start worker}
  bump_1:
    kind: TypeScriptNode
    label: Update local scoped vars
    reads_variables: [count, item, accum]
    writes_variables: [count, accum]
    code: |
      const c = (ctx.variables.get("count") ?? 0) + 1;
      const a = (ctx.variables.get("accum") ?? 0) + 10;
      ctx.variables.set("count", c);
      ctx.variables.set("accum", a);
      return JSON.stringify({ local_count: c, local_accum: a, item: ctx.variables.get("item") });
  shell_1:
    kind: ShellNode
    label: Echo scoped variable via template
    reads_variables: [item, count]
    command: |
      printf child > "$NIMBLINGS_RUN_DIR/out/child.txt"
      printf "shell:%s:%s" "{{var.item}}" "{{var.count}}"
  fmt_1:
    kind: TypeScriptNode
    label: Format shell output for reviewer
    code: |
      return String((ctx.handoff as any)?.text ?? "");
  ai_1:
    kind: AINode
    label: Review in subgraph
    teammate: reviewer
    context_mode: fresh
    initial_prompt: |
      Review the item cleanly.
  pub_1:
    kind: OutputNode
    label: Subgraph internal output
    title: Internal Subgraph Result
    format: json
  pack_1:
    kind: TypeScriptNode
    label: Pack lossless JSON verdict
    reads_variables: [count, item, accum]
    code: |
      return JSON.stringify({
        ok: true,
        local_count: ctx.variables.get("count"),
        local_accum: ctx.variables.get("accum"),
        item: ctx.variables.get("item"),
        ai_note: (ctx.handoff as any)?.text ?? "",
      });
  end_1: {kind: EndNode, label: End worker}
edges:
  start_1 > bump_1:
  bump_1 > shell_1:
  shell_1 > fmt_1:
  fmt_1 > ai_1:
  ai_1 > pub_1:
  pub_1 > pack_1:
  pack_1 > end_1:
`;
		const childCreated = await h.createGraph(childYaml);
		const childPreviewId = childCreated.preview.graph_preview_id;

		// Parent loops 2 rounds over two sibling call sites:
		// - visit_call_1 (variable_scope: visit) -> local `count` & `accum` MUST reset every round!
		// - run_call_1 (variable_scope: run) -> local `accum` MUST accumulate across rounds (10 -> 20)!
		// Parent also declares its OWN `count` variable which MUST NOT be clobbered by subgraph `count`!
		const parentYaml = `name: Parent Loop Orchestrator
execution_profile: {rerun: safe, recovery: restart, reason: Loops over subgraphs.}
variables:
  count: {type: number, initial: 0}
  visit_log: {type: json, initial: []}
  run_log: {type: json, initial: []}
nodes:
  start_1: {kind: StartNode, label: Start parent}
  step_1:
    kind: TypeScriptNode
    label: Advance parent round
    loop_label: Run two rounds
    reads_variables: [count]
    writes_variables: [count]
    code: |
      const next = (ctx.variables.get("count") ?? 0) + 1;
      ctx.variables.set("count", next);
      return "round_" + next;
  visit_call_1:
    kind: GraphCall
    label: Per-visit isolated call
    graph_preview_id: ${childPreviewId}
    variable_scope: visit
    reads_variables: [count, visit_log]
    writes_variables: [visit_log]
    prepare: |
      return { item: "visit_r" + String(ctx.variables.get("count")) };
    receive: |
      const parsed = JSON.parse(String(ctx.resultText ?? "{}"));
      const log = [...((ctx.variables.get("visit_log") ?? []) as unknown[]), parsed];
      ctx.variables.set("visit_log", log);
      return JSON.stringify(parsed);
  run_call_1:
    kind: GraphCall
    label: Run-scoped persistent call
    graph_preview_id: ${childPreviewId}
    variable_scope: run
    reads_variables: [count, run_log]
    writes_variables: [run_log]
    prepare: |
      return { item: "run_r" + String(ctx.variables.get("count")) };
    receive: |
      const parsed = JSON.parse(String(ctx.resultText ?? "{}"));
      const log = [...((ctx.variables.get("run_log") ?? []) as unknown[]), parsed];
      ctx.variables.set("run_log", log);
      return JSON.stringify(parsed);
  loop_1:
    kind: DecisionNode
    label: Repeat twice
    code: |
      return (ctx.variables.get("count") ?? 0) < 2 ? "again" : "done";
  final_1:
    kind: TypeScriptNode
    label: Report final parent state
    reads_variables: [count, visit_log, run_log]
    code: |
      return JSON.stringify({
        parent_count: ctx.variables.get("count"),
        visit_log: ctx.variables.get("visit_log"),
        run_log: ctx.variables.get("run_log"),
      });
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > step_1:
  step_1 > visit_call_1:
  visit_call_1 > run_call_1:
  run_call_1 > loop_1:
  loop_1 > step_1: {case: again, label: again}
  loop_1 > final_1: {case: done, label: done}
  final_1 > end_1:
`;
		const parentCreated = await h.createGraph(parentYaml);
		const { flowRunId, drained } = await h.runGraph(parentCreated.preview.graph_snapshot_id);
		const why = JSON.stringify(
			h.db.sqlite.prepare("SELECT graph_node_id, status, error_json FROM node_runs WHERE flow_run_id = ?").all(flowRunId),
		);
		expect(drained.terminalStatus, why).toBe("succeeded");

		const artifactNodes = h.db.sqlite
			.prepare(
				"SELECT DISTINCT n.graph_node_id FROM node_runs n JOIN node_results r USING(node_run_id) JOIN artifact_links l USING(node_result_id) JOIN artifacts a USING(artifact_id) WHERE n.flow_run_id=? AND a.artifact_kind='run.output/child.txt'",
			)
			.all(flowRunId);
		expect(artifactNodes).toEqual(
			expect.arrayContaining([
				{ graph_node_id: "visit_call_1__ai_1" },
				{ graph_node_id: "final_1" },
			]),
		);
		const finalRow = lastResultText(h.db, flowRunId, "final_1");
		const parsedFinal = JSON.parse(finalRow!.text_body!);

		// Parent `count` stayed untouched by subgraph's `count` (100 -> 101)!
		expect(parsedFinal.parent_count).toBe(2);

		// visit_call_1 reset BOTH `count` (back to 100 -> 101) AND uninitialized `accum` (back to undefined -> 10) on round 2!
		expect(parsedFinal.visit_log).toHaveLength(2);
		expect(parsedFinal.visit_log[0]).toMatchObject({ ok: true, local_count: 101, local_accum: 10, item: "visit_r1" });
		expect(parsedFinal.visit_log[1]).toMatchObject({ ok: true, local_count: 101, local_accum: 10, item: "visit_r2" });

		// run_call_1 preserved local state across round 1 -> round 2 AND did NOT collide with visit_call_1!
		expect(parsedFinal.run_log).toHaveLength(2);
		expect(parsedFinal.run_log[0]).toMatchObject({ ok: true, local_count: 101, local_accum: 10, item: "run_r1" });
		expect(parsedFinal.run_log[1]).toMatchObject({ ok: true, local_count: 102, local_accum: 20, item: "run_r2" });

		// ShellNode inside subgraph resolved {{var.item}} and {{var.count}} from its isolated scope!
		const shellRow = lastResultText(h.db, flowRunId, "visit_call_1__shell_1");
		expect(`${shellRow?.text_body ?? ""}${shellRow?.json_body ?? ""}`).toContain("shell:visit_r2:101");

		// OutputNode inside subgraph MUST NOT publish a top-level flow_output event/emission!
		const topOutputs = h.db.sqlite
			.prepare("SELECT COUNT(*) AS c FROM events WHERE subject_id = ? AND event_type = 'flow_run.output_published'")
			.get(flowRunId) as { c: number };
		expect(topOutputs.c).toBe(0);

		// Durable SubgraphVisit records exist for both call sites across both rounds (4 visits total)!
		const parentSnap = readGraphSnapshotSync(h.db, parentCreated.preview.graph_snapshot_id)!;
		const visits = readFlowRunSubgraphVisits(h.db, flowRunId, parentSnap.document.graph as GraphDefinition);
		expect(visits).toHaveLength(4);
		expect(visits.filter((v) => v.call_site_id === "visit_call_1").map((v) => v.visit_ordinal)).toEqual([1, 2]);
		expect(visits.filter((v) => v.call_site_id === "run_call_1").map((v) => v.visit_ordinal)).toEqual([1, 2]);
		expect(visits.every((v) => v.status === "succeeded" && v.exit_node_run_id)).toBe(true);

		// Prompt dedup & graph_run_frame check:
		// Reviewer ran 4 times across 2 sibling call sites of the SAME subgraph:
		// 1) System prompt tasks list deduplicated the identical subgraph task (appears ONCE, not twice)!
		// 2) User turn contained SUBGRAPH VISIT CONTEXT with call path + visit ordinal!
		expect(h.adapter.requests.length).toBe(4);
		const fullFirstRequest = h.adapter.requests[0]!.input.map((i) => i.text).join("\n");
		const taskMatches = fullFirstRequest.match(/Review the item cleanly\./g) ?? [];
		expect(taskMatches.length).toBe(1);
		const reqTexts = h.adapter.requests.map((r) => r.input.map((i) => i.text).join("\n"));
		expect(reqTexts.some((t) => t.includes("Subgraph call: visit_call_1") && t.includes("visit #2"))).toBe(true);
		expect(reqTexts.some((t) => t.includes("Subgraph call: run_call_1") && t.includes("visit #2"))).toBe(true);
	});

	it("supports in-place continuation after small subgraph edit AND downgrades to SubgraphEnter on structural subgraph edit", async () => {
		const h = await createSubgraphTestHarness();

		// Child v1: step_a_1 -> step_b_1 (fails when round === 2!)
		const childV1Yaml = `name: Check Subgraph
execution_profile: {rerun: safe, recovery: restart, reason: Checks round.}
variables:
  round: {type: number, initial: 1}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_a_1:
    kind: TypeScriptNode
    label: Step A
    reads_variables: [round]
    code: |
      return "A_" + String(ctx.variables.get("round"));
  step_b_1:
    kind: TypeScriptNode
    label: Step B
    reads_variables: [round]
    code: |
      if (ctx.variables.get("round") === 2) throw new Error("boom_in_round_2");
      return "B_" + String(ctx.variables.get("round"));
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_a_1:
  step_a_1 > step_b_1:
  step_b_1 > end_1:
`;
		const childV1 = await h.createGraph(childV1Yaml);

		const parentYamlFor = (previewId: string) => `name: Outer Loop
execution_profile: {rerun: safe, recovery: restart, reason: Runs check twice.}
variables:
  round: {type: number, initial: 0}
  results: {type: json, initial: []}
nodes:
  start_1: {kind: StartNode, label: Start}
  inc_1:
    kind: TypeScriptNode
    label: Increment round
    loop_label: Check rounds
    reads_variables: [round]
    writes_variables: [round]
    code: |
      const r = (ctx.variables.get("round") ?? 0) + 1;
      ctx.variables.set("round", r);
      return "r" + r;
  chk_1:
    kind: GraphCall
    label: Run Check
    graph_preview_id: ${previewId}
    reads_variables: [round, results]
    writes_variables: [results]
    prepare: |
      return { round: ctx.variables.get("round") };
    receive: |
      const next = [...((ctx.variables.get("results") ?? []) as string[]), String(ctx.resultText ?? "")];
      ctx.variables.set("results", next);
      return JSON.stringify(next);
  more_1:
    kind: DecisionNode
    label: Two rounds
    code: |
      return (ctx.variables.get("round") ?? 0) < 2 ? "more" : "done";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > inc_1:
  inc_1 > chk_1:
  chk_1 > more_1:
  more_1 > inc_1: {case: more, label: more}
  more_1 > end_1: {case: done, label: done}
`;
		const parentV1 = await h.createGraph(parentYamlFor(childV1.preview.graph_preview_id));
		const firstRun = await h.runGraph(parentV1.preview.graph_snapshot_id);
		expect(firstRun.drained.terminalStatus).toBe("failed");

		const failedNode = h.db.sqlite
			.prepare("SELECT node_run_id, graph_node_id FROM node_runs WHERE flow_run_id = ? AND status = 'failed' LIMIT 1")
			.get(firstRun.flowRunId) as { node_run_id: string; graph_node_id: string };
		expect(failedNode.graph_node_id).toBe("chk_1__step_b_1");

		// --- Scenario A: Small edit to child (fix step_b_1 code only), update parent via graph.update -> resume directly at step_b_1! ---
		const childV2 = await h.updateGraph(
			childV1.graph.graph_id,
			childV1.preview,
			childV1Yaml.replace(`if (ctx.variables.get("round") === 2) throw new Error("boom_in_round_2");`, `// fixed!`),
		);
		const parentV2 = await h.updateGraph(
			parentV1.graph.graph_id,
			parentV1.preview,
			parentYamlFor(childV2.preview.graph_preview_id),
		);
		const continuedSmall = await h.runGraph(parentV2.preview.graph_snapshot_id, {
			continueFromNodeRunId: failedNode.node_run_id,
		});
		expect(continuedSmall.drained.terminalStatus).toBe("succeeded");

		// Verify round 1 AND round 2's step_a_1 were NOT re-executed (only chk_1__step_b_1 onward ran)!
		const smallOwnNodes = (
			h.db.sqlite
				.prepare("SELECT graph_node_id FROM node_runs WHERE flow_run_id = ? ORDER BY ready_event_seq")
				.all(continuedSmall.flowRunId) as Array<{ graph_node_id: string }>
		).map((r) => r.graph_node_id);
		expect(smallOwnNodes[0]).toBe("chk_1__step_b_1");
		expect(smallOwnNodes).not.toContain("inc_1");
		expect(smallOwnNodes).not.toContain("chk_1__step_a_1");
		const finalSmall = lastResultText(h.db, continuedSmall.flowRunId, "chk_1__exit");
		expect(JSON.parse(finalSmall!.text_body!)).toEqual(["B_1", "B_2"]);

		// --- Scenario B: Structural edit to child (insert a NEW upstream node prep_x_1 before step_b_1!) ---
		// Mid-subgraph continuation at step_b_1 MUST be refused with recommended_continue_from_node_run_id = round 2's SubgraphEnter!
		const childV3Yaml = `name: Check Subgraph
execution_profile: {rerun: safe, recovery: restart, reason: Added new upstream check.}
variables:
  round: {type: number, initial: 1}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_a_1:
    kind: TypeScriptNode
    label: Step A
    reads_variables: [round]
    code: |
      return "A_" + String(ctx.variables.get("round"));
  prep_x_1:
    kind: TypeScriptNode
    label: New Required Upstream Step
    reads_variables: [round]
    code: |
      return "X_" + String(ctx.variables.get("round"));
  step_b_1:
    kind: TypeScriptNode
    label: Step B
    reads_variables: [round]
    code: |
      return "BX_" + String(ctx.variables.get("round"));
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_a_1:
  step_a_1 > prep_x_1:
  prep_x_1 > step_b_1:
  step_b_1 > end_1:
`;
		const childV3 = await h.updateGraph(childV1.graph.graph_id, childV2.preview, childV3Yaml);
		const parentV3 = await h.updateGraph(
			parentV1.graph.graph_id,
			parentV2.preview,
			parentYamlFor(childV3.preview.graph_preview_id),
		);
		const snapV3 = readGraphSnapshotSync(h.db, parentV3.preview.graph_snapshot_id);
		const planCheck = await prepareFlowRunContinuationStart({
			db: h.db,
			targetGraphId: parentV1.graph.graph_id,
			targetGraph: snapV3!.document.graph as GraphDefinition,
			continueFromNodeRunId: failedNode.node_run_id,
		});
		expect(planCheck.ok).toBe(false);
		if (!planCheck.ok) {
			expect(planCheck.recommended_continue_from_node_run_id).toBeDefined();
			// Continuing from the recommended SubgraphEnter preserves Round 1 ("B_1") and runs Round 2 with the new child v3 ("BX_2")!
			const continuedAtEnter = await h.runGraph(parentV3.preview.graph_snapshot_id, {
				continueFromNodeRunId: planCheck.recommended_continue_from_node_run_id,
			});
			expect(continuedAtEnter.drained.terminalStatus).toBe("succeeded");
			const enterOwnNodes = (
				h.db.sqlite
					.prepare("SELECT graph_node_id FROM node_runs WHERE flow_run_id = ? ORDER BY ready_event_seq")
					.all(continuedAtEnter.flowRunId) as Array<{ graph_node_id: string }>
			).map((r) => r.graph_node_id);
			expect(enterOwnNodes[0]).toBe("chk_1__enter");
			expect(enterOwnNodes).toContain("chk_1__prep_x_1");
			expect(enterOwnNodes).not.toContain("inc_1");
			const finalEnter = lastResultText(h.db, continuedAtEnter.flowRunId, "chk_1__exit");
			expect(JSON.parse(finalEnter!.text_body!)).toEqual(["B_1", "BX_2"]);
		}
	});

	it("rejects private sg__* variable injection in graph.run initial_variables", async () => {
		const h = await createSubgraphTestHarness();
		const child = await h.createGraph(`name: Tiny Child
execution_profile: {rerun: safe, recovery: restart, reason: Simple.}
variables:
  secret: {type: string, initial: "safe"}
nodes:
  start_1: {kind: StartNode, label: Start}
  echo_1:
    kind: TypeScriptNode
    label: Echo
    reads_variables: [secret]
    code: |
      return String(ctx.variables.get("secret"));
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > echo_1:
  echo_1 > end_1:
`);
		const parent = await h.createGraph(`name: Tiny Parent
execution_profile: {rerun: safe, recovery: restart, reason: Calls child.}
nodes:
  start_1: {kind: StartNode, label: Start}
  c_1:
    kind: GraphCall
    label: Call child
    graph_preview_id: ${child.preview.graph_preview_id}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > c_1:
  c_1 > end_1:
`);
		await expect(
			h.runGraph(parent.preview.graph_snapshot_id, {
				initialVariables: { sg__c_1__secret: "hacked" },
			}),
		).rejects.toThrow();
	});

	it("cancels a pending teammate question after reopening the parent run", async () => {
		const h = await createSubgraphTestHarness({
			teammates: [teammateDefinition("reviewer", "Reviewer")],
			handler: () => ({
				tool_id: "tool:user.input_request",
				arguments_json: questionnaireArgs("Approve this review?"),
			}),
		});
		const child = await h.createGraph(`name: Review
execution_profile: {rerun: safe, recovery: resume, reason: Wait for approval.}
nodes:
  start_1: {kind: StartNode, label: Start}
  ask_1:
    kind: AINode
    label: Ask for approval
    teammate: reviewer
    initial_prompt: "Ask the user for approval."
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > ask_1:
  ask_1 > end_1:
`);
		const parent = await h.createGraph(`name: Parent
execution_profile: {rerun: safe, recovery: resume, reason: Preserve the pending question.}
nodes:
  start_1: {kind: StartNode, label: Start}
  review_1: {kind: GraphCall, label: Review, graph_preview_id: ${child.preview.graph_preview_id}}
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > review_1:
  review_1 > end_1:
`);
		const { flowRunId } = await h.runGraph(parent.preview.graph_snapshot_id);
		expect(h.db.sqlite.prepare("SELECT status FROM input_requests").all()).toEqual([{ status: "pending" }]);
		await h.services.agentRuntime.stop();
		const db = await reopenTempSessionDb(h.db);
		const reopened = createCurrentTestFlowServices({ db });
		try {
			const snapshot = readGraphSnapshotSync(db, parent.preview.graph_snapshot_id)!;
			const visits = () => readFlowRunSubgraphVisits(db, flowRunId, snapshot.document.graph as GraphDefinition);
			expect(visits()).toMatchObject([{ call_site_id: "review_1", status: "running" }]);
			expect(await reopened.executionControlService.cancelFlowRun({
				flowRunId,
				clientCommandId: "cancel_review",
				requestedBy: { actorId: "actor_captain" },
			})).toMatchObject({ status: "completed" });
			expect((await reopened.flowRuntimeService.kick({ flowRunId })).result)
				.toMatchObject({ kind: "terminal", status: "cancelled" });
			expect(db.sqlite.prepare("SELECT status FROM input_requests").all()).toEqual([{ status: "cancelled" }]);
			expect(visits()).toMatchObject([{ call_site_id: "review_1", status: "interrupted" }]);
		} finally {
			await reopened.agentRuntime.stop();
		}
	});

	it("surfaces outdated child preview warnings and reverse referenced_by links in readIntrospectionGraph", async () => {
		const h = await createSubgraphTestHarness();
		const childV1 = await h.createGraph(`name: Shared Review
execution_profile: {rerun: safe, recovery: restart, reason: Reusable.}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_1:
    kind: TypeScriptNode
    label: V1
    code: |
      return "v1";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_1:
  step_1 > end_1:
`);
		const parentV1 = await h.createGraph(`name: Caller Graph
execution_profile: {rerun: safe, recovery: restart, reason: Calls Shared Review.}
nodes:
  start_1: {kind: StartNode, label: Start}
  rev_1:
    kind: GraphCall
    label: Review
    graph_preview_id: ${childV1.preview.graph_preview_id}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > rev_1:
  rev_1 > end_1:
`);
		// Now update child to v2 -> parent still references v1!
		const childV2 = await h.updateGraph(
			childV1.graph.graph_id,
			childV1.preview,
			`name: Shared Review
execution_profile: {rerun: safe, recovery: restart, reason: Reusable v2.}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_1:
    kind: TypeScriptNode
    label: V2
    code: |
      return "v2";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_1:
  step_1 > end_1:
`,
		);
		const mockContext = {
			db: h.db,
			graphRevisionService: h.revisionService,
		} as unknown as AppServerContext;

		const parentInspect = await readIntrospectionGraph(mockContext, {
			scope: "graph",
			view: "summary",
			graph_id: parentV1.graph.graph_id,
		} as never);
		const parentData = ((parentInspect.structured as Record<string, unknown>)?.data ?? parentInspect.structured) as Record<string, unknown>;
		const calls = parentData.subgraph_calls as Array<Record<string, unknown>>;
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			call_site_id: "rev_1",
			target_graph_id: childV1.graph.graph_id,
			target_preview_id: childV1.preview.graph_preview_id,
			latest_preview_id: childV2.preview.graph_preview_id,
			outdated: true,
		});

		const childInspect = await readIntrospectionGraph(mockContext, {
			scope: "graph",
			view: "summary",
			graph_id: childV1.graph.graph_id,
		} as never);
		const childData = ((childInspect.structured as Record<string, unknown>)?.data ?? childInspect.structured) as Record<string, unknown>;
		const refs = childData.referenced_by as Array<Record<string, unknown>>;
		expect(refs).toHaveLength(1);
		expect(refs[0]).toMatchObject({
			caller_graph_id: parentV1.graph.graph_id,
			call_site_id: "rev_1",
			outdated: true,
		});
	});
});

it("forwards files produced by an AINode shell call through its completed result", async () => {
	const h = await createSubgraphTestHarness({
		teammates: [teammateDefinition("reviewer", "Reviewer")],
		handler: (_, ordinal) =>
			ordinal === 1
				? {
						tool_id: "tool:shell.exec",
						arguments_json: {
							command: 'printf AI > "$NIMBLINGS_RUN_DIR/out/from-ai.txt"',
							mode: "foreground",
						},
					}
				: "done",
	});
	const graph = await h.createGraph(`name: Agent files
execution_profile: {rerun: safe, recovery: restart, reason: Test files.}
nodes:
  start_1: {kind: StartNode, label: Begin}
  ai_1:
    kind: AINode
    label: Generate a file
    teammate: reviewer
    context_mode: fresh
    initial_prompt: "Generate the file."
  shell_1:
    kind: ShellNode
    label: Check generated file
    command: |
      cat "$NIMBLINGS_RUN_DIR/in/from-ai.txt"
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > ai_1:
  ai_1 > shell_1:
  shell_1 > end_1:
`);
	const { flowRunId, drained } = await h.runGraph(
		graph.preview.graph_snapshot_id,
	);
	expect(
		drained.terminalStatus,
		JSON.stringify(
			h.db.sqlite
				.prepare("select tool_id,error_json from tool_invocations")
				.all(),
		),
	).toBe("succeeded");
	expect(lastResultText(h.db, flowRunId, "shell_1")?.json_body).toContain("AI");
});
