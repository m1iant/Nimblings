import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { expect } from "vitest";
import { postCaptainUserMessageRoute, postSessionStopRoute } from "../../../../server";
import { postCaptainTurnControlRoute } from "../../../../server/runtime/commandHandlers";
import { checkCaptainReminders } from "../../../../server/runtime/reminderWatch";
import { postQueueManagementRoute } from "../../../../server/conversations/queueCommandHandlers";
import { getQueuePageRoute } from "../../../../server/conversations/queuePages";
import { deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick } from "../../../../server/captain/captainRuntimeNotices";
import { listSessionStopActionsSync } from "../../../../storage";
import { isConversationDeferredSync } from "../../../../storage/sessions/sessionStopDeferral";
import { type StopSummaryBody } from "../../../../storage/sessions/sessionStopFactOwner";
import { noticeCarrierCountsSql } from "../../../../storage/sqlite/schema/schemaNoticeCarrier";
import { teammateDefinition } from "../execution/flowRuntimeFixtures.support";
import { waitUntil } from "../../common/wait";
import { withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest, type KeepScript } from "./asyncKeepWorld.support";
import { killBody } from "./sessionKillCleanupSupport";

// REFACTOR-ASYNC-20261113 / WP22 behavior 2. Real recovery/queue/Stop/Resume; only model replies and clock are controlled.
export const RESUME_REMINDER = "STOP_RESUME_OWED_REMINDER";
export const untilResume = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 15_000 });
export async function settleResume(world: AsyncKeepWorld) { await world.waitForCaptainIdle(); await world.waitForAgentsIdle(); }
export async function scanResume(world: AsyncKeepWorld) {
	checkCaptainReminders(world.context);
	deliverCaptainRuntimeNoticesAndKick(world.context);
	deliverTeammateRuntimeNoticesAndKick(world.context);
	await world.context.agentRuntime!.drainReadyTurns();
	await settleResume(world);
}
export function turnSummaries(world: AsyncKeepWorld, call: KeepRequest) {
	return call.request.input.flatMap((input, index) => {
		const row = world.db.sqlite.prepare("SELECT producer_turn_id,json_body FROM conversation_items WHERE item_id=? AND item_kind='system'")
			.get(input.provenance?.ref ?? "") as { producer_turn_id: string; json_body: string | null } | undefined;
		if (!row || row.producer_turn_id !== call.turnId || !row.json_body) return [];
		const body = JSON.parse(row.json_body) as StopSummaryBody;
		return body.kind === "session_stop_summary" ? [{ input, index, body }] : [];
	});
}
export function summaryDeliveries(world: AsyncKeepWorld, conversationId: string) {
	return world.db.sqlite.prepare(`SELECT delivery.item_id,item.producer_turn_id,${noticeCarrierCountsSql("delivery.item_id")} AS counts
		FROM session_stop_summary_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id
		WHERE delivery.conversation_id=? ORDER BY delivery.delivery_id`).all(conversationId) as Array<{ item_id: string; producer_turn_id: string; counts: number }>;
}
export async function queueControl(world: AsyncKeepWorld, conversationId: string, action: "release" | "cancel", commandId?: string) {
	const page = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope: `conversation:${conversationId}` }).body;
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	const response = await postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: {
			queue_scope: `conversation:${conversationId}`, expected_snapshot_event_seq: page.snapshot_event_seq,
			...(commandId ? { target_command_id: commandId } : {}), requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
		},
	});
	expect(response.body).toMatchObject({ status: "completed" });
}
export function resumeStopped(world: AsyncKeepWorld, turnId: string, owner: "captain" | "reviewer", commandId = world.ids.next("resume")) {
	const teammate = owner === "captain" ? undefined : world.teammates.get(owner)!;
	const conversationId = teammate?.conversationId ?? "conversation_captain";
	const body = { client_command_id: commandId, payload: { conversation_id: conversationId, requested_by: { actor_id: teammate?.actorId ?? "actor_captain", conversation_id: conversationId } } };
	return teammate
		? handleAppServerHttpMutationRequest(world.context, { method: "POST", path: `/sessions/${world.context.sessionId}/agent-turns/${turnId}/resume`, body: JSON.stringify(body) }).then((response) => {
			expect(response.statusCode).toBe(200); return JSON.parse(response.body) as { status: string };
		})
		: postCaptainTurnControlRoute(world.context, { sessionId: world.context.sessionId, turnId }, body, "resume").then((response) => {
			expect(response.http_status).toBe(200); return response.body;
		});
}
export type StopResumeScene = { world: AsyncKeepWorld; sourceTurnId: string; conversationId: string; owner: "captain" | "reviewer"; actionId: string; reminderId: string };

