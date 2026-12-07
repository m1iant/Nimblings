import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postCaptainUserMessageRoute, readSessionPage } from "../../../../../server";
import { checkCaptainReminders } from "../../../../../server/runtime/reminderWatch";
import { getQueuePageRoute } from "../../../../../server/conversations/queuePages";
import { postQueueManagementRoute } from "../../../../../server/conversations/queueCommandHandlers";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import {
	type AsyncKeepWorld, type KeepRequest, keepPidAlive, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// "Keep" cells of async-behavior-table.md section 3.3, G1 (Session Pause and Continue) and G2 (queue Hold and Release): the
// current behavior, by external results only (Turns and their states, the queue page, the requests the fake model received).
// Every world ends with the async invariant check.

const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
const until = (read: () => boolean | Promise<boolean>, label: string) => waitUntil(read, label, { timeoutMs: 15_000, intervalMs: 10 });
const statuses = async (world: AsyncKeepWorld) => (await world.turns()).map((turn) => turn.status);
const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});
const isNotice = (call: KeepRequest) => call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice");
/** The Session page: its execution state and its Flow runs (active and recent). */
async function sessionPage(world: AsyncKeepWorld) {
	const page = await readSessionPage(world.context);
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	return page as typeof page & { execution_control: { status: string }; recent_flow_runs: Array<{ flow_run_id: string; status: string }> };
}
/** A paused Session has stopped every start at its checkpoints once nothing is in flight: the state turns from pausing to paused. */
const untilPaused = (world: AsyncKeepWorld) => until(async () => (await sessionPage(world)).execution_control.status === "paused", "the Session paused");
/** The tool result a request carries for one tool call, located by its call id. */
function toolResultOf(call: KeepRequest | undefined, toolCallId: string) {
	const result = call?.request.input.find((item) => item.tool_result?.toolCallId === toolCallId)?.tool_result;
	if (!result) throw new Error(`No tool result for ${toolCallId} in the request`);
	return result;
}
/** The runtime notice input of a notice Turn's request: the one input Item that is the notice. */
function noticeInput(call: KeepRequest | undefined): string {
	const items = call?.request.input.filter((item) => item.text.startsWith("[Runtime notice")) ?? [];
	if (items.length !== 1) throw new Error(`Expected one notice input, found ${items.length}`);
	return items[0]!.text;
}
/** Nothing more happens on its own: the Captain and Agent runtimes are idle. */
async function settled(world: AsyncKeepWorld) {
	await world.waitForCaptainIdle();
	await world.waitForAgentsIdle();
}

/** The Session's control sequence moves by one on each Pause or Continue. */
function control(world: AsyncKeepWorld, action: "pause" | "continue", sequence: number) {
	return postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action), payload: { expected_control_sequence: sequence, requested_by: { actor_id: "actor_captain" } },
	});
}

/** A message the route only admits (it does not wait for the Turn). */
function admit(world: AsyncKeepWorld, text: string) {
	return postCaptainUserMessageRoute(world.context, { sessionId: world.context.sessionId }, {
		client_command_id: world.ids.next("admit"), payload: { message_text: text, conversation_id: "conversation_captain", requested_by: requestedBy },
	}, { completion: "admitted" });
}

function queuePage(world: AsyncKeepWorld, queueScope = "conversation:conversation_captain") {
	const response = getQueuePageRoute(world.context, { sessionId: world.context.sessionId, queueScope });
	if (response.body.status !== "ok") throw new Error(JSON.stringify(response.body));
	return response.body;
}

function queueAction(world: AsyncKeepWorld, action: "hold" | "release", queueScope = "conversation:conversation_captain") {
	return postQueueManagementRoute(world.context, { sessionId: world.context.sessionId, action }, {
		client_command_id: world.ids.next(action),
		payload: { queue_scope: queueScope, expected_snapshot_event_seq: queuePage(world, queueScope).snapshot_event_seq, requested_by: requestedBy },
	});
}

async function persistTypeScriptGraph(world: AsyncKeepWorld, version: string): Promise<string> {
	await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
		.typeScriptNode("work", { code: 'return "RUN-RESULT";' }).end("end").edge("in", "start", "work").edge("out", "work", "end").build());
	return testGraphIdForVersion(version);
}

