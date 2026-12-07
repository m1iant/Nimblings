import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { answerInputRequestCommand, postConversationPauseRoute, submitAINodeMessageCommand } from "../../../../../server";
import { cancelFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { readConversationRoomSync, readFlowRunPauseFactsSync, readFlowRunReopenRetryFactsSync, type SessionDbHandle } from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { cancelledReply } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { FLOW_RETAINED_REPLY, FLOW_RETRY_MODES, FLOW_RETRY_TASK } from "../../../../support/fixtures/server/restartFlowRetry.support";
import { withRestartHost, type RestartEvent, type RestartHostRun } from "../../../../support/fixtures/server/restartHost.support";

// REFACTOR-ASYNC-20261113 / WP22 / DONE-4-C. These are deliberately red before C implementation.
// Real product writes only; no forged old NodeRun, event, epoch, questionnaire or terminal state.
const RUN_FRAME = "[Runtime report, not a user message] The previous attempt of this task was interrupted when the host stopped. After the host restarted, the user chose Continue; the outcome of the interrupted work was not verified. This is a new attempt at the same task. Earlier actions may already have affected files or external systems. Recorded results are kept, and no previous tool call was automatically resent. Check the recorded results and the current state before repeating an action. Complete the original task under its existing instructions.";
const VISIT_FRAME = "[Runtime report, not a user message] The previous attempt of this task was interrupted when the host stopped. After the host restarted, the user chose Continue; the outcome of the interrupted work was not verified. This is a new attempt at the same task. Earlier actions may already have affected files or external systems. No previous tool call was automatically resent. Check the current state before repeating an action. Complete the original task under its existing instructions.";
const INTERRUPT_FRAME = "[Runtime report, not a user message] The user interrupted your previous Turn on this task before it finished. After the host restarted, the user chose Continue; the outcome of the interrupted work was not verified. The task is still open. Follow the user's reply, and call ai_node.complete only when the task is done.";
type Node = { node_run_id: string; flow_run_id: string; graph_node_id: string; attempt: number; status: string };
type Fact = { event_seq: number; subject_id: string; caused_by_event_seq: number | null; payload_json: string };
type Pause = { reason: string; epoch_id?: string; retry_node_run_ids?: string[] };
const nodes = (db: SessionDbHandle, flowRun: string) => db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY rowid").all(flowRun) as Node[];
const status = (db: SessionDbHandle, flowRun: string) => (db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun) as { status: string }).status;
const facts = (db: SessionDbHandle, event: string, subject: string) => db.sqlite.prepare("SELECT * FROM events WHERE event_type=? AND subject_id=? ORDER BY event_seq").all(event, subject) as Fact[];
const links = (db: SessionDbHandle, flowRun: string) => db.sqlite.prepare(`SELECT e.* FROM events e JOIN node_runs n ON n.node_run_id=e.subject_id
 WHERE e.event_type='node_run.attempt_linked' AND json_extract(e.payload_json,'$.kind')='host_reopen' AND n.flow_run_id=? ORDER BY e.event_seq`).all(flowRun) as Fact[];
const control = (flowRun: string, id: string) => ({ flowRunId: flowRun, clientCommandId: id, requestedBy: { actorId: "actor_captain" } });
const until = (read: () => boolean, why: string) => waitUntil(read, why, { timeoutMs: 15_000, intervalMs: 10 });
const oldNodes = (cut: RestartEvent) => cut.nodes as Node[];
const oldNode = (cut: RestartEvent, id = "work") => oldNodes(cut).find(n => n.graph_node_id === id)!;
const oldRequests = (cut: RestartEvent) => cut.requests as Array<{ turn_id: string; node_run_id: string; conversation_id: string }>;