/** Snapshot a real in-flight request; Stop holds a real queued message without destroying the interrupted Resume target. */
export async function withStopResumeScene(options: { owner?: "captain" | "reviewer"; noticeInput?: boolean; script?: KeepScript }, run: (scene: StopResumeScene) => Promise<void>) {
	const owner = options.owner ?? "captain";
	await withAsyncKeepWorld({ tag: `stop-resume-${owner}-${options.noticeInput ? "notice" : "message"}`, teammates: [teammateDefinition("reviewer", "Reviewer")],
		script: (call) => call.turnRequest === 1 ? { tools: [{ tool_call_id: "retained_reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 120, note: RESUME_REMINDER } }] } : { text: "Original work answered." },
	}, async (original) => {
		const conversationId = owner === "captain" ? "conversation_captain" : original.teammates.get(owner)!.conversationId;
		const actorId = owner === "captain" ? "actor_captain" : original.teammates.get(owner)!.actorId;
		// Captain's independent sources make receiver-local counts distinguishable for Teammate.
		if (owner !== "captain") await original.sendCaptain("CAPTAIN ONLY SOURCE");
		const hold = original.model.holdRequest((call) => call.actorId === actorId && (options.noticeInput ? call.index > 1 && call.turnRequest === 1 : call.turnRequest === 2));
		let work: Promise<unknown> = Promise.resolve();
		try {
			if (options.noticeInput) {
				await original.sendCaptain("CREATE THE REMINDER"); await settleResume(original);
				original.clock.advanceBy(121_000); checkCaptainReminders(original.context);
			} else work = owner === "captain" ? original.sendCaptain("MESSAGE CUT BY RESTART") : original.sendTeammate(owner, "MESSAGE CUT BY RESTART");
			await untilResume(() => original.model.requests.some((call) => call.actorId === actorId && (options.noticeInput ? call.index > 1 : call.turnRequest === 2)), "the real request reaches the in-flight snapshot boundary");
			const inFlight = await hold.entered;
			const copy = await original.snapshotAndRecover(options.script ?? (() => ({ text: "Resumed answer." })));
			expect((await copy.conversation(conversationId)).retryable_interrupted_turn_id).toBe(inFlight.turnId);
			const commandId = copy.ids.next("stop_anchor");
			await (owner === "captain" ? postCaptainUserMessageRoute(copy.context, { sessionId: copy.context.sessionId }, {
				client_command_id: commandId, payload: { message_text: "QUEUED STOP HOLD ANCHOR", conversation_id: conversationId, requested_by: { actor_id: "actor_captain", conversation_id: conversationId } },
			}, { completion: "admitted" }) : copy.sendTeammate(owner, "QUEUED STOP HOLD ANCHOR", commandId));
			const queued = copy.db.sqlite.prepare("SELECT command_id,status,applied_turn_id FROM commands WHERE client_command_id=?").get(commandId) as { command_id: string; status: string; applied_turn_id: string | null };
			expect(queued).toMatchObject({ status: "queued", applied_turn_id: null });
			expect((await postSessionStopRoute(copy.context, { sessionId: copy.context.sessionId, action: "stop" }, killBody(copy.ids.next("stop")))).body.status).toBe("applied");
			const action = listSessionStopActionsSync(copy.db)[0]!;
			expect(action.scope.turn_ids).toEqual([]);
			expect(action.scope.held_queues.map((queue) => queue.queue_scope)).toContain(`conversation:${conversationId}`);
			await queueControl(copy, conversationId, "cancel", queued.command_id);
			await queueControl(copy, conversationId, "release");
			const reminderId = (copy.db.sqlite.prepare("SELECT reminder_id FROM reminders WHERE conversation_id=?").get(conversationId) as { reminder_id: string }).reminder_id;
			expect(summaryDeliveries(copy, conversationId)).toEqual([]);
			expect(isConversationDeferredSync(copy.db, conversationId)).toBe(true);
			expect(copy.model.requests).toEqual([]);
			await run({ world: copy, sourceTurnId: inFlight.turnId!, conversationId, owner, actionId: action.stop_action_id, reminderId: reminderId });
		} finally { hold.release(); await work; }
	});
}