describe("async keep G1: Session Pause and Continue", () => {
	// The Pause comes while the model call is in flight: the call comes back and the Turn stops at the checkpoint before it runs
	// the returned tool call (the command does not start before Continue). Only the Captain Turn cell; G1/R6 is the next case.
	it("async keep G1/R1: a Captain model call in flight at the Pause comes back, the Turn stops at its checkpoint, and goes on after Continue", async () => {
		await withAsyncKeepWorld({
			tag: "g1-r1",
			script: (call) => call.turnRequest === 1 ? { tools: [shell("fg", "printf 'R1-%s' $((40+2))")] } : { text: "after continue" },
		}, async (world) => {
			const first = world.model.holdRequest((call) => call.turnRequest === 1);
			const sent = world.sendCaptain("work");
			await first.entered;
			expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
			first.release();
			await untilPaused(world);
			expect(world.model.requests).toHaveLength(1);
			expect(await statuses(world)).not.toContain("completed");
			expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
			await sent;
			await until(async () => (await statuses(world)).join() === "completed", "the Turn after Continue");
			expect(toolResultOf(world.model.requests[1], "fg")).toMatchObject({ ok: true, structured: { exit_code: 0, stdout_preview: "R1-42" } });
			expect(world.model.requests).toHaveLength(2);
		});
	});

	it("async keep G1/R6: a foreground command running at the Pause runs to its end while the Session is pausing; no next request until Continue", async () => {
		const name = "g1r6";
		await withAsyncKeepWorld({
			tag: "g1-r6",
			// The output is computed by the command: "R6-42" is not in its arguments.
			script: (call) => call.turnRequest === 1
				? { tools: [shell("fg", `echo $$ > ${name}.pid; while [ ! -f ${name}.go ]; do sleep 0.02; done; printf 'R6-%s' $((40+2))`)] }
				: { text: "after continue" },
		}, async (world) => {
			const sent = world.sendCaptain("work");
			const pidFile = join(world.db.session.project_root, `${name}.pid`);
			await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the command started");
			const pid = Number(readFileSync(pidFile, "utf8").trim());
			expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
			// The running command keeps the Session pausing; the Pause does not stop it.
			expect((await sessionPage(world)).execution_control.status).toBe("pausing");
			expect(keepPidAlive(pid)).toBe(true);
			writeFileSync(join(world.db.session.project_root, `${name}.go`), "");
			await until(() => !keepPidAlive(pid), "the command ended on its own");
			await untilPaused(world);
			expect(world.model.requests).toHaveLength(1);
			expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
			await sent;
			await until(async () => (await statuses(world)).join() === "completed", "the Turn after Continue");
			expect(toolResultOf(world.model.requests[1], "fg")).toMatchObject({ ok: true, structured: { exit_code: 0, stdout_preview: "R6-42" } });
			expect(world.model.requests).toHaveLength(2);
		});
	});

	it("async keep G1/R7, G1/R13: a background command that ends during the Pause queues its notice, which starts only after Continue", async () => {
		await withAsyncKeepWorld({
			tag: "g1-r7",
			script: (call) => {
				if (isNotice(call)) return { text: "noted" };
				return call.index === 0 ? { tools: [shell("bg", "sh -c 'while [ ! -f go ]; do sleep 0.02; done; echo PAUSE-END-$((40+2))'", { mode: "background" })] } : { text: "started" };
			},
		}, async (world) => {
			await world.sendCaptain("start the job");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
			await Bun.write(`${world.db.session.project_root}/go`, "");
			await until(() => queuePage(world).items.length > 0, "the notice queued during the Pause");
			await untilPaused(world);
			await settled(world);
			expect(world.model.requests.some(isNotice)).toBe(false);
			expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
			await until(async () => (await statuses(world)).join() === "completed,completed", "the notice Turn after Continue");
			// The notice input itself carries the command's end and its computed output.
			const notice = noticeInput(world.model.requests.find(isNotice));
			expect(notice).toContain("exit code 0");
			expect(notice).toContain("PAUSE-END-42");
		});
	});

	it("async keep G1/R9: a reminder that comes due during the Pause is recorded and told only after Continue", async () => {
		await withAsyncKeepWorld({
			tag: "g1-r9",
			script: (call) => {
				if (isNotice(call)) return { text: "noted" };
				return call.index === 0 ? { tools: [{ tool_call_id: "m", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 60, note: "PAUSE-REMINDER" } }] } : { text: "set" };
			},
		}, async (world) => {
			await world.sendCaptain("remind me");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
			world.clock.advanceBy(120_000);
			checkCaptainReminders(world.context);
			// It fired: its notice waits in Captain's queue, and nothing starts while the Session is paused.
			await until(() => queuePage(world).items.length > 0, "the reminder's notice queued");
			await untilPaused(world);
			await settled(world);
			expect(world.model.requests.some(isNotice)).toBe(false);
			expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
			await until(() => world.model.requests.some(isNotice), "the reminder told after Continue");
			// The notice input itself names the reminder and carries its note.
			const notice = noticeInput(world.model.requests.find(isNotice));
			expect(notice).toMatch(/^\[Runtime notice, not a user message\] Reminder \S+ \(set at /);
			expect(notice).toContain("PAUSE-REMINDER");
		});
	});

	it("async keep G1/R10: a page Run while the Session is paused is refused and not queued", async () => {
		await withAsyncKeepWorld({ tag: "g1-r10", script: () => ({ text: "unused" }) }, async (world) => {
			const version = "gv_keep_g1_r10";
			const graphId = await persistTypeScriptGraph(world, version);
			expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
			const refused = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId: version, clientCommandId: "g1_r10_run", requestedBy: { actorId: "user" } });
			// Refused at admission with the code the table names and the text that asks to Continue first.
			expect(refused).toMatchObject({ status: "rejected", flowRunId: "", rejection: { message: expect.stringContaining("Continue the Session") } });
			expect(refused.rejection?.code).toBe("session_execution_paused");
			expect(queuePage(world, "session:flow").items).toEqual([]);
			expect((await sessionPage(world)).recent_flow_runs).toEqual([]);
			expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
		});
	});

	it("async keep G1/R12: a Captain message sent during the Pause is admitted but not applied; Continue opens its Turn", async () => {
		await withAsyncKeepWorld({ tag: "g1-r12", script: () => ({ text: "answered after continue" }) }, async (world) => {
			expect((await control(world, "pause", 0)).body).toMatchObject({ status: "completed" });
			await admit(world, "during the pause");
			await untilPaused(world);
			await settled(world);
			expect(await statuses(world)).toEqual([]);
			expect(queuePage(world).items).toHaveLength(1);
			expect((await control(world, "continue", 1)).body).toMatchObject({ status: "completed" });
			await until(async () => (await statuses(world)).join() === "completed", "the Turn after Continue");
		});
	});
});

