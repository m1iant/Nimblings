import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import { waitUntil } from "../../../../support/common/wait";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import type { ModelToolCall } from "../../../../../model";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	type AsyncKeepWorld, type KeepRequest, keepRequestText, withAsyncKeepWorld,
} from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { persistCompiledGraph, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";

// "Keep" cells of async-behavior-table.md section 3.1 (E1 ends by itself, E2 fails by itself, E6 delivered but not read): the
// current behavior, pinned by external results only (Turns and their states on the conversation page, the text of its Items, the
// requests the fake model received, live pids). Every case ends with the async invariant check (the world's finish).

const shell = (id: string, command: string, extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:shell.exec", arguments_json: { command, ...extra } as ModelToolCall["arguments_json"],
});

/** The shared poll (src/test/support/common/wait.ts) with the longer timeout these runtime cases need. */
const until = (condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 15_000) => waitUntil(condition, label, { timeoutMs });

const statuses = async (world: { turns(id?: string): Promise<Array<{ status: string }>> }, conversation = "conversation_captain") =>
	(await world.turns(conversation)).map((turn) => turn.status);

/** The first request of each Turn, in the order the model saw them. */
const firstRequests = (requests: KeepRequest[]) => requests.filter((call) => call.turnRequest === 1);

describe("async keep E1: work that ends by itself", () => {
	it("async keep E1/R1, E1/R12: a Captain Turn completes and the next queued message becomes the next Turn", async () => {
		await withAsyncKeepWorld({
			tag: "e1-r1",
			script: (call) => ({ text: `answer to ${keepRequestText(call).includes("SECOND") ? "SECOND" : "FIRST"}` }),
		}, async (world) => {
			const hold = world.model.holdRequest((call) => keepRequestText(call).includes("FIRST") && call.turnRequest === 1);
			const first = world.sendCaptain("FIRST message");
			await hold.entered;
			const second = world.sendCaptain("SECOND message");
			hold.release();
			await first;
			await second;
			await until(async () => (await statuses(world)).join() === "completed,completed", "two completed Turns");
			const text = await world.text();
			expect(text).toContain("answer to FIRST");
			expect(text).toContain("answer to SECOND");
			// The queued message opened the second Turn after the first one; no notice Turn in between.
			expect(firstRequests(world.model.requests).map((call) => keepRequestText(call).includes("SECOND"))).toEqual([false, true]);
		});
	});

	it("async keep E1/R6: a foreground command returns its exit code and output as the tool result and the Turn goes on", async () => {
		await withAsyncKeepWorld({
			tag: "e1-r6",
			// The output is computed when the command runs: "FG-OUT-42" is not in the call's arguments.
			script: (call) => call.turnRequest === 1 ? { tools: [shell("fg", "printf 'FG-OUT-%s' $((40+2))")] } : { text: "done" },
		}, async (world) => {
			await world.sendCaptain("run it");
			await until(async () => (await statuses(world)).join() === "completed", "the Turn");
			const result = toolResultOf(world.model.requests.find((call) => call.turnRequest === 2), "fg");
			expect(result).toMatchObject({ ok: true, structured: { exit_code: 0 } });
			expect(JSON.stringify(result.structured)).toContain("FG-OUT-42");
		});
	});

	it("async keep E1/R13: a background command that ends after its Turn is told once, by one notice Turn", async () => {
		await withAsyncKeepWorld({
			tag: "e1-r13",
			script: (call) => {
				if (keepRequestText(call).includes("BG-RESULT-42")) return { text: "noted" };
				return call.turnRequest === 1 ? { tools: [shell("bg", "sh -c 'sleep 0.3; echo BG-RESULT-$((40+2))'", { mode: "background" })] } : { text: "runs on its own" };
			},
		}, async (world) => {
			await world.sendCaptain("start the job");
			await until(async () => (await statuses(world)).join() === "completed,completed", "the notice Turn");
			expect(world.model.requests.filter((call) => keepRequestText(call).includes("BG-RESULT-42") && call.turnRequest === 1)).toHaveLength(1);
			// Nothing more comes of it.
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(await statuses(world)).toEqual(["completed", "completed"]);
		});
	});
});

