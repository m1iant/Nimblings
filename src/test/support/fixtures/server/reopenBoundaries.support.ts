import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSidebarNimbling, ensureTeammateConversation, submitCommand, readCommandQueueStateSync, submitQueueManagementCommand, type SessionDbHandle } from "../../../../storage";
import { postSessionStopRoute } from "../../../../server";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import { waitUntil } from "../../common/wait";
import { testTime } from "../../common/testTime";
import { type KeepReply, type KeepRequest } from "./asyncKeepWorld.support";
import { boundedGate, pidFileCommand, waitForPidFile, type ChildHost, type RestartScenario } from "./restartHostScenarios.support";

// REFACTOR-ASYNC-20261113 / DONE-4-A. Only replies and scheduling boundaries are controlled;
// all Turns, tool results, queues, notices and graphs are produced by product writers.
export const REOPEN_INPUT = "REOPEN-ORIGINAL-INPUT";
export const REOPEN_OLD_MESSAGE = "REOPEN-OLD-QUEUED-MESSAGE";
export const REOPEN_NEW_MESSAGE = "REOPEN-NEW-USER-MESSAGE";
export type ReopenOwner = "captain" | "teammate" | "nimbling" | "spawned-nimbling";
export type ReopenBoundary = "model" | "shell" | "between" | "spawn" | "graph";
export type ReopenExit = "close" | "kill";

export async function cancelledReply(call: KeepRequest): Promise<KeepReply> {
	await new Promise<void>((resolve) => {
		const timer = setTimeout(finish, testTime(90_000));
		function finish() { clearTimeout(timer); resolve(); }
		if (call.cancellation?.aborted) finish(); else call.cancellation?.onAbort(finish);
	});
	return { events: [{ kind: "completed" as const, response: { status: "interrupted" as const, stop_reason: "cancelled" as const,
		error: { code: "cancelled", message: "The fixture provider observed host cancellation.", retryable: false } } }] };
}

function turn(db: SessionDbHandle, conversation: string) {
	return db.sqlite.prepare("SELECT turn_id,conversation_id,actor_id,input_item_id,status FROM turns WHERE conversation_id=? ORDER BY turn_ordinal DESC LIMIT 1")
		.get(conversation) as Record<string, string>;
}

/** Observe the first transaction after a real result commit, before the next ModelCall is created.
 * Closing enters the existing SIGTERM handler synchronously; killing really kills this child.
 * This wrapper neither writes facts nor substitutes a result. It is disarmed before entering close.
 */
function stopBetweenSteps(host: ChildHost, conversation: string, exit: ReopenExit) {
	const sqlite = host.server.db!.sqlite;
	const native = Database.prototype.transaction;
	let armed = true;
	const check = (raw: Database) => {
		if (!armed || raw.inTransaction) return;
		const row = sqlite.prepare(`SELECT t.turn_id,t.input_item_id,t.conversation_id,t.actor_id,tool.result_item_id
			FROM turns t JOIN model_calls source ON source.turn_id=t.turn_id JOIN tool_invocations tool ON tool.source_model_call_id=source.model_call_id
			WHERE t.conversation_id=? AND tool.tool_id='tool:shell.exec' AND tool.result_item_id IS NOT NULL
			AND (SELECT COUNT(*) FROM model_calls m WHERE m.turn_id=t.turn_id)=1`).get(conversation) as Record<string, unknown> | undefined;
		if (!row) return;
		armed = false;
		host.emit("boundary_ready", { ...row, boundary: "between", model_calls: 1 });
		if (exit === "kill") host.die();
		else process.emit("SIGTERM", "SIGTERM");
	};
	(sqlite as unknown as { transaction: unknown }).transaction = function (this: Database, fn: (...args: unknown[]) => unknown) {
		const raw = this;
		const tx = native.call(raw, fn) as unknown as Record<string, (...args: unknown[]) => unknown> & ((...args: unknown[]) => unknown);
		const wrapped = ((...args: unknown[]) => { check(raw); return tx(...args); }) as typeof tx;
		for (const mode of ["deferred", "immediate", "exclusive"] as const)
			wrapped[mode] = (...args: unknown[]) => { check(raw); return tx[mode]!(...args); };
		return wrapped;
	};
}

