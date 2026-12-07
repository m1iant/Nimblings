import { describe, expect, it } from "vitest";

import { readCommandByClientIdSync } from "../../../../../storage";
import { abandonReopenedTurn, reachReopenBoundary, reopenQuietly, sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

// A Teammate working on a task Captain delegated hands a long command back to the background (handback_seconds); the host is
// killed after the handback was stored and before the call's result was (async-behavior-table.md K42). The next host must settle
// the known handback once without claiming to know the untracked command's outcome. The sampled background task is interrupted;
// its result waits for Captain's real opening. The kill point is the first outermost transaction after handback (see the scenario).

describe("restart: a delegated task's handback cut before its result was stored", { timeout: testTime(120_000) }, () => {
	it("restart K42: keeps the handback fact once, fences the task, and reports its interruption only at Captain's opening", async () => {
		await withRestartHost("task_handback_cut", async (restart) => {
			restart.startChild();
			// The wrapper sits on the connection the host's runtime really uses.
			expect(await restart.waitForEvent("connection")).toMatchObject({ same_as_context: true });
			const cut = await restart.waitForEvent("dying_after_handback", 90_000);
			// Exactly the window: handback stored, result not stored, the call still running; earlier transactions all went through.
			expect(cut).toMatchObject({ handback_stored: true, result_stored: false });
			expect(Number(cut.delegated_before)).toBeGreaterThan(0);
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");

			const host = await restart.startNextHost((call) => call.actorId === "actor_captain" ? { text: "noted" } : { text: "worker done" });
			const db = host.db!;
			const callId = String(cut.tool_invocation_id);
			// The delegated work the wrapper let through is in the database: the spawn and the call itself.
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT 1 AS one FROM tool_invocation_detachments WHERE tool_invocation_id=? AND detached_by='handback'").get(callId)).toEqual({ one: 1 });
			const task = db.sqlite.prepare("SELECT turn_row.turn_id,turn_row.conversation_id,turn_row.status FROM agent_spawns spawn JOIN turns turn_row ON turn_row.turn_id=spawn.child_turn_id").get() as { turn_id: string; conversation_id: string; status: string };
			expect(task.status).toBe("interrupted");
			expect((await restart.conversation(task.conversation_id)).pending_resume).toBeUndefined();
			expect(restart.model!.requests).toEqual([]);
			const readHandback = () => db.sqlite.prepare("SELECT operation.operation_status,operation.outcome,tool.error_json,tool.result_item_id FROM tool_invocations tool JOIN operations operation ON operation.operation_id=tool.tool_invocation_id WHERE tool.tool_invocation_id=?").get(callId) as { error_json: string; result_item_id: string | null };
			const handback = readHandback();
			expect(handback).toMatchObject({ operation_status: "crashed", outcome: "unknown", result_item_id: null });
			expect(JSON.parse(handback.error_json)).toMatchObject({ code: "moved_call_lost_on_restart", retryable: false });
			expect(JSON.parse(handback.error_json).message).toContain("the command was handed back to the background");
			expect(JSON.parse(handback.error_json).message).toContain("the process may still be running or may have ended");
			const originalSpawns = db.sqlite.prepare("SELECT * FROM agent_spawns").all();
			const originalShells = db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").all();
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
			await restart.sendCaptain("Report what happened to the delegated task.", "open_handback_result");
			await waitUntil(async () => (await restart.turns()).every((turn) => turn.status === "completed"), "Captain idle", { timeoutMs: 20_000 });
			expect(restart.model!.requests).toHaveLength(1);
			const notice = requestText(restart.model!.requests[0]!);
			expect(notice).toContain("was interrupted by a host restart and was not run again");
			expect(notice).not.toContain("worker done");
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toHaveLength(1);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawns").all()).toEqual(originalSpawns);
			expect(db.sqlite.prepare("SELECT tool_invocation_id FROM tool_invocations WHERE tool_id='tool:shell.exec'").all()).toEqual(originalShells);
			expect(readHandback()).toEqual(handback);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocation_detachments WHERE tool_invocation_id=?").get(callId)).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(task.turn_id)).toEqual({ status: "interrupted" });
			restart.assertSound();
		});
	});
	// Nimblings cannot hand back shell work. Keep K42's Teammate case above intact;
	// the applicable Nimbling cut is direct chat after its original delegation ended.
	for (const exit of ["close", "kill"] as const) it(`${exit}: completing a post-delegation direct chat never hands the original Nimbling task back twice`, async () => {
		await withRestartHost(`reopen-spawned-nimbling-model-${exit}`, async run => {
			const cut = await reachReopenBoundary(run, exit), host = await reopenQuietly(run), db = host.db!;
			const original = db.sqlite.prepare("SELECT * FROM agent_spawns ORDER BY agent_spawn_id").all();
			const deliveries = db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries ORDER BY delivery_id").all();
			expect(original).toHaveLength(1); expect(deliveries).toHaveLength(1);
			const boundary = db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").get(String(cut.turn_id)) as { event_seq: number } | undefined;
			expect(boundary, "post-task Nimbling direct chat has its own explicit recovery").toBeTruthy();
			expect(abandonReopenedTurn(run, cut, boundary!.event_seq)).toMatchObject({ kind: "accepted" });
			await sendReopenedMessage(run, "spawned-nimbling", String(cut.conversation_id), "POST-REOPEN NIMBLING CHAT", "post_reopen_nimbling");
			await waitUntil(() => run.model!.requests.some(call => call.request.input.some(item => item.text === "POST-REOPEN NIMBLING CHAT")), "new Nimbling chat executes");
			const command = readCommandByClientIdSync(db, "post_reopen_nimbling"); expect(command).toMatchObject({ command_type: "ainode.send_message", status: "applied" });
			const parent = (original[0] as { child_turn_id: string }).child_turn_id;
			expect(db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE input_item_id=?").get(command!.input_item_id!)).toEqual({ parent_turn_id: parent });
			expect(db.sqlite.prepare("SELECT * FROM agent_spawns ORDER BY agent_spawn_id").all()).toEqual(original);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries ORDER BY delivery_id").all()).toEqual(deliveries);
			expect(run.model!.requests.filter(call => call.actorId === "actor_captain")).toEqual([]); run.assertSound();
		});
	}, testTime(60_000));

});
