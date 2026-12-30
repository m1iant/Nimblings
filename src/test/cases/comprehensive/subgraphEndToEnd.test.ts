import { describe, expect, it } from "vitest";
import { createAINodeExecutionServices } from "../../../execution";
import { parseGraphSource, type AuthoredGraphRevision } from "../../../graph";
import { createGraphRevisionService } from "../../../server";
import {
	ensureCaptainActorConversation,
	readFlowRunSubgraphVisits,
} from "../../../storage";
import { createDeterministicIdSource } from "../../support";
import { FakeProviderAdapter } from "../../support/fakes/modelProviderFake";
import {
	teammateDefinition,
	teammateRegistryFor,
} from "../../support/fixtures/execution/flowRuntimeFixtures.support";
import { openTempSessionDb } from "../../support/storage/tempSessionDbHooks";
import type { AdapterStreamInput, ModelRequest, ModelStreamEvent } from "../../../model";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};
const requester = {
	kind: "captain_tool" as const,
	captain_conversation_id: "conv_captain",
	captain_turn_id: "turn_e2e_1",
	tool_invocation_id: "inv_e2e_1",
};

function parseYaml(yaml: string): AuthoredGraphRevision {
	const parsed = parseGraphSource(yaml);
	if (!parsed.ok) {
		throw new Error(`YAML parse failed: ${parsed.diagnostics.map((d) => d.message).join("; ")}`);
	}
	return parsed.revision;
}

class ComprehensiveAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	constructor(private readonly handler: (req: ModelRequest, ordinal: number) => string) {
		super({ id: "subgraph-e2e-adapter" });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		const text = this.handler(input.request, this.requests.length);
		const call = {
			tool_call_id: `e2e_complete_${this.requests.length}`,
			tool_id: "tool:ai_node.complete",
			arguments_json: { text },
		};
		yield { kind: "tool_call_completed", tool_call: call };
		yield {
			kind: "completed",
			response: { status: "completed", tool_calls: [call], stop_reason: "tool_calls" },
		};
	}
}

