import { parseGraphSource } from "../../../../graph";
import type { StartedNimblingsServer } from "../../../../server";
import { cancelledReply } from "./reopenBoundaries.support";
import {
	dieAtFirstTransactionWhen,
	type ChildHost,
	type RestartScenario,
} from "./restartHostScenarios.support";

const ACTOR = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};

async function createYamlGraph(
	server: StartedNimblingsServer,
	yaml: string,
	ordinal: number,
) {
	const parsed = parseGraphSource(yaml);
	if (!parsed.ok) {
		throw new Error(`YAML parse failed: ${parsed.diagnostics.map((d) => d.message).join("; ")}`);
	}
	const created = await server.context!.graphRevisionService!.create({
		revision: parsed.revision,
		actor: ACTOR,
		requester: {
			kind: "captain_tool",
			captain_conversation_id: "conversation_captain",
			captain_turn_id: `subgraph_restart_create_${ordinal}`,
			tool_invocation_id: `subgraph_restart_create_${ordinal}`,
		},
		coordinate: {
			captain_turn_ordinal: 1,
			captain_model_call_ordinal: 1,
			model_tool_call_ordinal: ordinal,
		},
	});
	return {
		graph_id: created.graph.graph_id,
		graph_preview_id: created.preview.graph_preview_id,
		preview_hash: created.preview.preview_hash,
		graph_snapshot_id: created.preview.graph_snapshot_id,
	};
}

let midStepsParent:
	| { graph_id: string; graph_preview_id: string; preview_hash: string }
	| undefined;
let midAiParent:
	| { graph_id: string; graph_preview_id: string; preview_hash: string }
	| undefined;

