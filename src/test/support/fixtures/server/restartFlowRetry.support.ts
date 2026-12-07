import { existsSync } from "node:fs";
import { join } from "node:path";
import { postConversationPauseRoute, submitAINodeMessageCommand } from "../../../../server";
import { cancelFlowRunCommand, pauseFlowRunCommand } from "../../../../server/flowRuns/flowCommandHandlers";
import type { SettingsReadDTO } from "../../../../server/settings/settingsContracts";
import { readConversationRoomSync } from "../../../../storage";
import { ChildProcessTypeScriptRunner } from "../../../../typescriptExecution/runner/childRunner";
import { createGraphFixtureBuilder } from "../../builders/graph/builder";
import { testTime } from "../../common/testTime";
import { waitUntil } from "../../common/wait";
import { cancelledReply } from "./reopenBoundaries.support";
import { boundedGate, createDraftGraph, pidFileCommand, waitForPidFile, type ChildHost, type RestartScenario } from "./restartHostScenarios.support";
import type { KeepRequest } from "./asyncKeepWorld.support";

// REFACTOR-ASYNC-20261113 / WP22 / DONE-4-C. Only provider/executor dispatch is gated.
// Every graph, attempt, interrupt, question and pause is written by the real product.
export const FLOW_RETRY_TASK = "C-ORIGINAL-TASK: preserve the original instructions.";
export const FLOW_RETAINED_REPLY = "C-RECORDED-REPLY-BEFORE-NEW-TURN";
const MARKER = "C-HOST-CUT-DISPATCH";
export const FLOW_RETRY_MODES = ["model", "run", "visit", "teammate", "ai-tool", "ai-spawn", "shell", "tool", "typescript", "guard", "ai-guard", "decision",
	"user-pending", "user-prepared", "waiting-reply", "reply-cut", "mixed", "parallel", "pausing-ts", "user-paused", "protected"] as const;
export type FlowRetryMode = typeof FLOW_RETRY_MODES[number] | "budget" | "budget-interrupt" | "stopped";
const nodeId = (call: KeepRequest) => call.request.provenance?.node_run_id;

export async function setFlowCap(host: Pick<ChildHost, "server">, value: number) {
	const settings = await (await fetch(`${host.server.url}/settings`)).json() as SettingsReadDTO;
	const saved = await fetch(`${host.server.url}/settings/project`, { method: "PUT", headers: { "content-type": "application/json" },
		body: JSON.stringify({ revision: settings.scopes.project.revision, changes: [{ key: "runtime_limits.max_node_runs_per_flow_run", value }] }) });
	if (!saved.ok) throw new Error(`Save Flow cap: ${await saved.text()}`);
	const next = await saved.json() as SettingsReadDTO;
	const applied = await fetch(`${host.server.url}/settings/apply`, { method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ revisions: { global: next.scopes.global.revision, project: next.scopes.project.revision } }) });
	if (!applied.ok) throw new Error(`Apply Flow cap: ${await applied.text()}`);
}

