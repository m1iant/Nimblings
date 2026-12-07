import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { confirmShellProcessEndedCommand } from "../../../../../server";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { readTurnInterruptSummarySync } from "../../../../../storage/conversations/turnInterruptState";
import { admitCaptainUserMessageCommand } from "../../../../../server/captain/captainQueueAuthority";
import { waitUntil } from "../../../../support/common/wait";
import { testTime } from "../../../../support/common/testTime";
import {
	createKeepShellStopControl, keepPidAlive, keepRequestText, withAsyncKeepWorld,
	type AsyncKeepWorld, type KeepRequest,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";

// REFACTOR-ASYNC-20261113 / WP11 / DONE-5-1. Only provider replies and the
// explicitly named failure boundaries are controlled; the tools and processes run.
const HEADER = "[Runtime report, not a user message] Send now replaced the earlier Turn";
const OLD = "START OLD BACKGROUND WORK";
const NEXT = "DO THE REPLACEMENT TASK";
const CHILD = "OLD BACKGROUND CHILD";
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: testTime(15_000) });
const currentText = (call: KeepRequest) => call.request.input.findLast((item) => item.title === "Current user message")?.text ?? "";
const captainRequests = (world: AsyncKeepWorld, turnId: string) => world.model.requests.filter((call) => call.turnId === turnId);
const summary = (world: AsyncKeepWorld, commandId: string) => {
	const result = readTurnInterruptSummarySync(world.db, commandId);
	if (!result) throw new Error(`Missing interrupt ${commandId}`);
	return result;
};
const reports = (call: KeepRequest) => call.request.input.filter((item) => item.text?.startsWith(HEADER));
function evidence(record: Record<string, unknown>) {
	if (process.env.SEND_NOW_REPORT_LEDGER) appendFileSync(process.env.SEND_NOW_REPORT_LEDGER, `${JSON.stringify(record)}\n`);
}

async function setup(world: AsyncKeepWorld) {
	const oldHold = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 3 && currentText(call) === OLD);
	const childHold = world.model.holdRequest((call) => call.actorId !== "actor_captain");
	const old = world.sendCaptain(OLD);
	const [caller, child] = await Promise.all([oldHold.entered, childHold.entered]);
	const processes = world.db.sqlite.prepare(`SELECT shell.process_ref, shell.origin_tool_invocation_id AS tool_id,
		json_extract(call.json_body, '$.tool_call_id') AS call_id
		FROM shell_processes shell JOIN tool_invocations tool ON tool.tool_invocation_id=shell.origin_tool_invocation_id
		JOIN conversation_items call ON call.item_id=tool.source_tool_call_item_id ORDER BY shell.process_ref`).all() as Array<{ process_ref: string; tool_id: string; call_id: string }>;
	expect(processes).toHaveLength(2);
	for (const name of ["a", "b"]) {
		const pidFile = join(world.db.session.project_root, `${name}.pid`);
		await until(() => existsSync(pidFile), "the real background command writes its PID");
		expect(keepPidAlive(Number(readFileSync(pidFile, "utf8").trim()))).toBe(true);
	}
	evidence({ kind: "resources", workspace: world.db.session.project_root, database: world.db.session.db_path,
		process_refs: processes.map((process) => process.process_ref), pids: ["a", "b"].map((name) => Number(readFileSync(join(world.db.session.project_root, `${name}.pid`), "utf8").trim())) });
	const spawn = world.db.sqlite.prepare("SELECT agent_spawn_id,child_turn_id FROM agent_spawns WHERE child_turn_id=?").get(child.turnId!) as { agent_spawn_id: string; child_turn_id: string };
	const request = {
		client_command_id: "same-send-now", conversation_id: "conversation_captain", expected_turn_id: caller.turnId!,
		input_content: { parts: [{ type: "text" as const, text: NEXT }] },
		now: world.now(),
	};
	return { caller, child, processes, spawn, request, old, oldHold, childHold };
}

function send(world: AsyncKeepWorld, request: Awaited<ReturnType<typeof setup>>["request"]) {
	const result = world.context.interruptExecutionService!.submit(request);
	expect(result.kind).toBe("accepted");
	if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
	return result.command.command_id;
}

