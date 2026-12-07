import { describe, expect, it } from "vitest";
import { isConversationReopenNoticePendingSync } from "../../../../../storage/conversations/conversationReopenPolicy";
import { submitCommand, submitSessionStop } from "../../../../../storage";
import { CAPTAIN_HANDLE, addTurn, startAsyncShell } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import {
	handBackEvents, handBackReports, postHandBack, previewHandBack, settleHandBack, withHandBackScene,
} from "../../../../support/fixtures/server/reopenHandBack.support";

// WP11 / task65, phase1. These use the real dispatchers, not fake facades or future imports.
describe("reopen report hand-back through the server boundary", () => {
	it("returns durable per-item hand-back provenance through the report DTO, preserving informational items and requester authority", async () => {
		await withHandBackScene("mixed",async scene=>{
			const applied=await postHandBack(scene,"read_provenance");expect(applied.statusCode).toBe(200);
			const action=JSON.parse(applied.body).action;
			const changes=scene.world.db.sqlite.prepare("SELECT total_changes() n").get();
			const response=await handleAppServerHttpReadRequest(scene.world.context,{method:"GET",path:`/sessions/${scene.world.context.sessionId}/reopen-reports`,query:{include_resolved:"true"}});
			expect(response.statusCode).toBe(200);expect(scene.world.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(changes);
			const body=JSON.parse(response.body);
			const lost=body.reports.flatMap((report:{sections:{items:{kind:string;current:unknown}[]}[]})=>report.sections.flatMap(section=>section.items)).find((item:{kind:string})=>item.kind==="unknown_operation");
			expect(lost.current).toMatchObject({state:"informational",resolved_by:{handed_back:{action_id:action.action_id,requested_by:{actor_id:"actor_captain",conversation_id:CAPTAIN_HANDLE.conversationId},at:expect.any(String)}}});
		});
	});
	it("applies exclusions and keeps the omitted item in its own section, while rejecting conflicting or unauthorized requests", async () => {
		await withHandBackScene("mixed", async scene => {
			const flowRun=handBackReports(scene).reports[0]!.sections.flatMap(s=>s.items).find(i=>i.kind==="paused_flow")!;
			const selection={excluded_conversation_ids:[scene.builder.conversationId],excluded_items:[{report_id:scene.reportId,kind:flowRun.kind,object_id:flowRun.object_id,boundary_ref:flowRun.boundary_ref}]};
			const denied=await postHandBack(scene,"denied",{requested_by:{actor_id:scene.builder.actorId,conversation_id:scene.builder.conversationId}});
			expect(denied.statusCode).toBe(403);
			expect((await postHandBack(scene,"selection",selection)).statusCode).toBe(200); await settleHandBack(scene);
			expect(isConversationReopenNoticePendingSync(scene.world.db,scene.builder.conversationId)).toBe(true);
			expect(scene.world.model.requests.some(call=>call.actorId===scene.builder.actorId)).toBe(false);
			expect(scene.world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow_hand_back'").get()).toEqual({status:"paused"});
			expect(keepRequestText(scene.world.model.requests.find(call=>call.actorId==="actor_captain")!)).toContain("Not handed back this time: this item was left out of the hand-back.");
			expect((await postHandBack(scene,"selection",{...selection,note:"different"})).statusCode).toBe(409);
			const retry=await handleAppServerHttpMutationRequest(scene.world.context,{method:"POST",path:`/sessions/${scene.world.context.sessionId}/reopen-reports/hand-back/${JSON.parse((await postHandBack(scene,"selection",selection)).body).action.action_id}/retry`,body:JSON.stringify({client_command_id:"retry",payload:{requested_by:{actor_id:"actor_captain"}}})});
			expect(retry.statusCode).toBe(200);
		});
	});
	it("does not exclude the resumed reply when the user supplements an undelivered section", async () => {
		await withHandBackScene("builder", async scene => {
			const reply = handBackReports(scene).reports[0]!.sections.flatMap(section => section.items).find(item => item.kind === "interrupted_turn")!;
			const first = await postHandBack(scene, "user_excludes_reply_69", {excluded_items:[{
				report_id:scene.reportId,kind:reply.kind,object_id:reply.object_id,boundary_ref:reply.boundary_ref,
			}]});
			expect(first.statusCode).toBe(200);
			await settleHandBack(scene);
			expect(scene.world.model.requests).toHaveLength(0);
			expect(scene.world.db.sqlite.prepare("SELECT item_id FROM reopen_report_section_deliveries").all()).toEqual([]);
			expect((await postHandBack(scene, "user_supplements_reply_69")).statusCode).toBe(200);
			await settleHandBack(scene);
			const request = scene.world.model.requests.find(call => call.actorId === scene.builder.actorId)!;
			expect(request).toBeDefined();
			expect((await scene.world.turns(scene.builder.conversationId)).find(turn => turn.turn_id === request.turnId)?.retry_of_turn_id).toBe(scene.builderTurn);
			const section = request.request.input.find(item => item.text.includes("[Runtime report, not a user message]"))!;
			expect(section.text).toContain("This is a new reply for the same input as the interrupted reply");
			const line = section.text.split("\n").find(line => line.startsWith(`- Interrupted reply ${scene.builderTurn}`))!;
			expect(line).toBeDefined();
			expect(line).not.toContain("Not handed back this time");
			expect(scene.world.db.sqlite.prepare("SELECT action_id FROM reopen_handback_actions").all()).toHaveLength(2);
			expect(scene.world.db.sqlite.prepare("SELECT action_id FROM reopen_report_handoffs WHERE conversation_id=?").get(scene.builder.conversationId)).toEqual({action_id:JSON.parse(first.body).action.action_id});
		}, {builderBackground:true});
	});

	it("control: actual recovery freezes Captain, two Teammates, Flow and a reopen-held queue without opening conversations", async () => {
		await withHandBackScene("mixed", async (scene) => {
			const before = scene.world.db.sqlite.prepare("SELECT total_changes() n").get();
			const report = handBackReports(scene).reports[0]!;
			expect(report.report_id).toBe(scene.reportId);
			expect(report.sections.map(section => section.conversation_id).sort()).toEqual([
				CAPTAIN_HANDLE.conversationId, scene.builder.conversationId, scene.observer.conversationId,
			].sort());
			const captainSection = report.sections.find(section => section.conversation_id === CAPTAIN_HANDLE.conversationId)!;
			expect(captainSection.items.map(item => item.kind)).toEqual(expect.arrayContaining(["interrupted_turn", "paused_flow", "held_queue"]));
			const observer = report.sections.find(section => section.conversation_id === scene.observer.conversationId)!;
			expect(observer.items.map(item => item.kind)).toEqual(expect.arrayContaining(["unknown_operation", "owed_notice"]));
			for (const section of report.sections) expect(isConversationReopenNoticePendingSync(scene.world.db, section.conversation_id)).toBe(true);
			expect(scene.world.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
			expect(scene.world.model.requests).toEqual([]);
		});
	});
	it("previews the mixed action with no writes or requests, including the notice-only Teammate", async () => {
		await withHandBackScene("mixed", async scene => {
			const before = scene.world.db.sqlite.prepare("SELECT total_changes() n").get();
			const response = await previewHandBack(scene);
			expect(response.statusCode).toBe(200);
			const body = JSON.parse(response.body);
			expect(body).toMatchObject({ turns: { captain: 1, teammate: 1, nimbling: 0, total: 2 }, flow_run_ids: ["flow_hand_back"] });
			expect(body.sections.map((section: { conversation_id: string }) => section.conversation_id).sort()).toEqual([
				CAPTAIN_HANDLE.conversationId, scene.builder.conversationId, scene.observer.conversationId,
			].sort());
			expect(body.reopen_held_queues).toHaveLength(1);
			expect(body.notice_conversation_ids).toContain(scene.observer.conversationId);
			expect(scene.world.db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
			expect(scene.world.model.requests).toEqual([]);
		});
	});
	it("excludes a conversation and the Flow by their frozen identities without mutating the report", async () => {
		await withHandBackScene("mixed", async scene => {
			const before = handBackReports(scene);
			const flowRun = before.reports[0]!.sections.flatMap(section => section.items).find(item => item.kind === "paused_flow")!;
			const response = await previewHandBack(scene, {
				excluded_conversation_ids: JSON.stringify([scene.builder.conversationId]),
				excluded_items: JSON.stringify([{ report_id: scene.reportId, kind: flowRun.kind, object_id: flowRun.object_id, boundary_ref: flowRun.boundary_ref }]),
			});
			expect(response.statusCode).toBe(200);
			const body = JSON.parse(response.body);
			expect(body).toMatchObject({ turns: { captain: 1, teammate: 0, nimbling: 0, total: 1 }, flow_run_ids: [] });
			expect(body.sections.map((section: { conversation_id: string }) => section.conversation_id)).not.toContain(scene.builder.conversationId);
			expect(handBackReports(scene)).toEqual(before);
			expect(scene.world.model.requests).toEqual([]);
		});
	});
	it("resumes Captain then Teammate, continues Flow, releases the reopen Hold, and does not redo successful steps", async () => {
		await withHandBackScene("mixed", async scene => {
			const response = await postHandBack(scene);
			expect(response.statusCode).toBe(200);
			const handed = scene.world.db.sqlite.prepare("SELECT conversation_id,after_event_seq FROM reopen_report_handoffs WHERE report_id=? ORDER BY conversation_id").all(scene.reportId!) as Array<{ conversation_id: string; after_event_seq: number }>;
			expect(handed.map(row => row.conversation_id)).toEqual([
				CAPTAIN_HANDLE.conversationId, scene.builder.conversationId, scene.observer.conversationId,
			].sort());
			await settleHandBack(scene);
			const events = handBackEvents(scene);
			expect(handed.every(row => row.after_event_seq < events[0]!.event_seq)).toBe(true);
			expect(events.map(event => event.event_type)).toEqual([
				"turn.interrupted_retried", "turn.interrupted_retried", "flow_run.continued", "queue.released",
			]);
			expect(events.slice(0, 2).map(event => event.subject_id)).toEqual([scene.captainTurn, scene.builderTurn]);
			const requests = scene.world.model.requests.length;
			expect((await postHandBack(scene)).statusCode).toBe(200);
			await settleHandBack(scene);
			expect(handBackEvents(scene)).toEqual(events);
			expect(scene.world.model.requests).toHaveLength(requests);
		});
	});
	it.each(["pause", "kill"] as const)("rejects while Session %s prevents admission and leaves every conversation closed", async blocker => {
		await withHandBackScene("captain", async scene => {
			if (blocker === "pause") {
				const result = submitCommand(scene.world.db, { command_type: "session.pause", client_command_id: "pause_hand_back", expected_control_sequence: 0, now: scene.world.now() });
				expect(result).toMatchObject({ kind: "accepted", command: { status: "applied" } });
			} else {
				const current = { ...scene.facts, tick: scene.world.now };
				const turn = addTurn(current, CAPTAIN_HANDLE, "kill_pending_hand_back");
				startAsyncShell(current, turn, "kill_pending_hand_back");
				const kill = submitSessionStop(scene.world.db, { kind: "kill", client_command_id: "kill_hand_back", requested_by: { kind: "user" }, now: scene.world.now() });
				expect(kill.kind).toBe("applied");
				if (kill.kind !== "applied") throw new Error(JSON.stringify(kill));
				// This case deliberately stops before cleanup; require exactly this action's undecidable finding.
				scene.world.expectedSoundness = { undecidable: [{ invariant: 4, code: "kill_cleanup_incomplete", subject_id: kill.action.stop_action_id }] };
			}
			const before = handBackEvents(scene);
			const response = await postHandBack(scene);
			expect(response.statusCode).toBe(409);
			expect(response.body).toMatch(blocker === "pause" ? /paus|\u6682\u505c/i : /kill|\u6e05\u7406/i);
			expect(handBackEvents(scene)).toEqual(before);
			expect(isConversationReopenNoticePendingSync(scene.world.db, CAPTAIN_HANDLE.conversationId)).toBe(true);
			expect(scene.world.model.requests).toEqual([]);
		});
	});
});