describe("Subgraph execution and recovery", () => {
	it("matches the final state and execution of an equivalent flattened graph", async () => {
		const runPair = async (mode: "subgraph" | "monolithic") => {
			const db = await openTempSessionDb();
			ensureCaptainActorConversation(db);
			const reviewer = teammateDefinition("reviewer", "Reviewer");
			const registry = teammateRegistryFor(reviewer);
			const adapter = new ComprehensiveAdapter((req) => {
				const body = req.input.map((i) => i.text).join("\n");
				const matches = [...body.matchAll(/target=([a-z0-9_]+)/gi)];
				const lastMatch = matches[matches.length - 1];
				return `reviewed:${lastMatch?.[1] ?? "unknown"}`;
			});
			const rev = createGraphRevisionService({
				db,
				projectRoot: process.cwd(),
				teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } },
			});
			const services = createAINodeExecutionServices({
				db,
				adapter,
				ids: createDeterministicIdSource(`oracle_${mode}`),
				model: { provider_id: adapter.id, model_id: "test" },
				teammateRegistry: registry,
				teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
			});

			let snapshotId: string;
			if (mode === "subgraph") {
				const child = await rev.create({
					revision: parseYaml(`name: Oracle Child
execution_profile: {rerun: safe, recovery: restart, reason: Child.}
variables:
  target: {type: string, initial: ""}
  local_step: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  prep_1:
    kind: TypeScriptNode
    label: Prep target
    reads_variables: [target, local_step]
    writes_variables: [local_step]
    code: |
      const s = (ctx.variables.get("local_step") ?? 0) + 1;
      ctx.variables.set("local_step", s);
      return "target=" + String(ctx.variables.get("target")) + ";step=" + s;
  ai_1:
    kind: AINode
    label: Review target
    teammate: reviewer
    context_mode: fresh
    initial_prompt: |
      Review target and summarize.
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > prep_1:
  prep_1 > ai_1:
  ai_1 > end_1:
`),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
					requester,
					actor,
				});
				const parent = await rev.create({
					revision: parseYaml(`name: Oracle Parent
execution_profile: {rerun: safe, recovery: restart, reason: Parent.}
variables:
  idx: {type: number, initial: 0}
  items: {type: json, initial: ["mod_a", "mod_b"]}
  out: {type: json, initial: []}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_1:
    kind: GraphCall
    label: Review item
    graph_preview_id: ${child.preview.graph_preview_id}
    reads_variables: [idx, items, out]
    writes_variables: [idx, out]
    prepare: |
      const items = ctx.variables.get("items") as string[];
      return { target: items[ctx.variables.get("idx") ?? 0] ?? "" };
    receive: |
      const next = [...((ctx.variables.get("out") ?? []) as string[]), String(ctx.resultText ?? "")];
      ctx.variables.set("out", next);
      ctx.variables.set("idx", (ctx.variables.get("idx") ?? 0) + 1);
      return JSON.stringify(next);
  loop_1:
    kind: DecisionNode
    label: More items
    code: |
      const items = ctx.variables.get("items") as string[];
      return (ctx.variables.get("idx") ?? 0) < items.length ? "more" : "done";
  done_1:
    kind: TypeScriptNode
    label: Final summary
    reads_variables: [idx, out]
    code: |
      return JSON.stringify({ idx: ctx.variables.get("idx"), out: ctx.variables.get("out") });
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_1:
  call_1 > loop_1:
  loop_1 > call_1: {case: more, label: more}
  loop_1 > done_1: {case: done, label: done}
  done_1 > end_1:
`),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 2 },
					requester,
					actor,
				});
				snapshotId = parent.preview.graph_snapshot_id;
			} else {
				const mono = await rev.create({
					revision: parseYaml(`name: Oracle Monolithic
execution_profile: {rerun: safe, recovery: restart, reason: Flat equivalent.}
variables:
  idx: {type: number, initial: 0}
  items: {type: json, initial: ["mod_a", "mod_b"]}
  out: {type: json, initial: []}
  child_target: {type: string, initial: ""}
  child_step: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  enter_1:
    kind: TypeScriptNode
    label: Enter
    reads_variables: [idx, items]
    writes_variables: [child_target, child_step]
    code: |
      const items = ctx.variables.get("items") as string[];
      ctx.variables.set("child_target", items[ctx.variables.get("idx") ?? 0] ?? "");
      ctx.variables.set("child_step", 0);
      return "ok";
  prep_1:
    kind: TypeScriptNode
    label: Prep target
    reads_variables: [child_target, child_step]
    writes_variables: [child_step]
    code: |
      const s = (ctx.variables.get("child_step") ?? 0) + 1;
      ctx.variables.set("child_step", s);
      return "target=" + String(ctx.variables.get("child_target")) + ";step=" + s;
  ai_1:
    kind: AINode
    label: Review target
    teammate: reviewer
    context_mode: fresh
    initial_prompt: |
      Review target and summarize.
  exit_1:
    kind: TypeScriptNode
    label: Exit
    reads_variables: [idx, out]
    writes_variables: [idx, out]
    code: |
      const next = [...((ctx.variables.get("out") ?? []) as string[]), String((ctx.handoff as any)?.text ?? "")];
      ctx.variables.set("out", next);
      ctx.variables.set("idx", (ctx.variables.get("idx") ?? 0) + 1);
      return JSON.stringify(next);
  loop_1:
    kind: DecisionNode
    label: More items
    code: |
      const items = ctx.variables.get("items") as string[];
      return (ctx.variables.get("idx") ?? 0) < items.length ? "more" : "done";
  done_1:
    kind: TypeScriptNode
    label: Final summary
    reads_variables: [idx, out]
    code: |
      return JSON.stringify({ idx: ctx.variables.get("idx"), out: ctx.variables.get("out") });
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > enter_1:
  enter_1 > prep_1:
  prep_1 > ai_1:
  ai_1 > exit_1:
  exit_1 > loop_1:
  loop_1 > enter_1: {case: more, label: more}
  loop_1 > done_1: {case: done, label: done}
  done_1 > end_1:
`),
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
					requester,
					actor,
				});
				snapshotId = mono.preview.graph_snapshot_id;
			}

			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId: snapshotId,
				clientCommandId: `oracle_run_${mode}`,
				requestedBy: { actorId: "actor_captain" },
			});
			const drained = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
			await services.agentRuntime.waitForIdle();
			const why = JSON.stringify(
				db.sqlite.prepare("SELECT graph_node_id, status, error_json FROM node_runs WHERE flow_run_id = ?").all(started.flowRunId),
			);
			expect(drained.terminalStatus, `${mode}: ${why}`).toBe("succeeded");
			const finalRow = db.sqlite
				.prepare(
					`SELECT r.text_body FROM node_results r JOIN node_runs n ON n.node_run_id = r.node_run_id
					 WHERE n.flow_run_id = ? AND n.graph_node_id = 'done_1' ORDER BY n.attempt DESC LIMIT 1`,
				)
				.get(started.flowRunId) as { text_body: string };
			return {
				finalState: JSON.parse(finalRow.text_body),
				modelCalls: adapter.requests.length,
			};
		};

		const [sub, mono] = await Promise.all([runPair("subgraph"), runPair("monolithic")]);
		expect(sub.finalState).toEqual(mono.finalState);
		expect(sub.finalState).toEqual({ idx: 2, out: ["reviewed:mod_a", "reviewed:mod_b"] });
		expect(sub.modelCalls).toBe(mono.modelCalls);
	});

	it("resumes parallel branches after a nested failure and updates to all three levels", async () => {
		const db = await openTempSessionDb();
		ensureCaptainActorConversation(db);
		const reviewer = teammateDefinition("reviewer", "Reviewer");
		const analyst = teammateDefinition("analyst", "Analyst");
		const registry = teammateRegistryFor(reviewer, analyst);
		const adapter = new ComprehensiveAdapter((req) => {
			const text = req.input.map((i) => i.text).join("\n");
			return `ok:${text.includes("backend") ? "be" : "fe"}`;
		});
		const rev = createGraphRevisionService({
			db,
			projectRoot: process.cwd(),
			teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } },
		});
		const services = createAINodeExecutionServices({
			db,
			adapter,
			ids: createDeterministicIdSource("hell"),
			model: { provider_id: adapter.id, model_id: "test" },
			teammateRegistry: registry,
			teammateIdleRuntime: () => ({ heldProcessRefs: new Set<string>() }),
		});

		// Level 3 leaf: SecurityCheck v1 (fails when target === "backend_r2"!)
		const secV1Yaml = `name: SecurityCheck
execution_profile: {rerun: safe, recovery: restart, reason: Scans target.}
variables:
  target: {type: string, initial: ""}
nodes:
  start_1: {kind: StartNode, label: Start sec}
  scan_1:
    kind: TypeScriptNode
    label: Security scan
    reads_variables: [target]
    code: |
      const t = String(ctx.variables.get("target") ?? "");
      if (t === "backend_r2") throw new Error("sec_fail_backend_r2");
      return JSON.stringify({ sec_ok: true, target: t });
  end_1: {kind: EndNode, label: End sec}
edges:
  start_1 > scan_1:
  scan_1 > end_1:
`;
		const secV1 = await rev.create({
			revision: parseYaml(secV1Yaml),
			coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			requester,
			actor,
		});

		// Level 2 middle: CodeReview calls SecurityCheck + Reviewer AINode!
		const reviewYamlFor = (secPreviewId: string, passStrict = false) => `name: CodeReview
execution_profile: {rerun: safe, recovery: restart, reason: Reviews and runs security.}
variables:
  target: {type: string, initial: ""}
  ${passStrict ? "strict_mode: {type: boolean, initial: true}" : ""}
nodes:
  start_1: {kind: StartNode, label: Start review}
  sec_1:
    kind: GraphCall
    label: Nested SecurityCheck
    graph_preview_id: ${secPreviewId}
    reads_variables: [target${passStrict ? ", strict_mode" : ""}]
    prepare: |
      return { target: String(ctx.variables.get("target") ?? "")${passStrict ? ', strict: Boolean(ctx.variables.get("strict_mode"))' : ""} };
  ai_1:
    kind: AINode
    label: Review summary
    context_mode: fresh
    initial_prompt: |
      Summarize review for this module.
  pack_1:
    kind: TypeScriptNode
    label: Pack review verdict
    reads_variables: [target]
    code: |
      return JSON.stringify({
        reviewed: ctx.variables.get("target"),
        verdict: (ctx.handoff as any)?.text ?? "",
      });
  end_1: {kind: EndNode, label: End review}
edges:
  start_1 > sec_1:
  sec_1 > ai_1:
  ai_1 > pack_1:
  pack_1 > end_1:
`;
		const reviewV1 = await rev.create({
			revision: parseYaml(reviewYamlFor(secV1.preview.graph_preview_id)),
			coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 2 },
			requester,
			actor,
		});

		// Level 1 root: Build loops 2 rounds with parallel FE + BE branches both calling CodeReview!
		const buildYamlFor = (revPreviewId: string, passStrict = false) => `name: Build Pipeline
execution_profile: {rerun: safe, recovery: restart, reason: Full build with nested review.}
variables:
  round: {type: number, initial: 0}
  fe_log: {type: json, initial: []}
  be_log: {type: json, initial: []}
nodes:
  start_1: {kind: StartNode, label: Start build}
  next_1:
    kind: TypeScriptNode
    label: Start round
    loop_label: Build rounds
    reads_variables: [round]
    writes_variables: [round]
    code: |
      const r = (ctx.variables.get("round") ?? 0) + 1;
      ctx.variables.set("round", r);
      return JSON.stringify({ fe_1: "round_" + r, be_1: "round_" + r });
  fe_1:
    kind: GraphCall
    label: Frontend Review
    graph_preview_id: ${revPreviewId}
    reads_variables: [round, fe_log]
    writes_variables: [fe_log]
    prepare: |
      return { target: "frontend_r" + String(ctx.variables.get("round"))${passStrict ? ", strict_mode: true" : ""} };
    receive: |
      const next = [...((ctx.variables.get("fe_log") ?? []) as unknown[]), JSON.parse(String(ctx.resultText ?? "{}"))];
      ctx.variables.set("fe_log", next);
      return JSON.stringify(next);
  be_1:
    kind: GraphCall
    label: Backend Review
    graph_preview_id: ${revPreviewId}
    reads_variables: [round, be_log]
    writes_variables: [be_log]
    prepare: |
      return { target: "backend_r" + String(ctx.variables.get("round"))${passStrict ? ", strict_mode: true" : ""} };
    receive: |
      const next = [...((ctx.variables.get("be_log") ?? []) as unknown[]), JSON.parse(String(ctx.resultText ?? "{}"))];
      ctx.variables.set("be_log", next);
      return JSON.stringify(next);
  join_1:
    kind: TypeScriptNode
    label: Join FE and BE
    reads_variables: [round, be_log]
    code: |
      const r = ctx.variables.get("round") ?? 0;
      const beLog = (ctx.variables.get("be_log") ?? []) as unknown[];
      if (beLog.length < r) throw new Error("parallel_branch_failed");
      return "joined_r" + String(r);
  loop_1:
    kind: DecisionNode
    label: Two rounds
    code: |
      return (ctx.variables.get("round") ?? 0) < 2 ? "more" : "done";
  report_1:
    kind: TypeScriptNode
    label: Final Report
    reads_variables: [round, fe_log, be_log]
    code: |
      return JSON.stringify({
        rounds: ctx.variables.get("round"),
        fe_log: ctx.variables.get("fe_log"),
        be_log: ctx.variables.get("be_log"),
      });
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > next_1:
  next_1 > fe_1:
  next_1 > be_1:
  fe_1 > join_1:
  be_1 > join_1:
  join_1 > loop_1:
  loop_1 > next_1: {case: more, label: more}
  loop_1 > report_1: {case: done, label: done}
  report_1 > end_1:
`;
		const buildV1 = await rev.create({
			revision: parseYaml(buildYamlFor(reviewV1.preview.graph_preview_id)),
			coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 3 },
			requester,
			actor,
		});

		// Run 1: Round 1 succeeds across BOTH nested branches; Round 2 fails inside deep leaf `be_1/sec_1/scan_1`!
		const run1Start = await services.flowRunService.startGraphVersionRun({
			graphVersionId: buildV1.preview.graph_snapshot_id,
			clientCommandId: "hell_run_1",
			requestedBy: { actorId: "actor_captain" },
		});
		const run1Drain = await services.drainSchedulerUntilIdle({ flowRunId: run1Start.flowRunId });
		await services.agentRuntime.waitForIdle();
		const run1Why = JSON.stringify(
			db.sqlite
				.prepare(
					`SELECT n.graph_node_id, n.attempt, n.status, r.text_body
					 FROM node_runs n LEFT JOIN node_results r ON r.node_run_id = n.node_run_id
					 WHERE n.flow_run_id = ? ORDER BY n.ready_event_seq`,
				)
				.all(run1Start.flowRunId),
		);
		expect(run1Drain.terminalStatus, run1Why).toBe("failed");

		const failedRow = db.sqlite
			.prepare("SELECT node_run_id, graph_node_id, error_json FROM node_runs WHERE flow_run_id = ? AND status = 'failed' LIMIT 1")
			.get(run1Start.flowRunId) as { node_run_id: string; graph_node_id: string; error_json: string | null };
		expect(failedRow.graph_node_id, failedRow.error_json ?? "").toContain("scan_1");

		// Verify durable SubgraphVisits recorded BOTH outer (fe_1, be_1) and nested (fe_1/sec_1, be_1/sec_1) visits!
		const run1Visits = readFlowRunSubgraphVisits(db, run1Start.flowRunId, buildV1.preview.graph_payload);
		expect(run1Visits.some((v) => v.call_site_id === "be_1/sec_1" && v.status === "failed")).toBe(true);
		expect(run1Visits.some((v) => v.call_site_id === "fe_1/sec_1" && v.status === "succeeded")).toBe(true);

		// Multi-level graph.update:
		// 1) Update leaf SecurityCheck v2 (fix bug + add new optional `strict` variable!)
		const secV2 = await rev.update({
			graph_id: secV1.graph.graph_id,
			base_preview_id: secV1.preview.graph_preview_id,
			base_preview_hash: secV1.preview.preview_hash,
			revision: parseYaml(`name: SecurityCheck
execution_profile: {rerun: safe, recovery: restart, reason: Fixed scan + strict option.}
variables:
  target: {type: string, initial: ""}
  strict: {type: boolean, initial: false}
nodes:
  start_1: {kind: StartNode, label: Start sec}
  scan_1:
    kind: TypeScriptNode
    label: Security scan
    reads_variables: [target, strict]
    code: |
      return JSON.stringify({ sec_ok: true, target: ctx.variables.get("target"), strict: ctx.variables.get("strict") });
  end_1: {kind: EndNode, label: End sec}
edges:
  start_1 > scan_1:
  scan_1 > end_1:
`),
			requester,
			actor,
		});
		// 2) Update middle CodeReview v2 (point to secV2 + update prepare to pass strict!)
		const reviewV2 = await rev.update({
			graph_id: reviewV1.graph.graph_id,
			base_preview_id: reviewV1.preview.graph_preview_id,
			base_preview_hash: reviewV1.preview.preview_hash,
			revision: parseYaml(reviewYamlFor(secV2.preview.graph_preview_id, true)),
			requester,
			actor,
		});
		// 3) Update root Build v2 (point to reviewV2 + update prepare to pass strict_mode!)
		const buildV2 = await rev.update({
			graph_id: buildV1.graph.graph_id,
			base_preview_id: buildV1.preview.graph_preview_id,
			base_preview_hash: buildV1.preview.preview_hash,
			revision: parseYaml(buildYamlFor(reviewV2.preview.graph_preview_id, true)),
			requester,
			actor,
		});

		// Continue in place from the Round 2 `next_1` (cleanest parallel recovery boundary) OR from Round 2 `be_1`!
		const round2Next = db.sqlite
			.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id = ? AND graph_node_id = 'next_1' ORDER BY attempt DESC LIMIT 1")
			.get(run1Start.flowRunId) as { node_run_id: string };
		const run2Start = await services.flowRunService.startGraphVersionRun({
			graphVersionId: buildV2.preview.graph_snapshot_id,
			clientCommandId: "hell_run_2",
			requestedBy: { actorId: "actor_captain" },
			continueFromNodeRunId: round2Next.node_run_id,
		});
		const run2Drain = await services.drainSchedulerUntilIdle({ flowRunId: run2Start.flowRunId });
		await services.agentRuntime.waitForIdle();
		expect(run2Drain.terminalStatus).toBe("succeeded");

		const reportRow = db.sqlite
			.prepare(
				`SELECT r.text_body FROM node_results r JOIN node_runs n ON n.node_run_id = r.node_run_id
				 WHERE n.flow_run_id = ? AND n.graph_node_id = 'report_1' ORDER BY n.attempt DESC LIMIT 1`,
			)
			.get(run2Start.flowRunId) as { text_body: string };
		const report = JSON.parse(reportRow.text_body);
		// Round 1 results preserved + Round 2 completed cleanly!
		expect(report.rounds).toBe(2);
		expect(report.fe_log).toHaveLength(2);
		expect(report.be_log).toHaveLength(2);
		expect(report.fe_log.map((x: { reviewed: string }) => x.reviewed)).toEqual(["frontend_r1", "frontend_r2"]);
		expect(report.be_log.map((x: { reviewed: string }) => x.reviewed)).toEqual(["backend_r1", "backend_r2"]);
	});
});