async function firstReplacement(world: AsyncKeepWorld, commandId: string) {
	await world.context.interruptExecutionService!.waitForIdle();
	const replacement = summary(world, commandId).replacement_turn_id;
	if (summary(world, commandId).cleanup.status !== "prepared") throw new Error(`Replacement cleanup not prepared: ${JSON.stringify(summary(world, commandId).cleanup)}`);
	await until(() => captainRequests(world, replacement).length > 0, "the replacement reaches the actual adapter");
	world.model.releaseHeldRequests();
	await world.waitForCaptainIdle();
	await world.waitForAgentsIdle();
	for (const name of ["a", "b"]) {
		const pidFile = join(world.db.session.project_root, `${name}.pid`);
		if (existsSync(pidFile)) expect(keepPidAlive(Number(readFileSync(pidFile, "utf8").trim()))).toBe(false);
	}
	return captainRequests(world, replacement)[0]!;
}

async function assertSamePageReport(world: AsyncKeepWorld, call: KeepRequest) {
	expect(reports(call)).toHaveLength(1);
	const report = reports(call)[0]!;
	const item = (await world.items()).find((item) => item.item_id === report.provenance?.ref);
	expect(item?.item_kind).toBe("system");
	expect(item?.body).toMatchObject({ kind: "text", text: report.text });
	evidence({ kind: "first_request", turn_id: call.turnId, item_id: report.provenance?.ref, text: report.text });
	const turns = await world.turns();
	expect(turns).toHaveLength(2);
	expect(turns.some((turn) => turn.items.some((item) => item.runtime_notice?.kind === "agent_spawn_result"))).toBe(false);
	return report.text!;
}

