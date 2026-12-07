import { describe, expect, it } from "vitest";
import { isConversationReopenNoticePendingSync } from "../../../../../storage/conversations/conversationReopenPolicy";
import { noticeInputItemSql } from "../../../../../storage/conversations/conversationInputBudget";
import { testTime } from "../../../../support/common/testTime";
import { readNoticeDeliveryStatusSync, readConversationInterruptNoticeFactsSync, recordDueRemindersFiredSync, submitCommand } from "../../../../../storage";
import { captainScheduledReminderNoticeId } from "../../../../../core";
import { deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";
import { addTurn, CAPTAIN_HANDLE } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { handBackReports } from "../../../../support/fixtures/server/reopenHandBack.support";
import { keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import {
	HAND_BACK_PRIVATE, postHandBack, resumeHandBackControl, settleHandBack, withHandBackScene,
} from "../../../../support/fixtures/server/reopenHandBack.support";

describe("reopen hand-back first actual model requests", () => {
	it.each(["captain", "builder"] as const)("%s hand-back opens an older Interrupt for the original notice, but not a later Interrupt", async owner => {
		await withHandBackScene(owner === "captain" ? "interrupt-captain" : "interrupt-builder", async scene => {
			const handle = owner === "captain" ? CAPTAIN_HANDLE : scene.builder;
			const originalId = captainScheduledReminderNoticeId(scene.interruptReminders[0]!);
			const status = (id: string) => readNoticeDeliveryStatusSync(scene.world.db, { kind: "runtime_notice", id });
			expect(status(originalId)).toEqual({ attempts: 0, counted: false, exhausted: false });
			expect(handBackReports(scene).reports[0]!.sections.flatMap(section => section.items).some(item => item.kind === "owed_notice")).toBe(true);
			expect(status(originalId).counted, "reading the report is not original-notice delivery").toBe(false);
			expect(scene.world.model.requests).toEqual([]);
			expect((await postHandBack(scene)).statusCode).toBe(200);
			await settleHandBack(scene);
			const calls = scene.world.model.requests.filter(call => call.actorId === handle.actorId);
			expect(calls, "hand-back alone delivers the old held notice and its own section").toHaveLength(1);
			expect(keepRequestText(calls[0]!)).toContain("Each agent receives its own part");
			expect(keepRequestText(calls[0]!)).toContain("HAND-BACK-INTERRUPT-old");
			const delivery = scene.world.db.sqlite.prepare("SELECT item_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").get(originalId) as { item_id: string };
			expect(calls[0]!.request.input.some(item => item.provenance?.ref === delivery.item_id)).toBe(true);
			expect(status(originalId)).toMatchObject({ attempts: 1, counted: true });
			// A separate, later direct reply is interrupted. The earlier hand-back is not permanent consent.
			const laterTurn = addTurn({ db: scene.world.db, tick: scene.world.now }, handle, `later_interrupt_${owner}`);
			expect(submitCommand(scene.world.db, { command_type: "conversation.interrupt", client_command_id: "later_direct_interrupt",
				conversation_id: handle.conversationId, expected_turn_id: laterTurn, now: scene.world.now() }).kind).toBe("accepted");
			recordDueRemindersFiredSync(scene.world.db, "2030-01-04T00:00:00.000Z");
			deliverCaptainRuntimeNoticesAndKick(scene.world.context);
			deliverTeammateRuntimeNoticesAndKick(scene.world.context);
			await settleHandBack(scene);
			expect(scene.world.model.requests.filter(call => call.actorId === handle.actorId)).toHaveLength(1);
			const waiting = scene.world.db.sqlite.prepare(`SELECT command.status,command.applied_turn_id FROM captain_runtime_notice_deliveries delivery
				JOIN commands command ON command.input_item_id=delivery.item_id WHERE delivery.notice_id=?`)
				.all(captainScheduledReminderNoticeId(scene.interruptReminders[1]!));
			expect(waiting).toEqual([{ status: "queued", applied_turn_id: null }]);
			expect(readConversationInterruptNoticeFactsSync(scene.world.db, handle.conversationId)).toMatchObject([{ turn_id: laterTurn }]);
		});
	});
	it("hands the lost-only Teammate its notice before starting the Flow bound to it", async () => {
		await withHandBackScene("mixed", async scene => {
			// Observe the real dispatch boundary synchronously; scheduler awaits must not hide a missing durable carrier.
			const service = scene.world.context.flowRuntimeService!;
			const kick = service.kick;
			const noticesAtFlowWake: unknown[][] = [];
			service.kick = input => {
				noticesAtFlowWake.push(scene.world.db.sqlite.prepare(`SELECT command.command_id FROM captain_runtime_notice_deliveries delivery
					JOIN conversation_items item ON item.item_id=delivery.item_id JOIN commands command ON command.input_item_id=item.item_id
					WHERE item.conversation_id=? AND command.status IN ('queued','applied')`).all(scene.observer.conversationId));
				return kick.call(service, input);
			};
			try { expect((await postHandBack(scene)).statusCode).toBe(200); }
			finally { service.kick = kick; }
			await expect.poll(async () => (await scene.world.flowRun("flow_hand_back"))?.flow_status, { timeout: testTime(5000) }).toBe("succeeded");
			await settleHandBack(scene);
			expect(noticesAtFlowWake.length).toBeGreaterThan(0);
			expect(noticesAtFlowWake[0], "the original notice is durably queued before Flow is woken").not.toEqual([]);
			const calls = scene.world.model.requests.filter(call => call.actorId === scene.observer.actorId);
			expect(calls.length).toBeGreaterThanOrEqual(2);
			expect(calls[0]!.request.provenance?.node_run_id).toBeUndefined();
			expect(keepRequestText(calls[0]!)).toContain("Each agent receives its own part");
			expect(keepRequestText(calls[0]!)).toContain(HAND_BACK_PRIVATE.observer);
			const notice = (await scene.world.items(scene.observer.conversationId)).find(item => item.runtime_notice?.kind === "runtime_notice"
				&& item.runtime_notice.commands.some(command => command.launching_operation_id === scene.observerOperation));
			expect(notice).toBeDefined();
			expect(calls[0]!.request.input.some(item => item.provenance?.ref === notice!.item_id)).toBe(true);
			expect(calls.slice(1).some(call => call.request.provenance?.node_run_id)).toBe(true);
			expect(scene.world.db.sqlite.prepare("SELECT 1 FROM reopen_report_section_deliveries d JOIN conversation_items i ON i.item_id=d.item_id JOIN turns t ON t.turn_id=i.producer_turn_id WHERE t.node_run_id IS NOT NULL").all()).toEqual([]);
		}, { boundFlow: "observer", script: call => call.request.provenance?.node_run_id
			? { tools: [{ tool_call_id: "complete_observer_node", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE" } }] }
			: { text: "Acknowledged the original lost-command notice." } });
	});
	it("a lost-only Teammate can enter a node before hand-back, then receives its section and notice in an ordinary Turn after the node", async () => {
		await withHandBackScene("mixed", async scene => {
			const held = scene.world.model.holdRequest(call => call.actorId === scene.observer.actorId && Boolean(call.request.provenance?.node_run_id));
			let kick: ReturnType<NonNullable<typeof scene.world.context.flowRuntimeService>["kick"]> | undefined;
			let handed: ReturnType<typeof postHandBack> | undefined;
			try {
				expect(submitCommand(scene.world.db, { command_type: "flow.continue", client_command_id: "continue_before_hand_back",
					flow_run_id: "flow_hand_back", now: scene.world.now() })).toMatchObject({ kind: "accepted", command: { status: "applied" } });
				kick = scene.world.context.flowRuntimeService!.kick({ flowRunId: "flow_hand_back" });
				void kick.catch(() => undefined);
				await expect.poll(() => scene.world.model.requests.some(call => call.actorId === scene.observer.actorId && call.request.provenance?.node_run_id), { timeout: testTime(5000) }).toBe(true);
				const node = scene.world.model.requests.find(call => call.actorId === scene.observer.actorId && call.request.provenance?.node_run_id)!;
				expect(keepRequestText(node)).not.toContain("Each agent receives its own part");
				handed = postHandBack(scene);
				void handed.catch(() => undefined);
				await expect.poll(() => scene.world.db.sqlite.prepare("SELECT 1 FROM reopen_report_handoffs WHERE conversation_id=?").all(scene.observer.conversationId), { timeout: testTime(5000) }).toHaveLength(1);
				expect(scene.world.db.sqlite.prepare("SELECT 1 FROM reopen_report_section_deliveries WHERE conversation_id=?").all(scene.observer.conversationId)).toEqual([]);
				held.release();
				expect((await handed).statusCode).toBe(200);
				await kick;
				await expect.poll(async () => (await scene.world.flowRun("flow_hand_back"))?.flow_status, { timeout: testTime(5000) }).toBe("succeeded");
				// The normal post-Flow notice scan, with no user message, Resume or replacement task.
				deliverTeammateRuntimeNoticesAndKick(scene.world.context);
				await settleHandBack(scene);
				const ordinary = scene.world.model.requests.find(call => call.actorId === scene.observer.actorId && call.index > node.index && !call.request.provenance?.node_run_id);
				expect(ordinary).toBeDefined();
				expect(keepRequestText(ordinary!)).toContain("Each agent receives its own part");
				expect(keepRequestText(ordinary!)).toContain(HAND_BACK_PRIVATE.observer);
				const notice = (await scene.world.items(scene.observer.conversationId)).find(item => item.runtime_notice?.kind === "runtime_notice"
					&& item.runtime_notice.commands.some(command => command.launching_operation_id === scene.observerOperation));
				expect(notice).toBeDefined();
				expect(ordinary!.request.input.some(item => item.provenance?.ref === notice!.item_id)).toBe(true);
				expect(scene.world.db.sqlite.prepare("SELECT 1 FROM reopen_report_section_deliveries d JOIN conversation_items i ON i.item_id=d.item_id JOIN turns t ON t.turn_id=i.producer_turn_id WHERE t.node_run_id IS NOT NULL").all()).toEqual([]);
			} finally {
				held.release();
				await Promise.allSettled([kick, handed]);
			}
		}, { boundFlow: "observer", script: call => call.request.provenance?.node_run_id
			? { tools: [{ tool_call_id: "complete_before_hand_back", tool_id: "tool:ai_node.complete", arguments_json: { text: "NODE-DONE" } }] }
			: { text: "Acknowledged after the node ended." } });
	});
	it("a sidebar Nimbling resumes through its real owner with its own section in the first request",async()=>{
		await withHandBackScene("nimbling",async scene=>{
			expect((await postHandBack(scene)).statusCode).toBe(200); await settleHandBack(scene);
			const calls=scene.world.model.requests.filter(call=>call.actorId===scene.nimbling!.actor_id);
			expect(calls).toHaveLength(1);
			expect(keepRequestText(calls[0]!)).toContain("NIMBLING-PRIVATE-HAND-BACK");
			expect(keepRequestText(calls[0]!)).toContain("Each agent receives its own part");
			expect(calls[0]!.request.input.some(item=>item.provenance?.ref?.startsWith("host-resume:"))).toBe(false);
		});
	});
	it("the same Teammate's resumed reply completes before its continued Flow node, which never carries a new section", async () => {
		await withHandBackScene("mixed", async scene => {
			expect((await postHandBack(scene)).statusCode).toBe(200);
			await expect.poll(async () => (await scene.world.flowRun("flow_hand_back"))?.flow_status, {timeout:testTime(5000)}).toBe("succeeded");
			await settleHandBack(scene);
			const calls=scene.world.model.requests.filter(call=>call.actorId===scene.builder.actorId);
			expect(calls.length).toBeGreaterThanOrEqual(2);
			expect(calls[0]!.request.provenance?.node_run_id).toBeUndefined();
			expect(keepRequestText(calls[0]!)).toContain("Each agent receives its own part");
			const node=calls.find(call=>call.request.provenance?.node_run_id)!;
			expect(node).toBeDefined();
			expect(scene.world.db.sqlite.prepare("SELECT 1 FROM reopen_report_section_deliveries d JOIN conversation_items i ON i.item_id=d.item_id JOIN turns t ON t.turn_id=i.producer_turn_id WHERE t.node_run_id IS NOT NULL").all()).toEqual([]);
		}, {boundFlow:"builder", script:call=>call.request.provenance?.node_run_id
			? {tools:[{tool_call_id:"complete_node",tool_id:"tool:ai_node.complete",arguments_json:{text:"NODE-DONE"}}]}
			: {text:"Acknowledged without repeating external work."}});
	});
	it.each(["captain", "builder"] as const)("control: ordinary %s Resume reaches a real request and retains its standalone runtime explanation", async owner => {
		await withHandBackScene(owner, async scene => {
			await resumeHandBackControl(scene, owner);
			expect(scene.world.model.requests).toHaveLength(1);
			const text = keepRequestText(scene.world.model.requests[0]!);
			expect(text).toContain(HAND_BACK_PRIVATE[owner]);
			expect(text.match(/The user chose Resume/g)).toHaveLength(1);
			expect(scene.world.model.requests[0]!.request.input.filter(item => item.provenance?.ref?.startsWith("host-resume:"))).toHaveLength(1);
			expect(isConversationReopenNoticePendingSync(scene.world.db, owner === "captain" ? "conversation_captain" : scene.builder.conversationId)).toBe(false);
		});
	});
	it("gives each conversation only its own report body before the first request, then drains the original queued message", async () => {
		await withHandBackScene("mixed", async scene => {
			const queuedInput = (scene.world.db.sqlite.prepare("SELECT input_item_id FROM commands WHERE command_id=?").get(scene.queuedCommand!) as { input_item_id: string }).input_item_id;
			expect((await postHandBack(scene)).statusCode).toBe(200);
			await settleHandBack(scene);
			const requests = scene.world.model.requests;
			for (const [actorId, own, others] of [
				["actor_captain", HAND_BACK_PRIVATE.captain, [HAND_BACK_PRIVATE.builder, HAND_BACK_PRIVATE.observer]],
				[scene.builder.actorId, HAND_BACK_PRIVATE.builder, [HAND_BACK_PRIVATE.captain, HAND_BACK_PRIVATE.observer]],
				[scene.observer.actorId, HAND_BACK_PRIVATE.observer, [HAND_BACK_PRIVATE.captain, HAND_BACK_PRIVATE.builder]],
			] as const) {
				const first = requests.find(call => call.actorId === actorId);
				expect(first, `the real runtime starts ${actorId}'s own conversation`).toBeDefined();
				const text = keepRequestText(first!);
				expect(text).toContain(own);
				for (const other of others) expect(text).not.toContain(other);
				// The explanation belongs to the handed-back section, not a second generic Resume fragment.
				expect(first!.request.input.filter(item => item.provenance?.ref?.startsWith("host-resume:"))).toEqual([]);
				const sections = scene.world.db.sqlite.prepare(`SELECT item.item_id FROM conversation_items item
					WHERE item.producer_turn_id=? AND item.item_kind='system'
					AND json_extract(item.json_body,'$.kind')='reopen_report_section'`).all(first!.turnId!);
				expect(sections).toHaveLength(1);
			}
			const captainRequests = requests.filter(call => call.actorId === "actor_captain");
			// A report may quote a held message; only the original Item's actual request provenance proves it was applied.
			expect(captainRequests[0]!.request.input.some(item => item.provenance?.ref === queuedInput)).toBe(false);
			expect(captainRequests.slice(1).some(call => call.request.input.some(item => item.provenance?.ref === queuedInput))).toBe(true);
			const retry = (await scene.world.turns()).find(turn => turn.retry_of_turn_id === scene.captainTurn)!;
			const queued = scene.world.db.sqlite.prepare("SELECT applied_turn_id FROM commands WHERE command_id=?").get(scene.queuedCommand!) as { applied_turn_id: string };
			expect(queued.applied_turn_id).not.toBe(retry.turn_id);
			expect((await scene.world.turns()).find(turn => turn.turn_id === queued.applied_turn_id)?.status).toBe("completed");
		});
	});
	it("handing back only a lost command opens the real notice path without synthesizing a user message or repeating its launch", async () => {
		await withHandBackScene("observer", async scene => {
			// Notice Turns legitimately have an input Item. Forbid synthetic user work, while preserving that original pipeline.
			const inputs = () => scene.world.db.sqlite.prepare(`SELECT item_id FROM conversation_items WHERE conversation_id=? AND item_kind='user_input' AND NOT ${noticeInputItemSql("conversation_items.item_id")} ORDER BY item_id`).all(scene.observer.conversationId);
			const before = inputs();
			expect(scene.world.model.requests).toEqual([]);
			expect((await postHandBack(scene)).statusCode).toBe(200);
			await settleHandBack(scene);
			expect(inputs()).toEqual(before);
			expect(isConversationReopenNoticePendingSync(scene.world.db, scene.observer.conversationId)).toBe(false);
			const calls = scene.world.model.requests.filter(call => call.actorId === scene.observer.actorId);
			expect(calls).toHaveLength(1);
			expect(keepRequestText(calls[0]!)).toContain(HAND_BACK_PRIVATE.observer);
			const tools = await scene.world.tools(scene.observer.conversationId);
			expect([...new Set(tools.filter(tool => tool.tool_id === "tool:shell.exec").map(tool => tool.tool_invocation_id))]).toEqual([scene.observerOperation]);
			expect(scene.world.db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").all()).toEqual([{ tool_invocation_id: scene.observerOperation }]);
			const notices = (await scene.world.items(scene.observer.conversationId)).filter(item => item.runtime_notice?.kind === "runtime_notice"
				&& item.runtime_notice.commands.some(command => command.launching_operation_id === scene.observerOperation));
			expect(notices).toHaveLength(1);
			expect(calls[0]!.request.input.some(item => item.provenance?.ref === notices[0]!.item_id)).toBe(true);
			expect((await scene.world.turns(scene.observer.conversationId)).filter(turn => turn.input_item_id === notices[0]!.item_id)).toHaveLength(1);
		});
	});
});
