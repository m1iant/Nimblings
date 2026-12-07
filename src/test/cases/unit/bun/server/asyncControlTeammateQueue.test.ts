import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInMemoryServerPushBus, postSessionStopRoute } from "../../../../../server";
import { postAINodeMessageRoute } from "../../../../../server/conversations/aiNodeCommandHandlers";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { readConversationPage } from "../../../../../server/conversations/conversationPages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { type QueueManagementAction } from "../../../../../server/conversations/queueRouteContracts";
import { postQueueRunNowRoute } from "../../../../../server/conversations/interruptCommandHandlers";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { createSidebarNimbling, isNoticeInputItemSync, listSessionStopActionsSync, materializeQueuedAgentDirectMessages, readTeammateNoticeTurnBudgetSync, readCommandByClientIdSync, readCommandQueueStateSync, submitAgentDirectMessage, submitCommand, submitQueueManagementCommand } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import { createKeepShellStopControl, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { testTime } from "../../../../support/common/testTime";

const TEAMMATE = "queue-teammate";
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000 });
const teammates = [teammateDefinition(TEAMMATE, "Answer the person.")];
const owner = (world: AsyncKeepWorld) => world.teammates.get(TEAMMATE)!;
const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
function page(world: AsyncKeepWorld, conversationId = owner(world).conversationId) {
	const result = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${conversationId}` }).body;
	if (result.status !== "ok") throw new Error(JSON.stringify(result));
	return result;
}
function queue(world: AsyncKeepWorld, action: QueueManagementAction, fields: Record<string, unknown> = {}, conversationId = owner(world).conversationId) {
	return postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: { queue_scope: `conversation:${conversationId}`, expected_snapshot_event_seq: page(world, conversationId).snapshot_event_seq, requested_by: requestedBy, ...fields },
	});
}
const control = (world: AsyncKeepWorld, action: "pause" | "continue", sequence: number) => postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, {
	client_command_id: world.ids.next(action), payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } },
});
async function send(world: AsyncKeepWorld, text: string, clientId = world.ids.next("direct")) {
	return JSON.parse((await world.sendTeammate(TEAMMATE, text, clientId)).body) as { status: string; turn_id?: string; item_id?: string; code?: string };
}
function input(world: AsyncKeepWorld, call: KeepRequest) {
	const row = world.db.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(call.turnId!) as { input_item_id: string };
	const item = call.request.input.find((item) => item.provenance?.ref === row.input_item_id);
	if (!item) throw new Error(`No actual input item for ${call.turnId}`);
	return item;
}
function firstRequests(world: AsyncKeepWorld, actorId = owner(world).actorId) {
	return world.model.requests.filter((call) => call.actorId === actorId && call.turnRequest === 1);
}
const inputTexts = (world: AsyncKeepWorld) => firstRequests(world).map((call) => input(world, call).text);
async function finished(world: AsyncKeepWorld, count: number) {
	await until(async () => { const rows = await world.turns(owner(world).conversationId); return rows.length === count && rows.every((row) => ["completed", "cancelled", "interrupted", "failed"].includes(row.status)); }, `${count} terminal Teammate Turns`);
	await world.waitForAgentsIdle();
}
function command(world: AsyncKeepWorld, clientId: string) {
	return (world.db.sqlite.prepare("SELECT command_id, input_item_id, applied_turn_id, status FROM commands WHERE client_command_id=?").get(clientId) ?? undefined) as { command_id: string; input_item_id: string; applied_turn_id: string | null; status: string } | undefined;
}
const pending = async (world: AsyncKeepWorld) => (await world.conversation(owner(world).conversationId)).pending_agent_messages!.map((item) => item.text);
function graph() {
	const draft = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: TEAMMATE }] } }).start("start")
		.aiNode("work", { context_mode: "fresh", initial_prompt: "Do the node task.", teammate_ref: { teammateId: TEAMMATE } }).end("end")
		.edge("in", "start", "work").edge("out", "work", "end").build();
	draft.nodes.find((node) => node.graph_node_id === "work")!.ability_request = { id: "k16-node-completion", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete"] } } };
	return draft;
}
const complete = (id: string) => ({ tool_call_id: id, tool_id: "tool:ai_node.complete", arguments_json: { text: "Node finished." } });
const nodeMessage = (world: AsyncKeepWorld, nodeRunId: string, text: string, clientId: string) => postAINodeMessageRoute(world.context, { sessionId: world.context.sessionId, nodeRunId }, {
	client_command_id: clientId, payload: { message_text: text, requested_by: requestedBy },
});
async function startFlow(world: AsyncKeepWorld, id: string) {
	const saved = await world.saveGraph(graph(), id);
	const result = await world.context.flowRunService!.startGraphVersionRun({ ...saved, clientCommandId: id, requestedBy: { actorId: "user" } });
	expect(result.status).toBe("accepted");
	const work = drainAppServerRuntime(world.context, result.flowRunId);
	void work.catch(() => undefined);
	return { id: result.flowRunId, work };
}
async function closeFlow(world: AsyncKeepWorld, flowRun: { id: string; work: Promise<unknown> }) {
	const row = world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.id) as { status: string };
	if (!["succeeded", "failed", "interrupted", "cancelled"].includes(row.status)) await world.context.executionControlService!.cancelFlowRun({ flowRunId: flowRun.id, clientCommandId: world.ids.next("cleanup-flow"), requestedBy: { actorId: "actor_captain" } });
	await flowRun.work;
}

it("async control K16: an idle direct message opens one Turn and the HTTP receipt names that exact Turn", async () => {
	await withAsyncKeepWorld({ tag: "k16-idle", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const response = await send(world, "  IDLE  ", "idle");
		expect(response).toMatchObject({ status: "accepted", turn_id: expect.any(String) });
		await finished(world, 1);
		expect((await world.turns(owner(world).conversationId))[0]!.turn_id).toBe(response.turn_id);
		expect(inputTexts(world)).toEqual(["IDLE"]);
		expect(command(world, "idle")).toMatchObject({ applied_turn_id: response.turn_id, input_item_id: expect.stringMatching(/^item_teammate_direct_/) });
		world.assertSound();
	});
});

it.each(["hold", "pause"] as const)("async control K16: %s prevents Turn creation, exposes pending text, and its release dispatches once", async (gate) => {
	await withAsyncKeepWorld({ tag: `k16-${gate}`, teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		if (gate === "hold") expect((await queue(world, "hold")).body.status).toBe("completed");
		else expect((await control(world, "pause", 0)).body.status).toBe("completed");
		const response = await send(world, "GATED");
		expect.soft(response).toMatchObject({ status: "queued" });
		expect.soft(response.turn_id).toBeUndefined();
		expect.soft(await world.turns(owner(world).conversationId)).toEqual([]);
		expect.soft(await pending(world)).toEqual(["GATED"]);
		if (gate === "hold") (await queue(world, "release")); else await control(world, "continue", 1);
		await finished(world, 1);
		expect(inputTexts(world)).toEqual(["GATED"]);
		expect(await pending(world)).toEqual([]);
		world.assertSound();
	});
});

it("async control K16: two messages accepted behind a running Turn dispatch in FIFO order once each", async () => {
	await withAsyncKeepWorld({ tag: "k16-busy-fifo", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		await send(world, "FIRST"); await held.entered;
		expect(await send(world, "SECOND")).toMatchObject({ status: "queued" });
		expect(await send(world, "THIRD")).toMatchObject({ status: "queued" });
		expect(await pending(world)).toEqual(["SECOND", "THIRD"]);
		held.release(); await finished(world, 3);
		expect(inputTexts(world)).toEqual(["FIRST", "SECOND", "THIRD"]);
		world.assertSound();
	});
});

it("async control K16: Stop holds a message behind the cancelled Turn until Release", async () => {
	await withAsyncKeepWorld({ tag: "k16-stop-queued", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		await send(world, "BUSY"); await held.entered;
		await send(world, "AFTER STOP");
		expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("k16-stop"))).body.status).toBe("applied");
		held.release(); await world.waitForAgentsIdle();
		expect.soft((await world.turns(owner(world).conversationId)).map((row) => row.status)).toEqual(["cancelled"]);
		expect.soft(inputTexts(world)).toEqual(["BUSY"]);
		expect(page(world).held).toBe(true);
		(await queue(world, "release")); await finished(world, 2);
		expect(inputTexts(world)).toEqual(["BUSY", "AFTER STOP"]);
		const next = firstRequests(world)[1]!;
		const deliveries = world.db.sqlite.prepare("SELECT delivery.item_id, item.producer_turn_id FROM session_stop_summary_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id WHERE delivery.conversation_id=?").all(owner(world).conversationId) as { item_id: string; producer_turn_id: string }[];
		expect(deliveries).toHaveLength(1);
		expect(deliveries[0]!.producer_turn_id).toBe(next.turnId);
		expect(next.request.input.find((item) => item.provenance?.ref === deliveries[0]!.item_id)?.text.split("\n")[1]).toBe("This report covers your conversation only.");
		world.assertSound();
	});
});

it.each(["cancel", "clear", "move"] as const)("async control K16: held direct messages support %s without duplicate execution", async (action) => {
	await withAsyncKeepWorld({ tag: `k16-queue-${action}`, teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		(await queue(world, "hold"));
		await send(world, "ONE", "one"); await send(world, "TWO", "two");
		const rows = page(world).items;
		expect(rows, "both direct messages must be managed queue commands").toHaveLength(2);
		const one = command(world, "one")!, two = command(world, "two")!;
		const fields = action === "clear" ? {} : { target_command_id: one.command_id, ...(action === "move" ? { after_command_id: two.command_id } : {}) };
		expect((await queue(world, action, fields)).body.status).toBe("completed");
		const preview = await pending(world);
		expect.soft(preview).toEqual(action === "clear" ? [] : action === "cancel" ? ["TWO"] : ["TWO", "ONE"]);
		(await queue(world, "release"));
		if (action !== "clear") await finished(world, action === "cancel" ? 1 : 2);
		await world.waitForAgentsIdle();
		expect(inputTexts(world)).toEqual(action === "clear" ? [] : action === "cancel" ? ["TWO"] : ["TWO", "ONE"]);
		expect(inputTexts(world), "the page order equals actual first model requests after queue management").toEqual(preview);
		expect(page(world).items).toEqual([]);
		world.assertSound();
	});
});

it.each(["teammate-http", "existing-ainode-command"] as const)("async control K16: idle held Teammate run_now has the existing target restriction (%s)", async (entry) => {
	await withAsyncKeepWorld({ tag: `k16-run-now-${entry}`, teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		expect((await queue(world, "hold")).body.status).toBe("completed");
		if (entry === "teammate-http") expect(await send(world, "SELECTED", "selected-input")).toMatchObject({ status: "queued" });
		else {
			// The existing AINode queue writer, independent of Teammate-page HTTP
			// admission, targeting the same idle held Teammate Conversation.
			expect(submitCommand(world.db, { command_type: "ainode.send_message", conversation_id: owner(world).conversationId, client_command_id: "selected-input", input: { text: "SELECTED" }, now: world.now() }).kind).toBe("accepted");
		}
		expect(await world.turns(owner(world).conversationId)).toEqual([]);
		const selected = command(world, "selected-input")!;
		expect(page(world).items.map((item) => item.command_id)).toEqual([selected.command_id]);
		const response = postQueueRunNowRoute(world.context, { sessionId: world.context.sessionId }, {
			client_command_id: "selected", payload: { queue_scope: `conversation:${owner(world).conversationId}`, target_command_id: selected.command_id, expected_snapshot_event_seq: page(world).snapshot_event_seq, expected_turn_id: null, requested_by: requestedBy },
		});
		expect(response.body).toMatchObject({ status: "failed", error: { code: "interrupt_turn_unavailable", message: "The current execution cannot be replaced." } });
		expect(page(world).held).toBe(true);
		expect(page(world).items.map((item) => item.command_id)).toEqual([selected.command_id]);
		expect(await world.turns(owner(world).conversationId)).toEqual([]);
		expect((await queue(world, "release")).body.status).toBe("completed");
		await finished(world, 1);
		expect(inputTexts(world)).toEqual(["SELECTED"]);
		world.assertSound();
	});
});

it.each([{ edits: 1, end: "release" }, { edits: 2, end: "release" }, { edits: 1, end: "cancel" }, { edits: 2, end: "clear" }] as const)("async control K16: $edits queue edits keep one current pending message before $end", async ({ edits, end }) => {
	await withAsyncKeepWorld({ tag: `k16-edit-${edits}-${end}`, teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		(await queue(world, "hold")); await send(world, "ORIGINAL", "original");
		expect(page(world).items).toHaveLength(1);
		for (let n = 1; n <= edits; n++) {
			const target = page(world).items[0]!.command_id;
			expect((await queue(world, "edit", { target_command_id: target, input_content: { parts: [{ type: "text", text: `VERSION ${n}` }] } })).body.status).toBe("completed");
			expect(page(world).items).toHaveLength(1);
			expect(await pending(world)).toEqual([`VERSION ${n}`]);
		}
		const retry = await send(world, "ORIGINAL", "original");
		expect(retry).toMatchObject({ status: "already_accepted" }); expect(retry.turn_id).toBeUndefined();
		expect(page(world).items).toHaveLength(1);
		if (end !== "release") {
			(await queue(world, end, end === "cancel" ? { target_command_id: page(world).items[0]!.command_id } : {}));
			expect(await pending(world)).toEqual([]);
		}
		(await queue(world, "release"));
		if (end === "release") {
			await finished(world, 1);
			const actual = input(world, firstRequests(world)[0]!);
			expect(actual.text).toBe(`VERSION ${edits}`);
			expect(actual.content).toBeUndefined();
		} else {
			await world.waitForAgentsIdle(); expect(await world.turns(owner(world).conversationId)).toEqual([]);
		}
		world.assertSound();
	});
});

it("async control K16: the existing queue editor delivers its last replacement as plain model user text", async () => {
	// Observe the current editor contract through the queued command writer.
	await withAsyncKeepWorld({ tag: "k16-existing-editor-shape", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		await queue(world, "hold");
		const accepted = submitCommand(world.db, { command_type: "ainode.send_message", conversation_id: owner(world).conversationId, client_command_id: "editor-contract", input: { text: "ORIGINAL CONTRACT" }, now: world.now() });
		expect(accepted.kind).toBe("accepted");
		for (const text of ["FIRST EDIT", "LAST EDIT"]) {
			expect(page(world).items).toHaveLength(1);
			expect((await queue(world, "edit", { target_command_id: page(world).items[0]!.command_id, input_content: { parts: [{ type: "text", text }] } })).body.status).toBe("completed");
			expect(page(world).items).toHaveLength(1);
			expect(await pending(world)).toEqual([text]);
		}
		await queue(world, "release"); await finished(world, 1);
		const actual = input(world, firstRequests(world)[0]!);
		expect(actual).toMatchObject({ text: "LAST EDIT", role_hint: "user" });
		expect(actual.content).toBeUndefined();
		expect(inputTexts(world)).toEqual(["LAST EDIT"]);
		world.assertSound();
	});
});

it("async control K16: queued, applied, conflicting and cancelled retries resolve the original command", async () => {
	await withAsyncKeepWorld({ tag: "k16-retries", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		(await queue(world, "hold")); const initial = await send(world, "RETRY", "retry");
		expect(await send(world, "RETRY", "retry")).toEqual({ status: "already_accepted", item_id: initial.item_id });
		expect(page(world).items).toHaveLength(1);
		expect(await send(world, "DIFFERENT", "retry")).toMatchObject({ status: "rejected", code: "idempotency_conflict" });
		(await queue(world, "release")); await finished(world, 1);
		expect(await send(world, "RETRY", "retry")).toEqual({ status: "already_accepted", item_id: initial.item_id, turn_id: firstRequests(world)[0]!.turnId });
		(await queue(world, "hold")); await send(world, "CANCEL", "cancelled");
		(await queue(world, "cancel", { target_command_id: command(world, "cancelled")!.command_id }));
		const retry = await send(world, "CANCEL", "cancelled");
		expect(retry.status).toBe("already_accepted"); expect(retry.turn_id).toBeUndefined();
		expect(page(world).items).toEqual([]); expect(await pending(world)).toEqual([]);
		(await queue(world, "release")); await world.waitForAgentsIdle();
		expect(inputTexts(world)).toEqual(["RETRY"]);
		world.assertSound();
	});
});

it("async control K16: a pending Teammate direct message blocks Flow admission with flow_teammates_busy", async () => {
	await withAsyncKeepWorld({ tag: "k16-flow-busy", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const saved = await world.saveGraph(graph());
		(await queue(world, "hold")); await send(world, "PENDING");
		const result = await world.context.flowRunService!.startGraphVersionRun({ ...saved, clientCommandId: "busy-flow", requestedBy: { actorId: "user" } });
		expect(result).toMatchObject({ status: "rejected", rejection: { code: "flow_teammates_busy" } });
		(await queue(world, "release")); await finished(world, 1);
		world.assertSound();
	});
});

it("async control K16: a real notice at the head runs before direct chat and the chat receipt never borrows its Turn", async () => {
	let world!: AsyncKeepWorld;
	await withAsyncKeepWorld({ tag: "k16-notice-head", teammates: teammates, script: (call) => call.index === 0
		? { tools: [{ tool_call_id: "background", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f finish-k16 ]; do sleep 0.02; done; echo NOTICE-K16-$((40+2))", mode: "background" } }] }
		: { text: "done" },
	}, async (opened) => {
		world = opened;
		await send(world, "START BACKGROUND"); await finished(world, 1);
		await queue(world, "hold");
		writeFileSync(join(world.db.session.project_root, "finish-k16"), "");
		await until(() => page(world).items.length === 1, "the ended real command queues its notice");
		const noticeCommand = page(world).items[0]!.command_id;
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId && input(world, call).text.startsWith("[Runtime notice"));
		// Release the durable gate without a separate wake: the HTTP direct submission must itself
		// attempt the actual queue HEAD, while reporting the state of its OWN newly accepted command.
		expect(submitQueueManagementCommand(world.db, { command_type: "queue.release", client_command_id: "release-before-send", queue_scope: `conversation:${owner(world).conversationId}`, expected_snapshot_event_seq: page(world).snapshot_event_seq, now: world.now() }).kind).toBe("accepted");
		const response = await send(world, "AFTER NOTICE", "after-notice");
		await held.entered;
		expect(response.status).toBe("queued"); expect(response.turn_id).toBeUndefined();
		const current = command(world, "after-notice");
		expect.soft(current).toMatchObject({ applied_turn_id: null, status: "queued" });
		const notice = world.db.sqlite.prepare("SELECT applied_turn_id FROM commands WHERE command_id=?").get(noticeCommand) as { applied_turn_id: string };
		expect(input(world, world.model.requests.find((call) => call.turnId === notice.applied_turn_id)!).text).toContain("NOTICE-K16-42");
		held.release(); await finished(world, 3);
		expect(inputTexts(world)).toEqual(["START BACKGROUND", expect.stringContaining("NOTICE-K16-42"), "AFTER NOTICE"]);
		expect.soft(command(world, "after-notice")?.applied_turn_id).toBe(firstRequests(world)[2]!.turnId);
		expect(notice.applied_turn_id).not.toBe(firstRequests(world)[2]!.turnId);
		world.assertSound();
	});
});

it("async control K16: pending, retried and cancelled messages leave the Stop summary for the next applied real input", async () => {
	await withAsyncKeepWorld({ tag: "k16-stop-summary-admission", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		await send(world, "STOP ME"); await held.entered;
		await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("summary-stop"));
		held.release(); await world.waitForAgentsIdle();
		const deliveries = () => world.db.sqlite.prepare("SELECT delivery.item_id FROM session_stop_summary_deliveries delivery WHERE conversation_id=?").all(owner(world).conversationId);
		expect(deliveries()).toEqual([]);
		// Stop had no pending Teammate messages to hold; establish Hold explicitly.
		expect((await queue(world, "hold")).body.status).toBe("completed");
		await send(world, "CANCEL BEFORE APPLY", "cancel-before-apply");
		await send(world, "CANCEL BEFORE APPLY", "cancel-before-apply");
		expect(deliveries()).toEqual([]);
		expect(page(world).items).toHaveLength(1);
		await queue(world, "cancel", { target_command_id: command(world, "cancel-before-apply")!.command_id });
		expect(deliveries()).toEqual([]);
		await send(world, "REAL NEXT INPUT", "real-next");
		expect(deliveries()).toEqual([]);
		await queue(world, "release"); await finished(world, 2);
		expect(inputTexts(world)).toEqual(["STOP ME", "REAL NEXT INPUT"]);
		const next = firstRequests(world)[1]!;
		const attached = deliveries() as { item_id: string }[];
		expect(attached).toHaveLength(1);
		const summary = next.request.input.find((item) => item.provenance?.ref === attached[0]!.item_id)!;
		expect(summary.text.split("\n")[1]).toBe("This report covers your conversation only.");
		expect(world.db.sqlite.prepare("SELECT producer_turn_id FROM conversation_items WHERE item_id=?").get(attached[0]!.item_id)).toEqual({ producer_turn_id: next.turnId });
		world.assertSound();
	});
});

it.each([false, true])("async control K16: a message waiting behind retryable Resume counts once (edited=%s)", async (edited) => {
	await withAsyncKeepWorld({ tag: `k16-resume-count-${edited}`, teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		await send(world, "CUT OFF"); const original = await held.entered;
		const copy = await world.snapshotAndRecover();
		held.release(); await finished(world, 1);
		expect((await copy.conversation(owner(copy).conversationId)).retryable_interrupted_turn_id).toBe(original.turnId);
		await send(copy, "BEHIND RESUME", "behind-resume");
		if (edited) {
			expect(page(copy).items).toHaveLength(1);
			await queue(copy, "edit", { target_command_id: page(copy).items[0]!.command_id, input_content: { parts: [{ type: "text", text: "EDITED BEHIND RESUME" }] } });
		}
		const visible = await copy.conversation(owner(copy).conversationId);
		expect(visible.queued_behind_resume_count).toBe(1);
		expect(visible.pending_agent_messages!.map((item) => item.text)).toEqual([edited ? "EDITED BEHIND RESUME" : "BEHIND RESUME"]);
		expect(visible.pending_agent_messages!.map((item) => item.queued_command)).toEqual([true]);
		await copy.waitForAgentsIdle();
		expect(copy.model.requests).toEqual([]);
		copy.assertSound(); world.assertSound();
	});
});

it("async control K16: a sidebar Nimbling uses the shared Hold and Release queue", async () => {
	await withAsyncKeepWorld({ tag: "k16-nimbling-shared-hold", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const nimbling = createSidebarNimbling(world.db, { created_at: world.now() });
		const scope = `conversation:${nimbling.conversation_id}`;
		const held = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action: "hold" }, { client_command_id: "nimbling-hold", payload: { queue_scope: scope, expected_snapshot_event_seq: readCommandQueueStateSync(world.db, scope).snapshot_event_seq, requested_by: requestedBy } });
		expect(held.body).toMatchObject({ status: "completed" });
		expect(readCommandQueueStateSync(world.db, scope).held).toBe(true);
		const pending = submitAgentDirectMessage({ db: world.db, conversationId: nimbling.conversation_id, clientCommandId: "held-nimbling-input", text: "HELD NIMBLING", at: world.now() });
		expect(pending).toMatchObject({ queued: true });
		expect(materializeQueuedAgentDirectMessages(world.db, world.now())).toBe(0);
		await world.context.agentRuntime!.drainReadyTurns();
		expect(await world.turns(nimbling.conversation_id)).toEqual([]);
		expect((await queue(world, "release", {}, nimbling.conversation_id)).body).toMatchObject({ status: "completed" });
		await until(() => firstRequests(world, nimbling.actor_id).length === 1, "released Nimbling input");
		await world.waitForAgentsIdle();
		expect(firstRequests(world, nimbling.actor_id).map(call => input(world, call).text)).toEqual(["HELD NIMBLING"]);
		expect(readCommandByClientIdSync(world.db, "held-nimbling-input")).toMatchObject({ command_type: "ainode.send_message", status: "applied", input_item_id: pending.itemId });
		world.assertSound();
	});
});

it.each(["pause", "kill"] as const)("async control K16: queued Nimbling admission and dispatch respect %s and create exactly one Turn after release", async (gate) => {
	const stopControl = createKeepShellStopControl();
	const wrap = stopControl.wrap.bind(stopControl);
	let entered = false;
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	stopControl.wrap = (real) => { const wrapped = wrap(real); return { ...wrapped, async stop(input) { entered = true; await blocked; return wrapped.stop(input); } }; };
	await withAsyncKeepWorld({ tag: `k16-nimbling-${gate}`, teammates: teammates, stopControl, script: (call) => gate === "kill" && call.index === 0
		? { tools: [{ tool_call_id: "nimbling_gate_job", tool_id: "tool:shell.exec", arguments_json: { command: "sleep 120", mode: "background" } }] }
		: { text: "done" },
	}, async (world) => {
		const nimbling = createSidebarNimbling(world.db, { created_at: world.now() });
		try {
			if (gate === "pause") await control(world, "pause", 0);
			else {
				await world.sendCaptain("Start the held command."); await world.waitForCaptainIdle();
				const process = world.db.sqlite.prepare("SELECT process_ref FROM shell_processes").get() as { process_ref: string };
				stopControl.modes.set(process.process_ref, "fail");
				await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "kill" }, killBody("nimbling-kill"));
				await until(() => entered, "Nimbling Kill cleanup blocked");
				expect(listSessionStopActionsSync(world.db)[0]!.phase).toBe("recorded");
			}
			const stored = JSON.parse((await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/conversations/${nimbling.conversation_id}/agent-messages`, body: JSON.stringify({ client_command_id: "nimbling-message", payload: { message: "NIMBLING MESSAGE" } }) })).body);
			expect.soft(stored.status).toBe("queued"); expect.soft(stored.turn_id).toBeUndefined();
			expect(readCommandByClientIdSync(world.db, "nimbling-message")).toMatchObject({ command_type: "ainode.send_message", target_conversation_id: nimbling.conversation_id, status: "queued", input_item_id: stored.item_id });
			expect(materializeQueuedAgentDirectMessages(world.db, world.now()), "Nimbling never takes the legacy Item collector").toBe(0);
			expect.soft(await world.turns(nimbling.conversation_id)).toEqual([]);
			// The shared queue still waits for Pause/Kill cleanup; join dispatch only after releasing the gate.
			const collecting = world.context.agentRuntime!.drainReadyTurns();
			void collecting.catch(() => undefined);
			if (gate === "pause") await control(world, "continue", 1);
			else { release(); await until(() => listSessionStopActionsSync(world.db)[0]!.phase === "completed_with_failures", "Nimbling Kill completed"); }
			await collecting;
			await until(async () => (await world.turns(nimbling.conversation_id)).length === 1 && (await world.turns(nimbling.conversation_id))[0]!.status === "completed", "one released Nimbling Turn");
			await world.waitForAgentsIdle();
			expect(firstRequests(world, nimbling.actor_id).map((call) => input(world, call).text)).toEqual(["NIMBLING MESSAGE"]);
			world.assertSound();
		} finally { release(); }
	});
}, testTime(60_000));