async function cutHost(run: RestartHostRun, exit: "close" | "kill") {
	run.startChild();
	const cut = await run.waitForEvent("flow_cut_ready");
	expect(cut.upstream_count).toBe(true);
	run.signalChild(exit === "close" ? "SIGTERM" : "SIGKILL");
	expect(await run.waitForChildExit(), JSON.stringify(run.events().filter(e => e.kind.startsWith("close_"))) + run.childLog()).toEqual(exit === "close" ? { code: 0, signal: null } : { code: null, signal: "SIGKILL" });
	if (exit === "close") expect(run.events().filter(e => e.kind === "close_succeeded")).toHaveLength(1);
	if (cut.mode === "guard" && exit === "close") expect(run.events().filter(e => e.kind === "guard_result_after_close_started")).toEqual([
		expect.objectContaining({ status: "completed" }),
	]);
	return cut;
}
function pause(db: SessionDbHandle, flowRun: string): { fact: Fact; payload: Pause } {
	const fact = facts(db, "flow_run.paused", flowRun).at(-1)!;
	expect(fact, "reopened Flow has a durable pause").toBeDefined();
	return { fact, payload: JSON.parse(fact.payload_json) as Pause };
}
function expectPreservedResults(db: SessionDbHandle, cut: RestartEvent) {
	const flowRun = String(cut.flow_run_id);
	const before = cut.results as Array<{ node_run_id: string }>;
	for (const row of before) expect(db.sqlite.prepare("SELECT * FROM node_results WHERE node_run_id=?").get(row.node_run_id)).toEqual(row);
	expect(readFileSync(join(db.session.project_root, "c-upstream-count"), "utf8")).toBe("ONCE\n");
	for (const done of oldNodes(cut).filter(n => n.status === "succeeded"))
		expect(nodes(db, flowRun).filter(n => n.graph_node_id === done.graph_node_id)).toEqual([expect.objectContaining(done)]);
}
function expectLinks(db: SessionDbHandle, flowRun: string, cut: RestartEvent, members: Node[], paused: Fact) {
	const linked = links(db, flowRun);
	expect(linked.map(l => JSON.parse(l.payload_json).previous_node_run_id)).toEqual(members.map(n => n.node_run_id));
	for (const [index, predecessor] of members.entries()) {
		const link = linked[index]!;
		const successor = nodes(db, flowRun).find(n => n.node_run_id === link.subject_id)!;
		expect(successor.node_run_id).not.toBe(predecessor.node_run_id);
		expect(successor).toMatchObject({ flow_run_id: flowRun, graph_node_id: predecessor.graph_node_id, attempt: predecessor.attempt + 1 });
		expect(link.caused_by_event_seq).toBe(paused.event_seq);
		expect(facts(db, "node_run.terminal", predecessor.node_run_id).filter(e => JSON.parse(e.payload_json).status === "interrupted")).toHaveLength(1);
	}
	expect(db.sqlite.prepare("SELECT graph_snapshot_id FROM flow_runs WHERE flow_run_id=?").get(flowRun)).toEqual({ graph_snapshot_id: cut.snapshot_id });
}

