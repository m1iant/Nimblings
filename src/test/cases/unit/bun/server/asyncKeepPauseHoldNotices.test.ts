import { requestCheckpoint } from "../../../../support/fixtures/server/modelRequestGate.support";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { readSessionPage } from "../../../../../server";
import { answerInputRequestCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";

// WP19 / REFACTOR-ASYNC-20261113, rework-keep-3 section 4.3–4.4.
// Only model replies are scripted. Real shell exits / Flow ends produce the notices; world.finish checks every store.
type SourceKind = "command" | "flow";
type NoticeSource = { kind: SourceKind; id: string };
type Item = Awaited<ReturnType<AsyncKeepWorld["items"]>>[number];
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 15_000, intervalMs: 10 });
const tool = (id: string, toolId: string, args: Record<string, unknown>): ModelToolCall => ({ tool_call_id: id, tool_id: toolId, arguments_json: args as ModelToolCall["arguments_json"] });
const requestItem = (call: KeepRequest, itemId: string) => call.request.input.find((item) => item.provenance?.ref === itemId);
const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
async function idle(world: AsyncKeepWorld) { await world.waitForCaptainIdle(); await world.waitForAgentsIdle(); }
function queue(world: AsyncKeepWorld) {
	const response = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: "conversation:conversation_captain" });
	if (response.body.status !== "ok") throw new Error(JSON.stringify(response.body));
	return response.body;
}
async function queueAction(world: AsyncKeepWorld, action: "hold" | "release") {
	expect(await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: { queue_scope: "conversation:conversation_captain", expected_snapshot_event_seq: queue(world).snapshot_event_seq, requested_by: requestedBy },
	})).toMatchObject({ http_status: 200, body: { status: "completed" } });
}
async function sessionControl(world: AsyncKeepWorld, action: "pause" | "continue", sequence: number) {
	expect(await postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } },
	})).toMatchObject({ http_status: 200, body: { status: "completed" } });
}
async function paused(world: AsyncKeepWorld) {
	await until(async () => {
		const page = await readSessionPage(world.context);
		return page.status === "ok" && page.execution_control?.status === "paused";
	}, "the Session page confirms paused, rather than merely accepting Pause");
}
async function notices(world: AsyncKeepWorld, source: NoticeSource) {
	return (await world.items()).filter((item) => source.kind === "command"
		? item.runtime_notice?.kind === "runtime_notice" && item.runtime_notice.commands.some((command) => command.launching_operation_id === source.id)
		: item.runtime_notice?.kind === "flow_terminal" && item.runtime_notice.flow_run_id === source.id);
}
function expectActualNotice(world: AsyncKeepWorld, notice: Item, source: NoticeSource, turnId: string) {
	const calls = world.model.requests.filter((call) => requestItem(call, notice.item_id));
	expect(calls.length).toBeGreaterThan(0);
	expect(calls.every((call) => call.turnId === turnId)).toBe(true);
	for (const call of calls) {
		const input = requestItem(call, notice.item_id)!;
		expect(input.text).toMatch(/^\[Runtime notice, not a user message\]/);
		expect(input.text).toContain(source.id);
		if (source.kind === "command") {
			expect(input.text).toContain("ended with exit code 0");
			expect(input.text).toContain("Last of stdout:\nCONTROL-RESULT-42");
		} else {
			expect(input.text).toContain("has ended: succeeded.");
			expect(input.text).toContain("FLOW-RESULT-42");
		}
	}
}

/** Both sources wait for a real external action. No notice / tool result is inserted by the test. */
async function prepareSource(world: AsyncKeepWorld, kind: SourceKind) {
	if (kind === "command") {
		const path = (name: string) => join(world.db.session.project_root, name);
		let pid = 0;
		return {
			launch: [tool("background", "tool:shell.exec", { command: "echo $$ > notice.pid; while [ ! -f notice.release ]; do sleep 0.02; done; printf 'CONTROL-RESULT-%s' $((6*7))", mode: "background" })],
			async ready() {
				await until(() => existsSync(path("notice.pid")) && readFileSync(path("notice.pid"), "utf8").trim() !== "", "the real background command starts");
				pid = Number(readFileSync(path("notice.pid"), "utf8").trim());
				expect(keepPidAlive(pid)).toBe(true);
			},
			async finish(): Promise<NoticeSource> {
				const operation = (await world.tools()).find((entry) => entry.tool_id === "tool:shell.exec")!.tool_invocation_id;
				writeFileSync(path("notice.release"), "release");
				await until(() => !keepPidAlive(pid), "the background command physically exits on its own");
				await until(async () => {
					const page = await world.processes();
					return page.status === "ok" && page.processes.some((row) => row.operation_id === operation && row.state === "exited");
				}, "the runtime records this command's normal exit");
				return { kind, id: operation };
			},
		};
	}
	const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").inputNode("ask", { prompt: "FINISH THE NOTICE SOURCE" })
		.typeScriptNode("calculate", { code: "return 'FLOW-RESULT-' + (6 * 7);" }).end("end")
		.edge("in", "start", "ask").edge("calculate", "ask", "calculate").edge("out", "calculate", "end").build());
	const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: world.ids.next("run"), requestedBy: { actorId: "actor_captain" } });
	const flowRunId = started.flowRunId!;
	await world.context.flowRuntimeService!.kick({ flowRunId: flowRunId });
	return {
		launch: [] as ModelToolCall[],
		async ready() { expect((await world.flowRun(flowRunId))?.flow_status).toBe("waiting_input"); },
		async finish(): Promise<NoticeSource> {
			const question = (await world.conversation()).pending_input_requests[0]!;
			expect(await answerInputRequestCommand(world.context, { inputRequestId: question.input_request_id, answer: { text: "GO" }, clientCommandId: world.ids.next("answer"), requestedBy: { actorId: "actor_captain" } })).toMatchObject({ status: "completed" });
			await until(async () => (await world.flowRun(flowRunId))?.flow_status === "succeeded", "the real Flow computes its terminal result");
			return { kind, id: flowRunId };
		},
	};
}

