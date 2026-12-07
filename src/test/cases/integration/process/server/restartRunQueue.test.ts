import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readCommandQueueStateSync, submitCommand } from "../../../../../storage";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { waitUntil } from "../../../../support/common/wait";
import { reopenQuietly, releaseReopenedQueue } from "../../../../support/fixtures/server/reopenAssertions.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";

// DONE-4-A deliberately replaces K45's old automatic-start expectation: reopening holds the
// original Run command. Existing Release remains necessary, and cannot bypass the one-active-Flow gate.
describe("reopen: the existing Run queue is held before startup admission", () => {
	for (const exit of ["close", "kill"] as const) for (const active of [false, true]) it(`${exit} / ${active ? "A survives paused" : "A interrupted"}: B stays queued until Release and runs once`, async () => {
		await withRestartHost(`queued-graph-run-held-${exit}${active ? "-active" : ""}`, async (run) => {
			run.startChild();
			const before = await run.waitForEvent("a_running_b_queued");
			expect(before).toMatchObject({ status: "queued", applied_flow_run_id: null });
			run.signalChild(exit === "close" ? "SIGTERM" : "SIGKILL");
			expect(await run.waitForChildExit()).toMatchObject(exit === "close" ? { code: 0 } : { signal: "SIGKILL" });
			const host = await reopenQuietly(run);
			const db = host.db!;
			const command = () => db.sqlite.prepare("SELECT command_id,status,applied_flow_run_id FROM commands WHERE client_command_id='queued_run_b'").get() as { command_id: string; status: string; applied_flow_run_id: string | null };
			expect.soft(command(), "startup must not apply the old Run").toEqual({ command_id: before.command_id, status: "queued", applied_flow_run_id: null });
			expect.soft(existsSync(join(run.workspaceRoot, "queue-b-starts"))).toBe(false);
			expect.soft(db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 1 });
			expect.soft(readCommandQueueStateSync(db, "session:flow")).toMatchObject({ held: true, ordered_command_ids: [before.command_id] });
			expect.soft(readCommandQueueStateSync(db, "session:flow").automatic_head_command_id).toBeUndefined();
			const holds = db.sqlite.prepare("SELECT e.payload_json FROM events e JOIN commands c ON c.command_id=e.subject_id WHERE e.event_type='queue.held' AND c.queue_scope='session:flow' ORDER BY e.event_seq").all() as Array<{ payload_json: string }>;
			expect(holds, "a persisted reopen Hold, not just a startup scheduling omission").toHaveLength(1);
			expect(JSON.parse(holds[0]!.payload_json)).toMatchObject({ hold_reason: { kind: "reopen", epoch_id: expect.any(String) } });
			expect(await releaseReopenedQueue(run, "session:flow")).toMatchObject({ body: { status: "completed" } });
			await wakeSessionQueueRuntime(host.context!, "session:flow");
			const survivingA = db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(String(before.a_flow_run_id)) as { status: string };
			if (active || survivingA.status === "paused") {
				expect(command().status).toBe("queued");
				expect(db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(String(before.a_flow_run_id))).toEqual({ status: "paused" });
				expect(existsSync(join(run.workspaceRoot, "queue-b-starts"))).toBe(false);
				expect(submitCommand(db, { command_type: "flow.stop", client_command_id: "stop_original_a", flow_run_id: String(before.a_flow_run_id) }).kind).toBe("accepted");
				await wakeSessionQueueRuntime(host.context!, "session:flow");
			}
			await expect.poll(command, { timeout: testTime(15_000) }).toMatchObject({ status: "applied", applied_flow_run_id: expect.any(String) });
			await waitUntil(() => existsSync(join(run.workspaceRoot, "queue-b-starts")), "B's real shell after explicit Release");
			expect(readFileSync(join(run.workspaceRoot, "queue-b-starts"), "utf8")).toBe("START\n");
			writeFileSync(join(run.workspaceRoot, "queue-b-gate"), "complete B");
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id=? AND status='succeeded'").get(command().applied_flow_run_id!)), "B completes once");
			await host.close(); run.host = undefined;
			await reopenQuietly(run);
			expect(readFileSync(join(run.workspaceRoot, "queue-b-starts"), "utf8")).toBe("START\n");
			expect(run.requireHost().db!.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 2 });
			run.assertSound();
		});
	}, testTime(75_000));
});