// Every applicable interruption case has a normal-close row and an actual process SIGKILL row.
// A failing pre-Continue assertion intentionally prevents executing later contract checks; nothing is skipped or normalized to a Set.
describe("DONE-4-C: host-cut Flow members and pause causes", { timeout: testTime(120_000) }, () => {
	for (const exit of ["close", "kill"] as const) for (const mode of FLOW_RETRY_MODES) {
		it(`${mode}/${exit}: exact ownership, Continue identity and scope`, async () => {
			await withRestartHost(`flow-retry-${mode}-${exit}`, async run => {
				const cut = await cutHost(run, exit);
				const host = await run.startNextHost(call => call.request.provenance?.node_run_id ? ["ai-guard","ai-spawn"].includes(mode) ? {tools:[{tool_call_id:"c_new_done",tool_id:"tool:ai_node.complete",arguments_json:{text:"C new attempt done"}}]} : cancelledReply(call) : { text: "Captain acknowledged." });
				const db = host.db!;
				const flowRun = String(cut.flow_run_id);
				const userOnly = ["user-pending", "user-prepared", "waiting-reply", "user-paused", "protected"].includes(mode);
				const members = userOnly ? [] : mode === "parallel" ? oldNodes(cut).filter(n => ["work", "other"].includes(n.graph_node_id)) : [oldNode(cut)];
				if (mode === "pausing-ts") {
					expect(cut.flow_status).toBe("pausing");
					expect(cut.has_live_ts).toBe(true);
					const epoch = db.sqlite.prepare("SELECT boundary_had_work,end_kind FROM session_runtime_epochs WHERE epoch_id=?").get((cut.epoch as { epoch_id: string }).epoch_id);
					expect(epoch, "pausing Flow with live TypeScript is work even without a Turn or shell").toEqual({ boundary_had_work: 1, end_kind: exit === "close" ? "closed" : "lost" });
					expect(run.model!.requests).toEqual([]);
					return; // This row owns the risk sample; the separate typescript row owns retry identity.
				}
				expect(status(db, flowRun), "host loss parks, never terminalizes, the unfinished Flow").toBe("paused");
				expect(run.model!.requests).toHaveLength(0);
				expect(nodes(db, flowRun)).toHaveLength(oldNodes(cut).length);
				const paused = pause(db, flowRun);
				if (mode === "user-paused") expect(paused.payload).toMatchObject({ reason: "user_pause" });
				else if (mode === "protected") {
					const protection = facts(db, "flow_run.work_protected", flowRun).at(-1)!;
					expect(paused.payload.reason).toBe(JSON.parse(protection.payload_json).reason);
					expect(paused.fact.caused_by_event_seq).toBeGreaterThanOrEqual(protection.event_seq);
				}
				else expect(paused.payload).toEqual({ reason: "host_reopen", epoch_id: (cut.epoch as { epoch_id: string }).epoch_id, retry_node_run_ids: members.map(n => n.node_run_id) });
				expect(readFlowRunPauseFactsSync(db, flowRun)).toEqual({ ...paused.payload, pause_event_seq: paused.fact.event_seq,
					caused_by_event_seq: paused.fact.caused_by_event_seq, is_host_reopen: paused.payload.reason === "host_reopen" });
				expect(readFlowRunReopenRetryFactsSync(db, flowRun)).toEqual(members.map(n => ({ old_node_run_id:n.node_run_id,
					graph_node_id:n.graph_node_id,attempt:n.attempt,epoch_id:(cut.epoch as {epoch_id:string}).epoch_id,
					pause_event_seq:paused.fact.event_seq,reason:"host_reopen" })));
				const retainedTools = (cut.tools as Array<{ tool_invocation_id: string }>).map(tool =>
					db.sqlite.prepare("SELECT * FROM tool_invocations WHERE tool_invocation_id=?").get(tool.tool_invocation_id));
				const eventCount = db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get();
				pause(db, flowRun); pause(db, flowRun); // behavioral reads must not append provenance
				expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual(eventCount);
				expect(links(db, flowRun)).toEqual([]);
				expectPreservedResults(db, cut);
				if (mode === "protected") {
					const before = nodes(db, flowRun);
					expect(await resumeFlowRunCommand(host.context!, control(flowRun, "c_cap_refused"))).not.toMatchObject({ status: "completed" });
					expect(nodes(db, flowRun)).toEqual(before);
					expect(links(db, flowRun)).toEqual([]);
					return;
				}
				// Retry real shell nodes without hanging this host; the original host was already fenced/closed.
				writeFileSync(join(run.workspaceRoot, "c-shell-release"), "release for the explicit new attempt");
				expect(await resumeFlowRunCommand(host.context!, control(flowRun, "c_continue"))).toMatchObject({ status: "completed" });
				expectLinks(db, flowRun, cut, members, paused.fact);
				expect(readFlowRunReopenRetryFactsSync(db, flowRun)).toEqual([]);
				expect(readFlowRunPauseFactsSync(db, flowRun)).toBeUndefined();
				if (["model", "run", "visit", "teammate", "ai-tool", "ai-guard", "ai-spawn", "reply-cut", "mixed", "parallel"].includes(mode)) {
					await until(() => run.model!.requests.filter(r => r.request.provenance?.node_run_id).length === members.length, "only host-cut members get fresh model requests");
					for (const call of run.model!.requests.filter(r => r.request.provenance?.node_run_id)) {
						const frame = mode === "visit" ? VISIT_FRAME : RUN_FRAME;
						const text = call.request.input.map(item => item.text ?? "").join("\n");
						expect(text.split(frame)).toHaveLength(2);
						expect(text).toContain(FLOW_RETRY_TASK);
						expect(text).toContain("C-ORIGINAL-INPUT");
						expect(text).not.toContain(INTERRUPT_FRAME);
						const predecessor = members.find(n => n.graph_node_id === nodes(db, flowRun).find(n => n.node_run_id === call.request.provenance?.node_run_id)?.graph_node_id)!;
						const previous = oldRequests(cut).filter(r => r.node_run_id === predecessor.node_run_id).at(-1)!;
						if (mode === "visit") { expect(call.request.provenance?.conversation_id).not.toBe(previous.conversation_id); expect(text).not.toContain(FLOW_RETAINED_REPLY); }
						else expect(call.request.provenance?.conversation_id).toBe(previous.conversation_id);
						if (["run", "teammate"].includes(mode)) expect(text).toContain(FLOW_RETAINED_REPLY);
					}
				}
				if (mode === "mixed" || ["user-pending", "user-prepared", "waiting-reply", "user-paused"].includes(mode)) {
					const original = oldNode(cut, mode === "mixed" ? "user" : "work");
					const request = oldRequests(cut).find(r => r.node_run_id === original.node_run_id)!;
					expect(nodes(db, flowRun).filter(n => n.graph_node_id === original.graph_node_id)).toEqual([expect.objectContaining({ node_run_id: original.node_run_id, attempt: original.attempt })]);
					expect(readConversationRoomSync(db, request.conversation_id)).toMatchObject({ kind: "waiting_reply" });
					expect(run.model!.requests.filter(r => r.request.provenance?.node_run_id === original.node_run_id)).toEqual([]);
					if (mode !== "mixed") {
						await submitAINodeMessageCommand(host.context!, { nodeRunId: original.node_run_id, messageText: "C-REAL-REPLY-AFTER-CONTINUE", clientCommandId: "c_final_reply", requestedBy: { actorId: "actor_captain" } });
						await until(() => run.model!.requests.some(r => r.request.provenance?.node_run_id === original.node_run_id), "only the real user reply opens a Turn");
						const input = JSON.stringify(run.model!.requests.find(r => r.request.provenance?.node_run_id === original.node_run_id)!.request.input);
						if (mode === "user-pending" && exit === "kill") expect(input.split(INTERRUPT_FRAME)).toHaveLength(2);
						expect(input).not.toContain(RUN_FRAME);
					}
				}
				if (mode === "mixed") {
					expect(db.sqlite.prepare("SELECT * FROM input_requests ORDER BY rowid").all()).toEqual(cut.questions);
					expect(readFileSync(join(run.workspaceRoot, "c-done-count"), "utf8")).toBe("ONCE\n");
				}
				if (["shell","tool","typescript","guard","decision","ai-guard","ai-spawn"].includes(mode)) await until(() => status(db, flowRun) === "succeeded", "explicit retry finishes before repeat Continue");
				// Execution may finish concurrently; repeated Continue must preserve identities and links.
				const identities = () => nodes(db, flowRun).map(({ node_run_id: nodeRunId, graph_node_id: graphNodeId, attempt }) => ({ node_run_id: nodeRunId, graph_node_id: graphNodeId, attempt }));
				const after = identities();
				await resumeFlowRunCommand(host.context!, control(flowRun, "c_continue_again"));
				expect(identities()).toEqual(after);
				expectLinks(db, flowRun, cut, members, paused.fact);
				expectPreservedResults(db, cut);
				for (const [index, tool] of (cut.tools as Array<{ tool_invocation_id: string }>).entries())
					expect(db.sqlite.prepare("SELECT * FROM tool_invocations WHERE tool_invocation_id=?").get(tool.tool_invocation_id)).toEqual(retainedTools[index]);
				for (const member of members) expect(db.sqlite.prepare("SELECT * FROM node_results WHERE node_run_id=?").get(member.node_run_id)).toBeNull();
				run.assertSound();
			});
		});
	}

	for (const exit of ["close", "kill"] as const) it(`question answered while paused/${exit}: original request and attempt survive beside the retry`, async () => {
		await withRestartHost(`flow-retry-mixed-${exit}`, async run => {
			const cut = await cutHost(run, exit);
			const question = oldNode(cut, "question");
			const host = await run.startNextHost(call => call.request.provenance?.node_run_id === question.node_run_id
				? { tools: [{ tool_call_id: "c_answer_done", tool_id: "tool:ai_node.complete", arguments_json: { text: "C original question answered" } }] } : cancelledReply(call));
			const db = host.db!;
			const flowRun = String(cut.flow_run_id);
			expect(status(db, flowRun)).toBe("paused");
			const pending = (cut.questions as Array<{ input_request_id: string }>)[0]!;
			expect(await answerInputRequestCommand(host.context!, { inputRequestId: pending.input_request_id, answer: "Use A", clientCommandId: "c_paused_answer", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			expect(status(db, flowRun)).toBe("paused");
			expect(run.model!.requests).toEqual([]);
			const answered = db.sqlite.prepare("SELECT * FROM input_requests ORDER BY rowid").all();
			const paused = pause(db, flowRun).fact;
			await resumeFlowRunCommand(host.context!, control(flowRun, "c_answered_continue"));
			await until(() => run.model!.requests.filter(r => r.request.provenance?.node_run_id === question.node_run_id).length === 1, "one answer request uses the same question attempt");
			expectLinks(db, flowRun, cut, [oldNode(cut)], paused);
			expect(nodes(db, flowRun).filter(n => n.graph_node_id === "question")).toEqual([expect.objectContaining({ node_run_id: question.node_run_id, attempt: question.attempt })]);
			const questionCall = run.model!.requests.find(r => r.request.provenance?.node_run_id === question.node_run_id)!;
			expect(JSON.stringify(questionCall.request.input)).toContain("Use A");
			expect(JSON.stringify(questionCall.request.input)).not.toContain(RUN_FRAME);
			expect(db.sqlite.prepare("SELECT * FROM input_requests ORDER BY rowid").all()).toEqual(answered);
			expectPreservedResults(db, cut);
		});
	});

	for (const exit of ["close", "kill"] as const) for (const competition of ["two-continue", "stop-first", "continue-stop", "second-reopen", "unconsumed-reopen", "budget-rollback", "budget-interrupt-rollback"] as const) {
		it(`${competition}/${exit}: one atomic successor group, no resurrected Flow`, async () => {
			await withRestartHost(`flow-retry-${competition === "budget-interrupt-rollback" ? "budget-interrupt" : competition === "budget-rollback" ? "budget" : "parallel"}-${exit}`, async run => {
				const cut = await cutHost(run, exit);
				const host = await run.startNextHost(call => cancelledReply(call));
				const db = host.db!;
				const flowRun = String(cut.flow_run_id);
				expect(status(db, flowRun)).toBe("paused");
				const paused = pause(db, flowRun).fact;
				const members = oldNodes(cut).filter(n => ["work", "other"].includes(n.graph_node_id));
				if (competition === "unconsumed-reopen") {
					await host.close(); run.host = undefined;
					const third = await run.startNextHost(call => cancelledReply(call));
					expect(status(third.db!, flowRun)).toBe("paused");
					expect(pause(third.db!, flowRun).fact.event_seq).toBe(paused.event_seq);
					expect(pause(third.db!, flowRun).payload.retry_node_run_ids).toEqual(members.map(n => n.node_run_id));
					expect(links(third.db!, flowRun)).toEqual([]);
					expect(run.model!.requests).toEqual([]);
				} else if (competition === "budget-rollback" || competition === "budget-interrupt-rollback") {
					const before = nodes(db, flowRun);
					const interrupted = db.sqlite.prepare("SELECT * FROM events WHERE event_type='conversation.interrupt_cleanup_observed' ORDER BY event_seq").all();
					if (competition === "budget-interrupt-rollback") expect(interrupted.length).toBeGreaterThan(0);
					expect(await resumeFlowRunCommand(host.context!, control(flowRun, "c_insufficient_group_budget"))).not.toMatchObject({ status: "completed" });
					expect(nodes(db, flowRun)).toEqual(before);
					expect(links(db, flowRun)).toEqual([]);
					expect(status(db, flowRun)).toBe("paused");
					expect(db.sqlite.prepare("SELECT * FROM events WHERE event_type='conversation.interrupt_cleanup_observed' ORDER BY event_seq").all()).toEqual(interrupted);
				} else if (competition === "stop-first") {
					await cancelFlowRunCommand(host.context!, control(flowRun, "c_stop_first"));
					await resumeFlowRunCommand(host.context!, control(flowRun, "c_too_late"));
					expect(links(db, flowRun)).toEqual([]);
					expect(status(db, flowRun)).toBe("cancelled");
				} else {
					await Promise.all([resumeFlowRunCommand(host.context!, control(flowRun, "c_race_one")), competition === "continue-stop"
						? cancelFlowRunCommand(host.context!, control(flowRun, "c_race_stop")) : resumeFlowRunCommand(host.context!, control(flowRun, "c_race_two"))]);
					expectLinks(db, flowRun, cut, members, paused);
					if (competition === "continue-stop") { expect(status(db, flowRun)).toBe("cancelled"); await resumeFlowRunCommand(host.context!, control(flowRun, "c_after_stop")); expectLinks(db, flowRun, cut, members, paused); }
					if (competition === "second-reopen") {
						await until(() => run.model!.requests.length === 2, "both successors really enter work before closing again");
						const successors = links(db, flowRun).map(l => l.subject_id);
						await host.close(); run.host = undefined;
						const third = await run.startNextHost(call => cancelledReply(call));
						expect(status(third.db!, flowRun)).toBe("paused");
						expect(pause(third.db!, flowRun).payload.retry_node_run_ids).toEqual(successors);
						expect(run.model!.requests).toEqual([]);
					}
				}
			});
		});
	}
	for (const exit of ["close", "kill"] as const) it(`Flow Stop already won/${exit}: terminal history never becomes paused or retryable`, async () => {
		await withRestartHost(`flow-retry-stopped-${exit}`, async run => {
			const cut = await cutHost(run, exit);
			expect(cut.flow_status).toBe("cancelled");
			const host = await run.startNextHost(call => cancelledReply(call));
			const db = host.db!;
			const flowRun = String(cut.flow_run_id);
			expect(status(db, flowRun)).toBe("cancelled");
			expect(nodes(db, flowRun)).toEqual(cut.nodes);
			expect(facts(db, "flow_run.paused", flowRun)).toEqual([]);
			expect(links(db, flowRun)).toEqual([]);
			await resumeFlowRunCommand(host.context!, control(flowRun, "c_stopped_not_continuable"));
			expect(status(db, flowRun)).toBe("cancelled");
			expect(nodes(db, flowRun)).toEqual(cut.nodes);
			expect(run.model!.requests).toEqual([]);
		});
	});


	for (const scope of ["run", "visit"] as const) for (const next of ["interrupt", "reply"] as const) {
		it(`${scope}/${next}: host retry report belongs only to the first Turn of the new attempt`, async () => {
			await withRestartHost(`flow-retry-${scope}-kill`, async run => {
				const cut = await cutHost(run, "kill");
				let firstTurn: string | undefined;
				const host = await run.startNextHost(call => {
					if (!call.request.provenance?.node_run_id) return { text: "Captain acknowledged." };
					firstTurn ??= call.turnId!;
					return next === "interrupt" && call.turnId === firstTurn ? cancelledReply(call) : { text: "The task is still open." };
				});
				const db = host.db!, flowRun = String(cut.flow_run_id);
				await resumeFlowRunCommand(host.context!, control(flowRun, "c_opening_continue"));
				await until(() => run.model!.requests.some(call => Boolean(call.request.provenance?.node_run_id)), "new attempt first request");
				const first = run.model!.requests.find(call => call.request.provenance?.node_run_id)!;
				const nodeRunId = first.request.provenance!.node_run_id!, conversationId = first.request.provenance!.conversation_id!;
				const frame = scope === "visit" ? VISIT_FRAME : RUN_FRAME;
				expect(first.request.input.map(item => item.text ?? "").join("\n").split(frame)).toHaveLength(2);
				if (next === "interrupt") expect(await postConversationPauseRoute(host.context!,
					{ sessionId: host.context!.sessionId, conversationId },
					{ client_command_id: "c_opening_interrupt", payload: { expected_turn_id: first.turnId!, requested_by: { actor_id: "actor_captain" } } },
				)).toMatchObject({ body: { status: "completed" } });
				await until(() => readConversationRoomSync(db, conversationId).kind === "waiting_reply", "new attempt waits for the real user reply");
				expect(await submitAINodeMessageCommand(host.context!, { nodeRunId, messageText: "C-FOLLOW-UP-AFTER-RETRY",
					clientCommandId: "c_opening_reply", requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "accepted" });
				await until(() => run.model!.requests.some(call => call.request.provenance?.node_run_id === nodeRunId && call.turnId !== first.turnId), "same attempt later Turn requests the model");
				const later = run.model!.requests.find(call => call.request.provenance?.node_run_id === nodeRunId && call.turnId !== first.turnId)!;
				expect(later.request.provenance?.conversation_id).toBe(conversationId);
				const text = later.request.input.map(item => item.text ?? "").join("\n");
				expect.soft(text).not.toContain(frame);
				const interrupted = "[Runtime report, not a user message] The user interrupted your previous Turn on this task before it finished.";
				if (next === "interrupt") expect(text.split(interrupted)).toHaveLength(2);
				else expect(text).not.toContain(interrupted);
				expect(text).toContain("C-FOLLOW-UP-AFTER-RETRY");
				expect(text).toContain(FLOW_RETRY_TASK);
				expect(nodes(db, flowRun).filter(node => node.graph_node_id === "work")).toHaveLength(2);
				run.assertSound();
			});
		});
	}

	for (const scope of ["run","visit"] as const) for (const boundary of ["provider-retry","compaction-retry"] as const)
	it(`${scope}/${boundary}: the same transient frame survives waiting and the next work request exactly once`,async()=>{
		await withRestartHost(`flow-retry-${scope}-kill`,async run=>{
			const cut=await cutHost(run,"kill"); let workCalls=0,compactCalls=0;
			const isCompact=(call: {request:{input:Array<{provenance?:{ref?:string}}>}})=>call.request.input.some(item=>item.provenance?.ref==="context-compaction-request");
			const host=await run.startNextHost(call=>{
				if(!call.request.provenance?.node_run_id) return {text:"Captain acknowledged."};
				if(isCompact(call)) {
					compactCalls++;
					if(compactCalls===1) return {events:[{kind:"failed",error:{code:"provider_unavailable",message:"C checkpoint retry wait",retryable:true,retry_after_ms:2000}}]};
					return {text:"The original task and upstream input remain authoritative. One seed command completed."};
				}
				workCalls++;
				if(boundary==="provider-retry" && workCalls===1) return {events:[{kind:"failed",error:{code:"provider_unavailable",message:"C actual provider retry",retryable:true,retry_after_ms:2000}}]};
				if(boundary==="compaction-retry" && workCalls<=2) return {tools:[{tool_call_id:`c_checkpoint_seed_${workCalls}`,tool_id:"tool:shell.exec",arguments_json:{command:"printf 'C-CHECKPOINT-%08000d' 42"}}]};
				if(boundary==="compaction-retry" && workCalls===3) return {fail:{code:"provider_context_length",message:"C actual checkpoint needed"}};
				return {tools:[{tool_call_id:"c_retry_done",tool_id:"tool:ai_node.complete",arguments_json:{text:"C retry completed"}}]};
			});
			const db=host.db!,flowRun=String(cut.flow_run_id);
			expect(await resumeFlowRunCommand(host.context!,control(flowRun,"c_frame_continue"))).toMatchObject({status:"completed"});
			const retryWaiting=()=>Boolean(db.sqlite.prepare("SELECT 1 FROM events WHERE event_type='turn.model_retry_updated' AND json_extract(payload_json,'$.phase')='waiting'").get());
			await until(()=>retryWaiting() || ["failed","succeeded"].includes(status(db,flowRun)),"actual retry wait or explicit terminal failure");
			expect(retryWaiting(), "the scenario must actually cross a retry waiting boundary").toBe(true);
			await until(()=>status(db,flowRun)==="succeeded","the retry and any real checkpoint complete the new attempt");
			const calls=run.model!.requests.filter(call=>call.request.provenance?.node_run_id);
			const frame=scope==="visit"?VISIT_FRAME:RUN_FRAME;
			const work=calls.filter(call=>!isCompact(call));
			expect(work).toHaveLength(boundary==="provider-retry"?2:4);
			for(const call of work) expect(call.request.input.map(item=>item.text??"").join("\n").split(frame)).toHaveLength(2);
			if(boundary==="compaction-retry") {
				const compact=calls.filter(isCompact); expect(compact).toHaveLength(2);
				expect(compact[1]!.request.input).toEqual(compact[0]!.request.input);
				for(const call of compact) expect(call.request.input.map(item=>item.text??"").join("\n").split(frame).length).toBeLessThanOrEqual(2);
			}
			expect(db.sqlite.prepare("SELECT 1 FROM conversation_items WHERE text_body LIKE '%This is a new attempt at the same task.%'").all()).toEqual([]);
		});
	});

});
