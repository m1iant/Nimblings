import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { postConversationPauseRoute, submitAINodeMessageCommand } from "../../../../../server";
import { cancelFlowRunCommand, pauseFlowRunCommand, resumeFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { prepareSessionRuntimeStartup, readCurrentRuntimeEpochSync, readConversationRoomSync } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { waitUntil } from "../../../../support/common/wait";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";

const isNode = (call: KeepRequest) => Boolean(call.request.provenance?.node_run_id);
const until = (read: () => boolean | Promise<boolean>, why: string) => waitUntil(read, why, { timeoutMs: 5000, intervalMs: 10 });
const room = (w: AsyncKeepWorld, call: KeepRequest) => readConversationRoomSync(w.db, call.request.provenance!.conversation_id!);
const control = (w: AsyncKeepWorld, flowRunId: string) => ({ flowRunId: flowRunId, clientCommandId: w.ids.next("control"), requestedBy: { actorId: "actor_captain" } });
const interrupt = (w: AsyncKeepWorld, call: KeepRequest) => postConversationPauseRoute(w.context,
	{ sessionId: w.context.sessionId, conversationId: call.request.provenance!.conversation_id! },
	{ client_command_id: w.ids.next("interrupt"), payload: { expected_turn_id: call.turnId!, requested_by: { actor_id: "actor_captain" } } });
const reply = (w: AsyncKeepWorld, call: KeepRequest) => submitAINodeMessageCommand(w.context,
	{ nodeRunId: call.request.provenance!.node_run_id!, messageText: "NEW USER DIRECTION", clientCommandId: w.ids.next("reply"), requestedBy: { actorId: "actor_captain" } });
async function finishRun(w: AsyncKeepWorld, run: { flowRunId: string; running: Promise<unknown> }) {
	await cancelFlowRunCommand(w.context, control(w, run.flowRunId));
	await run.running;
}
async function start(w: AsyncKeepWorld, named = true) {
	if (!readCurrentRuntimeEpochSync(w.db)) prepareSessionRuntimeStartup(w.db,w.now());
	const draft = createGraphFixtureBuilder({ contract: { teammate_refs: named ? [{ teammateId: "reviewer" }] : [] } }).start("start")
		.aiNode("worker", { context_mode: "fresh", initial_prompt: "ORIGINAL TASK FRAME", ...(named ? { teammate_ref: { teammateId: "reviewer" } } : {}) })
		.end("end").edge("in", "start", "worker").edge("out", "worker", "end").build();
	const saved = await w.saveGraph(draft);
	const run = await w.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: w.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	if (!run.flowRunId) throw new Error(JSON.stringify(run));
	const running = w.context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
	return { flowRunId: run.flowRunId, running };
}

describe("node Interrupt reopening and cleanup admission", () => {
	for (const named of [true, false]) for (const interrupted of [true, false]) {
		it(`R9 ${named ? "Teammate" : "anonymous"} ${interrupted ? "prepared interrupted" : "completed"}: reopen parks until Continue, then waits without a model request`, async () => {
			await withAsyncKeepWorld({ tag: `node-reopen-${named}-${interrupted}`, teammates: [teammateDefinition("reviewer", "Reviewer")],
				script: () => ({ text: "TASK STILL OPEN" }) }, async w => {
				const held = w.model.holdRequest(isNode);
				const run = await start(w, named);
				const old = await held.entered;
				if (interrupted) await interrupt(w, old);
				held.release();
				await until(() => room(w, old).kind === "waiting_reply", "initial node waits for a reply");
				await run.running;
				await w.reopenRecovered();
				expect((await w.flowRun(run.flowRunId))?.flow_status).toBe("paused");
				expect(w.recovery?.flowRunIds).not.toContain(run.flowRunId);
				expect(w.model.requests).toHaveLength(1);
				expect(await resumeFlowRunCommand(w.context, control(w, run.flowRunId))).toMatchObject({ status: "completed" });
				await w.context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
				expect(room(w, old)).toMatchObject({ kind: "waiting_reply" });
				expect(w.model.requests).toHaveLength(1);
				await reply(w, old);
				await until(() => w.model.requests.length === 2, "only the real reply makes a new request");
				expect(w.model.requests[1]!.request.provenance?.node_run_id).toBe(old.request.provenance!.node_run_id);
			});
		});
	}
	for (const action of ["pause", "reopen"] as const) {
		it(`${action}: unobserved cleanup keeps direct chat blocked; only restart Continue confirms unknown work`, async () => {
			await withAsyncKeepWorld({ tag: `node-pending-${action}`, shell: "foreground", teammates: [teammateDefinition("reviewer", "Reviewer")],
				script: call => call.index === 0 ? { tools: [{ tool_call_id: "shell", tool_id: "tool:shell.exec", arguments_json: { command: "echo ready > entered; while :; do sleep 0.02; done" } }] } : { text: "TASK STILL OPEN" } }, async w => {
				const gate = steerGate();
				const original = w.context.toolInvocationService!.waitForInvocationsToSettle!.bind(w.context.toolInvocationService);
				const spy = vi.spyOn(w.context.toolInvocationService!, "waitForInvocationsToSettle").mockImplementation(async input => { await gate.promise; return original(input); });
				const run = await start(w);
				try {
					await until(() => existsSync(join(w.db.session.project_root, "entered")), "real foreground command starts");
					const old = w.model.requests[0]!;
					await interrupt(w, old);
					if (action === "pause") {
						await pauseFlowRunCommand(w.context, control(w, run.flowRunId));
						expect(room(w, old)).toMatchObject({ kind: "interrupting", interrupt_cleanup: { state: "pending" } });
						expect(JSON.stringify(await w.sendTeammate("reviewer", "KEEP THIS DRAFT"))).toContain("interrupt_cleanup_pending");
						expect(await reply(w, old)).toMatchObject({ status: "failed", error: { code: "interrupt_cleanup_pending" } });
					} else {
						const copy = await w.snapshotAndRecover(() => ({ text: "TASK STILL OPEN" }));
						expect((await copy.flowRun(run.flowRunId))?.flow_status).toBe("paused");
						expect(copy.recovery?.flowRunIds).not.toContain(run.flowRunId);
						expect(room(copy, old)).toMatchObject({ kind: "interrupting", interrupt_cleanup: { state: "blocked", error_codes: ["interrupt_host_restarted"] } });
						expect(JSON.stringify(await copy.sendTeammate("reviewer", "TOO EARLY"))).toContain("interrupt_cleanup_pending");
						expect(await resumeFlowRunCommand(copy.context, control(copy, run.flowRunId))).toMatchObject({ status: "completed" });
						await copy.context.flowRuntimeService!.kick({ flowRunId: run.flowRunId });
						expect(room(copy, old)).toMatchObject({ kind: "waiting_reply", waiting_reason: "user_interrupt" });
						expect(copy.model.requests).toHaveLength(0);
						await reply(copy, old);
						await until(() => copy.model.requests.length === 1, "restart confirmation still needs the real user reply");
						const input = JSON.stringify(copy.model.requests[0]!.request.input);
						expect(input).toContain("ORIGINAL TASK FRAME");
						expect(input).toContain("After the host restarted, the user chose Continue; the outcome of the interrupted work was not verified.");
						expect(input).not.toContain("were stopped");
					}
				} finally { gate.release(); spy.mockRestore(); await finishRun(w, run); }
			});
		});
	}
	it("a still-ending handler remains pending and is observed again automatically, without a second Interrupt", async () => {
		await withAsyncKeepWorld({ tag: "node-slow-cleanup", shell: "foreground", script: call => call.index === 0
			? { tools: [{ tool_call_id: "shell", tool_id: "tool:shell.exec", arguments_json: { command: "echo ready > entered; while :; do sleep 0.02; done" } }] } : { text: "TASK STILL OPEN" } }, async w => {
			const gate = steerGate(); let reads = 0;
			const original = w.context.toolInvocationService!.waitForInvocationsToSettle!.bind(w.context.toolInvocationService);
			const spy = vi.spyOn(w.context.toolInvocationService!, "waitForInvocationsToSettle").mockImplementation(async input => {
				reads++; if (reads === 1) return { pending: [...input.toolInvocationIds], unavailable: [] };
				await gate.promise; return original(input);
			});
			const run = await start(w, false);
			try {
				await until(() => existsSync(join(w.db.session.project_root, "entered")), "foreground command starts");
				const old = w.model.requests[0]!; await interrupt(w, old);
				await until(() => reads > 0, "cleanup observed the still-ending handler");
				await Promise.resolve(); await Promise.resolve();
				expect(room(w, old)).toMatchObject({ kind: "interrupting", interrupt_cleanup: { state: "pending" } });
				gate.release();
				await until(() => room(w, old).kind === "waiting_reply", "real settlement automatically prepares the interrupted node");
				expect(w.model.requests).toHaveLength(1);
			} finally { gate.release(); spy.mockRestore(); await finishRun(w, run); }
		});
	});
});