function script(call: KeepRequest) {
	if (call.actorId === "actor_captain" && call.turnRequest === 1 && currentText(call) === OLD) return { tools:
		["a", "b"].map((name) => ({ tool_call_id: `shell_${name}`, tool_id: "tool:shell.exec", arguments_json: { command: `echo $$ > ${name}.pid; exec sleep 300`, mode: "background" } })),
	};
	if (call.actorId === "actor_captain" && call.turnRequest === 2 && currentText(call) === OLD) return { tools: [
		{ tool_call_id: "spawn_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: CHILD, mode: "background" } },
	] };
	return { text: "DONE" };
}

describe("Send now reports cleanup in its replacement's first actual request", () => {
	it.each(["send", "run_now"] as const)("%s: lists two real commands and a child, shares the page Item, retries no extra report or notice Turn", async (mode) => {
		await withAsyncKeepWorld({ tag: `send-report-${mode}`, script }, async (world) => {
			const f = await setup(world);
			let commandId: string;
			if (mode === "send") commandId = send(world, f.request);
			else {
				const accepted = admitCaptainUserMessageCommand({ db: world.db, sessionId: world.context.sessionId, projectRoot: world.db.session.project_root, now: world.now }, {
					clientCommandId: "queued-next", messageText: NEXT, conversationId: "conversation_captain", requestedBy: { actorId: "actor_captain" },
				});
				if (accepted.kind !== "accepted") throw new Error(JSON.stringify(accepted));
				const request = { client_command_id: "same-run-now", queue_scope: "conversation:conversation_captain", target_command_id: accepted.input.commandId!,
					expected_snapshot_event_seq: readCommandQueueStateSync(world.db, "conversation:conversation_captain").snapshot_event_seq, expected_turn_id: f.caller.turnId!, now: world.now() };
				const result = world.context.interruptExecutionService!.submit(request);
				if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
				commandId = result.command.command_id;
				expect(world.context.interruptExecutionService!.submit(request).kind).toBe("idempotent");
			}
			if (mode === "send") expect(world.context.interruptExecutionService!.submit(f.request).kind).toBe("idempotent");
			const call = await firstReplacement(world, commandId);
			const text = await assertSamePageReport(world, call);
			for (const process of f.processes) {
				expect(text).toContain(`Background command ${process.process_ref}`);
				expect(text.split("\n").find((line) => line.includes(process.process_ref))).toContain("Its end after the stop was confirmed.");
			}
			expect(text).toContain(`Background task ${f.spawn.agent_spawn_id} (Turn ${f.spawn.child_turn_id})`);
			expect(text).toContain(CHILD);
			expect(text).toContain("Its Turn was interrupted and its execution cleanup completed");
			expect(text).toContain("Follow the new user message.");
			expect(currentText(call)).toBe(NEXT);
			world.context.interruptExecutionService!.retryCleanup(commandId);
			await world.context.interruptExecutionService!.waitForIdle();
			await world.waitForCaptainIdle();
			expect(captainRequests(world, call.turnId!)).toHaveLength(1);
			expect((await world.items()).filter((item) => item.body.kind === "text" && item.body.text.startsWith(HEADER))).toHaveLength(1);
			f.oldHold.release(); f.childHold.release(); await f.old;
		});
	});

	it("reports requested stop without stored confirmation when the real stop succeeded but recording it failed", async () => {
		await withAsyncKeepWorld({ tag: "send-report-unconfirmed", script }, async (world) => {
			const f = await setup(world);
			const controller = world.context.shellProcessController!;
			const originalStop = controller.stop.bind(controller);
			const transaction = world.db.transaction.bind(world.db);
			let armed = false;
			controller.stop = async (input) => { const result = await originalStop(input); if (input.processRef === f.processes[0]!.process_ref) armed = true; return result; };
			world.db.transaction = ((work: Parameters<typeof world.db.transaction>[0]) => {
				if (armed) { armed = false; throw new Error("test-owned end confirmation write failure"); }
				return transaction(work);
			}) as typeof world.db.transaction;
			try {
				const call = await firstReplacement(world, send(world, f.request));
				const text = await assertSamePageReport(world, call);
				const line = text.split("\n").find((line) => line.includes(f.processes[0]!.process_ref));
				expect(line).toContain("Stop was requested; its end has not been confirmed in the stored facts.");
				expect(line).not.toContain("Its end after the stop was confirmed.");
				expect(world.db.sqlite.prepare("SELECT 1 FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed'").get(f.processes[0]!.process_ref)).toBeNull();
			} finally { world.db.transaction = transaction; controller.stop = originalStop; f.oldHold.release(); f.childHold.release(); await f.old; }
		});
	});

	it("keeps failed cleanup closed, then its first request states the earlier failure and final confirmed result", async () => {
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({ tag: "send-report-retry", script, stopControl: control }, async (world) => {
			const f = await setup(world);
			const ref = f.processes[0]!.process_ref;
			control.modes.set(ref, "fail");
			const commandId = send(world, f.request);
			await world.context.interruptExecutionService!.waitForIdle();
			const blocked = summary(world, commandId);
			expect(blocked.cleanup.status).toBe("retry_required");
			expect(captainRequests(world, blocked.replacement_turn_id)).toHaveLength(0);
			expect(JSON.stringify(await world.conversation())).toContain("interrupt_shell_cleanup_failed");
			expect(world.db.sqlite.prepare("SELECT status,started_at FROM turns WHERE turn_id=?").get(blocked.replacement_turn_id)).toEqual({ status: "queued", started_at: null });
			control.modes.delete(ref);
			world.context.interruptExecutionService!.retryCleanup(commandId);
			const text = await assertSamePageReport(world, await firstReplacement(world, commandId));
			expect(text).toContain(`Earlier cleanup attempt for Background command ${ref}: stopping or cleanup failed`);
			expect(text).toContain("A later cleanup attempt completed before this Turn was allowed to start.");
			expect(text).toContain("Its end after the stop was confirmed.");
			f.oldHold.release(); f.childHold.release(); await f.old;
		});
	});

	it("a page confirmation alone does not release failed Send now cleanup, even when the user confirms an end", async () => {
		const control = createKeepShellStopControl();
		await withAsyncKeepWorld({ tag: "send-report-confirm-gate", script, stopControl: control }, async (world) => {
			const f = await setup(world);
			control.modes.set(f.processes[0]!.process_ref, "fail");
			const commandId = send(world, f.request);
			await world.context.interruptExecutionService!.waitForIdle();
			const confirmed = await confirmShellProcessEndedCommand(world.context, { operationId: f.processes[0]!.tool_id, clientCommandId: "user-confirms", requestedBy: { actorId: "actor_captain" } });
			expect(confirmed.status).toBe("completed");
			await world.context.interruptExecutionService!.waitForIdle();
			expect(summary(world, commandId).cleanup.status).toBe("retry_required");
			expect(captainRequests(world, summary(world, commandId).replacement_turn_id)).toHaveLength(0);
			// Confirm is not a physical stop receipt, and even explicit cleanup retry remains blocked while the controller fails.
			world.context.interruptExecutionService!.retryCleanup(commandId);
			await world.context.interruptExecutionService!.waitForIdle();
			expect(summary(world, commandId).cleanup.status).toBe("retry_required");
			expect(captainRequests(world, summary(world, commandId).replacement_turn_id)).toHaveLength(0);
			control.modes.clear();
			world.context.interruptExecutionService!.retryCleanup(commandId);
			const text = await assertSamePageReport(world, await firstReplacement(world, commandId));
			expect(text.split("\n").find((line) => line.startsWith(`Background command ${f.processes[0]!.process_ref}`))).toContain("The user confirmed it had ended; this does not confirm that the stop attempt succeeded.");
			f.oldHold.release(); f.childHold.release(); await f.old;
		});
	});

	it("reports an earlier runtime cleanup failure without assigning it to an individual command", async () => {
		await withAsyncKeepWorld({ tag: "send-report-runtime-failure", script }, async (world) => {
			const f = await setup(world);
			const runtime = world.context.agentRuntime!;
			const abort = runtime.abortFencedTurns.bind(runtime);
			runtime.abortFencedTurns = (turnIds) => { abort(turnIds); throw new Error("test-owned runtime cleanup failure"); };
			try {
				const commandId = send(world, f.request);
				await world.context.interruptExecutionService!.waitForIdle();
				expect(summary(world, commandId).cleanup.status).toBe("retry_required");
				expect(captainRequests(world, summary(world, commandId).replacement_turn_id)).toHaveLength(0);
				runtime.abortFencedTurns = abort;
				world.context.interruptExecutionService!.retryCleanup(commandId);
				const text = await assertSamePageReport(world, await firstReplacement(world, commandId));
				expect(text).toContain("Earlier cleanup attempt for the interrupted work: cleanup failed (interrupt_abort_failed).");
				expect(text).not.toMatch(/Earlier cleanup attempt for Background command.*interrupt_abort_failed/u);
			} finally { runtime.abortFencedTurns = abort; f.oldHold.release(); f.childHold.release(); await f.old; }
		});
	});

	it("adds no cleanup report when no background work was affected", async () => {
		await withAsyncKeepWorld({ tag: "send-report-empty", script: () => ({ text: "DONE" }) }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId === "actor_captain");
			const old = world.sendCaptain(OLD);
			const caller = await held.entered;
			const commandId = send(world, { client_command_id: "empty-send", conversation_id: "conversation_captain", expected_turn_id: caller.turnId!, input_content: { parts: [{ type: "text", text: NEXT }] }, now: world.now() });
			const call = await firstReplacement(world, commandId);
			expect(reports(call)).toEqual([]);
			expect(keepRequestText(call)).not.toContain(HEADER);
			held.release(); await old;
		});
	});

	it("does not call an already completed child newly interrupted background work", async () => {
		await withAsyncKeepWorld({ tag: "send-report-historical-child", script: (call) => call.actorId === "actor_captain" && call.turnRequest === 1 && currentText(call) === OLD
			? { tools: [{ tool_call_id: "finished_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "ALREADY DONE CHILD", mode: "background" } }] }
			: { text: "DONE" } }, async (world) => {
			const held = world.model.holdRequest((call) => call.actorId === "actor_captain" && call.turnRequest === 2 && currentText(call) === OLD);
			const old = world.sendCaptain(OLD);
			const caller = await held.entered;
			await until(() => Boolean(world.db.sqlite.prepare("SELECT 1 FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id WHERE child.status='completed'").get()), "the old child finishes before Send now");
			const commandId = send(world, { client_command_id: "historical-send", conversation_id: "conversation_captain", expected_turn_id: caller.turnId!, input_content: { parts: [{ type: "text", text: NEXT }] }, now: world.now() });
			expect(reports(await firstReplacement(world, commandId))).toEqual([]);
			held.release(); await old;
		});
	});
});
