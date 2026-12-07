import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureTeammateConversation } from "../../../../storage";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import { waitUntil } from "../../common/wait";
import { boundedGate, pidFileCommand, waitForPidFile, type RestartScenario } from "./restartHostScenarios.support";
/** Separate squad ownership; the common restart fixture selects these by name. */
export function codexRestartScenario(name: string): RestartScenario | undefined {
	const heldRun = /^queued-graph-run-held-(close|kill)(-active)?$/.exec(name);
	if (name === "queued-graph-run" || name === "queued-graph-run-restarted" || heldRun) return {
		script: () => ({ text: "The Run state was received." }),
		async run(host) {
			const db = host.server.db!;
			if (name === "queued-graph-run-restarted") {
				await waitForPidFile(host.workspaceRoot, "queue-b");
				await waitUntil(() => existsSync(join(host.workspaceRoot, "queue-b-starts")), "B's actual command before the second hard kill");
				const command = db.sqlite.prepare("SELECT command_id,status,applied_flow_run_id FROM commands WHERE client_command_id='queued_run_b'").get() as Record<string, string>;
				host.emit("queued_b_started_before_second_kill", command);
				host.die();
			}
			const makeGraph = async (label: string, command: string) => {
				const created = await host.server.context!.graphRevisionService!.create({
					revision: { name: `Queued restart ${label}`, execution_profile: { rerun: "safe", recovery: "resume", reason: "K45 task-owned bounded command" },
						draft_graph: label === "a" && heldRun?.[2] ? createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Keep the existing admitted Flow paused across reopen" }).end("end")
							.edge("s", "start", "ask").edge("e", "ask", "end").build()
							: createGraphFixtureBuilder().start("start").shellNode("work", { command, timeout_ms: 65_000 }).end("end")
								.edge("s", "start", "work").edge("e", "work", "end").build() },
					actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
					requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: `create_queue_${label}`, tool_invocation_id: `create_queue_${label}` },
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: label === "a" ? 1 : 2 },
				});
				const snapshot = db.sqlite.prepare("SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=?").get(created.graph.graph_id) as { graph_snapshot_id: string };
				return { graphId: created.graph.graph_id, graphVersionId: snapshot.graph_snapshot_id, requestedBy: { actorId: "actor_captain" } };
			};
			const a = await makeGraph("a", pidFileCommand("queue-a", boundedGate("queue-a-gate")));
			const b = await makeGraph("b", pidFileCommand("queue-b", `echo START >> queue-b-starts; ${boundedGate("queue-b-gate")}`));
			const active = await host.server.context!.flowRunService.startGraphVersionRun({ ...a, clientCommandId: "active_run_a" });
			if (active.status !== "accepted") throw new Error(JSON.stringify(active));
			host.server.context!.wakeFlowRuntime!(active.flowRunId);
			if (heldRun?.[2]) await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id=? AND status='waiting_input'").get(active.flowRunId!)), "the actual waiting admitted A");
			else await waitForPidFile(host.workspaceRoot, "queue-a");
			const queued = await host.server.context!.flowRunService.startGraphVersionRun({ ...b, clientCommandId: "queued_run_b" });
			if (queued.status !== "retry_same" || queued.flowRunId) throw new Error(`B must only queue: ${JSON.stringify(queued)}`);
			const row = db.sqlite.prepare("SELECT command_id,status,applied_flow_run_id FROM commands WHERE client_command_id='queued_run_b'").get() as Record<string, unknown>;
			host.emit("a_running_b_queued", { a_flow_run_id: active.flowRunId, b_graph_id: b.graphId, ...row, pid_directory: join(host.workspaceRoot, ".restart-pids") });
			if (heldRun) await host.waitForParent(); else host.die();
		},
	};
	if (["captain-close-foreground-spawn", "captain-close-nested-foreground-spawn", "node-close-foreground-spawn", "teammate-close-foreground-spawn"].includes(name)) {
		let teammateActorId: string | undefined;
		return {
			teammates: [{ id: "close_worker", name: "Close Worker", prompt: "Perform the exact foreground task." }],
			async script(call) {
				if (call.actorId === "actor_captain") return { tools: [{ tool_call_id: "foreground_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "CHILD-CLOSE-INPUT", mode: "foreground", target: { kind: "teammate", teammate_id: "close_worker" } } }] };
				if (name !== "captain-close-foreground-spawn" && call.actorId === teammateActorId) return { tools: [{ tool_call_id: "foreground_grandchild", tool_id: "tool:agent.spawn", arguments_json: { prompt: "GRANDCHILD-CLOSE-INPUT", mode: "foreground", target: { kind: "new" } } }] };
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 90_000);
					const finish = () => { clearTimeout(timer); resolve(); };
					if (call.cancellation?.aborted) finish(); else call.cancellation?.onAbort(finish);
				});
				return { events: [{ kind: "completed", response: { status: "interrupted", stop_reason: "cancelled", error: { code: "cancelled", message: "Child observed its cancellation.", retryable: false } } }] };
			},
			onRequest(call, host) {
				if (call.actorId === "actor_captain") return;
				const db = host.server.db!;
				if (db.sqlite.prepare("SELECT 1 FROM actors WHERE actor_id=? AND teammate_id='close_worker'").get(call.actorId!)) teammateActorId = call.actorId;
				if (name !== "captain-close-foreground-spawn" && call.actorId === teammateActorId) return;
				const spawns = db.sqlite.prepare("SELECT child.parent_turn_id, spawn.child_turn_id, spawn.agent_spawn_id AS tool_invocation_id, parent.conversation_id AS parent_conversation_id, parent.node_run_id FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id JOIN turns parent ON parent.turn_id=child.parent_turn_id ORDER BY child.created_at, child.turn_ordinal").all() as Array<Record<string, string>>;
				if (!spawns.some((spawn) => spawn.child_turn_id === call.turnId)) throw new Error("The held leaf must have an admitted foreground spawn.");
				host.emit("foreground_child_waiting", { ...spawns[0], spawns });
			},
			async run(host) {
				if (name === "node-close-foreground-spawn") {
					const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "close_worker" }] } }).start("start").aiNode("work", { initial_prompt: "Delegate this task to a foreground Nimbling.", context_mode: "fresh", teammate_ref: { teammateId: "close_worker" } }).end("end").edge("s", "start", "work").edge("e", "work", "end").build();
					graph.nodes.find((node) => node.graph_node_id === "work")!.ability_request = { id: "close_spawn_policy", profile: "custom", tools: { toolIds: { allow: ["tool:agent.spawn", "tool:ai_node.complete"] } } };
					const created = await host.server.context!.graphRevisionService!.create({
						revision: { name: "Teammate foreground spawn on close", execution_profile: { rerun: "safe", recovery: "resume", reason: "R03 real foreground child boundary" },
							draft_graph: graph },
						actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
						requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "create_close_node", tool_invocation_id: "create_close_node" },
						coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
					});
					const snapshot = host.server.db!.sqlite.prepare("SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=?").get(created.graph.graph_id) as { graph_snapshot_id: string };
					const started = await host.server.context!.flowRunService.startGraphVersionRun({ graphId: created.graph.graph_id, graphVersionId: snapshot.graph_snapshot_id, requestedBy: { actorId: "actor_captain" }, clientCommandId: "start_close_node" });
					if (started.status !== "accepted") throw new Error(JSON.stringify(started));
					host.server.context!.wakeFlowRuntime!(started.flowRunId);
				} else if (name === "teammate-close-foreground-spawn") {
					const conversationId = ensureTeammateConversation(host.server.db!, { teammate_id: "close_worker", name: "Close Worker" }).conversation_id;
					await handleAppServerHttpMutationRequest(host.server.context!, { method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${conversationId}/agent-messages`,
						body: JSON.stringify({ client_command_id: "close_teammate_foreground_parent", payload: { message: "ORIGINAL-TEAMMATE-INPUT: wait for the foreground child." } }) });
				} else void host.sendCaptain("Wait for the foreground child.", "close_foreground_parent").catch(() => undefined);
				await host.waitForParent();
			},
		};
	}
	const closingModel = /^(captain|teammate)-close-(normal|compaction)-(interrupted|failed)$/.exec(name);
	if (closingModel) {
		const teammate = closingModel[1] === "teammate";
		const compact = closingModel[2] === "compaction";
		const status = closingModel[3] as "interrupted" | "failed";
		let emitted = false;
		return {
			teammates: teammate ? [{ id: "close_worker", name: "Close Worker", prompt: "Handle the user's direct conversation." }] : [],
			async script(call) {
				if (compact && call.index === 0) return { text: "An earlier answer whose context can be compacted." };
				if (compact && !call.request.input.some((item) => item.title === "Context checkpoint request")) {
					return { fail: { code: "provider_context_length", message: "The actual work request needs compaction." } };
				}
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, 90_000);
					const finish = () => { clearTimeout(timer); resolve(); };
					if (call.cancellation?.aborted) finish(); else call.cancellation?.onAbort(finish);
				});
				return { events: [{ kind: "completed", response: { status, stop_reason: "cancelled", error: { code: "cancelled", message: "The provider observed host shutdown.", retryable: false } } }] };
			},
			onRequest(call, host) {
				if (compact && !call.request.input.some((item) => item.title === "Context checkpoint request")) return;
				if (emitted) throw new Error("The closing fixture must reach only one held model boundary.");
				emitted = true;
				host.emit("model_waiting", { turn_id: call.turnId, conversation_id: call.request.provenance.conversation_id, actor_id: call.actorId, compact });
			},
			async run(host) {
				if (teammate) {
					const conversationId = ensureTeammateConversation(host.server.db!, { teammate_id: "close_worker", name: "Close Worker" }).conversation_id;
					const send = (text: string, id: string) => handleAppServerHttpMutationRequest(host.server.context!, {
						method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${conversationId}/agent-messages`,
						body: JSON.stringify({ client_command_id: id, payload: { message: text } }),
					});
					if (compact) {
						await send("Establish previous context.", "close_teammate_prelude");
						await waitUntil(() => Boolean(host.server.db!.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(conversationId)), "the completed Teammate prelude");
					}
					await send("ORIGINAL-TEAMMATE-INPUT: continue the work.", "close_teammate_original");
				} else {
					if (compact) await host.sendCaptain("Establish previous context.", "close_model_prelude");
					void host.sendCaptain("ORIGINAL-CLOSE-INPUT: continue the work.", "close_model_original").catch(() => undefined);
				}
				await host.waitForParent();
			},
		};
	}
	if (name !== "graph-run-wait-error") return undefined;
	let binding: { graph_id: string; graph_preview_id: string; preview_hash: string };
	return {
		script: (call) => call.index === 0 ? { tools: [{ tool_call_id: "wait_original_flow", tool_id: "tool:graph.run",
			arguments_json: binding }] } : { text: "Unexpected continuation before restart." },
		async run(host) {
			const db = host.server.db!;
			const created = await host.server.context!.graphRevisionService!.create({
				revision: { name: "Original input Flow", execution_profile: { rerun: "safe", recovery: "resume", reason: "Restart wait fixture" },
					draft_graph: createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Continue the original Flow?" }).end("end")
						.edge("s", "start", "ask").edge("e", "ask", "end").build() },
				actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
				requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "create_wait_fixture", tool_invocation_id: "create_wait_fixture" },
				coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
			});
			binding = { graph_id: created.graph.graph_id, graph_preview_id: created.preview.graph_preview_id, preview_hash: created.preview.preview_hash };
			void host.sendCaptain("Run and wait for the input.", "restart_wait_error_message").catch(() => undefined);
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()), "the original Flow input");
			const flowRun = db.sqlite.prepare("SELECT flow_run_id, status FROM flow_runs").get() as { flow_run_id: string; status: string };
			const tool = db.sqlite.prepare("SELECT tool_invocation_id, result_item_id FROM tool_invocations WHERE tool_id='tool:graph.run'").get() as { tool_invocation_id: string; result_item_id: string | null };
			if (tool.result_item_id || host.model.requests.length !== 1) throw new Error("The original graph.run must still be waiting");
			host.emit("graph_waiting", { ...flowRun, ...tool });
			host.die();
		},
	};
}
