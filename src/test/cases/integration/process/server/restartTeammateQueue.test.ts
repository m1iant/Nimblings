import { describe, expect, it } from "vitest";
import { readCommandQueueStateSync, submitCommand, submitQueueManagementCommand } from "../../../../../storage";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { REOPEN_NEW_MESSAGE, REOPEN_OLD_MESSAGE } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { reachReopenBoundary, reopenQuietly, releaseReopenedQueue, resumeReopenedTurn, sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";

// DONE-4-A replaces K27's automatic queued-message start: both owners wait for Resume/Abandon
// and existing Release. Resume resolves the old input; it does not silently release the old FIFO.
describe("reopen: named conversation ordinary input queues stay held", () => {
	for (const owner of ["captain", "teammate", "nimbling", "spawned-nimbling"] as const) for (const exit of ["close", "kill"] as const) for (const alreadyHeld of [false, true]) it(`${owner} / ${exit} / ${alreadyHeld ? "existing user Hold" : "automatic reopen Hold"}: only an old queue, no Resume; Continue leaves Hold, Release is sufficient`, async () => {
		await withRestartHost(`reopen-${owner}-queue-only${alreadyHeld ? "-held" : ""}-${exit}`, async (run) => {
			const cut = await reachReopenBoundary(run, exit);
			if (alreadyHeld) expect(run.events().find(event => event.kind === "user_hold_result")?.result, "the real user Hold is accepted before closing").toMatchObject({ kind: "accepted" });
			const host = await reopenQuietly(run);
			const db = host.db!;
			const scope = `conversation:${cut.conversation_id}`;
			const old = db.sqlite.prepare("SELECT command_id,input_item_id,status FROM commands WHERE client_command_id='reopen_old_queued'").get();
			expect((await run.conversation(String(cut.conversation_id))).retryable_interrupted_turn_id).toBeUndefined();
			expect(readCommandQueueStateSync(db, scope)).toMatchObject({ held: true, pending_count: 1 });
			if (alreadyHeld) {
				const holds = db.sqlite.prepare("SELECT c.client_command_id,e.payload_json FROM events e JOIN commands c ON c.command_id=e.subject_id WHERE e.event_type='queue.held' AND c.queue_scope=? ORDER BY e.event_seq").all(scope) as Array<{ client_command_id: string; payload_json: string }>;
				expect(holds).toHaveLength(1);
				expect(holds[0]!.client_command_id).toBe("user_hold_before_close");
				expect(JSON.parse(holds[0]!.payload_json).hold_reason).toBeUndefined();
			}
			expect(submitCommand(db, { command_type: "session.continue", client_command_id: "continue_old_queue", expected_control_sequence: 1 }).kind).toBe("accepted");
			await wakeSessionQueueRuntime(host.context!, scope);
			expect.soft(run.model!.requests).toHaveLength(0);
			expect(db.sqlite.prepare("SELECT command_id,input_item_id,status FROM commands WHERE client_command_id='reopen_old_queued'").get()).toEqual(old);
			const snapshot = readCommandQueueStateSync(db, scope);
			expect(submitQueueManagementCommand(db, { command_type: "queue.release", client_command_id: "stale_release", queue_scope: scope,
				expected_snapshot_event_seq: snapshot.snapshot_event_seq - 1 })).toMatchObject({ kind: "rejected", code: "queue_snapshot_stale" });
			expect(readCommandQueueStateSync(db, scope)).toEqual(snapshot);
			expect(await releaseReopenedQueue(run, scope)).toMatchObject({ body: { status: "completed" } });
			await wakeSessionQueueRuntime(host.context!, scope);
			await waitUntil(() => run.model!.requests.length === 1 && Boolean(db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(String(cut.conversation_id))), "the released original message actually completes");
			expect(run.model!.requests).toHaveLength(1);
			expect(requestText(run.model!.requests[0]!)).toContain(REOPEN_OLD_MESSAGE);
			run.assertSound();
		});
	}, testTime(60_000));
	for (const owner of ["captain", "teammate", "nimbling", "spawned-nimbling"] as const) for (const exit of ["close", "kill"] as const) it(`${owner} / ${exit}: Resume does not release queued input; new Send cannot overtake it`, async () => {
		await withRestartHost(`reopen-${owner}-queue-${exit}`, async (run) => {
			const cut = await reachReopenBoundary(run, exit);
			const host = await reopenQuietly(run);
			const db = host.db!;
			const scope = `conversation:${cut.conversation_id}`;
			const old = db.sqlite.prepare("SELECT command_id,input_item_id,status FROM commands WHERE client_command_id='reopen_old_queued'").get() as { command_id: string; input_item_id: string; status: string };
			expect.soft(run.model!.requests, "neither conversation drains before an action").toHaveLength(0);
			expect(old, "accepted ordinary input belongs to the shared command queue").toMatchObject({ status: "queued" });
			expect(readCommandQueueStateSync(db, scope)).toMatchObject({ held: true, ordered_command_ids: [old.command_id] });
			expect(readCommandQueueStateSync(db, scope).automatic_head_command_id).toBeUndefined();
			expect(await resumeReopenedTurn(run, owner, cut)).toMatchObject(owner === "nimbling" || owner === "spawned-nimbling" ? { kind: "accepted" } : { status: "completed" });
			expect(readCommandQueueStateSync(db, scope).held).toBe(true);
			const resumed = run.model!.requests.length;
			await sendReopenedMessage(run, owner, String(cut.conversation_id), REOPEN_NEW_MESSAGE, "reopen_new");
			const newer = db.sqlite.prepare("SELECT command_id,input_item_id,status FROM commands WHERE client_command_id='reopen_new'").get() as typeof old;
			expect(newer.status).toBe("queued");
			expect(readCommandQueueStateSync(db, scope).ordered_command_ids).toEqual([old.command_id, newer.command_id]);
			expect(run.model!.requests).toHaveLength(resumed);
			expect(await releaseReopenedQueue(run, scope)).toMatchObject({ body: { status: "completed" } });
			await wakeSessionQueueRuntime(host.context!, scope);
			await waitUntil(() => run.model!.requests.length === resumed + 2 && Boolean(db.sqlite.prepare("SELECT 1 FROM commands c JOIN turns t ON t.turn_id=c.applied_turn_id WHERE c.command_id=? AND t.status='completed'").get(newer.command_id)), "both released messages complete in FIFO order");
			const calls = run.model!.requests.slice(resumed);
			expect(calls.map((call) => call.request.input.filter((item) => [old.input_item_id, newer.input_item_id].includes(item.provenance?.ref ?? "")).at(-1)?.provenance?.ref)).toEqual([old.input_item_id, newer.input_item_id]);
			expect(requestText(calls[0]!)).toContain(REOPEN_OLD_MESSAGE);
			expect(requestText(calls[1]!)).toContain(REOPEN_NEW_MESSAGE);
			expect(db.sqlite.prepare("SELECT command_id,input_item_id,status FROM commands WHERE client_command_id='reopen_old_queued'").get()).toEqual({ ...old, status: "applied" });
			run.assertSound();
		});
	}, testTime(60_000));
});
