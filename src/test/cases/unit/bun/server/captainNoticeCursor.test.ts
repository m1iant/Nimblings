import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { createModelRequestGate, requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { waitUntil } from "../../../../support/common/wait";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { describe, expect, it } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { readNoticeWakeForGraphWait, toldFromWaitResults } from "../../../../../server/captain/captainFlowRunWait";
import { applyQueuedCommand, materializeToolResult, readNormalizedToolResultItemSync, startTurn, submitCommand, terminalizeTurn } from "../../../../../storage";
import { createDeterministicClock, createDeterministicIdSource, createGraphFixtureBuilder } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendRunningModelToolFixture, completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";

// The settled graph.run result owns the cursor. Re-reading facts has no volatile side effects.
describe("a queued runtime notice is reported once across graph.run waits", () => {
	it.each([false, true])("rebuilds the cursor from a settled result (Artifact=%s), including a later reply", async (artifact) => {
		const db = await openTempSessionDb();
		const clock = createDeterministicClock({ now: "2030-01-01T00:00:00.000Z", step_ms: 1 });
		await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
		const context = createProviderBackedCaptainGraphGeneratorAppServerContext({ db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
			modelAdapters: [new FakeProviderAdapter()], ids: createDeterministicIdSource("notice-cursor-graph"), now: () => clock.tick(),
			model: { provider_id: "fake", model_id: "unused" }, graphGeneratorModel: { provider_id: "fake", model_id: "unused" } });
		await context.agentRuntime?.stop();
		const input = (turnId: string) => {
			const accepted = submitCommand(db, { command_type: "captain.send_message", client_command_id: `input_${turnId}`,
				conversation_id: "conversation_captain", input: { text: "Read notice results." }, now: clock.tick() });
			if (accepted.kind !== "accepted") throw new Error(`Input not accepted: ${accepted.kind}`);
			applyQueuedCommand(db, accepted.command.command_id, { turn_id: turnId }, clock.tick());
			startTurn(db, turnId, clock.tick());
		};
		const reply = async (turnId: string, call: string, toolId: string, args: Record<string, string | number>) => {
			const provenance = { session_id: db.session.session_id, actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: turnId, model_call_id: `model_${call}` };
			await appendRunningModelToolFixture(db, { model_call_id: provenance.model_call_id, model_tool_call_id: call,
				tool_invocation_id: call, tool_id: toolId, arguments_json: args, provenance, occurred_at: clock.tick(), append_tool_started: toolId === "tool:graph.run" });
			return provenance;
		};
		try {
			input("turn_old");
			const args = { delay_seconds: 60, note: "older Turn's background check" };
			const provenance = await reply("turn_old", "old_reminder", "tool:captain.reminder_set", args);
			await context.toolInvocationService!.invokeModelToolCall({ tool_call: { tool_call_id: "old_reminder", tool_id: "tool:captain.reminder_set", arguments_json: args }, surface: "captain_agent_tool_call", provenance });
			startTurn(db, "turn_old", clock.tick());
			terminalizeTurn(db, { turn_id: "turn_old", status: "completed", terminal_at: clock.tick() });
			input("turn_current");
			expect(checkCaptainReminders({ ...context, now: () => "2030-01-01T00:02:00.000Z" })).toHaveLength(1);
			const queued = db.sqlite.prepare("SELECT command_id FROM commands WHERE status='queued' AND command_type='captain.send_message'").all() as { command_id: string }[];
			expect(queued).toHaveLength(1);
			await reply("turn_current", "graph_first", "tool:graph.run", { graph_id: "graph_wait" });
			const first = readNoticeWakeForGraphWait(db, "turn_current");
			expect(first?.wake).toEqual({ reason: "runtime_notice", delivery_target: "captain_queue" });
			expect([...first!.reported]).toEqual(queued.map(row => row.command_id));
			// Merely reading does not take the notice away from the real pending wait.
			expect([...readNoticeWakeForGraphWait(db, "turn_current")!.reported]).toEqual([...first!.reported]);
			completeTestModelToolInvocation(db, { tool_invocation_id: "graph_first", outcome: "success", terminal_at: clock.tick(),
				tool_result: { ok: true, summary: "A queued notice needs Captain.", structured: { wake_reason: "runtime_notice", execution_phase: "execution",
					reported_notice_commands: [...first!.reported], ...(artifact ? { retained_evidence: "x".repeat(2 * 1024 * 1024) } : {}) } } });
			const stored = db.sqlite.prepare("SELECT item.json_body FROM tool_invocations tool JOIN conversation_items item ON item.item_id=tool.result_item_id WHERE tool.tool_invocation_id='graph_first'").get() as { json_body: string | null };
			expect(stored.json_body === null).toBe(artifact);
			expect([...toldFromWaitResults(db, "turn_current")]).toEqual(queued.map(row => row.command_id));
			expect(readNoticeWakeForGraphWait(db, "turn_current")).toBeUndefined();
			startTurn(db, "turn_current", clock.tick());
			await reply("turn_current", "graph_second", "tool:graph.run", { graph_id: "graph_wait_again" });
			expect(readNoticeWakeForGraphWait(db, "turn_current")).toBeUndefined();
			// The command itself remains queued: its application belongs to a later Turn.
			expect(db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(queued[0]!.command_id)).toEqual({ status: "queued" });
		} finally { await context.agentRuntime?.stop(); }
	});
});

// Unlike the decoding cases above, this crosses both real foreground waits and their persisted results.
it("a later foreground graph.run stays waiting when the same notice is still queued", async () => {
	const first = createModelRequestGate(), afterFirst = createModelRequestGate();
	let runningTurn: string | undefined;
	let reminderSet = false;
	await withAsyncKeepWorld({ tag: "cursor-two-real-graph-waits", script: async call => {
		if (!reminderSet) {
			reminderSet = true;
			return { tools: [{ tool_call_id: "cursor_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "cursor notice" } }] };
		}
		if (!runningTurn && call.turnRequest === 1 && call.request.input.some(item => JSON.stringify(item).includes("RUN-CURSOR-GRAPHS"))) runningTurn = call.turnId;
		if (call.turnId !== runningTurn) return { text: "Noted." };
		if (call.turnRequest === 1) await first.wait(call.request);
		if (call.turnRequest === 2) { await afterFirst.wait(call.request); return { tools: [requestCheckpoint("cursor_checkpoint")] }; }
		if (call.turnRequest === 1 || call.turnRequest === 3) return { tools: [{ tool_call_id: `cursor_run_${call.turnRequest}`, tool_id: "tool:graph.run",
			arguments_json: { graph_id: testGraphIdForVersion("cursor_version"), graph_version_id: "cursor_version" } }] };
		return { text: "Both runs finished." };
	} }, async world => {
		const runs = () => world.db.sqlite.prepare("SELECT tool_invocation_id,result_item_id FROM tool_invocations WHERE tool_id='tool:graph.run' ORDER BY rowid").all() as { tool_invocation_id: string; result_item_id: string | null }[];
		const graph = createGraphFixtureBuilder().start("start").inputNode("question", { prompt: "Continue this run?" }).end("end")
			.edge("in", "start", "question").edge("out", "question", "end").build();
		await persistCompiledGraph(world.db, "cursor_version", graph);
		const answer = async () => {
			await waitUntil(() => Boolean(world.db.sqlite.prepare("SELECT 1 FROM input_requests WHERE status='pending'").get()), "real graph question");
			const pending = world.db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string };
			expect(await world.context.executionControlService!.answerInputRequest({ inputRequestId: pending.input_request_id, answer: "Continue",
				clientCommandId: `cursor_answer_${pending.input_request_id}`, requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			const flowRun = world.db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY rowid DESC LIMIT 1").get() as { flow_run_id: string };
			await world.context.flowRuntimeService!.kick({ flowRunId: flowRun.flow_run_id });
		};
		try {
			await world.sendCaptain("SET-CURSOR-REMINDER");
			const submitted = world.sendCaptain("RUN-CURSOR-GRAPHS");
			await first.entered;
			const due = (world.db.sqlite.prepare("SELECT due_at FROM reminders").get() as { due_at: string }).due_at;
			world.clock.set(due);
			expect(checkCaptainReminders(world.context)).toHaveLength(1);
			const notice = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE status='queued'").get() as { command_id: string };
			expect(notice).toBeTruthy();
			first.release();
			await afterFirst.entered;
			const result = materializeToolResult(world.db, readNormalizedToolResultItemSync(world.db, runs()[0]!.result_item_id!));
			expect(result.structured).toMatchObject({ wake_reason: "runtime_notice", delivery_target: "captain_queue", reported_notice_commands: [notice.command_id] });
			await answer();
			await waitUntil(() => Boolean(world.db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE status='succeeded'").get()), "first Flow ended");
			afterFirst.release();
			await waitUntil(() => runs().length === 2 && Boolean(world.db.sqlite.prepare("SELECT 1 FROM input_requests WHERE status='pending'").get()), "second foreground graph wait");
			// This is a running tool wait, not a held model reply. The old notice is still there.
			await new Promise(resolve => setTimeout(resolve, 200));
			expect(runs()[1]!.result_item_id).toBeNull();
			expect(world.db.sqlite.prepare("SELECT status FROM commands WHERE command_id=?").get(notice.command_id)).toEqual({ status: "queued" });
			await answer();
			expect((await submitted).body).toMatchObject({ status: "completed" });
			const terminal = materializeToolResult(world.db, readNormalizedToolResultItemSync(world.db, runs()[1]!.result_item_id!));
			expect(terminal.structured).toMatchObject({ execution_phase: "terminal", status: "succeeded" });
		} finally { first.release(); afterFirst.release(); }
	});
});
