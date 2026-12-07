import { describe, expect, it } from "vitest";

import { deliverTeammateRuntimeNoticesAndKick, deliverCaptainRuntimeNoticesAndKick, deliverAgentSpawnNoticesAndKick } from "../../../../../server/captain/captainRuntimeNotices";
import { deliverCaptainFlowRunTerminalNoticesAndKick } from "../../../../../server/captain/captainFlowTerminalNotices";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import { waitUntil } from "../../../../support/common/wait";
import {
	type AsyncKeepWorld, type KeepRequest, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// Notice scans isolate failures between Conversations; all simultaneously owed sources of one Conversation share an atomic
// input, so a failed member leaves the whole batch owed until the next successful scan. Flow-end inputs retain their separate
// delivery path. The failure is a write failure injected on the test's own
// connection: a TEMP trigger (not part of the schema, gone with the connection) that aborts the insert of the notice input carrying
// one marker. External results only: the requests the fake model received, the Turns on the conversation pages.

const shell = (id: string, command: string): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, mode: "background" } as ModelToolCall["arguments_json"],
});
const spawn = (id: string, prompt: string): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt, mode: "background" } as ModelToolCall["arguments_json"],
});
const isNotice = (call: KeepRequest) => call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice");
const until = (condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000) => waitUntil(condition, label, { timeoutMs });
/** A command that waits for its gate file, then prints a marker made at run time (so the command text itself never contains it). */
const gated = (gate: string, marker: string) => `sh -c 'while [ ! -f ${gate} ]; do sleep 0.05; done; echo ${marker}-$((40+2))'`;

/** Makes queueing the notice input whose text contains `marker` fail, until the returned function removes the injection. */
function failNoticeInput(world: AsyncKeepWorld, marker: string): () => void {
	const name = `test_fail_notice_${marker.replace(/\W/g, "_")}`;
	world.db.sqlite.exec(`CREATE TEMP TRIGGER ${name} BEFORE INSERT ON main.conversation_items
		WHEN NEW.item_kind = 'user_input' AND instr(COALESCE(NEW.text_body, ''), '${marker}') > 0
		BEGIN SELECT RAISE(ABORT, 'test-injected notice queue failure'); END`);
	return () => world.db.sqlite.exec(`DROP TRIGGER IF EXISTS temp.${name}`);
}

function gate(world: AsyncKeepWorld, name: string): void {
	Bun.write(`${world.db.session.project_root}/${name}`, "go");
}