export function reopenBoundaryScenario(name: string): RestartScenario | undefined {
	const source = /^reopen-captain-source-(spawn|flow)-(close|kill)$/.exec(name);
	if (source) return sourceScenario(source[1] as "spawn" | "flow");
	const parsed = /^reopen-(captain|teammate|nimbling|spawned-nimbling)-(model|shell|between|spawn|graph|idle|reminder|background|queue|queue-only|queue-only-held|kill-pending|notice-head|notice-tail|closing-cut|close-failure)-(close|kill)$/.exec(name);
	if (!parsed) return undefined;
	const owner = parsed[1] as ReopenOwner;
	const boundary = parsed[2]!;
	const exit = parsed[3] as ReopenExit;
	let conversation = "conversation_captain";
	let graphBinding: { graph_id: string; graph_preview_id: string; preview_hash: string };
	let targetActor = "actor_captain";
	let childHost: ChildHost;
	let preparingNimbling = owner === "spawned-nimbling";
	let nimblingDelegated = false;
	let prepared = false;
	const queued = ["queue", "notice-head", "notice-tail"].includes(boundary);
	const hasBackground = ["background", "kill-pending", "notice-head", "notice-tail"].includes(boundary);
	return {
		teammates: [{ id: "reopen_worker", name: "Reopen Worker", prompt: "Follow the exact direct input and tools." }],
		async script(call) {
			if (preparingNimbling) {
				if (call.actorId === "actor_captain" && !nimblingDelegated) {
					nimblingDelegated = true;
					return { tools: [{ tool_call_id: "original_nimbling_delegation", tool_id: "tool:agent.spawn", arguments_json: { prompt: "NIMBLING ORIGINAL TASK", mode: "background", target: { kind: "new" } } }] };
				}
				return { text: "NIMBLING ORIGINAL TASK COMPLETED" };
			}
			if ((owner === "nimbling" || owner === "spawned-nimbling") && call.actorId === "actor_captain") return { text: "CAPTAIN ACKNOWLEDGED ORIGINAL TASK" };
			if (call.actorId !== targetActor) return cancelledReply(call);
			if (call.request.input.some((item) => item.text?.includes("REOPEN-CUT-BUSY"))) return { tools: [{ tool_call_id: "busy_work", tool_id: "tool:shell.exec",
				arguments_json: { command: pidFileCommand("reopen-busy", boundedGate("reopen-busy-gate")) } }] };
			if (["model", "closing-cut", "close-failure"].includes(boundary)) return cancelledReply(call);
			if (call.turnRequest > 1) {
				if (hasBackground || boundary === "reminder") return { text: "The persistent background work is ready." };
				return cancelledReply(call);
			}
			if (boundary === "reminder") return { tools: [{ tool_call_id: "future_reminder", tool_id: "tool:captain.reminder_set",
				arguments_json: { delay_seconds: 43_000, note: "REOPEN-FUTURE-REMINDER" } }] };
			if (boundary === "spawn") return { tools: [{ tool_call_id: "foreground_child", tool_id: "tool:agent.spawn",
				arguments_json: { prompt: "REOPEN-FOREGROUND-CHILD", mode: "foreground", target: { kind: "new" } } }] };
			if (boundary === "graph") return { tools: [{ tool_call_id: "original_graph", tool_id: "tool:graph.run", arguments_json: graphBinding }] };
			const command = boundary === "between" ? "echo EFFECT >> reopen-effects; printf COMMITTED-RESULT"
				: pidFileCommand("reopen-work", `echo EFFECT >> reopen-effects; ${boundedGate("reopen-work-gate")}`);
			return { tools: [{ tool_call_id: hasBackground ? "background_work" : "foreground_work", tool_id: "tool:shell.exec",
				arguments_json: { command, ...(hasBackground ? { mode: "background" } : {}) } }] };
		},
		onRequest(call, host) {
			if (!prepared) return;
			if (call.actorId === targetActor && ["model", "closing-cut", "close-failure"].includes(boundary)) host.emit("boundary_ready", { ...turn(host.server.db!, conversation), boundary });
			if (boundary === "spawn" && call.actorId !== targetActor) host.emit("boundary_ready", { ...turn(host.server.db!, conversation), boundary,
				child_turn_id: call.turnId, spawns: host.server.db!.sqlite.prepare("SELECT agent_spawn_id,child_turn_id FROM agent_spawns").all() });
			if (boundary === "between" && call.actorId === targetActor && call.turnRequest > 1)
				host.emit("unexpected_next_request", { turn_id: call.turnId });
		},
		async run(host) {
			childHost = host;
			const db = childHost.server.db!;
			if (boundary === "closing-cut" || boundary === "close-failure") {
				const cleanup = host.server.context!.shellProcessCleanupService!;
				const actual = cleanup.cleanupManagedProcesses.bind(cleanup);
				cleanup.cleanupManagedProcesses = async (input) => {
					const result = await actual(input);
					host.emit("closing_cleanup_reached", { turns: db.sqlite.prepare("SELECT turn_id,status FROM turns ORDER BY turn_ordinal").all() });
					if (boundary === "close-failure") throw new Error("DONE-4-A injected cleanup failure after actual product cleanup");
					await host.waitForParent();
					return result;
				};
			}
			if (owner === "teammate") {
				const facts = ensureTeammateConversation(db, { teammate_id: "reopen_worker", name: "Reopen Worker" });
				conversation = facts.conversation_id;
				targetActor = (db.sqlite.prepare("SELECT owner_actor_id FROM conversations WHERE conversation_id=?").get(conversation) as { owner_actor_id: string }).owner_actor_id;
			}
			if (owner === "nimbling") {
				const created = createSidebarNimbling(db);
				conversation = created.conversation_id; targetActor = created.actor_id;
			} else if (owner === "spawned-nimbling") {
				await host.sendCaptain("Create a Nimbling, then chat with it after its task", "prepare_nimbling");
				await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM agent_spawns spawn JOIN turns t ON t.turn_id=spawn.child_turn_id WHERE t.status='completed'").get()), "the original Nimbling delegation completes");
				await host.server.context!.agentRuntime!.waitForIdle();
				await host.server.context!.captainInteractionService!.waitForIdle!();
				await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM agent_spawn_deliveries").get()), "the original delegation result reaches Captain before the later direct chat");
				const original = db.sqlite.prepare("SELECT t.conversation_id,t.actor_id FROM agent_spawns spawn JOIN turns t ON t.turn_id=spawn.child_turn_id").get() as { conversation_id: string; actor_id: string };
				conversation = original.conversation_id; targetActor = original.actor_id;
				preparingNimbling = false;
			}
			prepared = true;
			const send = (text: string, id: string) => owner === "captain" ? host.sendCaptain(text, id)
				: handleAppServerHttpMutationRequest(host.server.context!, { method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${conversation}/agent-messages`,
					body: JSON.stringify({ client_command_id: id, payload: { message: text } }) });
			if (boundary === "idle") { host.emit("boundary_ready", { conversation_id: conversation, boundary }); await host.waitForParent(); }
			if (boundary === "queue-only" || boundary === "queue-only-held") {
				const pause = submitCommand(db, { command_type: "session.pause", client_command_id: "pause_before_old_queue", expected_control_sequence: 0 });
				if (pause.kind !== "accepted") throw new Error(`Pause failed: ${JSON.stringify(pause)}`);
				if (boundary === "queue-only-held") {
					const scope = `conversation:${conversation}`;
					const held = submitQueueManagementCommand(db, { command_type: "queue.hold", client_command_id: "user_hold_before_close", queue_scope: scope,
						expected_snapshot_event_seq: readCommandQueueStateSync(db, scope).snapshot_event_seq });
					host.emit("user_hold_result", { result: held });
					if (held.kind !== "accepted" && owner !== "nimbling" && owner !== "spawned-nimbling") throw new Error(`The real user Hold failed: ${JSON.stringify(held)}`);
				}
				void send(REOPEN_OLD_MESSAGE, "reopen_old_queued").catch(() => undefined);
				await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id='reopen_old_queued' AND status='queued' UNION ALL SELECT 1 FROM conversation_items WHERE conversation_id=? AND item_kind='user_input' AND text_body=?").get(conversation, REOPEN_OLD_MESSAGE)), "the old input while Session is paused");
				host.emit("boundary_ready", { conversation_id: conversation, actor_id: targetActor, boundary });
				await host.waitForParent(); return;
			}
			if (boundary === "graph") {
				const saved = await host.server.context!.graphRevisionService!.create({
					revision: { name: "Reopen original admitted Flow", execution_profile: { rerun: "safe", recovery: "resume", reason: "Task-owned foreground wait" },
						draft_graph: createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "Wait for the real user" }).end("end")
							.edge("s", "start", "ask").edge("e", "ask", "end").build() },
					actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
					requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "reopen_create", tool_invocation_id: "reopen_create" },
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
				});
				graphBinding = { graph_id: saved.graph.graph_id, graph_preview_id: saved.preview.graph_preview_id, preview_hash: saved.preview.preview_hash };
			}
			if (boundary === "between") stopBetweenSteps(host, conversation, exit);
			void send(REOPEN_INPUT, "reopen_original").catch((error) => host.emit("send_settled_error", { message: String(error) }));
			if (["model", "spawn", "between", "closing-cut", "close-failure"].includes(boundary)) { await host.waitForParent(); return; }
			if (boundary === "graph") await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='waiting_input'").get()), "the actual admitted graph wait");
			else if (boundary === "reminder") await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(conversation)), "the completed reminder-setting Turn");
			else await waitForPidFile(host.workspaceRoot, "reopen-work");
			if (hasBackground) await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(conversation)), "the completed background-launch Turn");
			if (boundary === "kill-pending") {
				// The public Kill transaction commits; only its replaceable external cleanup waits. Startup must
				// sample the still-running shell before recovering this Kill, and must not offer its fenced Turn.
				host.server.context!.sessionKillCleanupService!.run = async () => { await host.waitForParent(); };
				const killed = await postSessionStopRoute(host.server.context!, { sessionId: host.server.sessionId, action: "kill" },
					{ client_command_id: "kill_before_host_exit", payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } });
				if (killed.body.status !== "applied") throw new Error(`The real Kill failed: ${JSON.stringify(killed)}`);
			}
			if (queued) {
				if (hasBackground) {
					void send("REOPEN-CUT-BUSY", "reopen_busy").catch(() => undefined);
					await waitForPidFile(host.workspaceRoot, "reopen-busy");
					if (boundary === "notice-head") {
						writeFileSync(join(host.workspaceRoot, "reopen-work-gate"), "end the real background command");
						await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM captain_runtime_notice_deliveries").get()), "the physical notice accepted before the ordinary message");
					}
				}
				void send(REOPEN_OLD_MESSAGE, "reopen_old_queued").catch(() => undefined);
				await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM commands WHERE client_command_id='reopen_old_queued' AND status='queued' UNION ALL SELECT 1 FROM conversation_items WHERE conversation_id=? AND item_kind='user_input' AND text_body=?").get(conversation, REOPEN_OLD_MESSAGE)), "the old message accepted behind the busy Turn");
				if (boundary === "notice-tail") {
					writeFileSync(join(host.workspaceRoot, "reopen-work-gate"), "end the real background command");
					await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM captain_runtime_notice_deliveries").get()), "the physical notice accepted after the ordinary message");
				}
			}
			host.emit("boundary_ready", { ...turn(db, conversation), boundary,
				flow_runs: db.sqlite.prepare("SELECT flow_run_id,status FROM flow_runs ORDER BY created_at").all(),
					tools: db.sqlite.prepare("SELECT tool_invocation_id,tool_id,result_item_id FROM tool_invocations ORDER BY rowid").all(),
				effect_exists: existsSync(join(host.workspaceRoot, "reopen-effects")) });
			await host.waitForParent();
		},
	};
}

function sourceScenario(source: "spawn" | "flow"): RestartScenario {
	return {
		async script(call) {
			if (call.actorId !== "actor_captain") return cancelledReply(call);
			if (source === "spawn" && call.turnRequest === 1) return { tools: [{ tool_call_id: "background_child", tool_id: "tool:agent.spawn",
				arguments_json: { prompt: "REOPEN-BACKGROUND-CHILD", mode: "background", target: { kind: "new" } } }] };
			return { text: "The background child was assigned." };
		},
		async run(host) {
			const db = host.server.db!;
			if (source === "spawn") {
				await host.sendCaptain("Assign a background child before closing.", "source_spawn_input");
				await waitUntil(() => host.model.requests.some((call) => call.actorId !== "actor_captain"), "the real background child in flight");
			} else {
				const saved = await host.server.context!.graphRevisionService!.create({
					revision: { name: "Reopen background Flow source", execution_profile: { rerun: "safe", recovery: "resume", reason: "Real task-owned Flow source" },
						draft_graph: createGraphFixtureBuilder().start("start").shellNode("work", { command: pidFileCommand("flow-source", boundedGate("flow-source-gate")), timeout_ms: 65_000 })
							.end("end").edge("s", "start", "work").edge("e", "work", "end").build() },
					actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
					requester: { kind: "captain_tool", captain_conversation_id: "conversation_captain", captain_turn_id: "create_source", tool_invocation_id: "create_source" },
					coordinate: { captain_turn_ordinal: 1, captain_model_call_ordinal: 1, model_tool_call_ordinal: 1 },
				});
				const snapshot = db.sqlite.prepare("SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=?").get(saved.graph.graph_id) as { graph_snapshot_id: string };
				const started = await host.server.context!.flowRunService.startGraphVersionRun({ graphId: saved.graph.graph_id, graphVersionId: snapshot.graph_snapshot_id,
					clientCommandId: "source_flow_input", requestedBy: { actorId: "actor_captain" } });
				if (started.status !== "accepted") throw new Error(JSON.stringify(started));
				host.server.context!.wakeFlowRuntime!(started.flowRunId);
				await waitForPidFile(host.workspaceRoot, "flow-source");
			}
			host.emit("boundary_ready", { conversation_id: "conversation_captain", actor_id: "actor_captain", source });
			await host.waitForParent();
		},
	};
}