describe("async keep Pause and Hold notice carriers", () => {
	it.each([
		{ cells: "G1/R7", action: "pause", sourceKind: "command" },
		{ cells: "G2/R13", action: "hold", sourceKind: "command" },
		{ cells: "G2/R14", action: "hold", sourceKind: "flow" },
	] as const)("async keep $cells: the $sourceKind ending under $action reaches the original still-open Turn", async ({ action, sourceKind }) => {
		let launch: ModelToolCall[] = [];
		await withAsyncKeepWorld({ tag: `3c-inline-${action}-${sourceKind}`, script: (call) => call.index === 0
			? { tools: launch.length ? launch : [requestCheckpoint("source_checkpoint")] }
			: call.turnRequest === 2 ? { tools: [requestCheckpoint()] } : { text: "RESULT ACKNOWLEDGED" } }, async (world) => {
			const source = await prepareSource(world, sourceKind);
			launch = source.launch;
			const held = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 2);
			const sent = world.sendCaptain("START THE SOURCE AND WAIT INSIDE THIS TURN");
			try {
				await source.ready();
				await held.entered;
				const originalTurn = world.model.requests[0]!.turnId!;
				if (action === "pause") { await sessionControl(world, "pause", 0); held.release(); await paused(world); }
				else await queueAction(world, "hold");
				const ended = await source.finish();
				if (action === "pause") {
					// Captain is intentionally waiting at the paused checkpoint, so joining Captain idle here would deadlock.
					// The held provider reply settled; the runtime is fenced before its checkpoint call.
					await paused(world);
					// Let the settled tool callback and its continuations run, before Continue opens the fence.
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(await notices(world, ended)).toEqual([]);
					expect(world.model.requests).toHaveLength(2);
					await sessionControl(world, "continue", 1);
				}
				held.release();
				await sent; await idle(world);
				const delivered = await notices(world, ended);
				expect(delivered).toHaveLength(1);
				expectActualNotice(world, delivered[0]!, ended, originalTurn);
				if (action === "hold") {
					expect(queue(world).held).toBe(true); // It was delivered while still held, without Release.
					await queueAction(world, "release"); await idle(world);
				}
				// Only after the source ended, the original Turn finished, and any deferred queue work could run.
				const turns = await world.turns();
				expect(turns.map((turn) => ({ id: turn.turn_id, status: turn.status }))).toEqual([{ id: originalTurn, status: "completed" }]);
				expect(turns.filter((turn) => turn.input_item_id === delivered[0]!.item_id)).toEqual([]);
				expect(world.model.requests.every((call) => call.turnId === originalTurn)).toBe(true);
				expect(await notices(world, ended)).toHaveLength(1);
			} finally { held.release(); await world.closeComponents(); await sent; }
		});
	});

	it.each([{ cells: "G2/R13", sourceKind: "command" }, { cells: "G2/R14", sourceKind: "flow" }] as const)("async keep $cells: the $sourceKind notice of a finished Turn waits under Hold and has exactly one input Turn after Release", async ({ sourceKind }) => {
		let launch: ModelToolCall[] = [];
		await withAsyncKeepWorld({ tag: `3c-queued-${sourceKind}`, script: (call) => call.index === 0 && launch.length ? { tools: launch } : { text: "REQUEST FINISHED" } }, async (world) => {
			const source = await prepareSource(world, sourceKind);
			launch = source.launch;
			await world.sendCaptain("START A SOURCE, THEN FINISH THIS TURN");
			await source.ready(); await idle(world);
			const originalTurn = world.model.requests[0]!.turnId!;
			expect((await world.turns())[0]).toMatchObject({ turn_id: originalTurn, status: "completed" });
			await queueAction(world, "hold");
			const ended = await source.finish();
			await until(async () => queue(world).items.length > 0 || (await world.turns()).length > 1, "the ended source reaches the queue, or an incorrectly started notice Turn");
			await idle(world);
			expect((await world.turns()).map((turn) => turn.turn_id)).toEqual([originalTurn]);
			const pending = queue(world);
			expect(pending.held).toBe(true);
			expect(pending.items).toHaveLength(1);
			const input = pending.items[0]!;
			if (input.kind !== "input") throw new Error("The held notice must be an input, not a Run command");
			expect(world.model.requests.flatMap((call) => call.request.input).filter((item) => item.provenance?.ref === input.input_item_id)).toEqual([]);
			await queueAction(world, "release");
			await until(async () => (await world.turns()).some((turn) => turn.input_item_id === input.input_item_id && turn.status === "completed"), "the released notice's actual input Turn completes");
			await idle(world);
			const delivered = await notices(world, ended);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]!.item_id).toBe(input.input_item_id);
			// Counting Turns by their input includes retries that reuse the same notice Item.
			const carriers = (await world.turns()).filter((turn) => turn.input_item_id === input.input_item_id);
			expect(carriers).toHaveLength(1);
			expectActualNotice(world, delivered[0]!, ended, carriers[0]!.turn_id);
			expect(await world.turns()).toHaveLength(2);
			expect(queue(world).items).toEqual([]);
		});
	});
});