describe("async keep E2: work that fails by itself", () => {
	it.each([
		["a non-zero exit", "sh -c 'echo EXIT3; exit 3'", {}, { exit_code: 3 }],
		["a signal", 'kill -TERM "$$"', {}, { signal: "SIGTERM" }],
	] as const)("async keep E2/R6: a foreground command ended by %s comes back as the tool result and the Turn goes on", async (label, command, extra, expected) => {
		await withAsyncKeepWorld({
			tag: `e2-r6-${label.length}`,
			script: (call) => call.turnRequest === 1 ? { tools: [shell("fg", command, extra)] } : { text: "seen" },
		}, async (world) => {
			await world.sendCaptain("run it");
			await until(async () => (await statuses(world)).join() === "completed", "the Turn");
			const result = toolResultOf(world.model.requests.find((call) => call.turnRequest === 2), "fg");
			expect(result.structured).toMatchObject(expected);
		});
	});

	it("async keep E2/R7: a background command that exits non-zero is told with its exit code", async () => {
		await withAsyncKeepWorld({
			tag: "e2-r7",
			script: (call) => {
				if (keepRequestText(call).includes("[Runtime notice")) return { text: "noted" };
				return call.turnRequest === 1 ? { tools: [shell("bg", "sh -c 'sleep 0.2; echo BG-FAIL; exit 7'", { mode: "background" })] } : { text: "started" };
			},
		}, async (world) => {
			await world.sendCaptain("start it");
			await until(async () => (await statuses(world)).join() === "completed,completed", "the notice Turn");
			const notice = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice"));
			expect(notice && keepRequestText(notice)).toContain("exit code 7");
		});
	});

	it("async keep E2/R12: a failed Turn does not stop the next queued message", async () => {
		await withAsyncKeepWorld({
			tag: "e2-r12",
			script: (call) => keepRequestText(call).includes("FIRST message")
				? { fail: { code: "provider_bad_request", message: "boom" } }
				: { text: "second answered" },
		}, async (world) => {
			const hold = world.model.holdRequest((call) => keepRequestText(call).includes("FIRST message"));
			const first = world.sendCaptain("FIRST message");
			await hold.entered;
			const second = world.sendCaptain("SECOND message");
			hold.release();
			await first;
			await second;
			await until(async () => (await statuses(world)).join() === "failed,completed", "a failed then a completed Turn");
			expect(await world.text()).toContain("second answered");
		});
	});
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Child rounds, waits, graphs, Teammates and unread deliveries.
// ---------------------------------------------------------------------------------------------------------------------------------

const spawn = (id: string, prompt: string, mode: "foreground" | "background", extra: Record<string, unknown> = {}): ModelToolCall => ({
	tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt, mode, ...extra } as ModelToolCall["arguments_json"],
});
const isCaptain = (call: KeepRequest) => call.actorId === "actor_captain";
const lastInput = (call: KeepRequest | undefined) => {
	const last = call?.request.input.at(-1);
	return last?.text ?? JSON.stringify(last ?? null);
};

async function persistShellGraph(world: AsyncKeepWorld, version: string, command: string, extra: Record<string, unknown> = {}): Promise<string> {
	await persistCompiledGraph(world.db, version, createGraphFixtureBuilder().start("start")
		.shellNode("work", { label: "Work", cwd: world.db.session.project_root, timeout_ms: 20_000, command, ...extra })
		.end("end").edge("in", "start", "work").edge("out", "work", "end").build());
	return testGraphIdForVersion(version);
}

/** The tool result the request carries for one tool call, located by its call id. */
function toolResultOf(call: KeepRequest | undefined, toolCallId: string) {
	const result = call?.request.input.find((item) => item.tool_result?.toolCallId === toolCallId)?.tool_result;
	if (!result) throw new Error(`No tool result for ${toolCallId} in the request`);
	return result;
}
const flowPageStatus = (page: Awaited<ReturnType<AsyncKeepWorld["flowRun"]>>) => (page as { flow_status?: string } | undefined)?.flow_status;
/** The node "work" on the FlowRun page (the graphs here are start → work → end). */
const workNode = (page: Awaited<ReturnType<AsyncKeepWorld["flowRun"]>>) =>
	((page as { nodes?: Array<{ graph_node_id: string }> } | undefined)?.nodes ?? []).find((node) => node.graph_node_id === "work");

describe("async keep E1, E2: child rounds, waits and graphs", () => {
	it("async keep E1/R4: a foreground child round completes and its answer is the spawn call's tool result", async () => {
		await withAsyncKeepWorld({
			tag: "e1-r4",
			script: (call) => {
				if (!isCaptain(call)) return { text: "CHILD-ANSWER-42" };
				return call.turnRequest === 1 ? { tools: [spawn("child", "do the task", "foreground")] } : { text: "parent done" };
			},
		}, async (world) => {
			await world.sendCaptain("delegate");
			await until(async () => (await statuses(world)).join() === "completed", "the Captain Turn");
			expect(lastInput(world.model.requests.find((call) => isCaptain(call) && call.turnRequest === 2))).toContain("CHILD-ANSWER-42");
		});
	});

	it("async keep E2/R4: a foreground child round that fails comes back as a failed tool result and the parent goes on", async () => {
		await withAsyncKeepWorld({
			tag: "e2-r4",
			script: (call) => {
				if (!isCaptain(call)) return { fail: { code: "provider_bad_request", message: "child broke" } };
				return call.turnRequest === 1 ? { tools: [spawn("child", "do the task", "foreground")] } : { text: "parent saw the failure" };
			},
		}, async (world) => {
			await world.sendCaptain("delegate");
			await until(async () => (await statuses(world)).join() === "completed", "the Captain Turn");
			const result = lastInput(world.model.requests.find((call) => isCaptain(call) && call.turnRequest === 2));
			expect(result).toContain("ok: false");
			expect(result).toContain("provider_bad_request");
		});
	});

	it("async keep E2/R5: a background child round that fails is told to its caller with the error", async () => {
		await withAsyncKeepWorld({
			tag: "e2-r5",
			script: (call) => {
				if (!isCaptain(call)) return { fail: { code: "provider_bad_request", message: "child broke" } };
				if (keepRequestText(call).includes("[Runtime notice")) return { text: "noted" };
				return call.turnRequest === 1 ? { tools: [spawn("child", "do the task", "background")] } : { text: "started" };
			},
		}, async (world) => {
			await world.sendCaptain("delegate in the background");
			await until(async () => (await statuses(world)).length === 2 && (await statuses(world)).every((status) => status === "completed"), "the notice Turn");
			const notice = world.model.requests.find((call) => isCaptain(call) && call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice"));
			expect(notice && keepRequestText(notice)).toContain("provider_bad_request");
		});
	});

	it.each([
		// The success marker is computed when the command runs, so the result text, not the command line, carries it.
		["E1/R8", "exits 0", "printf 'NODE-%s' $((40+2))", {}, "succeeded", "succeeded", (text: string) => expect(text.startsWith("NODE-42")).toBe(true)],
		["E2/R8", "exits non-zero", "sh -c 'exit 3'", {}, "failed", "failed", undefined],
		["E2/R8", "exits non-zero with nonzero_exit result", "sh -c 'exit 3'", { nonzero_exit: "result" }, "succeeded", "succeeded", (text: string) => expect(text).toContain('"exit_code": 3')],
	] as const)("async keep %s: a ShellNode that %s decides the node and the Flow, and no Agent is told", async (ignoredCell, label, command, extra, node, flowRun, result) => {
		await withAsyncKeepWorld({ tag: `shellnode-${label.length}`, script: () => ({ text: "unused" }) }, async (world) => {
			const version = `gv_keep_${label.replace(/\W+/g, "_")}`;
			const graphId = await persistShellGraph(world, version, command, extra);
			const started = await world.context.flowRunService!.startGraphVersionRun({ graphId, graphVersionId: version, clientCommandId: `run_${version}`, requestedBy: { actorId: "user" } });
			const flowRunId = started.flowRunId!;
			await drainAppServerRuntime(world.context, flowRunId);
			await until(async () => flowPageStatus(await world.flowRun(flowRunId)) === flowRun, `Flow ${flowRun}`);
			const page = await world.flowRun(flowRunId);
			expect(workNode(page)).toMatchObject({ status: node });
			if (result) {
				const own = (page as { node_results?: Array<{ graph_node_id: string; result_preview?: { text?: string } }> }).node_results?.find((entry) => entry.graph_node_id === "work");
				result(own?.result_preview?.text ?? "");
			}
			// The Flow was started by the user, so its end is owed to Captain: one notice Turn, and no other Agent Turn.
			await until(async () => (await statuses(world)).length === 1, "Captain told of the Flow end");
			expect(world.model.requests.every((call) => isCaptain(call))).toBe(true);
		});
	});

	it.each([
		["E1/R10, E1/R14", "foreground", "printf FLOW-OK", "succeeded"],
		["E2/R10", "background", "sh -c 'exit 4'", "failed"],
	] as const)("async keep %s: Captain's %s graph.run learns the Flow end", async (ignoredCell, mode, command, flowRun) => {
		const version = `gv_keep_run_${mode}`;
		await withAsyncKeepWorld({
			tag: `graph-run-${mode}`,
			script: (call) => {
				if (keepRequestText(call).includes("[Runtime notice")) return { text: "noted the Flow" };
				return call.turnRequest === 1
					? { tools: [{ tool_call_id: "run", tool_id: "tool:graph.run", arguments_json: { graph_id: testGraphIdForVersion(version), graph_version_id: version, mode } }] }
					: { text: "done" };
			},
		}, async (world) => {
			await persistShellGraph(world, version, command);
			await world.sendCaptain("run the graph");
			if (mode === "foreground") {
				await until(async () => (await statuses(world)).join() === "completed", "the Captain Turn");
				// The waiting call returned the terminal result; no notice Turn followed.
				expect(lastInput(world.model.requests.find((call) => call.turnRequest === 2))).toContain(flowRun);
				await world.waitForCaptainIdle();
				await world.waitForAgentsIdle();
				expect(await statuses(world)).toEqual(["completed"]);
			} else {
				await until(async () => (await statuses(world)).join() === "completed,completed", "the notice Turn");
				const notice = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice"));
				expect(notice && keepRequestText(notice)).toContain(flowRun);
				expect(notice && keepRequestText(notice)).toContain("work");
			}
		});
	});
});

// ---------------------------------------------------------------------------------------------------------------------------------
// A named Teammate's own Turns, and notices delivered but not read (E6).
// ---------------------------------------------------------------------------------------------------------------------------------

const REVIEWER = "reviewer";
const isNotice = (call: KeepRequest) => call.turnRequest === 1 && keepRequestText(call).includes("[Runtime notice");

describe("async keep E1, E6: Teammates and unread notices", () => {
	it("async keep E1/R2, E1/R12: a Teammate's direct chat Turn completes and its next queued message becomes the next Turn", async () => {
		await withAsyncKeepWorld({
			tag: "e1-r2",
			teammates: [teammateDefinition(REVIEWER, "You review.")],
			script: (call) => ({ text: keepRequestText(call).includes("SECOND") ? "reviewed SECOND" : "reviewed FIRST" }),
		}, async (world) => {
			const conversation = world.teammates.get(REVIEWER)!.conversationId;
			const hold = world.model.holdRequest((call) => keepRequestText(call).includes("FIRST"));
			await world.sendTeammate(REVIEWER, "FIRST please");
			await hold.entered;
			await world.sendTeammate(REVIEWER, "SECOND please");
			hold.release();
			await until(async () => (await statuses(world, conversation)).join() === "completed,completed", "two Teammate Turns");
			const text = await world.text(conversation);
			expect(text).toContain("reviewed FIRST");
			expect(text).toContain("reviewed SECOND");
		});
	});

	it("async keep E6/R1: a notice Turn that fails before the model answers is followed by one more notice Turn with the same notice", async () => {
		let noticeTurns = 0;
		await withAsyncKeepWorld({
			tag: "e6-r1",
			script: (call) => {
				if (!isCaptain(call)) return { text: "CHILD-RESULT-42" };
				if (isNotice(call)) return ++noticeTurns === 1 ? { fail: { code: "provider_unavailable", message: "flaky" } } : { text: "read it" };
				return call.turnRequest === 1 ? { tools: [spawn("child", "work", "background")] } : { text: "started" };
			},
		}, async (world) => {
			await world.sendCaptain("delegate");
			await until(async () => (await statuses(world)).join() === "completed,failed,completed", "a failed then a read notice Turn");
			const notices = world.model.requests.filter((call) => isCaptain(call) && isNotice(call));
			expect(notices).toHaveLength(2);
			expect(notices.every((call) => keepRequestText(call).includes("CHILD-RESULT-42"))).toBe(true);
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(await statuses(world)).toEqual(["completed", "failed", "completed"]);
		});
	});

	it("async keep E6/R2: the same for a Teammate's notice Turn", async () => {
		let noticeTurns = 0;
		await withAsyncKeepWorld({
			tag: "e6-r2",
			teammates: [teammateDefinition(REVIEWER, "You review.")],
			script: (call) => {
				if (isNotice(call)) return ++noticeTurns === 1 ? { fail: { code: "provider_unavailable", message: "flaky" } } : { text: "read it" };
				return call.turnRequest === 1 ? { tools: [shell("bg", "sh -c 'sleep 0.2; echo CHAR-RESULT-$((40+2))'", { mode: "background" })] } : { text: "started" };
			},
		}, async (world) => {
			const conversation = world.teammates.get(REVIEWER)!.conversationId;
			await world.sendTeammate(REVIEWER, "start a job");
			await until(async () => (await statuses(world, conversation)).join() === "completed,failed,completed", "a failed then a read notice Turn");
			const notices = world.model.requests.filter(isNotice);
			expect(notices).toHaveLength(2);
			expect(notices.every((call) => keepRequestText(call).includes("CHAR-RESULT-42"))).toBe(true);
		});
	});
});

describe("async keep E6: a Stop ends the Turn that carried a notice", () => {
	const stop = (world: AsyncKeepWorld, id: string) =>
		postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "stop" }, killBody(id));

	it("async keep E6/R5: a background result being read when a Stop ends its notice Turn goes into the summary of the next real input and is not sent again", async () => {
		await withAsyncKeepWorld({
			tag: "e6-r5",
			script: (call) => {
				if (!isCaptain(call)) return { text: "CHILD-RESULT-42" };
				if (isNotice(call)) return { text: "reading" };
				// Only the very first request starts the child (later requests carry "delegate" in their history).
				return call.index === 0 ? { tools: [spawn("child", "work", "background")] } : { text: "ok" };
			},
		}, async (world) => {
			const reading = world.model.holdRequest((call) => isCaptain(call) && isNotice(call));
			await world.sendCaptain("delegate");
			await reading.entered;
			expect((await stop(world, "e6_r5_stop")).body).toMatchObject({ status: "applied" });
			reading.release();
			await until(async () => (await statuses(world))[1] === "cancelled", "the notice Turn ended by the Stop");
			await world.sendCaptain("NEXT real input");
			await until(async () => (await statuses(world)).length === 3 && (await statuses(world))[2] === "completed", "the next real input");
			const next = world.model.requests.find((call) => isCaptain(call) && call.turnRequest === 1 && keepRequestText(call).includes("NEXT real input"));
			expect(next && keepRequestText(next)).toContain("CHILD-RESULT-42");
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			expect(world.model.requests.filter((call) => isCaptain(call) && isNotice(call))).toHaveLength(1);
			expect(await statuses(world)).toHaveLength(3);
		});
	});

	it("async keep E6 summary: three real inputs that fail before any answer use up the summary; the held result reaches the model once and the next input carries no summary", async () => {
		const SUMMARY = "This is what happened after you were stopped";
		await withAsyncKeepWorld({
			tag: "e6-summary",
			script: (call) => {
				const text = keepRequestText(call);
				if (call.index === 0) return { tools: [shell("bg", "sh -c 'while [ ! -f go ]; do sleep 0.05; done; echo HELD-RESULT-$((40+2))'", { mode: "background" })] };
				// A Turn that failed unanswered leaves later requests, so an earlier TRY never shows up again.
				if (call.turnRequest === 1 && /TRY [123]/.test(text)) return { fail: { code: "provider_unavailable", message: "down" } };
				return { text: "ok" };
			},
		}, async (world) => {
			await world.sendCaptain("start the job");
			await until(async () => (await statuses(world)).join() === "completed", "the first Turn");
			// A Stop while a Captain Turn runs and the command runs: the Turn ends, the command is kept, Captain is a receiver and the
			// command's end (it began before the Stop) is held until the summary is read.
			const busy = world.model.holdRequest((call) => call.turnRequest === 1 && keepRequestText(call).includes("BUSY"));
			const busyTurn = world.sendCaptain("BUSY");
			await busy.entered;
			expect((await stop(world, "e6_summary_stop")).body).toMatchObject({ status: "applied" });
			busy.release();
			await busyTurn;
			await until(async () => (await statuses(world)).join() === "completed,cancelled", "the busy Turn ended by the Stop");
			writeFileSync(join(world.db.session.project_root, "go"), "");
			for (const n of [1, 2, 3]) {
				await world.sendCaptain(`TRY ${n}`);
				await until(async () => (await statuses(world))[1 + n] === "failed", `real input ${n} failed`);
			}
			const tries = world.model.requests.filter((call) => call.turnRequest === 1 && /TRY [123]/.test(keepRequestText(call)));
			expect(tries.map((call) => keepRequestText(call).includes(SUMMARY))).toEqual([true, true, true]);
			// When the held end may start a notice Turn on its own (now, at once; or after the next real input) belongs to the change
			// K7 of the behavior table and is not asserted here. What is kept: the fourth input carries no summary, and the held
			// result reaches the model exactly once.
			await world.sendCaptain("FOURTH input");
			await until(() => world.model.requests.some((call) => call.turnRequest === 1 && keepRequestText(call).includes("FOURTH input")), "the fourth input");
			await world.waitForCaptainIdle();
			await world.waitForAgentsIdle();
			const fourth = world.model.requests.find((call) => call.turnRequest === 1 && keepRequestText(call).includes("FOURTH input"));
			expect(fourth && keepRequestText(fourth).includes(SUMMARY)).toBe(false);
			// The marker is computed when the command runs, so only an Item that carries its end holds it.
			// The held end went to the model: find the notice inputs that carry it in the requests the model actually received, and
			// tell them apart by the stored Item each one is (provenance.ref). A later request carrying the same Item again is history;
			// a second Item would be a second delivery.
			const carriers = () => new Map(world.model.requests.flatMap((call) => call.request.input
				.filter((item) => item.text.includes("HELD-RESULT-42") && item.text.includes("[Runtime notice"))
				.map((item) => [item.provenance?.ref ?? `unstored:${item.text}`, item.text] as const)));
			await until(() => carriers().size > 0, "the held result in a model request");
			expect([...carriers().keys()]).toHaveLength(1);
			const [delivered] = [...carriers().values()];
			expect(delivered).toContain("exit code 0");
			expect(delivered).toContain("HELD-RESULT-42");
			// The page shows that one Item too (a supplement, not the proof).
			expect((await world.items()).filter((item) => JSON.stringify(item.body).includes("HELD-RESULT-42"))).toHaveLength(1);
		});
	});
});