describe("async keep G2: queue Hold and Release", () => {
	it("async keep G2/R1: a held Captain queue lets the running Turn finish and keeps the next message until Release", async () => {
		await withAsyncKeepWorld({ tag: "g2-r1", script: (call) => ({ text: keepRequestText(call).includes("SECOND") ? "second" : "first" }) }, async (world) => {
			const first = world.model.holdRequest((call) => call.index === 0);
			const sent = world.sendCaptain("FIRST");
			await first.entered;
			expect((await queueAction(world, "hold")).body).toMatchObject({ status: "completed" });
			await admit(world, "SECOND");
			first.release();
			await sent;
			await until(async () => (await statuses(world)).join() === "completed", "the running Turn finished");
			await settled(world);
			expect(await statuses(world)).toEqual(["completed"]);
			expect(queuePage(world).items).toHaveLength(1);
			expect((await queueAction(world, "release")).body).toMatchObject({ status: "completed" });
			await until(async () => (await statuses(world)).join() === "completed,completed", "the held message after Release");
		});
	});

	it("async keep G2/R10: a held Run queue keeps a page Run waiting until Release", async () => {
		await withAsyncKeepWorld({ tag: "g2-r10", script: () => ({ text: "noted the Flow" }) }, async (world) => {
			const version = "gv_keep_g2_r10";
			const graphId = await persistTypeScriptGraph(world, version);
			expect((await queueAction(world, "hold", "session:flow")).body).toMatchObject({ status: "completed" });
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId: version, clientCommandId: "g2_r10_run", requestedBy: { actorId: "user" } });
			// Admitted into the held Run queue: no Flow yet.
			expect(started.flowRunId).toBe("");
			expect(queuePage(world, "session:flow").items).toHaveLength(1);
			await settled(world);
			expect((await sessionPage(world)).recent_flow_runs).toEqual([]);
			expect((await queueAction(world, "release", "session:flow")).body).toMatchObject({ status: "completed" });
			await until(async () => (await sessionPage(world)).recent_flow_runs.some((run) => run.status === "succeeded"), "the Run after Release");
		});
	});
});
