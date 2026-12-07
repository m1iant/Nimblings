import { postGraphVersionRunRoute, postInputRequestAnswerRoute } from "../../../../server/flowRuns/flowCommandHandlers";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import { waitUntil } from "../../common/wait";
import { questionnaireArgs } from "../questionnaire.support";
import { boundedGate, pidFileCommand, waitForPidFile, type RestartScenario } from "./restartHostScenarios.support";

export const SPIN_GATE = "spin-command-gate";
export const SPIN_ANSWER_ID = "spin-captain-answer";

/** Real product paths only. The parent (not a timer in this potentially stuck host) owns the liveness deadline and SIGKILL. */
export function waitingToolSpinScenario(kind: "ShellNode" | "AINode"): RestartScenario {
	let shellCommand = "";
	let shellCwd = "";
	return {
		script: (call) => {
			if (call.actorId === "actor_captain") return call.index === 0
				? { tools: [{ tool_call_id: "ask_captain", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Wake the waiting Flow?") }] }
				: { text: "Captain received the answer." };
			if (call.turnRequest === 1) return { tools: [{ tool_call_id: "node_shell", tool_id: "tool:shell.exec", arguments_json: {
				command: shellCommand, cwd: shellCwd, mode: "foreground", timeout_ms: 60_000,
			} }] };
			return { tools: [{ tool_call_id: "node_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "SPIN-COMMAND-FINISHED" } }] };
		},
		async run(host) {
			shellCwd = host.workspaceRoot;
			// All command pids/groups are recorded in the existing fixture's cleanup directory. The shell also expires on its own.
			shellCommand = pidFileCommand("spin-fg", `${boundedGate(SPIN_GATE, 50)}; echo SPIN-COMMAND-FINISHED`);
			const builder = createGraphFixtureBuilder().start("start");
			if (kind === "ShellNode") builder.shellNode("work", { command: shellCommand, cwd: host.workspaceRoot, timeout_ms: 60_000 });
			else builder.aiNode("work", { initial_prompt: "Run the foreground command, then complete the node.", context_mode: "fresh" });
			const draft = builder.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
			if (kind === "AINode") draft.nodes.find((node) => node.graph_node_id === "work")!.ability_request = {
				id: "spin-foreground-shell", profile: "custom", tools: { toolIds: { allow: ["tool:shell.exec", "tool:ai_node.complete"] } },
			};
			const created = await host.server.context.graphRevisionService!.create({
				revision: { name: `${kind} waiting tool liveness`, draft_graph: draft,
					execution_profile: { rerun: "safe", recovery: "resume", reason: "Isolated foreground command" } },
				actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
				requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "spin_fixture", tool_invocation_id: "spin_fixture" },
				coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			});
			const db = host.server.db;
			const captainWork = host.sendCaptain("Ask me the questionnaire first.", "spin-captain-question");
			void captainWork.catch((error: unknown) => host.emit("scenario_failed", { message: String(error) }));
			const question = () => db.sqlite.prepare(`SELECT request.input_request_id, request.status, turn_row.actor_id, turn_row.node_run_id
				FROM input_requests request JOIN tool_invocations tool ON tool.tool_invocation_id=request.input_request_id
				JOIN model_calls call ON call.model_call_id=tool.source_model_call_id JOIN turns turn_row ON turn_row.turn_id=call.turn_id
				WHERE request.status='pending' AND turn_row.actor_id='actor_captain'`).get() as
				{ input_request_id: string; status: string; actor_id: string; node_run_id: string | null } | undefined;
			await waitUntil(() => Boolean(question()), "Captain's real pending questionnaire", { timeoutMs: 15_000 });
			const captainQuestion = question()!;
			if (captainQuestion.node_run_id !== null) throw new Error("Expected a graph-independent Captain questionnaire");
			const started = await postGraphVersionRunRoute(host.server.context, {
				sessionId: host.server.sessionId, graphVersionId: created.preview.graph_snapshot_id,
			}, { client_command_id: "spin-start-flow", payload: { graph_id: created.graph.graph_id, requested_by: { actor_id: "actor_captain" } } });
			if (started.body.status !== "accepted" || started.body.target_ref?.kind !== "flow_run") {
				throw new Error(`Run refused: ${JSON.stringify(started)}`);
			}
			const flowRunId = started.body.target_ref.flow_run_id;
			const commandPid = await waitForPidFile(host.workspaceRoot, "spin-fg");
			const readFlowRun = () => db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRunId) as { status: string };
			const readNode = () => db.sqlite.prepare("SELECT node_run_id, status FROM node_runs WHERE flow_run_id=? AND graph_node_id='work'").get(flowRunId) as { node_run_id: string; status: string };
			await waitUntil(() => readFlowRun().status === "waiting_tool" && readNode().status === "waiting_tool", "the real foreground tool wait", { timeoutMs: 15_000 });
			// Positive control: the host's timer works with this exact long command, before the unrelated answer wakes the scheduler.
			await new Promise((resolve) => setTimeout(resolve, 100));
			if (readFlowRun().status !== "waiting_tool") throw new Error("The foreground command did not remain blocked");
			host.emit("wake_requested", { node_kind: kind, db_path: db.session.db_path, flow_run_id: flowRunId, node_run_id: readNode().node_run_id,
				question: captainQuestion, command_pid: commandPid, before_wake_timer_alive: true, flow_status: readFlowRun().status, node_status: readNode().status });
			setTimeout(() => host.emit("timer_alive_after_wake", { flow_status: readFlowRun().status, node_status: readNode().status }), 100);
			// No direct kick/notifyControl, no database writes: the same answering route used by the product page wakes the Flow loop.
			const answered = await postInputRequestAnswerRoute(host.server.context, {
				sessionId: host.server.sessionId, inputRequestId: captainQuestion.input_request_id,
			}, { client_command_id: SPIN_ANSWER_ID, payload: { answer: { answers: { choice: { answers: ["Yes (Recommended)"] } } }, requested_by: { actor_id: "actor_captain" } } });
			if (answered.http_status !== 200 || answered.body.status !== "completed") throw new Error(`Answer refused: ${JSON.stringify(answered)}`);
			host.emit("answer_receipt", { response: answered });
			await captainWork;
			await waitUntil(() => readFlowRun().status === "succeeded", "the original Flow to finish after its foreground command", { timeoutMs: 20_000 });
			const shell = db.sqlite.prepare(`SELECT tool.result_item_id, tool.result_json, operation.operation_status, operation.outcome, item.json_body
				FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				LEFT JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_id='tool:shell.exec'`).all();
			host.emit("flow_finished", { flow_run_id: flowRunId, flow_status: readFlowRun().status, node_status: readNode().status, shell,
				end: db.sqlite.prepare("SELECT status FROM node_runs WHERE flow_run_id=? AND graph_node_id='end'").get(flowRunId),
				flow_count: db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get() });
			await host.waitForParent();
		},
	};
}
