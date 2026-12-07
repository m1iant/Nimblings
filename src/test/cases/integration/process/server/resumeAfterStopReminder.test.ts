import { handleAppServerHttpMutationRequest } from "../../../../../server/http/mutationRouter";
import { describe, expect, it } from "vitest";
import { postCaptainUserMessageRoute, postSessionStopRoute } from "../../../../../server";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { isConversationDeferredSync, pendingStopSummaryActionIdsSync } from "../../../../../storage/sessions/sessionStopDeferral";
import { type StopSummaryBody } from "../../../../../storage/sessions/sessionStopFactOwner";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { teammateConversationId } from "../../../../support/fixtures/server/restartHostScenarios.support";
import { RESTART_SESSION_ID, withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { testTime } from "../../../../support/common/testTime";

// K22 migrated to the approved behavior-2 contract: explicit Resume is the user speaking.
// Physically kill a real owner at its second model request, then Stop/Kill a real queued input.
// Resume delivers the full report in its first request and lifts the notice hold exactly once.
// A later message may still see the report in history; it must not create another summary delivery.
const FULL_REPORT = "This is what happened after you were stopped";

async function resumeAfter(owner: "captain" | "teammate", action: "stop" | "kill") {
	await withRestartHost(owner === "captain" ? "k22_captain" : "k22_teammate", async (restart) => {
		restart.startChild();
		const cut = await restart.waitForEvent("owner_cut", 30_000);
		expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
		const host = await restart.startNextHost(() => ({ text: "carried on" }));
		const db = host.db!;
		const cutTurnId = String(cut.turn_id);
		const conversationId = owner === "captain" ? "conversation_captain" : teammateConversationId(host, "worker");
		await waitUntil(async () => (await restart.conversation(conversationId)).retryable_interrupted_turn_id === cutTurnId, "the cut Turn offered for Resume", { timeoutMs: 20_000 });
		expect(restart.model!.requests).toEqual([]);
		const send = (text: string, clientCommandId: string) => owner === "captain"
			? postCaptainUserMessageRoute(host.context!, { sessionId: RESTART_SESSION_ID }, {
				client_command_id: clientCommandId, payload: { message_text: text, conversation_id: conversationId, requested_by: { actor_id: "actor_captain", conversation_id: conversationId } },
			}, { completion: "admitted" })
			: handleAppServerHttpMutationRequest(host.context!, {
				method: "POST", path: `/sessions/${RESTART_SESSION_ID}/conversations/${conversationId}/agent-messages`,
				body: JSON.stringify({ client_command_id: clientCommandId, payload: { message: text } }),
			});

		// The lost background command is already settled on reopen. A queued real message
		// gives Stop/Kill actual work to hold without cancelling the interrupted Resume source.
		const anchorClientId = `k22_anchor_${action}`;
		await send("QUEUED STOP HOLD ANCHOR", anchorClientId);
		const anchor = db.sqlite.prepare("SELECT command_id,status,applied_turn_id FROM commands WHERE client_command_id=?").get(anchorClientId) as { command_id: string; status: string; applied_turn_id: string | null };
		expect(anchor).toMatchObject({ status: "queued", applied_turn_id: null });
		const stopped = await postSessionStopRoute(host.context!, { sessionId: RESTART_SESSION_ID, action }, killBody(`k22_${action}`));
		expect(stopped.body).toMatchObject({ status: "applied" });
		const pending = () => pendingStopSummaryActionIdsSync(db, conversationId);
		await waitUntil(() => pending().length === 1, "the owner owed the action's summary", { timeoutMs: 20_000 });
		const actionId = pending()[0]!;
		const deliveries = () => db.sqlite.prepare(`SELECT delivery.item_id,item.producer_turn_id
			FROM session_stop_summary_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id
			WHERE delivery.conversation_id=? ORDER BY delivery.delivery_id`).all(conversationId);
		expect(deliveries()).toEqual([]);
		expect(isConversationDeferredSync(db, conversationId)).toBe(true);
		// Remove only the scene's queued anchor through the page's own queue controls.
		for (const queueAction of ["cancel", "release"] as const) {
			const page = getQueuePageRoute(host.context!, { sessionId: RESTART_SESSION_ID, queueScope: `conversation:${conversationId}` }).body;
			if (page.status !== "ok") throw new Error(JSON.stringify(page));
			if (queueAction === "cancel") expect(page.held).toBe(true);
			const response = await postQueueManagementRoute(host.context!, { sessionId: RESTART_SESSION_ID, action: queueAction }, {
				client_command_id: `k22_${queueAction}_${action}`, payload: {
					queue_scope: `conversation:${conversationId}`, expected_snapshot_event_seq: page.snapshot_event_seq,
					...(queueAction === "cancel" ? { target_command_id: anchor.command_id } : {}), requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
				},
			});
			expect(response.body).toMatchObject({ status: "completed" });
		}
		expect(restart.model!.requests).toEqual([]);
		expect(deliveries()).toEqual([]);
		expect(pending()).toEqual([actionId]);
		expect(isConversationDeferredSync(db, conversationId)).toBe(true);

		const resumePath = owner === "captain" ? `captain-turns/${cutTurnId}/resume` : `agent-turns/${cutTurnId}/resume`;
		const body = JSON.stringify({ client_command_id: `k22_resume_${action}`, payload: { conversation_id: conversationId, requested_by: { actor_id: owner === "captain" ? "actor_captain" : (db.sqlite.prepare("SELECT owner_actor_id AS a FROM conversations WHERE conversation_id=?").get(conversationId) as { a: string }).a, conversation_id: conversationId } } });
		const resumed = await fetch(`${host.url}/sessions/${RESTART_SESSION_ID}/${resumePath}`, { method: "POST", headers: { "content-type": "application/json" }, body });
		expect(await resumed.json()).toMatchObject({ status: "completed" });
		const retry = db.sqlite.prepare("SELECT turn_id,conversation_id FROM turns WHERE retry_of_turn_id=?").get(cutTurnId) as { turn_id: string; conversation_id: string };
		expect(retry.conversation_id).toBe(conversationId);
		expect(retry.turn_id).not.toBe(cutTurnId);
		await waitUntil(() => restart.model!.requests.some((call) => call.turnId === retry.turn_id), "the retry Turn's first request", { timeoutMs: 20_000 });
		const first = restart.model!.requests.find((call) => call.turnId === retry.turn_id)!;
		expect(requestText(first)).toContain(FULL_REPORT);
		const ownSummaries = first.request.input.flatMap((input) => {
			const item = db.sqlite.prepare("SELECT item_id,producer_turn_id,json_body FROM conversation_items WHERE item_id=? AND item_kind='system'")
				.get(input.provenance?.ref ?? "") as { item_id: string; producer_turn_id: string; json_body: string | null } | null;
			if (item?.producer_turn_id !== retry.turn_id || !item.json_body) return [];
			const summary = JSON.parse(item.json_body) as StopSummaryBody;
			return summary.kind === "session_stop_summary" ? [{ itemId: item.item_id, summary }] : [];
		});
		expect(ownSummaries).toHaveLength(1);
		expect(ownSummaries[0]!.summary).toMatchObject({ kind: "session_stop_summary", stop_action_ids: [actionId], actions: [{ stop_action_id: actionId, kind: action }] });
		expect(ownSummaries[0]!.summary.reminder).toBeUndefined();
		await waitUntil(async () => (await restart.turns(conversationId)).every((turn) => !["queued", "running"].includes(turn.status)), "the retry finished", { timeoutMs: 20_000 });
		expect(deliveries()).toEqual([{ item_id: ownSummaries[0]!.itemId, producer_turn_id: retry.turn_id }]);
		expect(pending()).toEqual([]);
		expect(isConversationDeferredSync(db, conversationId)).toBe(false);

		await send("what now?", `k22_next_${action}`);
		await waitUntil(() => restart.model!.requests.some((call) => call.turnId !== retry.turn_id && requestText(call).includes("what now?")), "the later real input runs", { timeoutMs: 20_000 });
		await waitUntil(async () => (await restart.turns(conversationId)).every((turn) => !["queued", "running"].includes(turn.status)), "idle", { timeoutMs: 20_000 });
		expect(deliveries()).toEqual([{ item_id: ownSummaries[0]!.itemId, producer_turn_id: retry.turn_id }]);
		expect(pending()).toEqual([]);
		restart.assertSound();
	});
}

describe("restart: Resume after a Session Stop or Kill delivers its full report (K22)", { timeout: testTime(120_000) }, () => {
	it("K22 Captain, Stop: Resume delivers once; the next real input does not redeliver", async () => { await resumeAfter("captain", "stop"); });
	it("K22 Captain, Kill: Resume delivers once; the next real input does not redeliver", async () => { await resumeAfter("captain", "kill"); });
	it("K22 Teammate, Stop: Resume delivers once; the next real input does not redeliver", async () => { await resumeAfter("teammate", "stop"); });
	it("K22 Teammate, Kill: Resume delivers once; the next real input does not redeliver", async () => { await resumeAfter("teammate", "kill"); });
});