export function flowRetryScenario(name: string): RestartScenario | undefined {
	const match = /^flow-retry-(.+)-(close|kill)$/.exec(name);
	if (!match || (!FLOW_RETRY_MODES.some(mode => mode === match[1]) && !["budget", "budget-interrupt", "stopped"].includes(match[1]!))) return undefined;
	const mode = match[1] as FlowRetryMode;
	const mixed = mode === "mixed" || mode === "budget-interrupt";
	let host: ChildHost;
	let tsEntered = false;
	let releaseCleanup = () => {};
	const interrupted = new Set<string>(); // fixture dispatch bookkeeping, never used for observable facts/assertions
	const oldRequests: KeepRequest[] = [];
	const waitFor = (read: () => boolean, label: string) => waitUntil(read, label, { timeoutMs: 15_000, intervalMs: 10 }).catch(error => {
		throw new Error(`${String(error)}; actual nodes ${JSON.stringify(host.server.db!.sqlite.prepare("SELECT graph_node_id,status,error_json FROM node_runs ORDER BY rowid").all())}`);
	});
	return {
		teammates: [{ id: "c_retry_worker", name: "C Retry Worker", prompt: "Follow the original task and complete it explicitly." }],
		async script(call) {
			if (!nodeId(call)) return mode === "ai-spawn" && call.actorId !== "actor_captain" ? cancelledReply(call) : { text: "Captain acknowledged the Flow." };
			oldRequests.push(call);
			if (mode === "ai-spawn" && call.turnRequest === 1) return {tools:[{tool_call_id:"c_fg_spawn",tool_id:"tool:agent.spawn",arguments_json:{prompt:"C foreground child",mode:"foreground",target:{kind:"new"}}}]};
			if (mode === "ai-guard") return { tools: [{tool_call_id:"c_guard_done",tool_id:"tool:ai_node.complete",arguments_json:{text:"C-GUARD-CANDIDATE"}}] };
			const graphNode = (host.server.db!.sqlite.prepare("SELECT graph_node_id FROM node_runs WHERE node_run_id=?").get(nodeId(call)!) as { graph_node_id: string }).graph_node_id;
			if (graphNode === "question") return { tools: [{ tool_call_id: "c_question", tool_id: "tool:user.input_request", arguments_json: {
				questions: [{ id: "choice", header: "C question", question: "Keep this original C questionnaire?", options: [
					{ label: "Yes", description: "Keep it." }, { label: "No", description: "Decline it." }] }],
			} }] };
			if (mode === "waiting-reply" || mode === "user-paused") return { text: FLOW_RETAINED_REPLY };
			if (["run", "visit", "teammate"].includes(mode) && oldRequests.length === 1) return { text: FLOW_RETAINED_REPLY };
			if (mode === "reply-cut" && interrupted.has(nodeId(call)!)) return cancelledReply(call);
			if ((mode === "ai-tool" || ["user-pending", "user-prepared", "reply-cut"].includes(mode) || graphNode === "user") && call.turnRequest === 1)
				return { tools: [{ tool_call_id: `c_shell_${call.turnId}`, tool_id: "tool:shell.exec", arguments_json: {
					command: pidFileCommand(`c-${graphNode}`, `echo ORIGINAL >> c-shell-starts; ${boundedGate("c-shell-release")}; printf C-RESULT`) } }] };
			return cancelledReply(call);
		},
		async run(child) {
			host = child;
			const db = host.server.db!;
			if (mode === "protected") await setFlowCap(host, 3);
			if (mode === "budget") await setFlowCap(host, 6);
			if (mode === "budget-interrupt") await setFlowCap(host, 7);
			if (["typescript", "guard", "ai-guard", "decision", "pausing-ts"].includes(mode)) {
				const original = ChildProcessTypeScriptRunner.prototype.execute;
				ChildProcessTypeScriptRunner.prototype.execute = async function(request, cancellation) {
					if (request.compiled_code.includes(MARKER)) {
						tsEntered = true;
						await new Promise<void>((resolve) => {
							const timer = setTimeout(finish, testTime(60_000));
							function finish() { clearTimeout(timer); process.off("SIGTERM", finish); resolve(); }
							if (request.kind === "guard") process.once("SIGTERM", finish);
							if (cancellation?.aborted) finish(); else cancellation?.onAbort?.(finish);
						});
					}
					const result = await original.call(this, request, cancellation);
					if (request.kind === "guard" && request.compiled_code.includes(MARKER)) host.emit("guard_result_after_close_started", { status: result.status });
					return result;
				};
			}
			if (mode === "user-pending" || mixed) {
				let release!: () => void;
				const gate = new Promise<void>(resolve => { release = resolve; });
				releaseCleanup = release;
				const service = host.server.context!.toolInvocationService!;
				const settle = service.waitForInvocationsToSettle!.bind(service);
				service.waitForInvocationsToSettle = async input => { await gate; return settle(input); };
				process.on("SIGTERM", releaseCleanup);
			}
			const builder = createGraphFixtureBuilder({ contract: { teammate_refs: mode === "teammate" ? [{ teammateId: "c_retry_worker" }] : [] } })
				.start("start").shellNode("upstream", { command: "echo ONCE >> c-upstream-count; printf C-ORIGINAL-INPUT", timeout_ms: 10_000 })
				.typeScriptNode("input", { code: mixed ? 'return JSON.stringify({user: ctx.inputs.upstream.text, work: ctx.inputs.upstream.text, question: ctx.inputs.upstream.text, done: ctx.inputs.upstream.text});'
					: ["parallel", "budget", "stopped"].includes(mode) ? 'return JSON.stringify({work: ctx.inputs.upstream.text, other: ctx.inputs.upstream.text});' : 'return ctx.inputs.upstream.text;' }).edge("upstream_input", "upstream", "input");
			if (["mixed", "parallel", "budget", "budget-interrupt", "stopped"].includes(mode)) {
				builder.typeScriptNode("join", { code: 'return "C-JOINED";' }).end("end").edge("join_end", "join", "end");
				const nodes = mixed ? ["user", "work", "question", "done"] : ["work", "other"];
				for (const id of nodes) {
					if (id === "done") builder.shellNode(id, { command: "echo ONCE >> c-done-count; printf C-DONE", timeout_ms: 10_000 });
					else builder.aiNode(id, { initial_prompt: FLOW_RETRY_TASK, context_mode: "fresh" });
					builder.edge(`fork_${id}`, "input", id).edge(`join_${id}`, id, "join", { input_name: id });
				}
			} else {
				if (mode === "shell") builder.shellNode("work", { command: pidFileCommand("c-work", `echo ORIGINAL >> c-shell-starts; ${boundedGate("c-shell-release")}; printf C-RESULT`), timeout_ms: 65_000 });
				else if (mode === "tool") builder.toolNode("work", { tool_name: "tool:shell.exec", input: { command: pidFileCommand("c-work", `${boundedGate("c-shell-release")}; printf C-RESULT`) } });
				else if (mode === "typescript" || mode === "pausing-ts") builder.typeScriptNode("work", { code: `const marker = "${MARKER}"; return marker;` });
				else if (mode === "guard") builder.typeScriptNode("work", { code: 'return "C-GUARD-CANDIDATE";', output_guard: {
					expression: { kind: "check", checker: { kind: "typescript_guard", code: `const marker = "${MARKER}"; return marker.length > 0;`, timeout_ms: 10_000 } },
				} });
				else if (mode === "decision") builder.decisionNode("work", { code: `const marker = "${MARKER}"; return marker ? "done" : "other";` });
				else builder.aiNode("work", { initial_prompt: FLOW_RETRY_TASK, context_mode: "fresh", conversation_scope: mode === "visit" ? "visit" : "run",
					...(mode === "ai-guard" ? {output_guard:{expression:{kind:"check" as const,checker:{kind:"typescript_guard" as const,code:`const marker = "${MARKER}"; return marker.length > 0;`,timeout_ms:10_000}}}} : {}),
					...(mode === "teammate" ? { teammate_ref: { teammateId: "c_retry_worker" } } : {}) });
				builder.end("end").edge("work_in", "input", "work").edge("work_out", "work", "end", mode === "decision" ? { condition: { kind: "decision_case", value: "done" } } : {});
			}
			builder.edge("start_upstream", "start", "upstream");
			const saved = await createDraftGraph(host.server, builder.build());
			const snapshot = db.sqlite.prepare("SELECT graph_snapshot_id FROM graph_snapshots WHERE graph_id=?").get(saved.graph_id) as { graph_snapshot_id: string };
			const started = await host.server.context!.flowRunService.startGraphVersionRun({ graphId: saved.graph_id, graphVersionId: snapshot.graph_snapshot_id,
				clientCommandId: "c_start", requestedBy: { actorId: "actor_captain" } });
			if (started.status !== "accepted") throw new Error(`Start C Flow: ${JSON.stringify(started)}`);
			const flowRun = started.flowRunId!;
			host.server.context!.wakeFlowRuntime!(flowRun);
			const node = (id: string) => db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? AND graph_node_id=? ORDER BY attempt DESC LIMIT 1").get(flowRun, id) as Record<string, unknown> | undefined;
			const state = () => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun) as { status: string }).status;
			if (mode === "protected") await waitFor(() => state() === "paused", "real work protection pause");
			else if (["typescript", "guard", "ai-guard", "decision", "pausing-ts"].includes(mode)) await waitFor(() => tsEntered, "real TypeScript dispatch boundary");
			else if (mode === "ai-spawn") await waitFor(() => Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE parent_turn_id IS NOT NULL AND status='running'").get()), "real foreground child request");
			else if (["shell", "tool", "ai-tool", "user-pending", "user-prepared", "reply-cut"].includes(mode)) await waitForPidFile(host.workspaceRoot, "c-work");
			else if (mixed) {
				await waitForPidFile(host.workspaceRoot, "c-user");
				await waitFor(() => node("done")?.status === "succeeded" && Boolean(db.sqlite.prepare("SELECT 1 FROM input_requests WHERE status='pending'").get()) && oldRequests.some(r => nodeId(r) === node("work")?.node_run_id), "mixed independent branches");
			} else if (["parallel", "budget", "stopped"].includes(mode)) await waitFor(() => ["work", "other"].every(id => oldRequests.some(r => nodeId(r) === node(id)?.node_run_id)), "two in-flight model attempts");
			else await waitFor(() => oldRequests.length > 0, "actual node model request");
			if (["user-pending", "user-prepared", "reply-cut"].includes(mode) || mixed) {
				const target = String(node(mixed ? "user" : "work")!.node_run_id);
				const request = oldRequests.find(r => nodeId(r) === target)!;
				await postConversationPauseRoute(host.server.context!, { sessionId: host.server.sessionId!, conversationId: request.request.provenance!.conversation_id! },
					{ client_command_id: "c_user_interrupt", payload: { expected_turn_id: request.turnId!, requested_by: { actor_id: "actor_captain" } } });
				interrupted.add(target);
				if (mode === "user-prepared" || mode === "reply-cut") await waitFor(() => readConversationRoomSync(db, request.request.provenance!.conversation_id!).kind === "waiting_reply", "Interrupt cleanup prepared");
				if (mode === "reply-cut") {
					await submitAINodeMessageCommand(host.server.context!, { nodeRunId: target, messageText: "C-REAL-USER-REPLY", clientCommandId: "c_after_interrupt_reply", requestedBy: { actorId: "actor_captain" } });
					await waitFor(() => oldRequests.some(r => r.turnId !== request.turnId), "new user reply Turn really starts before the cut");
				}
			}
			if (["run", "visit", "teammate"].includes(mode)) {
				const first = oldRequests[0]!;
				await waitFor(() => readConversationRoomSync(db, first.request.provenance!.conversation_id!).kind === "waiting_reply", "retained completed Turn");
				await submitAINodeMessageCommand(host.server.context!, { nodeRunId: nodeId(first)!, messageText: "C-REAL-USER-REPLY", clientCommandId: "c_scope_reply", requestedBy: { actorId: "actor_captain" } });
				await waitFor(() => oldRequests.length === 2, "real follow-up model request");
			}
			if (mode === "waiting-reply" || mode === "user-paused") await waitFor(() => readConversationRoomSync(db, oldRequests[0]!.request.provenance!.conversation_id!).kind === "waiting_reply", "ordinary waiting reply");
			if (mode === "pausing-ts" || mode === "user-paused") {
				await pauseFlowRunCommand(host.server.context!, { flowRunId: flowRun, clientCommandId: "c_user_pause", requestedBy: { actorId: "actor_captain" } });
				await waitFor(() => state() === (mode === "pausing-ts" ? "pausing" : "paused"), "user pause boundary");
			}
			if (mode === "stopped") {
				await cancelFlowRunCommand(host.server.context!, { flowRunId: flowRun, clientCommandId: "c_stop_before_cut", requestedBy: { actorId: "actor_captain" } });
				await waitFor(() => state() === "cancelled", "Flow Stop wins before the host cut");
			}
			host.emit("flow_cut_ready", { mode, flow_run_id: flowRun, snapshot_id: snapshot.graph_snapshot_id, flow_status: state(),
				epoch: db.sqlite.prepare("SELECT * FROM session_runtime_epochs ORDER BY opened_event_seq DESC LIMIT 1").get(),
				nodes: db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY rowid").all(flowRun),
				results: db.sqlite.prepare("SELECT r.* FROM node_results r JOIN node_runs n USING(node_run_id) WHERE n.flow_run_id=? ORDER BY n.rowid").all(flowRun),
				requests: oldRequests.map(r => ({ turn_id: r.turnId, node_run_id: nodeId(r), conversation_id: r.request.provenance?.conversation_id, request: r.request })),
				tools: db.sqlite.prepare("SELECT * FROM tool_invocations ORDER BY rowid").all(),
				questions: db.sqlite.prepare("SELECT * FROM input_requests ORDER BY rowid").all(),
				has_live_ts: tsEntered, upstream_count: existsSync(join(host.workspaceRoot, "c-upstream-count")) });
			await host.waitForParent();
		},
	};
}
