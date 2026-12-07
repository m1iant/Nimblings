import { describe, expect, it } from "vitest";

import { waitUntil } from "../../../../support/common/wait";
import { requestText } from "../../../../support/fixtures/server/restartHostModel.support";
import { sessionControl } from "../../../../support/fixtures/server/restartHostScenarios.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { testTime } from "../../../../support/common/testTime";
import { createGraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";

// A background command lost to a hard kill of the host takes down no Turn (async-behavior-table.md K29). Here the command was
// started by a Teammate working on a task Captain delegated in the background; the task Turn was between two calls (the Session was
// paused) when the host was killed. The host cut interrupts that task independently of the command loss. Session Continue does
// not revive the task or open notices; its interruption is reported only at Captain's own real opening.

describe("restart: a lost background command of a delegated Teammate task", { timeout: testTime(90_000) }, () => {
	it("restart K29: preserves the unknown command, fences the host-cut task, and keeps its notice behind Captain's opening", async () => {
		await withRestartHost("task_background_command_paused", async (restart) => {
			restart.startChild();
			expect(await restart.waitForEvent("task_between_calls")).toMatchObject({ worker_requests: 1 });
			expect((await restart.waitForChildExit()).signal).toBe("SIGKILL");
			const host = await restart.startNextHost((call) => call.actorId === "actor_captain" ? { text: "noted" } : { text: "worker done" });
			const db = host.db!;
			const task = db.sqlite.prepare(`SELECT turn_row.turn_id,turn_row.conversation_id,turn_row.status FROM agent_spawns spawn
				JOIN turns turn_row ON turn_row.turn_id=spawn.child_turn_id`).get() as { turn_id: string; conversation_id: string; status: string };
			// The shell outcome is still unknown; the separate host boundary fences the background task.
			const lost = (await restart.processes()).processes.find((entry) => entry.command.includes("task-bg.pid"));
			expect(lost).toMatchObject({ state: "unknown" });
			expect(task.status).toBe("interrupted");
			expect((await restart.conversation(task.conversation_id)).pending_resume).toBeUndefined();
			const originalSpawns = db.sqlite.prepare("SELECT * FROM agent_spawns").all();
			const originalShells = db.sqlite.prepare("SELECT * FROM shell_processes").all();
			expect(restart.model!.requests).toEqual([]);
			await sessionControl(host, "continue", 1, "task_continue");
			await host.context!.agentRuntime!.drainReadyTurns();
			await host.context!.captainInteractionService!.waitForIdle!();
			expect(restart.model!.requests).toEqual([]);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toEqual([]);
			await restart.sendCaptain("Report what happened to the task.", "open_paused_task_result");
			await waitUntil(async () => (await restart.turns()).every((turn) => turn.status === "completed"), "Captain idle", { timeoutMs: 20_000 });
			expect(restart.model!.requests).toHaveLength(1);
			expect(restart.model!.requests[0]!.actorId).toBe("actor_captain");
			expect(requestText(restart.model!.requests[0]!)).toContain("was interrupted by a host restart and was not run again");
			expect(requestText(restart.model!.requests[0]!)).not.toContain("worker done");
			expect(db.sqlite.prepare("SELECT * FROM agent_spawn_deliveries").all()).toHaveLength(1);
			expect(db.sqlite.prepare("SELECT * FROM agent_spawns").all()).toEqual(originalSpawns);
			expect(db.sqlite.prepare("SELECT * FROM shell_processes").all()).toEqual(originalShells);
			expect((await restart.processes()).processes.find(entry => entry.command.includes("task-bg.pid"))).toMatchObject({ state: "unknown" });
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(task.turn_id)).toEqual({ status: "interrupted" });
			// The real lost process stays unknown, but no acknowledgement is required to use its Teammate in a Flow.
			const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: "worker" }] } })
				.start("start").typeScriptNode("work", { code: 'return "checked";' }).end("end")
				.edge("in", "start", "work").edge("out", "work", "end").build();
			await persistCompiledGraph(db, "loss_does_not_reserve_worker", graph, {
				teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref: ref as never }; } },
			});
			const started = await host.context!.flowRunService!.startGraphVersionRun({ graphVersionId: "loss_does_not_reserve_worker",
				clientCommandId: "run_after_loss", requestedBy: { actorId: "actor_captain" } });
			expect(started.status).not.toBe("rejected");
			await waitUntil(() => Boolean(db.sqlite.prepare("SELECT 1 FROM flow_runs WHERE flow_run_id=? AND status='succeeded'").get(started.flowRunId)), "a real Run completes despite the unknown process");
			await sendReopenedMessage(restart, "teammate", task.conversation_id, "Check the previous command's effects.", "chat_after_loss");
			await waitUntil(() => restart.model!.requests.some(call => call.actorId !== "actor_captain" && requestText(call).includes("Check the previous command's effects.")), "the Teammate's real direct chat runs");
			expect((await restart.processes()).processes.find(entry => entry.command.includes("task-bg.pid"))).toMatchObject({ state: "unknown" });
			restart.assertSound();
		});
	});
});
