import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { confirmShellProcessEndedCommand, postSessionStopRoute } from "../../../../../server";
import { listSessionStopActionsSync } from "../../../../../storage";
import type { StopSummaryBody } from "../../../../../storage/sessions/sessionStopFactOwner";
import { waitUntil } from "../../../../support/common/wait";
import { createKeepShellStopControl, keepPidAlive, withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { testTime } from "../../../../support/common/testTime";

it("async control K20: a real input's Kill report names only the still-unconfirmed process after the other ending is confirmed", async () => {
	const control = createKeepShellStopControl();
	await withAsyncKeepWorld({
		tag: "control-k20-confirmed", stopControl: control,
		script: (call) => call.index === 0 ? { tools: [
			{ tool_call_id: "confirmed", tool_id: "tool:shell.exec", arguments_json: {
				command: "echo $$ > confirmed.pid; while [ ! -f confirmed-ended ]; do sleep 0.05; done", mode: "background",
			} },
			{ tool_call_id: "unconfirmed", tool_id: "tool:shell.exec", arguments_json: { command: "sleep 120 # k20-unconfirmed", mode: "background" } },
		] } : { text: "Acknowledged." },
	}, async (world) => {
		await world.sendCaptain("Start two background commands.");
		await world.waitForCaptainIdle();
		const processes = world.db.sqlite.prepare("SELECT process_ref, origin_tool_invocation_id, command FROM shell_processes ORDER BY process_ref")
			.all() as Array<{ process_ref: string; origin_tool_invocation_id: string; command: string }>;
		expect(processes).toHaveLength(2);
		const confirmed = processes.find((row) => row.command.includes("confirmed.pid"))!;
		const unconfirmed = processes.find((row) => row.command.includes("k20-unconfirmed"))!;
		const pidFile = join(world.db.session.project_root, "confirmed.pid");
		await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "confirmed command's owned PID");
		const pid = Number(readFileSync(pidFile, "utf8").trim());
		expect(keepPidAlive(pid)).toBe(true);
		for (const row of processes) control.modes.set(row.process_ref, "fail");
		expect((await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "kill" }, killBody("k20_kill"))).body)
			.toMatchObject({ status: "applied" });
		await waitUntil(() => listSessionStopActionsSync(world.db)[0]?.phase === "completed_with_failures", "Kill finished with its two injected stop failures", { timeoutMs: 15_000 });
		const failed = listSessionStopActionsSync(world.db)[0]!;
		for (const row of processes) expect(failed.steps.find((step) => step.step_key === `process:${row.process_ref}`))
			.toMatchObject({ result: "failed", resolved: false });
		// The person really observes this test-owned process end. Detach only its natural-exit recorder so the explicit
		// user confirmation, rather than an automatic observer receipt, is what resolves its existing failed Kill step.
		await world.context.shellProcessExitObserver!.close();
		writeFileSync(join(world.db.session.project_root, "confirmed-ended"), "");
		await waitUntil(() => !keepPidAlive(pid), "the chosen process actually exited", { timeoutMs: 15_000 });
		expect(await confirmShellProcessEndedCommand(world.context, {
			operationId: confirmed.origin_tool_invocation_id, clientCommandId: "k20_confirm_ended",
			requestedBy: { actorId: "actor_captain" }, at: world.now(),
		})).toMatchObject({ status: "completed", command_type: "shell_process.confirm_ended" });
		expect(world.db.sqlite.prepare("SELECT operation_id, json_extract(payload_json,'$.stopped_by') AS confirmed_by FROM events WHERE event_type='shell_process.end_confirmed'").all())
			.toEqual([{ operation_id: confirmed.process_ref, confirmed_by: "user" }]);
		const action = listSessionStopActionsSync(world.db)[0]!;
		expect(action.steps.find((step) => step.step_key === `process:${confirmed.process_ref}`)).toMatchObject({ result: "failed", resolved: true });
		expect(action.steps.find((step) => step.step_key === `process:${unconfirmed.process_ref}`)).toMatchObject({ result: "failed", resolved: false });
		await world.sendCaptain("NEXT REAL INPUT AFTER CONFIRMATION");
		await world.waitForCaptainIdle();
		const request = world.model.requests.find((call) => call.turnRequest === 1 && call.request.input.some((item) => item.text === "NEXT REAL INPUT AFTER CONFIRMATION"))!;
		expect(request, "the next real input actually reached the model").toBeDefined();
		const summaries = request.request.input.flatMap((input) => {
			const stored = world.db.sqlite.prepare("SELECT item_kind, producer_turn_id, json_body FROM conversation_items WHERE item_id=?")
				.get(input.provenance?.ref ?? "") as { item_kind: string; producer_turn_id: string; json_body: string | null } | undefined;
			if (stored?.item_kind !== "system" || stored.producer_turn_id !== request.turnId || !stored.json_body) return [];
			const body = JSON.parse(stored.json_body) as StopSummaryBody;
			return body.kind === "session_stop_summary" && !body.reminder ? [{ input, body }] : [];
		});
		expect(summaries, "one formal summary Item in the actual request").toHaveLength(1);
		expect(summaries[0]!.input.text).toBe(summaries[0]!.body.text);
		const unresolvedLine = summaries[0]!.input.text.split("\n").find((line) => line.startsWith("Not confirmed stopped:"));
		expect.soft(unresolvedLine, "K20 the unconfirmed list contains exactly the other process").toBe(`Not confirmed stopped: ${unconfirmed.process_ref} (failed).`);
		expect.soft(unresolvedLine).not.toContain(confirmed.process_ref);
		expect.soft(unresolvedLine).toContain(unconfirmed.process_ref);
		world.assertSound();
	});
}, testTime(60_000));
