import { readSessionReopenReportsSync } from "../../../../../storage";
import { describe, expect, it } from "vitest";
import { readCommandQueueStateSync } from "../../../../../storage";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { REOPEN_INPUT, REOPEN_NEW_MESSAGE, REOPEN_OLD_MESSAGE } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { abandonReopenedTurn, reachReopenBoundary, releaseReopenedQueue, reopenQuietly, resumeReopenedTurn, sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";

describe("DONE-4-A: Abandon resolves exactly one persisted cut without inventing a reply", () => {
	for (const owner of ["captain", "teammate", "nimbling", "spawned-nimbling"] as const) for (const exit of ["close", "kill"] as const) {
		for (const boundary of ["model", "between"] as const) it(`${owner} / ${exit} / ${boundary}: exact Abandon, idempotency and existing answered/unanswered history eligibility`, async () => {
			await withRestartHost(`reopen-${owner}-${boundary}-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit, boundary);
				const host = await reopenQuietly(run);
				const db = host.db!;
				const retryable = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=? ORDER BY event_seq DESC LIMIT 1").get(String(cut.turn_id)) as { event_seq: number } | undefined;
				expect(retryable, "every owned host cut has an exact resolvable boundary").toBeTruthy();
				const snapshot = db.sqlite.prepare("SELECT turn_id,input_item_id,status FROM turns WHERE turn_id=?").get(String(cut.turn_id));
				const items = db.sqlite.prepare("SELECT item_id,text_body,json_body FROM conversation_items WHERE item_id=? OR producer_turn_id=? ORDER BY item_ordinal").all(String(cut.input_item_id), String(cut.turn_id));
				const reportBefore = readSessionReopenReportsSync(db,{include_resolved:true}).reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(item=>item.object_id===String(cut.turn_id))!;
				expect(reportBefore).toMatchObject({kind:"interrupted_turn",boundary_ref:{event_seq:retryable!.event_seq},current:{state:"open"}});
				const abandoned = abandonReopenedTurn(run, cut, retryable!.event_seq);
				expect(readSessionReopenReportsSync(db,{include_resolved:true}).reports.flatMap(report=>report.sections.flatMap(section=>section.items)).find(item=>item.object_id===String(cut.turn_id))!.current.state).toBe("resolved");
				expect(abandoned, JSON.stringify(abandoned)).toMatchObject({ kind: "accepted", command: { status: "applied" } });
				expect(abandonReopenedTurn(run, cut, retryable!.event_seq)).toMatchObject({ kind: "idempotent" });
				expect(abandonReopenedTurn(run, cut, retryable!.event_seq, "other_abandon")).toMatchObject({ kind: "rejected", code: "turn_recovery_stale" });
				expect(abandonReopenedTurn(run, cut, retryable!.event_seq + 1)).toMatchObject({ kind: "conflict" });
				expect(await resumeReopenedTurn(run, owner, cut)).toMatchObject(owner === "nimbling" || owner === "spawned-nimbling" ? { kind: "rejected", code: "turn_recovery_stale" } : { status: "failed", error: { code: "turn_recovery_stale" } });
				expect(run.model!.requests, "Abandon is neither a message nor an automatic retry").toHaveLength(0);
				expect(db.sqlite.prepare("SELECT turn_id,input_item_id,status FROM turns WHERE turn_id=?").get(String(cut.turn_id))).toEqual(snapshot);
				expect(db.sqlite.prepare("SELECT item_id,text_body,json_body FROM conversation_items WHERE item_id=? OR producer_turn_id=? ORDER BY item_ordinal").all(String(cut.input_item_id), String(cut.turn_id))).toEqual(items);
				expect(db.sqlite.prepare("SELECT turn_id FROM turns WHERE retry_of_turn_id=?").all(String(cut.turn_id))).toEqual([]);
				expect(db.sqlite.prepare("SELECT event_type,caused_by_event_seq FROM events WHERE event_type IN ('turn.interrupted_abandoned','turn.interrupted_retried') AND subject_id=? ORDER BY event_seq").all(String(cut.turn_id)))
					.toEqual([{ event_type: "turn.interrupted_abandoned", caused_by_event_seq: retryable!.event_seq }]);
				await sendReopenedMessage(run, owner, String(cut.conversation_id), REOPEN_NEW_MESSAGE, "new_after_abandon");
				await host.context!.captainInteractionService?.waitForIdle?.();
				await waitUntil(() => run.model!.requests.some((call) => requestText(call).includes(REOPEN_NEW_MESSAGE)), "the later genuine message is admitted");
				const text = requestText(run.model!.requests.at(-1)!);
				if (boundary === "between") { expect(text).toContain(REOPEN_INPUT); expect(text).toContain("COMMITTED-RESULT"); }
				else expect(text).not.toContain(REOPEN_INPUT);
				run.assertSound();
			});
		}, testTime(60_000));

		it(`${owner} / ${exit}: Resume wins the resolution race; a different Abandon is stale`, async () => {
			await withRestartHost(`reopen-${owner}-model-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit);
				const host = await reopenQuietly(run);
				const row = host.db!.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").get(String(cut.turn_id)) as { event_seq: number };
				expect(await resumeReopenedTurn(run, owner, cut)).toMatchObject(owner === "nimbling" || owner === "spawned-nimbling" ? { kind: "accepted" } : { status: "completed" });
				expect(abandonReopenedTurn(run, cut, row.event_seq)).toMatchObject({ kind: "rejected", code: "turn_recovery_stale" });
				expect(host.db!.sqlite.prepare("SELECT event_type FROM events WHERE event_type IN ('turn.interrupted_abandoned','turn.interrupted_retried') AND subject_id=? ORDER BY event_seq").all(String(cut.turn_id)))
					.toEqual([{ event_type: "turn.interrupted_retried" }]);
				run.assertSound();
			});
		}, testTime(60_000));

		for (const releaseFirst of [false, true]) it(`${owner} / ${exit}: ${releaseFirst ? "Release then Abandon" : "Abandon then Release"} preserves Hold and the original ordinary FIFO`, async () => {
			await withRestartHost(`reopen-${owner}-queue-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit);
				const host = await reopenQuietly(run);
				const db = host.db!;
				const scope = `conversation:${cut.conversation_id}`;
				expect.soft(run.model!.requests).toHaveLength(0);
				expect(readCommandQueueStateSync(db, scope)).toMatchObject({ held: true, pending_count: 1 });
				const boundary = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").get(String(cut.turn_id)) as { event_seq: number } | undefined;
				expect(boundary).toBeTruthy();
				if (releaseFirst) { expect(await releaseReopenedQueue(run, scope)).toMatchObject({ body: { status: "completed" } }); await wakeSessionQueueRuntime(host.context!, scope); expect(run.model!.requests).toHaveLength(0); }
				expect(abandonReopenedTurn(run, cut, boundary!.event_seq)).toMatchObject({ kind: "accepted" });
				if (!releaseFirst) { expect(readCommandQueueStateSync(db, scope).held).toBe(true); expect(run.model!.requests).toHaveLength(0); await releaseReopenedQueue(run, scope); }
				await wakeSessionQueueRuntime(host.context!, scope);
				await waitUntil(() => run.model!.requests.length > 0, "the explicitly released old message");
				expect(run.model!.requests).toHaveLength(1);
				expect(run.model!.requests[0]!.request.input.filter((item) => item.text === REOPEN_OLD_MESSAGE).map((item) => item.text)).toEqual([REOPEN_OLD_MESSAGE]);
				run.assertSound();
			});
		}, testTime(60_000));
	}
});