export function subgraphRestartScenario(name: string): RestartScenario | undefined {
	if (name === "subgraph_kill_mid_steps") {
		return {
			script: (call) =>
				call.turnRequest === 1 && midStepsParent
					? {
							tools: [
								{
									tool_call_id: "run_subgraph_mid_steps",
									tool_id: "tool:graph.run",
									arguments_json: { ...midStepsParent, mode: "background" },
								},
							],
						}
					: { text: "unused before kill" },
			async run(host: ChildHost) {
				const child = await createYamlGraph(
					host.server,
					`name: Restartable Child Pipeline
execution_profile: {rerun: safe, recovery: resume, reason: Child pipeline for SIGKILL recovery.}
variables:
  local_count: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  step_1:
    kind: TypeScriptNode
    label: Increment scoped count
    writes_variables: [local_count]
    code: |
      const next = Number(ctx.variables.get("local_count") ?? 0) + 10;
      ctx.variables.set("local_count", next);
      return JSON.stringify({ step1: next });
  step_2:
    kind: ShellNode
    label: Emit final child marker
    command: "printf CHILD-STEP2-DONE"
  pack_1:
    kind: TypeScriptNode
    label: Return child score and output
    code: |
      return JSON.stringify({ localCount: Number(ctx.variables.get("local_count") ?? 0), out: String(ctx.inputs.step_2 ?? "") });
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > step_1:
  step_1 > step_2:
  step_2 > pack_1:
  pack_1 > end_1:
`,
					1,
				);
				const parent = await createYamlGraph(
					host.server,
					`name: Restartable Parent Pipeline
execution_profile: {rerun: safe, recovery: resume, reason: Parent calling child pipeline.}
variables:
  final_score: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_child_1:
    kind: GraphCall
    label: Run child pipeline
    graph_preview_id: ${child.graph_preview_id}
    prepare: |
      return { local_count: 5 };
    writes_variables: [final_score]
    receive: |
      const parsed = JSON.parse(String(ctx.resultText ?? "{}"));
      const score = Number(parsed.localCount ?? 0) * 2;
      ctx.variables.set("final_score", score);
      return JSON.stringify({ score, output: String(parsed.out ?? "") });
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_child_1:
  call_child_1 > end_1:
`,
					2,
				);
				midStepsParent = {
					graph_id: parent.graph_id,
					graph_preview_id: parent.graph_preview_id,
					preview_hash: parent.preview_hash,
				};
				// Hard-kill right after SubgraphEnter + inner step_1 succeeded and before step_2 starts.
				dieAtFirstTransactionWhen(host, "dying_mid_subgraph_steps", (sqlite) => {
					const row = sqlite
						.prepare(`
							SELECT flow.flow_run_id, flow.status AS flow_status,
							       s1.graph_node_id AS step1_node_id
							FROM flow_runs flow
							JOIN node_runs s1 ON s1.flow_run_id = flow.flow_run_id
							WHERE s1.graph_node_id LIKE '%__step_1' AND s1.status = 'succeeded'
							  AND NOT EXISTS (
							    SELECT 1 FROM node_runs s2
							    WHERE s2.flow_run_id = flow.flow_run_id
							      AND s2.graph_node_id LIKE '%__step_2'
							      AND s2.status <> 'ready'
							  )
							  AND flow.status NOT IN ('succeeded','failed','cancelled','interrupted')
						`)
						.get() as Record<string, unknown> | null;
					if (!row) return undefined;
					const nodes = sqlite
						.prepare("SELECT graph_node_id, status FROM node_runs WHERE flow_run_id=? ORDER BY rowid")
						.all(String(row.flow_run_id));
					return { ...row, nodes: JSON.stringify(nodes) };
				});
				void host.sendCaptain("run parent subgraph pipeline", "subgraph_kill_mid_steps_msg");
				await host.waitForParent();
			},
		};
	}

	if (name === "subgraph_kill_mid_ai_turn") {
		return {
			teammates: [
				{
					id: "sg_worker",
					name: "Subgraph Worker",
					prompt: "Complete the subgraph AI task cleanly.",
				},
			],
			script: (call) => {
				if (!call.request.provenance?.node_run_id) {
					return call.turnRequest === 1 && midAiParent
						? {
								tools: [
									{
										tool_call_id: "run_subgraph_mid_ai",
										tool_id: "tool:graph.run",
										arguments_json: { ...midAiParent, mode: "background" },
									},
								],
							}
						: { text: "unused before kill" };
				}
				return cancelledReply(call);
			},
			onRequest(call, host) {
				if (!call.request.provenance?.node_run_id) return;
				const sqlite = host.server.db!.sqlite;
				const nodeRow = sqlite
					.prepare("SELECT flow_run_id, graph_node_id FROM node_runs WHERE node_run_id=?")
					.get(call.request.provenance.node_run_id) as
					| { flow_run_id: string; graph_node_id: string }
					| undefined;
				if (!nodeRow) return;
				host.emit("dying_mid_subgraph_ai", {
					flow_run_id: nodeRow.flow_run_id,
					graph_node_id: nodeRow.graph_node_id,
					node_run_id: call.request.provenance.node_run_id,
					turn_id: call.turnId,
				});
				host.die();
			},
			async run(host: ChildHost) {
				const child = await createYamlGraph(
					host.server,
					`name: Restartable AI Child
execution_profile: {rerun: safe, recovery: resume, reason: Child AI node for SIGKILL recovery.}
variables:
  topic: {type: string, initial: default}
nodes:
  start_1: {kind: StartNode, label: Start}
  ai_inner_1:
    kind: AINode
    label: Inner Subgraph AI
    teammate: sg_worker
    context_mode: fresh
    initial_prompt: "Inspect the topic and return a concise summary."
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ai_inner_1:
  ai_inner_1 > end_1:
`,
					1,
				);
				const parent = await createYamlGraph(
					host.server,
					`name: Restartable AI Parent
execution_profile: {rerun: safe, recovery: resume, reason: Parent calling AI child.}
variables:
  verdict: {type: string, initial: pending}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_ai_1:
    kind: GraphCall
    label: Call AI Child
    graph_preview_id: ${child.graph_preview_id}
    prepare: |
      return { topic: "crash-recovery" };
    writes_variables: [verdict]
    receive: |
      ctx.variables.set("verdict", "received:" + String(ctx.resultText ?? ""));
      return String(ctx.resultText ?? "");
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_ai_1:
  call_ai_1 > end_1:
`,
					2,
				);
				midAiParent = {
					graph_id: parent.graph_id,
					graph_preview_id: parent.graph_preview_id,
					preview_hash: parent.preview_hash,
				};
				void host.sendCaptain("run AI subgraph pipeline", "subgraph_kill_mid_ai_msg");
				await host.waitForParent();
			},
		};
	}

	return undefined;
}
