/** REFACTOR-ASYNC-20261113 / retirement step 5: independent notice behavior contracts. */
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { type AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { closeConversation } from "../../../../../storage/conversations/conversationWriter";
import { interruptSettledTurnForRecovery } from "../../../../../storage/conversations/turnWriter";
import { readQueuedApplicationBlock } from "../../../../../storage/commands/commandQueueApplicationPolicy";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { holdQueueInTx, submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import { isRuntimeNoticeCommand } from "../../../../../storage/notices/noticeCommandFacts";
import { isNoticeInputItemSync } from "../../../../../storage/conversations/conversationInputBudget";
import { scheduleReminderInTx, recordDueRemindersFiredSync } from "../../../../../storage/notices/reminderFactOwner";
import { readSessionStopActionSync, attachStopSummaryForTurn, completeSessionKillInTx } from "../../../../../storage/sessions/sessionStopFactOwner";
import { addTurn, finishTurn, startTool, finishTool, startAsyncShell, endShell, spawnNotifyChild, endChild } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { completeTestModelToolInvocation } from "../../../../support/harnesses/storageHarness";
import { addNodeTurn } from "../../../../support/fixtures/storage/nodeTurnFixture";
import * as storage from "../../../../../storage";
import { describe, expect, it } from "vitest";
import * as runtime from "../../../../../storage/notices/captainRuntimeNoticeFactOwner";
import * as spawn from "../../../../../storage/agents/agentSpawnDeliveryFactOwner";
import * as flow from "../../../../../storage/notices/captainFlowTerminalNoticeFactOwner";
import * as handover from "../../../../../storage/notices/captainFlowTerminalDeliveryFactOwner";
import * as deferral from "../../../../../storage/sessions/sessionStopDeferral";
import { readNoticeDeliveryStatusSync } from "../../../../../storage/notices/noticeDeliveryOwedSql";
import { readTeammateNoticeTurnBudgetSync } from "../../../../../storage/agents/teammateNoticeTurnBudget";
import { SOURCES, makeScene, openNoticeWorld, finishCaller, queueNotice, inlineNotice, latestNoticeCommand, reopenScene, type NoticeScene, type Receiver } from "../../../../support/fixtures/storage/noticeRuleMatrix";

// Nine reachable profiles; Flow ends address Captain only. Expected states below are literal product contracts.
function status(scene: NoticeScene) {
	return scene.source === "flow" ? flow.readFlowRunTerminalDeliveryStatusSync(scene.world.db, scene.id)
		: readNoticeDeliveryStatusSync(scene.world.db, {kind: scene.source === "spawn" ? "agent_spawn" : "runtime_notice", id: scene.id});
}
function candidates(scene: NoticeScene, channel: "inline" | "queue") {
	const db = scene.world.db;
	if (scene.source === "flow") return flow.listOwedFlowRunTerminalNotices(db).map(row => row.flow_run_id);
	if (scene.source === "spawn") return (channel === "inline" ? spawn.readUndeliveredAgentSpawnNoticesForTurnSync(db, scene.caller)
		: spawn.readUndeliveredAgentSpawnNoticesForQueueSync(db, scene.receiver)).map(row => row.agent_spawn_id);
	return (channel === "inline" ? runtime.readUndeliveredRuntimeNoticesForTurnSync(db, scene.caller)
		: runtime.readUndeliveredRuntimeNoticesForQueueSync(db, scene.receiver)).map(row => row.notice_id);
}
function readNoticeState(scene: NoticeScene) {
	const db = scene.world.db, conversation = scene.owner.conversationId;
	return { status: status(scene), inline: candidates(scene, "inline"), queue: candidates(scene, "queue"),
		budget: readTeammateNoticeTurnBudgetSync(db, conversation), deferred: deferral.isConversationDeferredSync(db, conversation),
		flowDeferred: deferral.isFlowRunTerminalDeferredSync(db, conversation, scene.id),
		pendingSummary: deferral.pendingStopSummaryActionIdsSync(db, conversation), kill: deferral.readSessionKillInProgressSync(db),
		flowBlocker: handover.readFlowRunTerminalHandoverBlockerSync(db, scene.id), flowOwed: flow.listOwedFlowRunTerminalNotices(db),
		flowDeliveries: flow.readFlowRunTerminalDeliveriesSync(db, scene.id), flowStatus: flow.readFlowRunTerminalDeliveryStatusSync(db, scene.id) };
}
function summaryState(scene: NoticeScene, actionId: string) {
	return { observation: readNoticeState(scene), receiver: readSessionStopActionSync(scene.world.db, actionId)?.receivers.find(row => row.conversation_id === scene.owner.conversationId) };
}

function queuedUser(scene: NoticeScene) {
	const result = storage.submitCommand(scene.world.db, {
		client_command_id: "person_waiting", command_type: scene.receiver === "captain" ? "captain.send_message" : "ainode.send_message",
		conversation_id: scene.owner.conversationId, input: { text: "next real message" },
		server_ids: { command_id: "command_person", input_item_id: "item_person" }, now: scene.world.tick(),
	});
	expect(result.kind).toBe("accepted");
	return "command_person";
}
const profiles = SOURCES.flatMap((source) => (["captain", "teammate"] as Receiver[])
	.filter((receiver) => source !== "flow" || receiver === "captain").map((receiver) => ({ source, receiver })));

describe("notice delivery follows real carrier history, application and action boundaries", () => {
	for (const { source, receiver } of profiles) {
		it(`${source}/${receiver}: inline handover does not spend a notice-Turn budget`, async () => {
			const scene = await makeScene(source, receiver);
			scene.end();
			const before = readNoticeState(scene);
			const delivered = inlineNotice(scene);
			expect(delivered).toEqual(source === "flow" ? [scene.id] : 1);
			const after = readNoticeState(scene);
			expect(candidates(scene, "inline")).toEqual([]);
			expect(status(scene)).toEqual({ attempts: 1, counted: true, exhausted: false });
			expect(before.budget.used).toBe(0);
			expect(after.budget.used).toBe(0);
		});

		for (const history of ["kept", "discarded"] as const) {
			it(`${source}/${receiver}: history ${history} controls retry through the third failure and reopen`, async () => {
				const scene = await makeScene(source, receiver);
				expect(candidates(scene, "inline")).toEqual([]);
				expect(candidates(scene, "queue")).toEqual([]);
				expect(status(scene)).toEqual({ attempts: 0, counted: false, exhausted: false });
				scene.end();
				expect(candidates(scene, "inline")).toEqual([scene.id]);
				if (source === "flow") expect(handover.readFlowRunTerminalHandoverBlockerSync(scene.world.db, scene.id))
					.toEqual({ reason: "captain_turn_active", conversation_id: scene.owner.conversationId });
				else expect(candidates(scene, "queue")).toEqual([]);
				finishCaller(scene);
				expect(candidates(scene, "queue")).toEqual([scene.id]);
				for (let attempt = 1; attempt <= (history === "kept" ? 1 : 3); attempt++) {
					queueNotice(scene);
					const command = latestNoticeCommand(scene), turn = `history_${history}_${attempt}`;
					expect(status(scene)).toEqual({ attempts: attempt, counted: true, exhausted: false });
					expect(candidates(scene, "queue")).toEqual([]);
					expect(readQueuedApplicationBlock(scene.world.db, command)).toBeNull();
					expect(storage.applyQueuedCommand(scene.world.db, command.command_id, { turn_id: turn }, scene.world.tick()).applied_turn_id).toBe(turn);
					storage.startTurn(scene.world.db, turn, scene.world.tick());
					if (history === "kept") {
						storage.startModelCall(scene.world.db, { model_call_id: "answer_before_failure", turn_id: turn,
							provider_id: "fixture", model_id: "deterministic", created_at: scene.world.tick() });
						storage.completeModelCall(scene.world.db, { model_call_id: "answer_before_failure",
							responses: [{ item_kind: "assistant_output", text_body: "I read the notice." }], terminal_at: scene.world.tick() });
					}
					storage.terminalizeTurn(scene.world.db, { turn_id: turn, status: "failed", terminal_at: scene.world.tick() });
					const expected = { attempts: attempt, counted: history === "kept", exhausted: attempt === 3 };
					const owed = history === "kept" || attempt === 3 ? [] : [scene.id];
					expect(status(scene)).toEqual(expected);
					expect(candidates(scene, "queue")).toEqual(owed);
					expect(isNoticeInputItemSync(scene.world.db, command.input_item_id)).toBe(true);
					await reopenScene(scene);
					expect(status(scene)).toEqual(expected);
					expect(candidates(scene, "queue")).toEqual(owed);
				}
				// A retained history or three lost carriers cannot create an additional delivery, even after reopen.
				queueNotice(scene);
				expect(status(scene)).toEqual({ attempts: history === "kept" ? 1 : 3,
					counted: history === "kept", exhausted: history === "discarded" });
				expect(candidates(scene, "queue")).toEqual([]);
			});
		}

		it(`${source}/${receiver}: application rereads a previous carrier restored by Resume`, async () => {
			const scene = await makeScene(source, receiver);
			scene.end(); finishCaller(scene); queueNotice(scene);
			const first = latestNoticeCommand(scene);
			const carrier = storage.applyQueuedCommand(scene.world.db, first.command_id, { turn_id: "lost_carrier" }, scene.world.tick());
			expect(carrier.applied_turn_id).toBe("lost_carrier");
			storage.startTurn(scene.world.db, "lost_carrier", scene.world.tick());
			storage.startModelCall(scene.world.db, { model_call_id: "unknown_carrier_model", turn_id: "lost_carrier", provider_id: "fixture", model_id: "deterministic", created_at: scene.world.tick() });
			storage.completeModelCall(scene.world.db, { model_call_id: "unknown_carrier_model", outcome: "unknown", terminal_at: scene.world.tick() });
			interruptSettledTurnForRecovery(scene.world.db, { turn_id: "lost_carrier", terminal_at: scene.world.tick() });
			expect(status(scene)).toEqual({ attempts: 1, counted: false, exhausted: false });
			queueNotice(scene);
			const replacement = latestNoticeCommand(scene);
			expect(replacement.command_id).not.toBe(first.command_id);
			expect(scene.world.db.transaction((tx) => readQueuedApplicationBlock(tx, replacement))).toEqual({ kind: "wait" });

			const retry = storage.submitCommand(scene.world.db, { client_command_id: "resume_carrier", command_type: "turn.retry_interrupted", conversation_id: scene.owner.conversationId, turn_id: "lost_carrier", server_ids: { turn_id: "resumed_carrier" }, now: scene.world.tick() });
			expect(retry.kind).toBe("accepted");

			storage.startTurn(scene.world.db, "resumed_carrier", scene.world.tick());
			finishTurn(scene.world, "resumed_carrier", scene.owner.conversationId);

			expect(scene.world.db.transaction((tx) => readQueuedApplicationBlock(tx, replacement))).toEqual({ kind: "stale", code: "notice_already_delivered", message: "A notice this queued input carries was already delivered by another input." });
			const beforeApply = scene.world.db.sqlite.prepare("SELECT turn_id FROM turns ORDER BY turn_ordinal,turn_id").all();
			const applied = storage.applyQueuedCommand(scene.world.db, replacement.command_id, {}, scene.world.tick());
			expect(applied).toMatchObject({ status: "failed", failure_code: "notice_already_delivered", applied_turn_id: null });
			expect(scene.world.db.sqlite.prepare("SELECT turn_id FROM turns ORDER BY turn_ordinal,turn_id").all()).toEqual(beforeApply);
			expect(status(scene)).toEqual({ attempts: 2, counted: true, exhausted: false });
		});

		for (const queue of ["empty", "user", "hold", "resume"] as const) {
			it(`${source}/${receiver}: queue ${queue} is checked at application`, async () => {
				const scene = await makeScene(source, receiver);
				scene.end();
				if (queue === "resume") {
					storage.startModelCall(scene.world.db, { model_call_id: "model_lost", turn_id: scene.caller, provider_id: "fixture", model_id: "deterministic", created_at: scene.world.tick() });
					storage.completeModelCall(scene.world.db, { model_call_id: "model_lost", outcome: "unknown", terminal_at: scene.world.tick() });
					interruptSettledTurnForRecovery(scene.world.db, { turn_id: scene.caller, terminal_at: scene.world.tick() });
				}
				else finishCaller(scene);
				const person = queue === "user" ? queuedUser(scene) : undefined;
				const scope = `conversation:${scene.owner.conversationId}`;
				if (queue === "hold") scene.world.db.transaction((tx) => holdQueueInTx(tx, { queue_scope: scope, client_command_id: "hold", at: scene.world.tick() }));

				queueNotice(scene);
				const command = latestNoticeCommand(scene);
				expect(status(scene)).toEqual({ attempts: 1, counted: true, exhausted: false });
				const applied = storage.applyQueuedCommand(scene.world.db, command.command_id, { turn_id: "queue_carrier" }, scene.world.tick());
				expect({ status: applied.status, turn: applied.applied_turn_id }).toEqual(queue === "empty"
					? { status: "applied", turn: "queue_carrier" } : { status: "queued", turn: null });
				const state = readCommandQueueStateSync(scene.world.db, scope);
				if (person) expect(state.ordered_command_ids).toEqual([person, command.command_id]);
				if (queue === "hold") {
					expect(state.held).toBe(true);
					expect(submitQueueManagementCommand(scene.world.db, { client_command_id: "release", command_type: "queue.release", queue_scope: scope, expected_snapshot_event_seq: state.snapshot_event_seq, now: scene.world.tick() }).kind).toBe("accepted");
					expect(storage.applyQueuedCommand(scene.world.db, command.command_id, { turn_id: "released_carrier" }, scene.world.tick()).status).toBe("applied");
				}
			});
		}

		for (const kind of ["stop", "kill"] as const) {
			it(`${source}/${receiver}: ${kind} while source is still running`, async () => {
				const scene = await makeScene(source, receiver);
				const result = storage.submitSessionStop(scene.world.db, { kind, client_command_id: `live_${kind}`, requested_by: { kind: "user" }, now: scene.world.tick() });
				expect(result.kind).toBe("applied");
				if (result.kind !== "applied") throw new Error("missing live action");
				const id = result.action.stop_action_id;
				const before = summaryState(scene, id);
				expect(before.observation.deferred).toBe(true);
				if (source === "reminder" && kind === "kill") {
					expect(scene.world.db.transaction((tx) => storage.cancelSessionKillRemindersInTx(tx, id, scene.world.tick()))).toEqual({ cancelled: 1, already_decided: 0 });
				}
				if (kind === "kill") scene.world.db.transaction((tx) => completeSessionKillInTx(tx, id, scene.world.tick()));
				if ((source === "background_shell" || source === "detached_shell" || source === "reminder") && kind === "stop") scene.end();
				const after = summaryState(scene, id);
				expect(after.observation.kill).toBeNull();
				if (source !== "flow") expect(candidates(scene, "queue")).toEqual([]);
				const turn = addTurn(scene.world, scene.owner, "real_after_live_stop");
				expect(attachStopSummaryForTurn(scene.world.db, turn, scene.world.tick()).kind).toBe("attached");
				finishTurn(scene.world, turn, scene.owner.conversationId);
				const released = summaryState(scene, id);
				expect(released.observation.deferred).toBe(false);
				const reported = source === "flow" || (kind === "stop" && source !== "spawn");
				expect(candidates(scene, "queue")).toEqual(reported ? [scene.id] : []);
			});

			it(`${source}/${receiver}: ${kind} holds an existing source until a real summary input`, async () => {
				const scene = await makeScene(source, receiver);
				// Let the source end independently before the action, so Stop/Kill cannot destroy it.
				scene.end();
				const result = storage.submitSessionStop(scene.world.db, { kind, client_command_id: `session_${kind}`, requested_by: { kind: "user" }, now: scene.world.tick() });
				expect(result.kind).toBe("applied");
				if (result.kind !== "applied") throw new Error(`stop result: ${result.kind}`);
				const actionId = result.action.stop_action_id;
				let s = summaryState(scene, actionId);
				expect(s.observation.deferred).toBe(true);
				expect(s.observation.pendingSummary).toEqual([actionId]);
				expect(s.receiver).toMatchObject({ summary: "pending", attempts: 0 });
				expect(candidates(scene, "queue")).toEqual(source === "flow" ? [scene.id] : []);
				if (kind === "kill") {
					expect(s.observation.kill?.stop_action_id).toBe(actionId);
					scene.world.db.transaction((tx) => completeSessionKillInTx(tx, actionId, scene.world.tick()));
				} else expect(s.observation.kill).toBeNull();
				s = summaryState(scene, actionId);
				expect(s.observation.kill).toBeNull();
				expect(s.observation.deferred).toBe(true);
				const turn = addTurn(scene.world, scene.owner, "real_after_stop");
				const attached = attachStopSummaryForTurn(scene.world.db, turn, scene.world.tick());
				expect(attached).toMatchObject({ kind: "attached", stop_action_ids: [actionId] });
				s = summaryState(scene, actionId);
				expect(s.receiver).toMatchObject({ summary: "delivered", attempts: 1 });
				expect(s.observation.deferred).toBe(false);
				finishTurn(scene.world, turn, scene.owner.conversationId);
				expect(candidates(scene, "queue")).toEqual([scene.id]);
			});
		}
	}

	it("P/D four cells after the entry fix; P1D0 is refused and P0D1 is only a read-only projection", async () => {
		const scene = await makeScene("background_shell", "teammate");
		const receipt = storage.submitTeammateDirectMessage({ db: scene.world.db,
			conversationId: scene.owner.conversationId, clientCommandId: "ordinary_person",
			text: "a person's direct message", at: scene.world.tick() });
		expect(receipt.queued).toBe(true);
		// Admission refuses this command; unsupported historical commands are outside the contract.
		const counts = () => ({
			commands: scene.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands").get(),
			items: scene.world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items").get(),
		});
		const before = counts();
		// The real route rejects before routing/writing/draining; this sentinel must never run a model.
		const context = { sessionId: scene.world.db.session.session_id, db: scene.world.db,
			agentRuntime: { drainReadyTurns: () => { throw new Error("Refused input must not drain runtime"); } },
		} as unknown as AppServerContext;
		const refused = await handleAppServerHttpMutationRequest(context, { method: "POST",
			path: `/sessions/${context.sessionId}/conversations/${scene.owner.conversationId}/agent-messages`,
			body: JSON.stringify({ client_command_id: "captain_runtime_notice_person", payload: { message: "a person's direct message" } }),
		});
		expect(refused.statusCode).toBe(400);
		expect(JSON.parse(refused.body)).toEqual({ status: "invalid_request",
			code: "reserved_client_command_id",
			message: "client_command_id may not start with agent_spawn_notice_, captain_runtime_notice_, captain_flow_terminal_: the runtime uses these for its own notices.",
		});
		expect(counts()).toEqual(before);

		scene.end();
		finishCaller(scene);
		queueNotice(scene);
		const delivered = latestNoticeCommand(scene);
		const rows = [
			{ p: false, d: false, client_command_id: "ordinary_person", input_item_id: receipt.itemId },
			// Read-only logical projection; no product command is relabelled or row forged.
			{ p: false, d: true, client_command_id: "logical_projection", input_item_id: delivered.input_item_id },
			{ p: true, d: true, client_command_id: delivered.client_command_id, input_item_id: delivered.input_item_id },
		];
		for (const row of rows) {
			const label = `PD/${Number(row.p)}${Number(row.d)}`;
			const current = isRuntimeNoticeCommand(scene.world.db, row);
			expect(current, label).toBe(row.d);

		}
	});

	it("Teammate's 24 notice Turns include failed Turns, stay owed at the limit, and reset after real input", async () => {
		const scene = await makeScene("background_shell", "teammate");
		const shells = Array.from({ length: 24 }, (_, n) => startAsyncShell(scene.world, scene.caller, `budget_${n}`));
		finishCaller(scene);
		for (const shell of shells) {
			endShell(scene.world, shell.processRef);
			// Different delivery boundaries spend separate places; simultaneous sources share one.
			queueNotice(scene);
		}
		scene.end();
		queueNotice(scene);
		let o = readNoticeState(scene);
		expect(o.budget).toMatchObject({ used: 24, limit: 24, reached: true });
		// Busy behavior is independent of the retired idle comparison; retain this exact budget member.
		expect(storage.readTeammateBusyReasonsSync(scene.world.db, [scene.owner.teammateId], { heldProcessRefs: new Set() })
			.get(scene.owner.teammateId)?.filter(reason => reason.kind === "notice_turn_limit")).toEqual([{
			kind: "notice_turn_limit", object_id: scene.owner.conversationId, conversation_id: scene.owner.conversationId,
			notice_budget: { used: 24, limit: 24 }, state: "24/24",
			description: `Conversation ${scene.owner.conversationId} has used its 24 notice Turns since the last message to the Teammate, so the 1 notice(s) it is owed wait for the next message.`,
		}]);
		expect(candidates(scene, "queue")).toHaveLength(1);
		const scope = `conversation:${scene.owner.conversationId}`;
		const commands = readCommandQueueStateSync(scene.world.db, scope).ordered_command_ids;
		expect(commands).toHaveLength(24);
		for (const [n, id] of commands.entries()) {
			const turn = `budget_carrier_${n}`;
			expect(storage.applyQueuedCommand(scene.world.db, id, { turn_id: turn }, scene.world.tick()).status).toBe("applied");
			storage.startTurn(scene.world.db, turn, scene.world.tick());
			storage.terminalizeTurn(scene.world.db, { turn_id: turn, status: n === 0 ? "failed" : "completed", terminal_at: scene.world.tick() });
		}
		o = readNoticeState(scene);
		expect(o.budget.used).toBe(24);
		queueNotice(scene);
		expect(readCommandQueueStateSync(scene.world.db, scope).pending_count).toBe(0);
		const user = queuedUser(scene);
		expect(readNoticeState(scene).budget.used).toBe(24);
		expect(storage.applyQueuedCommand(scene.world.db, user, { turn_id: "budget_real_reset" }, scene.world.tick()).status).toBe("applied");
		storage.startTurn(scene.world.db, "budget_real_reset", scene.world.tick());
		finishTurn(scene.world, "budget_real_reset", scene.owner.conversationId);
		expect(readNoticeState(scene).budget).toMatchObject({ used: 0, reached: false });
		queueNotice(scene);
		expect(readNoticeState(scene).budget.used).toBe(1);
	});

	for (const receiver of ["captain", "teammate"] as const) {
		it(`${receiver}: combines ordered shell, reminder and Agent members in one carrier`, async () => {
			const scene = await makeScene("background_shell", receiver);
			const reminder = startTool(scene.world, scene.caller, "batch_reminder", "tool:captain.reminder_set", { note: "batch", delay_seconds: 600 });
			const scheduled = scene.world.db.transaction((tx) => scheduleReminderInTx(tx, { reminder_id: reminder, conversation_id: scene.owner.conversationId, turn_id: scene.caller, note: "batch", delay_seconds: 600, now: scene.world.tick() }));
			expect(scheduled.kind).toBe("scheduled");
			if (scheduled.kind !== "scheduled") throw new Error("reminder missing");
			finishTool(scene.world, reminder, { reminder_id: reminder });
			const lastShell = startAsyncShell(scene.world, scene.caller, "batch_shell");
			const child = spawnNotifyChild(scene.world, scene.owner, scene.caller, "batch_child");
			scene.end();
			scene.world.advanceTo(scheduled.due_at);
			expect(recordDueRemindersFiredSync(scene.world.db, scene.world.tick())).toEqual([reminder]);
			endShell(scene.world, lastShell.processRef);
			endChild(scene.world, child.childTurnId);
			finishCaller(scene);
			const ids = [scene.id, scheduled.notice_id, `shell_exit_${lastShell.toolInvocationId}`];
			expect(candidates(scene, "queue")).toEqual(ids);
			queueNotice(scene);
			const state = readCommandQueueStateSync(scene.world.db, `conversation:${scene.owner.conversationId}`);
			expect(state.pending_count).toBe(1);
			const deliveries = scene.world.db.sqlite.prepare("SELECT notice_id,item_id FROM captain_runtime_notice_deliveries ORDER BY delivery_id").all() as Array<{ notice_id: string; item_id: string }>;
			expect(deliveries.map((d) => d.notice_id)).toEqual(ids);
			const itemIds = deliveries.map((d) => d.item_id);
			expect(itemIds).toEqual([itemIds[0], itemIds[0], itemIds[0]]);
			const spawnScene: NoticeScene = { ...scene, source: "spawn", id: child.agentSpawnId };
			queueNotice(spawnScene);
			expect(readCommandQueueStateSync(scene.world.db, `conversation:${scene.owner.conversationId}`).pending_count).toBe(1);
			expect(scene.world.db.sqlite.prepare("SELECT agent_spawn_id,item_id FROM agent_spawn_deliveries").all()).toEqual([{ agent_spawn_id: child.agentSpawnId, item_id: deliveries[0]!.item_id }]);

		});
	}

	it("Flow terminal tool result counts as its own channel without queuing a notice input", async () => {
		const scene = await makeScene("flow", "captain");
		const tool = startTool(scene.world, scene.caller, "flow_tool", "tool:graph.run", { graph_id: "graph_notice" });
		scene.end();
		expect(readNoticeState(scene).flowOwed.map((row) => row.flow_run_id)).toEqual([scene.id]);
		finishTool(scene.world, tool, { execution_phase: "terminal", flow_run_id: scene.id, status: "cancelled", graph_id: "graph_notice" });
		const o = readNoticeState(scene);
		expect(o.flowOwed).toEqual([]);
		expect(o.flowDeliveries).toMatchObject([{ flow_run_id: scene.id, channel: "tool_result", tool_invocation_id: tool }]);
		expect(o.flowStatus).toEqual({ attempts: 1, counted: true, exhausted: false });
		expect(isNoticeInputItemSync(scene.world.db, o.flowDeliveries[0]!.item_id)).toBe(true);
		expect(readCommandQueueStateSync(scene.world.db, `conversation:${scene.owner.conversationId}`).pending_count).toBe(0);
	});

	for (const { source, receiver } of profiles) {
		it(`${source}/${receiver}: closed receiver keeps read facts but refuses new input`, async () => {
			const scene = await makeScene(source, receiver);
			scene.end(); finishCaller(scene);
			closeConversation(scene.world.db, scene.owner.conversationId, scene.world.tick());
			const o = readNoticeState(scene);
			if (source === "flow") {
				expect(o.flowBlocker).toEqual({ reason: "no_captain" });
				expect(queueNotice(scene)).toEqual({ kind: "skipped", reason: "no_captain" });
			} else {
				const deliver = () => source === "spawn"
					? storage.deliverNoticeSourcesAsInputBatch(scene.world.db, { sources: [{ kind: "agent_spawn", id: scene.id }], conversation_id: scene.owner.conversationId, render: notice => notice.notice_id, render_agent_spawn: () => "ended", label_sources: true, now: scene.world.tick() })
					: storage.deliverRuntimeNoticeAsInput(scene.world.db, { notice_id: scene.id, conversation_id: scene.owner.conversationId, render: () => "ended", now: scene.world.tick() });
				expect(deliver).toThrow(`notice_input_unsupported_owner: conversation ${scene.owner.conversationId} is neither Captain's nor a named Teammate's open conversation.`);
			}
		});
	}

	for (const kind of ["stop", "kill"] as const) {
		it(`${kind}: later Flow can queue while old source is held; notice Turn only reminds`, async () => {
			const scene = await makeScene("flow", "captain");
			const stopped = storage.submitSessionStop(scene.world.db, { kind, client_command_id: "before_new_flow", requested_by: { kind: "user" }, now: scene.world.tick() });
			expect(stopped.kind).toBe("applied");
			if (stopped.kind !== "applied") throw new Error("missing action");
			const id = stopped.action.stop_action_id;
			if (kind === "kill") scene.world.db.transaction((tx) => completeSessionKillInTx(tx, id, scene.world.tick()));
			storage.createFlowRun(scene.world.db, { flow_run_id: "flow_after_action", graph_snapshot_id: "snapshot_notice", created_at: scene.world.tick() });
			storage.markFlowRunRunning(scene.world.db, "flow_after_action", scene.world.tick());
			expect(storage.submitCommand(scene.world.db, { client_command_id: "stop_later_flow", command_type: "flow.stop", flow_run_id: "flow_after_action", now: scene.world.tick() }).kind).toBe("accepted");
			scene.id = "flow_after_action";
			const before = summaryState(scene, id);
			expect(before.observation.deferred).toBe(true);
			expect(before.observation.flowDeferred).toBe(false);
			expect(before.observation.flowBlocker).toBeUndefined();
			expect(queueNotice(scene)).toMatchObject({ kind: "queued" });
			const command = latestNoticeCommand(scene);
			expect(storage.applyQueuedCommand(scene.world.db, command.command_id, { turn_id: "later_notice" }, scene.world.tick()).status).toBe("applied");
			storage.startTurn(scene.world.db, "later_notice", scene.world.tick());
			expect(attachStopSummaryForTurn(scene.world.db, "later_notice", scene.world.tick())).toMatchObject({ kind: "reminded", stop_action_ids: [id] });
			expect(attachStopSummaryForTurn(scene.world.db, "later_notice", scene.world.tick())).toEqual({ kind: "none", reason: "already_reminded" });
			expect(scene.world.db.sqlite.prepare("SELECT stop_action_id FROM session_stop_summary_deliveries WHERE stop_action_id=?").all(id)).toEqual([]);
			const after = summaryState(scene, id);
			expect(after.receiver).toMatchObject({ attempts: 0, summary: "pending" });
			expect(after.observation.deferred).toBe(true);
		});

		if (kind === "kill") it(`${kind}: summary failures exhaust three attempts instead of holding forever`, async () => {
			const scene = await makeScene("reminder", "captain");
			scene.end();
			const stopped = storage.submitSessionStop(scene.world.db, { kind, client_command_id: "stop_summary", requested_by: { kind: "user" }, now: scene.world.tick() });
			expect(stopped.kind).toBe("applied");
			if (stopped.kind !== "applied") throw new Error("summary action missing");
			const id = stopped.action.stop_action_id;
			if (kind === "kill") scene.world.db.transaction((tx) => completeSessionKillInTx(tx, id, scene.world.tick()));
			for (let n = 1; n <= 3; n++) {
				const turn = addTurn(scene.world, scene.owner, `summary_${n}`);
				expect(attachStopSummaryForTurn(scene.world.db, turn, scene.world.tick()).kind).toBe("attached");
				expect(summaryState(scene, id).receiver).toMatchObject({ summary: "delivered", attempts: n });
				storage.terminalizeTurn(scene.world.db, { turn_id: turn, status: "failed", terminal_at: scene.world.tick() });
				const s = summaryState(scene, id);
				expect(s.receiver).toMatchObject({ summary: n === 3 ? "exhausted" : "pending", attempts: n });
				expect(s.observation.deferred).toBe(n < 3);
			}
			const fourth = addTurn(scene.world, scene.owner, "summary_4");
			expect(attachStopSummaryForTurn(scene.world.db, fourth, scene.world.tick())).toEqual({ kind: "none", reason: "nothing_pending" });
			expect(summaryState(scene, id).receiver).toMatchObject({ summary: "exhausted", attempts: 3 });
		});
	}

	it("node's foreground Shell is not a notice source; node receives no Stop summary", async () => {
		const world = await openNoticeWorld();
		const { turnId, teammate: teammate } = addNodeTurn(world);
		const tool = startTool(world, turnId, "node_foreground", "tool:shell.exec", { command: "node command", mode: "foreground" });
		completeTestModelToolInvocation(world.db, { tool_invocation_id: tool, outcome: "success", tool_result: { ok: true, summary: "started", modelText: "started", structured: { process_ref: "node_process" } }, terminal_at: world.tick() });
		storage.startManagedShell(world.db, { process_ref: "node_process", origin_tool_invocation_id: tool, command: "node command", created_at: world.tick() });
		storage.markManagedShellRunning(world.db, "node_process", { started_at: world.tick() });
		endShell(world, "node_process");
		const scene: NoticeScene = { world, source: "background_shell", receiver: "teammate", owner: teammate, caller: turnId, id: `shell_exit_${tool}`, end: () => {} };
		expect(candidates(scene, "inline")).toEqual([]);
		const stop = storage.submitSessionStop(world.db, { kind: "stop", client_command_id: "node_stop", requested_by: { kind: "user" }, now: world.tick() });
		expect(stop.kind).toBe("applied");
		expect(attachStopSummaryForTurn(world.db, turnId, world.tick())).toEqual({ kind: "none", reason: "turn_not_open" });
	});
});