it("async control K16: an anonymous node Agent's legacy direct message waits under Hold and dispatches once after Release", async () => {
	await withAsyncKeepWorld({ tag: "k16-anonymous-legacy-hold", teammates: teammates, script: (call) => call.request.provenance.node_run_id ? { tools: [complete(`anonymous_${call.index}`)] } : { text: "direct reply" } }, async (world) => {
		const draft = createGraphFixtureBuilder().start("start").aiNode("work", { context_mode: "fresh", initial_prompt: "Finish this node." }).end("end").edge("in", "start", "work").edge("out", "work", "end").build();
		draft.nodes.find((node) => node.graph_node_id === "work")!.ability_request = { id: "anonymous-completion", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete"] } } };
		const saved = await world.saveGraph(draft, "anonymous-node");
		const flowRun = await world.context.flowRunService!.startGraphVersionRun({ ...saved, clientCommandId: "anonymous-flow", requestedBy: { actorId: "user" } });
		expect(flowRun.status).toBe("accepted");
		await drainAppServerRuntime(world.context, flowRun.flowRunId);
		const agent = world.db.sqlite.prepare("SELECT turn.actor_id, turn.conversation_id FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id WHERE node.flow_run_id=?").get(flowRun.flowRunId) as { actor_id: string; conversation_id: string };
		expect(world.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(agent.actor_id)).toEqual({ actor_kind: "ordinary" });
		await queue(world, "hold", {}, agent.conversation_id);
		const response = JSON.parse((await handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/conversations/${agent.conversation_id}/agent-messages`, body: JSON.stringify({ client_command_id: "anonymous-chat", payload: { message: "HELD ANONYMOUS CHAT" } }) })).body);
		expect.soft(response.status).toBe("queued"); expect.soft(response.turn_id).toBeUndefined();
		expect(response.item_id).toMatch(/^item_agent_direct_/);
		materializeQueuedAgentDirectMessages(world.db, world.now());
		expect.soft(await world.turns(agent.conversation_id)).toHaveLength(1);
		await queue(world, "release", {}, agent.conversation_id);
		await until(async () => { const turns = await world.turns(agent.conversation_id); return turns.length === 2 && turns.every((turn) => turn.status === "completed"); }, "one new direct Turn after the historical anonymous node");
		await world.waitForAgentsIdle();
		expect(firstRequests(world, agent.actor_id).filter((call) => input(world, call).text === "HELD ANONYMOUS CHAT")).toHaveLength(1);
		world.assertSound();
	});
});

it.each(["waiting-reply", "leaves-node"] as const)("async control K16: a direct message queued during a paused node follows the Teammate when it %s", async (destination) => {
	let firstNode: string | undefined;
	await withAsyncKeepWorld({ tag: `k16-room-${destination}`, teammates: teammates, script: (call) => {
		if (!call.request.provenance.node_run_id) return { text: "direct reply" };
		if (!firstNode) firstNode = call.turnId;
		if (destination === "waiting-reply" && call.turnId === firstNode) return { text: "Please answer before I complete the node." };
		return { tools: [complete(`complete_${call.index}`)] };
	} }, async (world) => {
		// Give this Teammate an actual undelivered Stop summary. A node reply must leave
		// it owing; the same queued message applied outside the room must consume it.
		const beforeStop = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		await send(world, "STOP THIS DIRECT TURN"); await beforeStop.entered;
		await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody("before-node-stop"));
		beforeStop.release(); await world.waitForAgentsIdle(); await queue(world, "release");
		const heldNode = world.model.holdRequest((call) => Boolean(call.request.provenance.node_run_id));
		const flowRun = await startFlow(world, `room-${destination}`);
		try {
			const nodeCall = await heldNode.entered;
			expect((await control(world, "pause", 0)).body.status).toBe("completed");
			const queued = await send(world, "QUEUED WHILE NODE PAUSED", "paused-node-chat");
			expect(queued.status).toBe("queued"); expect(queued.turn_id).toBeUndefined();
			// The rejected Guide has fallen back to default admission, without creating a steer.
			expect.soft(command(world, "paused-node-chat")).toMatchObject({ status: "queued", applied_turn_id: null });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='turn.steer' AND client_command_id='paused-node-chat'").get()).toEqual({ n: 0 });
			heldNode.release(); await control(world, "continue", 1);
			await until(() => firstRequests(world).some((call) => input(world, call).text === "QUEUED WHILE NODE PAUSED"), "the queued message is applied after the node settles");
			const applied = firstRequests(world).find((call) => input(world, call).text === "QUEUED WHILE NODE PAUSED")!;
			const row = world.db.sqlite.prepare("SELECT node_run_id FROM turns WHERE turn_id=?").get(applied.turnId!) as { node_run_id: string | null };
			expect.soft(row.node_run_id).toBe(destination === "waiting-reply" ? nodeCall.request.provenance.node_run_id : null);
			await until(() => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.id) as { status: string }).status === "succeeded", "the real node continues and completes");
			await world.waitForAgentsIdle();
			const summaries = world.db.sqlite.prepare("SELECT item.item_id, item.producer_turn_id FROM session_stop_summary_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id WHERE delivery.conversation_id=?").all(owner(world).conversationId) as { item_id: string; producer_turn_id: string }[];
			if (destination === "waiting-reply") {
				expect(summaries).toEqual([]);
				expect(applied.request.input.some((item) => item.text.includes("This report covers your conversation only."))).toBe(false);
			} else {
				expect(summaries).toHaveLength(1); expect(summaries[0]!.producer_turn_id).toBe(applied.turnId);
				expect(applied.request.input.some((item) => item.provenance?.ref === summaries[0]!.item_id && item.text.includes("This report covers your conversation only."))).toBe(true);
			}
			expect(firstRequests(world).filter((call) => input(world, call).text === "QUEUED WHILE NODE PAUSED")).toHaveLength(1);
			world.assertSound();
		} finally {
			heldNode.release(); await control(world, "continue", 1); await closeFlow(world, flowRun);
		}
	});
}, testTime(60_000));

it("async control K16: retries retain default routing after entering a node and after historical node Turns", async () => {
	await withAsyncKeepWorld({ tag: "k16-retry-room-history", teammates: teammates, script: (call) => call.request.provenance.node_run_id ? { tools: [complete(`finish_${call.index}`)] } : { text: "direct reply" } }, async (world) => {
		const initial = await send(world, "BEFORE ROOM", "before-room"); await finished(world, 1);
		const heldNode = world.model.holdRequest((call) => Boolean(call.request.provenance.node_run_id));
		const flowRun = await startFlow(world, "history-flow");
		try {
			await heldNode.entered;
			const retry = await send(world, "BEFORE ROOM", "before-room");
			expect(retry).toEqual({ status: "already_accepted", turn_id: initial.turn_id, item_id: initial.item_id });
			expect(await send(world, "CHANGED CONTENT", "before-room")).toMatchObject({ status: "rejected", code: "idempotency_conflict" });
			heldNode.release(); await flowRun.work;
			await until(() => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.id) as { status: string }).status === "succeeded", "historical node completed");
			await queue(world, "hold"); const next = await send(world, "AFTER NODE HISTORY", "after-history");
			expect(next.status).toBe("queued");
			expect(await send(world, "AFTER NODE HISTORY", "after-history")).toEqual({ status: "already_accepted", item_id: next.item_id });
			expect(page(world).items).toHaveLength(1);
			await queue(world, "release"); await finished(world, 3);
			const applied = firstRequests(world).find((call) => input(world, call).text === "AFTER NODE HISTORY")!;
			expect(await send(world, "AFTER NODE HISTORY", "after-history")).toEqual({ status: "already_accepted", item_id: next.item_id, turn_id: applied.turnId });
			expect(inputTexts(world).filter((text) => text === "AFTER NODE HISTORY")).toHaveLength(1);
			world.assertSound();
		} finally { heldNode.release(); await closeFlow(world, flowRun); }
	});
}, testTime(60_000));

it.each(["direct", "node-reply"] as const)("async control K16: pending, retry and cancel preserve the notice budget, and applied %s has the correct reset rule", async (kind) => {
	let world!: AsyncKeepWorld;
	let firstNode: string | undefined;
	await withAsyncKeepWorld({ tag: `k16-budget-${kind}`, teammates: teammates, script: (call) => {
		if (call.index === 0) return { tools: [{ tool_call_id: "budget_job", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f finish-budget ]; do sleep 0.02; done; echo BUDGET-$((40+2))", mode: "background" } }] };
		if (call.request.provenance.node_run_id) {
			if (!firstNode) firstNode = call.turnId;
			return call.turnId === firstNode ? { text: "Please reply to the node." } : { tools: [complete(`budget_complete_${call.index}`)] };
		}
		return { text: "done" };
	} }, async (opened) => {
		world = opened;
		const budget = () => readTeammateNoticeTurnBudgetSync(world.db, owner(world).conversationId).used;
		await send(world, "START BUDGET JOB"); await finished(world, 1);
		writeFileSync(join(world.db.session.project_root, "finish-budget"), "");
		await finished(world, 2); expect(budget()).toBe(1);
		if (kind === "direct") {
			await queue(world, "hold");
			await send(world, "CANCELLED INPUT", "budget-cancelled");
			await send(world, "CANCELLED INPUT", "budget-cancelled");
			expect(budget()).toBe(1); expect(page(world).items).toHaveLength(1);
			await queue(world, "cancel", { target_command_id: page(world).items[0]!.command_id });
			expect(budget()).toBe(1);
			await send(world, "RESET ON APPLY"); expect(budget()).toBe(1);
			await queue(world, "release"); await finished(world, 3); expect(budget()).toBe(0);
		} else {
			const held = world.model.holdRequest((call) => Boolean(call.request.provenance.node_run_id));
			const flowRun = await startFlow(world, "budget-node");
			try {
				const node = await held.entered;
				expect(budget()).toBe(1);
				await control(world, "pause", 0);
				expect((await send(world, "QUEUED NODE REPLY", "budget-node-reply")).status).toBe("queued");
				expect(budget()).toBe(1);
				held.release(); await control(world, "continue", 1);
				await until(() => firstRequests(world).some((call) => input(world, call).text === "QUEUED NODE REPLY"), "node reply dispatch");
				const reply = firstRequests(world).find((call) => input(world, call).text === "QUEUED NODE REPLY")!;
				expect(reply.request.provenance.node_run_id).toBe(node.request.provenance.node_run_id);
				await until(() => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(flowRun.id) as { status: string }).status === "succeeded", "node reply completion");
				expect(budget()).toBe(1);
			} finally { held.release(); await control(world, "continue", 1); await closeFlow(world, flowRun); }
		}
		world.assertSound();
	});
}, testTime(60_000));

it("async control K16: an unfinished Kill stores a Teammate message without creating a Turn and dispatches it once after completion", async () => {
	const control = createKeepShellStopControl();
	const wrap = control.wrap.bind(control);
	let release!: () => void;
	let entered = false;
	const gate = new Promise<void>((resolve) => { release = resolve; });
	control.wrap = (real) => {
		const wrapped = wrap(real);
		return { ...wrapped, async stop(input) { entered = true; await gate; return wrapped.stop(input); } };
	};
	await withAsyncKeepWorld({
		tag: "control-k16-kill-admission", teammates: [teammateDefinition(TEAMMATE, "Answer the person.")], stopControl: control,
		script: (call) => call.index === 0 ? { tools: [{ tool_call_id: "held_process", tool_id: "tool:shell.exec", arguments_json: { command: "sleep 120", mode: "background" } }] } : { text: "Acknowledged." },
	}, async (world) => {
		const conversation = world.teammates.get(TEAMMATE)!.conversationId;
		await world.sendCaptain("Start a background command.");
		await world.waitForCaptainIdle();
		const process = world.db.sqlite.prepare("SELECT process_ref FROM shell_processes").get() as { process_ref: string };
		control.modes.set(process.process_ref, "fail");
		try {
			expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "kill" }, killBody("k16_held_kill"))).body).toMatchObject({ status: "applied" });
			await until(() => entered, "the real command stop waiting at the cleanup gate");
			expect(listSessionStopActionsSync(world.db)[0]!.phase).toBe("recorded");
			expect(listSessionStopActionsSync(world.db)[0]!.steps.some((step) => step.step_key === "complete")).toBe(false);
			const response = JSON.parse((await world.sendTeammate(TEAMMATE, "AFTER KILL", "k16_during_kill")).body);
			await world.waitForAgentsIdle();
			expect.soft(await world.turns(conversation), "K16 no durable Turn is created while Kill is unfinished").toEqual([]);
			expect.soft(response).toMatchObject({ status: "queued" });
			expect.soft(response.turn_id).toBeUndefined();
		} finally { release(); }
		await until(() => listSessionStopActionsSync(world.db)[0]!.phase === "completed_with_failures", "the failed stop still completes the Kill");
		await until(async () => (await world.turns(conversation)).some((turn) => turn.status === "completed"), "the message runs after cleanup completion");
		await world.waitForAgentsIdle();
		expect(await world.turns(conversation)).toHaveLength(1);
		expect(world.model.requests.filter((call) => call.actorId === world.teammates.get(TEAMMATE)!.actorId && call.turnRequest === 1)).toHaveLength(1);
		world.assertSound();
	});
}, testTime(60_000));

it("async control K16: pending chat remains visible when a one-item queue page contains only a real notice", async () => {
	await withAsyncKeepWorld({ tag: "k16-pending-notice-page", teammates: teammates, script: (call) => call.index === 0
		? { tools: [{ tool_call_id: "pending_page_job", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f finish-pending-page ]; do sleep 0.02; done; echo PENDING-PAGE-NOTICE", mode: "background" } }] }
		: { text: "done" },
	}, async (world) => {
		await send(world, "START PENDING PAGE JOB"); await finished(world, 1);
		expect((await queue(world, "hold")).body.status).toBe("completed");
		writeFileSync(join(world.db.session.project_root, "finish-pending-page"), "");
		await until(() => page(world).items.length === 1, "the real background exit queues a held Teammate notice");
		expect(await send(world, "VISIBLE BEYOND NOTICE", "pending-beyond-notice")).toMatchObject({ status: "queued" });
		const visible = await readConversationPage(world.context, owner(world).conversationId, { queueLimit: 1 });
		if (!visible || visible.status !== "ok") throw new Error(JSON.stringify(visible));
		expect(visible.queued_inputs).toHaveLength(1);
		expect(isNoticeInputItemSync(world.db, visible.queued_inputs[0]!.item.item_id)).toBe(true);
		expect(visible.has_more_queued_inputs).toBe(true);
		expect(visible.pending_agent_messages!.map((message) => message.text)).toEqual(["VISIBLE BEYOND NOTICE"]);
		expect(page(world).held).toBe(true);
		expect(await world.turns(owner(world).conversationId)).toHaveLength(1);
		world.assertSound();
	});
});

it("async control K16: pending chat keeps all three messages in execution order after Move beyond a one-item queue page", async () => {
	await withAsyncKeepWorld({ tag: "k16-pending-move-page", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		expect((await queue(world, "hold")).body.status).toBe("completed");
		for (const [id, text] of [["pending-one", "PENDING ONE"], ["pending-two", "PENDING TWO"], ["pending-three", "PENDING THREE"]] as const) {
			expect(await send(world, text, id)).toMatchObject({ status: "queued" });
		}
		const one = command(world, "pending-one")!, two = command(world, "pending-two")!, three = command(world, "pending-three")!;
		expect((await queue(world, "move", { target_command_id: one.command_id, after_command_id: three.command_id })).body.status).toBe("completed");
		expect(page(world).items.map((item) => item.command_id)).toEqual([two.command_id, three.command_id, one.command_id]);
		const visible = await readConversationPage(world.context, owner(world).conversationId, { queueLimit: 1 });
		if (!visible || visible.status !== "ok") throw new Error(JSON.stringify(visible));
		expect(visible.queued_inputs.map((item) => item.command_id)).toEqual([two.command_id]);
		const preview = visible.pending_agent_messages!.map((message) => message.text);
		expect.soft(preview).toEqual(["PENDING TWO", "PENDING THREE", "PENDING ONE"]);
		expect(page(world).held).toBe(true);
		expect(await world.turns(owner(world).conversationId)).toEqual([]);
		expect(world.model.requests).toEqual([]);
		await queue(world, "release"); await finished(world, 3);
		expect(inputTexts(world)).toEqual(["PENDING TWO", "PENDING THREE", "PENDING ONE"]);
		expect(inputTexts(world), "page order after Move equals actual first model requests").toEqual(preview);
		world.assertSound();
	});
});

it("async control K16: a working node room shows its queued message only in the queue panel", async () => {
	await withAsyncKeepWorld({ tag: "k16-working-room-pending", teammates: teammates, script: () => ({ tools: [complete("room_complete")] }) }, async (world) => {
		const held = world.model.holdRequest((call) => Boolean(call.request.provenance.node_run_id));
		const flowRun = await startFlow(world, "working-room");
		try {
			const call = await held.entered;
			const nodeRunId = call.request.provenance.node_run_id!;
			expect((await world.conversation(owner(world).conversationId)).room).toMatchObject({ state: "working", node_run_id: nodeRunId });
			// The node page's ordinary message becomes Guide while working. Use the
			// existing FIFO writer to place a real message in this room's Conversation queue.
			expect(submitCommand(world.db, { command_type: "ainode.send_message", conversation_id: owner(world).conversationId, client_command_id: "room-message", input: { text: "QUEUED IN ROOM" }, now: world.now() }).kind).toBe("accepted");
			const queued = command(world, "room-message")!;
			expect(queued).toMatchObject({ status: "queued", applied_turn_id: null });
			expect(page(world).items.map((item) => item.command_id)).toEqual([queued.command_id]);
			const visible = await world.conversation(owner(world).conversationId);
			expect(visible.pending_agent_messages).toEqual([]);
		} finally { held.release(); await closeFlow(world, flowRun); }
	});
}, testTime(60_000));

it("async control K16: the same request id cannot migrate from one Teammate to another", async () => {
	const other = "other-queue-teammate";
	await withAsyncKeepWorld({ tag: "k16-cross-teammate-retry", teammates: [...teammates, teammateDefinition(other, "Answer the person.")], script: () => ({ text: "done" }) }, async (world) => {
		const first = await send(world, "SAME CONTENT", "shared-client-id"); await finished(world, 1);
		const original = command(world, "shared-client-id");
		const originalTurns = await world.turns(owner(world).conversationId);
		const response = JSON.parse((await world.sendTeammate(other, "SAME CONTENT", "shared-client-id")).body);
		expect(response).toMatchObject({ status: "rejected", code: "idempotency_conflict" });
		await world.waitForAgentsIdle();
		expect(command(world, "shared-client-id")).toEqual(original);
		expect(original).toMatchObject({ status: "applied", applied_turn_id: first.turn_id, input_item_id: first.item_id });
		expect(await world.turns(owner(world).conversationId)).toEqual(originalTurns);
		expect(await world.turns(world.teammates.get(other)!.conversationId)).toEqual([]);
		expect(firstRequests(world, world.teammates.get(other)!.actorId)).toEqual([]);
		expect(inputTexts(world)).toEqual(["SAME CONTENT"]);
		world.assertSound();
	});
});

it("async control K16: a node-page message queued during direct chat applies once when that chat ends", async () => {
	await withAsyncKeepWorld({ tag: "k16-node-page-after-chat", teammates: teammates, script: (call) => call.request.provenance.node_run_id ? { tools: [complete(`node_page_${call.index}`)] } : { text: "done" } }, async (world) => {
		const flowRun = await startFlow(world, "node-page-history");
		await flowRun.work; await world.waitForCaptainIdle(); await world.waitForAgentsIdle();
		const nodeRunId = firstRequests(world)[0]!.request.provenance.node_run_id!;
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId && !call.request.provenance.node_run_id);
		try {
			await send(world, "BUSY DIRECT CHAT", "node-page-busy"); await held.entered;
			expect((await nodeMessage(world, nodeRunId, "FROM NODE PAGE", "node-page-queued")).body.status).toBe("accepted");
			expect(command(world, "node-page-queued")).toMatchObject({ status: "queued", applied_turn_id: null });
			held.release();
			// No further message, Release, Continue or explicit queue drain drives this input.
			await finished(world, 3);
			const applied = firstRequests(world).filter((call) => input(world, call).text === "FROM NODE PAGE");
			expect(applied).toHaveLength(1);
			expect(command(world, "node-page-queued")).toMatchObject({ status: "applied", applied_turn_id: applied[0]!.turnId });
			expect(applied[0]!.request.provenance.node_run_id).toBeUndefined();
			expect(inputTexts(world).slice(1)).toEqual(["BUSY DIRECT CHAT", "FROM NODE PAGE"]);
			world.assertSound();
		} finally { held.release(); await closeFlow(world, flowRun); }
	});
}, testTime(60_000));

it("async control K16: a background Teammate task directly drained by spawn wakes its queued chat once without another trigger", async () => {
	await withAsyncKeepWorld({ tag: "k16-spawn-task-chat-wake", teammates: teammates, script: (call) => call.actorId === "actor_captain" && call.index === 0
		? { tools: [{ tool_call_id: "background_teammate", tool_id: "tool:agent.spawn", arguments_json: { prompt: "BACKGROUND TASK", mode: "background", target: { kind: "teammate", teammate_id: TEAMMATE } } }] }
		: { text: "done" },
	}, async (world) => {
		const heldTask = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		// Keep Captain's continuation busy too: its later settlement/notice processing must
		// not supply an unrelated queue wake and hide the Teammate finalizer's duty.
		const heldCaptain = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 2);
		const captainWork = world.sendCaptain("Delegate the task in the background.");
		try {
			const task = await heldTask.entered; await heldCaptain.entered;
			expect(world.db.sqlite.prepare("SELECT spawn.mode, spawn.child_turn_id FROM agent_spawns spawn WHERE spawn.child_turn_id=?").get(task.turnId!)).toEqual({ mode: "background", child_turn_id: task.turnId });
			expect(await send(world, "CHAT BEHIND SPAWN", "chat-behind-spawn")).toMatchObject({ status: "queued" });
			expect(command(world, "chat-behind-spawn")).toMatchObject({ status: "queued", applied_turn_id: null });
			const captainRequests = world.model.requests.filter((call) => call.actorId === "actor_captain").length;
			heldTask.release();
			// Read-only observations only until both Teammate Turns have completed.
			await finished(world, 2);
			const chat = firstRequests(world).filter((call) => input(world, call).text === "CHAT BEHIND SPAWN");
			expect(chat).toHaveLength(1);
			expect(command(world, "chat-behind-spawn")).toMatchObject({ status: "applied", applied_turn_id: chat[0]!.turnId });
			expect(firstRequests(world).map((call) => call.turnId)).toEqual([task.turnId, chat[0]!.turnId]);
			expect(world.model.requests.filter((call) => call.actorId === "actor_captain")).toHaveLength(captainRequests);
			world.assertSound();
		} finally { heldTask.release(); heldCaptain.release(); await captainWork; await world.waitForCaptainIdle(); }
	});
}, testTime(60_000));

it("async control K24: post-terminal Teammate cleanup rejecting while runtime stop joins its drain emits no notice signal", async () => {
	await withAsyncKeepWorld({ tag: "k24-shutdown-no-scan", teammates: teammates, script: () => ({ text: "done" }) }, async (world) => {
		const bus = createInMemoryServerPushBus();
		const published: string[] = [];
		const publish = bus.publish.bind(bus);
		bus.publish = (push) => { published.push(push.server_message_id); publish(push); };
		world.context.serverPushBus = bus;
		await send(world, "POSITIVE NOTICE SIGNAL"); await finished(world, 1);
		// This push is emitted by the same onAgentSpawnNoticeReady callback that scans notices.
		expect(published).toContain(`agent_round_ended_${firstRequests(world)[0]!.turnId}`);
		published.length = 0;
		const held = world.model.holdRequest((call) => call.actorId === owner(world).actorId);
		await send(world, "SHUT DOWN THIS REPLY"); const call = await held.entered;
		const runtime = world.context.agentRuntime!;
		const forget = runtime.teammateLane.forget.bind(runtime.teammateLane);
		const waitForIdle = runtime.waitForIdle.bind(runtime);
		const cleanupError = new Error("test-owned shutdown Teammate cleanup rejected");
		let injected = false;
		const observed = runtime.drainTurn(call.turnId!).then(() => undefined, (error: unknown) => error);
		let stopping: Promise<unknown> | undefined;
		try {
			runtime.teammateLane.forget = (turnId) => {
				forget(turnId);
				if (turnId !== call.turnId) return;
				// Start the real shutdown after the Turn's normal completion committed,
				// but before this still-active drain rejects in cleanup. stop() now joins
				// this drain, with its real stopping flag already set when finally runs.
				expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId)).toEqual({ status: "completed" });
				stopping ??= runtime.stop({ timeoutMs: 5000 }).then(() => undefined, (error: unknown) => error);
				injected = true;
				throw cleanupError;
			};
			held.release();
			expect(await observed).toBe(cleanupError);
			expect(call.cancellation?.aborted).toBe(true);
			const stopError = await stopping;
			expect(stopError).toBeInstanceOf(AggregateError);
			expect((stopError as AggregateError).errors).toHaveLength(1);
			expect((stopError as AggregateError).errors[0].cause).toBe(cleanupError);
			expect(injected).toBe(true);
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(call.turnId!)).toEqual({ status: "completed" });
			expect(published.filter((id) => id.startsWith("agent_round_ended_"))).toEqual([]);
			expect(firstRequests(world)).toHaveLength(2);
			world.assertSound();
		} finally {
			runtime.teammateLane.forget = forget;
			held.release(); await observed; await stopping;
			// Retained drain failures are acknowledged only for this exact injected error.
			runtime.waitForIdle = async () => {
				try { await waitForIdle(); } catch (error) {
					expect(error).toBeInstanceOf(AggregateError);
					expect((error as AggregateError).errors).toHaveLength(1);
					expect((error as AggregateError).errors[0].cause).toBe(cleanupError);
				}
			};
			try { await world.closeComponents(); } finally { runtime.waitForIdle = waitForIdle; }
			bus.closeSession(world.context.sessionId);
		}
	});
}, testTime(60_000));
