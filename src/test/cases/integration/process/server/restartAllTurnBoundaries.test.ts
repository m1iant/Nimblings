import { readConversationRecoveryFactsSync, readConversationReopenStateSync } from "../../../../../storage";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { REOPEN_INPUT, type ReopenBoundary, type ReopenOwner } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { reachReopenBoundary, reopenQuietly, resumeReopenedTurn } from "../../../../support/fixtures/server/reopenAssertions.support";

// REFACTOR-ASYNC-20261113 / DONE-4-A: actual process close and SIGKILL, never a copy of a live DB.
// A foreground spawned child is owned by the outer Captain/Teammate's Resume, not an independently resumable Nimbling.
const ownerBoundaries: Record<ReopenOwner, ReopenBoundary[]> = {
	captain: ["model", "shell", "between", "spawn", "graph"],
	// graph.run is Captain-only; Teammate graph-node recovery belongs to C, not this outside-graph matrix.
	teammate: ["model", "shell", "between", "spawn"],
	nimbling: ["model", "shell", "between"],
	"spawned-nimbling": ["model", "shell", "between"],
};
const opening = (exit: "close" | "kill") => `[Runtime report, not a user message] ${exit === "close"
	? "The host was shut down before your previous reply finished." : "The previous host stopped before your previous reply finished."} The user chose Resume. This is a new Turn for the same input; the recorded history is kept. Earlier actions may already have affected files or external systems, and an interrupted action's outcome may be unknown. No previous tool call was automatically retried. Check the recorded results and the current state before repeating an action.`;

describe("DONE-4-A: every owned outside-graph cut waits for the user's Resume", () => {
	for (const owner of ["captain", "teammate", "nimbling", "spawned-nimbling"] as const) for (const boundary of ownerBoundaries[owner]) for (const exit of ["close", "kill"] as const) {
		it(`${owner} / ${boundary} / ${exit}: no silent work, same input in one new Turn, exact recovery opening`, async () => {
			await withRestartHost(`reopen-${owner}-${boundary}-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit, boundary);
				if (boundary === "between") {
					expect(cut).toMatchObject({ model_calls: 1, result_item_id: expect.any(String) });
					expect(run.events().filter((event) => event.kind === "unexpected_next_request")).toEqual([]);
				}
				const host = await reopenQuietly(run);
				const db = host.db!;
				expect.soft(run.model!.requests, "startup, queue kicks and notice scans must not resume the old input").toHaveLength(0);
				expect.soft((await run.conversation(String(cut.conversation_id))).retryable_interrupted_turn_id, "all real cut kinds offer the same explicit Resume").toBe(cut.turn_id);
				expect(db.sqlite.prepare("SELECT status,input_item_id FROM turns WHERE turn_id=?").get(String(cut.turn_id)))
					.toEqual({ status: "interrupted", input_item_id: cut.input_item_id });
				if (owner === "nimbling" || owner === "spawned-nimbling") {
					expect(readConversationReopenStateSync(db, String(cut.conversation_id)).notice_opening_pending).toBe(true);
					expect(readConversationRecoveryFactsSync(db, String(cut.conversation_id)).pending_resume).toMatchObject({ had_work: true, boundary_kind: boundary, can_resume: true, can_abandon: true });
				}
				const beforeTools = db.sqlite.prepare("SELECT tool_invocation_id,result_item_id FROM tool_invocations ORDER BY rowid").all();
				const flowRunIds = db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY created_at,flow_run_id").all();
				expect(await resumeReopenedTurn(run, owner, cut)).toMatchObject(owner === "nimbling" || owner === "spawned-nimbling" ? { kind: "accepted" } : { status: "completed" });
				await waitUntil(() => run.model!.requests.some((call) => call.actorId === cut.actor_id), "the user's new retry request");
				await host.context!.agentRuntime?.drainReadyTurns();
				const retry = db.sqlite.prepare("SELECT turn_id,input_item_id,retry_of_turn_id,status FROM turns WHERE retry_of_turn_id=?").all(String(cut.turn_id));
				expect(retry).toEqual([{ turn_id: expect.any(String), input_item_id: cut.input_item_id, retry_of_turn_id: cut.turn_id, status: "completed" }]);
				const call = run.model!.requests.find((entry) => entry.actorId === cut.actor_id)!;
				const frames = call.request.input.filter((item) => item.text === opening(exit));
				expect(frames, "the full new report is present once, with the accurate closed/lost wording").toHaveLength(1);
				const frame = call.request.input.indexOf(frames[0]!);
				const input = call.request.input.findIndex((item) => item.provenance?.ref === cut.input_item_id);
				expect(frame).toBeLessThan(input);
				expect(call.request.input.filter(item => item.provenance?.ref === cut.input_item_id)).toHaveLength(1);
				if (boundary === "between") expect(call.request.input.findIndex(item => item.text?.includes("COMMITTED-RESULT"))).toBeLessThan(frame);
				expect(requestText(call)).toContain(REOPEN_INPUT);
				expect(call.turnId).not.toBe(cut.turn_id);
				expect(db.sqlite.prepare("SELECT tool_invocation_id,result_item_id FROM tool_invocations ORDER BY rowid").all()).toEqual(beforeTools);
				expect(db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY created_at,flow_run_id").all(), "Resume never creates a replacement admitted Flow").toEqual(flowRunIds);
				if (boundary === "between") {
					expect(requestText(call)).toContain("COMMITTED-RESULT");
					expect(readFileSync(join(run.workspaceRoot, "reopen-effects"), "utf8")).toBe("EFFECT\n");
				}
				if (boundary === "spawn") {
					expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
					expect(db.sqlite.prepare("SELECT subject_id FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").all(String(cut.child_turn_id)), "the old spawned task has no independent Resume").toEqual([]);
				}
				const requestCount = run.model!.requests.length;
				expect(await resumeReopenedTurn(run, owner, cut)).toMatchObject(owner === "nimbling" || owner === "spawned-nimbling" ? { kind: "idempotent" } : { status: "already_applied" });
				expect(await resumeReopenedTurn(run, owner, cut, "stale_other_resume")).toMatchObject(owner === "nimbling" || owner === "spawned-nimbling" ? { kind: "rejected" } : { status: "failed" });
				expect(run.model!.requests).toHaveLength(requestCount);
				run.assertSound();
			});
		}, testTime(60_000));
	}
});