/** The Processes page state of the one command whose text contains `needle`. */
async function commandState(world: AsyncKeepWorld, needle: string): Promise<string | undefined> {
	const page = await world.processes();
	if (page.status !== "ok") throw new Error(JSON.stringify(page));
	return page.processes.find((entry) => entry.command.includes(needle))?.state;
}
const completedTurns = (world: AsyncKeepWorld) => (world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE status='completed'").get() as { n: number }).n;

const noticesWith = (world: AsyncKeepWorld, marker: string) => world.model.requests.filter((call) => isNotice(call) && keepRequestText(call).includes(marker));

describe("notice scans: failure isolation follows the queued input boundary", () => {
	it("Teammate command notices: the first Teammate's notice fails to queue, the second Teammate still gets its notice Turn; the first stays owed", async () => {
		await withAsyncKeepWorld({
			tag: "loop-teammate-shell",
			teammates: [teammateDefinition("alpha", "You work."), teammateDefinition("beta", "You work.")],
			script: (call) => {
				if (isNotice(call)) return { text: "read it" };
				const text = keepRequestText(call);
				if (call.turnRequest === 1 && text.includes("ALPHA job")) return { tools: [shell("a", gated("go-alpha", "ALPHA-RESULT"))] };
				if (call.turnRequest === 1 && text.includes("BETA job")) return { tools: [shell("b", gated("go-beta", "BETA-RESULT"))] };
				return { text: "started" };
			},
		}, async (world) => {
			const alpha = world.teammates.get("alpha")!.conversationId;
			const beta = world.teammates.get("beta")!.conversationId;
			await world.sendTeammate("alpha", "ALPHA job");
			await world.sendTeammate("beta", "BETA job");
			await until(async () => (await world.turns(alpha)).map((turn) => turn.status).join() === "completed"
				&& (await world.turns(beta)).map((turn) => turn.status).join() === "completed", "both Teammates' Turns ended");
			const remove = failNoticeInput(world, "ALPHA-RESULT-42");
			// Alpha's command ends first, so every later scan meets alpha's notice before beta's.
			gate(world, "go-alpha");
			await until(async () => !["running", undefined].includes(await commandState(world, "go-alpha")), "alpha's command ended");
			gate(world, "go-beta");
			await until(() => noticesWith(world, "BETA-RESULT-42").length === 1, "beta's notice reached the model");
			// Alpha's notice was not queued: still owed, no notice Turn in its conversation.
			expect(noticesWith(world, "ALPHA-RESULT-42")).toHaveLength(0);
			expect((await world.turns(alpha)).map((turn) => turn.status)).toEqual(["completed"]);
			// The next scan queues it once the write succeeds again.
			remove();
			deliverTeammateRuntimeNoticesAndKick(world.context);
			await until(() => noticesWith(world, "ALPHA-RESULT-42").length === 1, "alpha's notice on the next scan");
			await world.waitForAgentsIdle();
		});
	});

	it("Teammate spawn notices: a failed source holds both results until their shared input can be queued", async () => {
		await withAsyncKeepWorld({
			tag: "loop-teammate-spawn",
			teammates: [teammateDefinition("alpha", "You work.")],
			script: (call) => {
				if (isNotice(call)) return { text: "read it" };
				const text = keepRequestText(call);
				if (text.includes("child job ONE")) return { text: "CHILD-ONE-DONE" };
				if (text.includes("child job TWO")) return { text: "CHILD-TWO-DONE" };
				if (call.turnRequest === 1) return { tools: [spawn("one", "child job ONE"), spawn("two", "child job TWO")] };
				return { text: "delegated" };
			},
		}, async (world) => {
			const alpha = world.teammates.get("alpha")!;
			const childOne = world.model.holdRequest((call) => keepRequestText(call).includes("child job ONE"));
			const childTwo = world.model.holdRequest((call) => keepRequestText(call).includes("child job TWO"));
			await world.sendTeammate("alpha", "delegate two jobs");
			await childOne.entered;
			await childTwo.entered;
			await until(async () => (await world.turns(alpha.conversationId))[0]?.status === "completed", "alpha's Turn ended");
			const remove = failNoticeInput(world, "CHILD-ONE-DONE");
			const before = completedTurns(world);
			childOne.release();
			await until(() => completedTurns(world) === before + 1, "child one ended");
			childTwo.release();
			await until(() => completedTurns(world) === before + 2, "both children ended");
			expect(noticesWith(world, "CHILD-ONE-DONE")).toHaveLength(0);
			expect(noticesWith(world, "CHILD-TWO-DONE")).toHaveLength(0);
			remove();
			deliverAgentSpawnNoticesAndKick(world.context);
			await until(() => noticesWith(world, "CHILD-ONE-DONE").length === 1, "child one's notice on the next scan");
			expect(noticesWith(world, "CHILD-TWO-DONE")).toEqual(noticesWith(world, "CHILD-ONE-DONE"));
			await world.waitForAgentsIdle();
			expect(completedTurns(world)).toBe(before + 3);
		});
	});

	it("Captain spawn notices: a failed source holds both results until their shared input can be queued", async () => {
		await withAsyncKeepWorld({
			tag: "loop-captain-spawn",
			script: (call) => {
				if (isNotice(call)) return { text: "read it" };
				const text = keepRequestText(call);
				if (text.includes("child job ONE")) return { text: "CHILD-ONE-DONE" };
				if (text.includes("child job TWO")) return { text: "CHILD-TWO-DONE" };
				if (call.index === 0) return { tools: [spawn("one", "child job ONE"), spawn("two", "child job TWO")] };
				return { text: "delegated" };
			},
		}, async (world) => {
			const childOne = world.model.holdRequest((call) => keepRequestText(call).includes("child job ONE"));
			const childTwo = world.model.holdRequest((call) => keepRequestText(call).includes("child job TWO"));
			await world.sendCaptain("delegate two jobs");
			await childOne.entered;
			await childTwo.entered;
			await until(async () => (await world.turns())[0]?.status === "completed", "Captain's Turn ended");
			const remove = failNoticeInput(world, "CHILD-ONE-DONE");
			const before = completedTurns(world);
			childOne.release();
			await until(() => completedTurns(world) === before + 1, "child one ended");
			childTwo.release();
			await until(() => completedTurns(world) === before + 2, "both children ended");
			expect(noticesWith(world, "CHILD-ONE-DONE")).toHaveLength(0);
			expect(noticesWith(world, "CHILD-TWO-DONE")).toHaveLength(0);
			remove();
			await world.waitForCaptainIdle();
			deliverAgentSpawnNoticesAndKick(world.context);
			await until(() => noticesWith(world, "CHILD-ONE-DONE").length === 1, "child one's notice on the next scan");
			expect(noticesWith(world, "CHILD-TWO-DONE")).toEqual(noticesWith(world, "CHILD-ONE-DONE"));
			await world.waitForCaptainIdle();
			expect(completedTurns(world)).toBe(before + 3);
		});
	});

	it("Flow end notices: the first Flow's end fails to queue, the second Flow's end still opens Captain's notice Turn; the first stays owed", async () => {
		await withAsyncKeepWorld({ tag: "loop-flow-end", script: () => ({ text: "read it" }) }, async (world) => {
			const run = async (version: string, marker: string) => {
				await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
					.shellNode("work", { label: "Work", cwd: world.db.session.project_root, timeout_ms: 20_000, command: `echo ${marker}` })
					.end("end").edge("in", "start", "work").edge("out", "work", "end").build());
				const started = await world.context.flowRunService!.startGraphVersionRun({
					graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: `run_${version}`, requestedBy: { actorId: "user" },
				});
				if (!started.flowRunId) throw new Error(`The Run did not start: ${JSON.stringify(started)}`);
				await drainAppServerRuntime(world.context, started.flowRunId);
				return started.flowRunId;
			};
			const flowRunStatus = (id: string) => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(id) as { status: string }).status;
			// The first Flow's id is known only once it starts, and its notice is written when it ends: inject on its graph's output marker.
			const remove = failNoticeInput(world, "FLOW-ONE-OUT");
			const first = await run("version_loop_flow_one", "FLOW-ONE-OUT");
			await until(() => flowRunStatus(first) === "succeeded", "the first Flow ended");
			const second = await run("version_loop_flow_two", "FLOW-TWO-OUT");
			await until(() => flowRunStatus(second) === "succeeded", "the second Flow ended");
			await until(() => world.model.requests.some((call) => isNotice(call) && keepRequestText(call).includes(second)), "the second Flow's end reached Captain");
			// The first end was not queued; it stays owed. A running notice Turn may still take it in as a system Item before its next
			// request (the in-Turn path writes no queued input), so it reaches Captain either there or on the next scan, and only once.
			remove();
			await world.waitForCaptainIdle();
			deliverCaptainFlowRunTerminalNoticesAndKick(world.context);
			await world.waitForCaptainIdle();
			const told = (world.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries WHERE item_id IN (
				SELECT item_id FROM conversation_items WHERE instr(COALESCE(text_body, ''), ?) > 0)`).get(first) as { n: number }).n;
			expect(told).toBe(1);
			expect(world.model.requests.some((call) => keepRequestText(call).includes(first))).toBe(true);
		});
	});

	it("Flow end notices: in one scan the first end is queued and the second throws; the first still starts Captain's notice Turn", async () => {
		await withAsyncKeepWorld({ tag: "loop-flow-end-kick", script: () => ({ text: "read it" }) }, async (world) => {
			const run = async (version: string, marker: string) => {
				await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
					.shellNode("work", { label: "Work", cwd: world.db.session.project_root, timeout_ms: 20_000, command: `echo ${marker}` })
					.end("end").edge("in", "start", "work").edge("out", "work", "end").build());
				const started = await world.context.flowRunService!.startGraphVersionRun({
					graphId: testGraphIdForVersion(version), graphVersionId: version, clientCommandId: `run_${version}`, requestedBy: { actorId: "user" },
				});
				if (!started.flowRunId) throw new Error(`The Run did not start: ${JSON.stringify(started)}`);
				await drainAppServerRuntime(world.context, started.flowRunId);
				return started.flowRunId;
			};
			const flowRunStatus = (id: string) => (world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(id) as { status: string }).status;
			// Both ends fail to queue when they happen, so both are owed, oldest first.
			const removeFirst = failNoticeInput(world, "KICK-ONE-OUT");
			const removeSecond = failNoticeInput(world, "KICK-TWO-OUT");
			const first = await run("version_loop_kick_one", "KICK-ONE-OUT");
			await until(() => flowRunStatus(first) === "succeeded", "the first Flow ended");
			const second = await run("version_loop_kick_two", "KICK-TWO-OUT");
			await until(() => flowRunStatus(second) === "succeeded", "the second Flow ended");
			expect(world.model.requests).toHaveLength(0);
			// One scan: the first end now queues, the second still throws after it.
			removeFirst();
			deliverCaptainFlowRunTerminalNoticesAndKick(world.context);
			await until(() => world.model.requests.some((call) => isNotice(call) && keepRequestText(call).includes(first)), "the first Flow's end reached Captain from that scan");
			removeSecond();
			await world.waitForCaptainIdle();
			deliverCaptainFlowRunTerminalNoticesAndKick(world.context);
			await world.waitForCaptainIdle();
			for (const flowRun of [first, second]) {
				const told = (world.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM captain_flow_terminal_deliveries WHERE item_id IN (
					SELECT item_id FROM conversation_items WHERE instr(COALESCE(text_body, ''), ?) > 0)`).get(flowRun) as { n: number }).n;
				expect(told).toBe(1);
			}
		});
	});

	it("Captain command notices: a batch that fails to queue stays owed and the next scan queues it", async () => {
		// Captain has one conversation, so the per-conversation catch has no later conversation to protect here; this pins only that the
		// failed batch is not lost.
		await withAsyncKeepWorld({
			tag: "loop-captain-shell",
			script: (call) => {
				if (isNotice(call)) return { text: "read it" };
				return call.index === 0 ? { tools: [shell("a", gated("go-captain", "CAPTAIN-RESULT"))] } : { text: "started" };
			},
		}, async (world) => {
			await world.sendCaptain("start a job");
			await until(async () => (await world.turns())[0]?.status === "completed", "Captain's Turn ended");
			const remove = failNoticeInput(world, "CAPTAIN-RESULT-42");
			gate(world, "go-captain");
			await until(async () => !["running", undefined].includes(await commandState(world, "go-captain")), "the command ended");
			expect(noticesWith(world, "CAPTAIN-RESULT-42")).toHaveLength(0);
			remove();
			deliverCaptainRuntimeNoticesAndKick(world.context);
			await until(() => noticesWith(world, "CAPTAIN-RESULT-42").length === 1, "the notice on the next scan");
			await world.waitForCaptainIdle();
		});
	});
});
