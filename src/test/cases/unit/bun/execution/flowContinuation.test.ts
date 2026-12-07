import { describe, expect, it } from "vitest";
import { createGraphFixtureBuilder } from "../../../../support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { steerGate } from "../../../../support/fixtures/steerRuntime.support";
import { persistCompiledGraphRevision, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { readContinuationRestoredFromSync, readFlowRunStartRefusalSync, submitCommand } from "../../../../../storage";
import type { AppServerContext } from "../../../../../server/bootstrap/contextTypes";
import { deliverCaptainFlowRunTerminalNotices } from "../../../../../server/captain/captainFlowTerminalNotices";

const CONTINUATION_NOTE = "This run continues run";

const BUILD = `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); ctx.variables.set("log", [...((ctx.variables.get("log") ?? []) as string[]), "built " + n]); ctx.variables.set("meta", { zeta: n, alpha: n }); return "VISIT_MESSAGE_" + n;`;

/** A loop that fails at its second check until `gate` is opened. */
function gatedLoop(options: {
	buildSource?: string;
	worker?: { teammateId: string };
	workerPrompt?: string;
	/** `meta` is written as an object; a revision may declare it as a string. */
	metaType?: "json" | "string";
} = {}) {
	const worker = options.worker;
	return createGraphFixtureBuilder({
		contract: {
			variables: [
				{ name: "n", type: "number", initial: 0 },
				{ name: "gate", type: "string", initial: "closed" },
				{ name: "log", type: "json", initial: [] },
				// Written with keys out of order: readers see them as stored (sorted).
				options.metaType === "string" ? { name: "meta", type: "string", initial: "" } : { name: "meta", type: "json", initial: {} },
			],
			teammate_refs: worker ? [worker] : [],
		},
	}).start("start")
		.typeScriptNode("build", { code: options.buildSource ?? BUILD, reads_variables: ["n", "log"], writes_variables: ["n", "log", "meta"] })
		.aiNode("worker", { context_mode: "fresh", initial_prompt: options.workerPrompt ?? "Echo the visit message.", ...(worker ? { teammate_ref: worker } : {}) })
		.typeScriptNode("check", {
			code: `const n = ctx.variables.get("n"); if (n === 2 && ctx.variables.get("gate") === "closed") throw new Error("blocked at 2"); return "checked " + n + " " + JSON.stringify(ctx.variables.get("meta"));`,
			reads_variables: ["n", "gate", "meta"],
		})
		.decisionNode("again", { code: `return (ctx.variables.get("n") ?? 0) < 3 ? "more" : "done";`, reads_variables: ["n"] } as never)
		.end("end")
		.edge("s", "start", "build").edge("msg", "build", "worker", { input_name: "message" })
		.edge("w", "worker", "check")
		.edge("c", "check", "again")
		.edge("more", "again", "build", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build();
}

type Fixture = Awaited<ReturnType<typeof redesignFixture>>;

async function failFirstRun(f: Fixture) {
	const started = await f.start();
	const drained = await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	expect(drained.terminalStatus).toBe("failed");
	const failed = f.db.sqlite
		.prepare("SELECT node_run_id, attempt FROM node_runs WHERE flow_run_id=? AND graph_node_id='check' AND status='failed'")
		.get(started.flowRunId) as { node_run_id: string; attempt: number };
	expect(failed.attempt).toBe(2);
	return { flowRunId: started.flowRunId, failedCheck: failed.node_run_id };
}

function ownAttempts(f: Fixture, flowRunId: string) {
	return (f.db.sqlite
		.prepare("SELECT graph_node_id, attempt, status FROM node_runs WHERE flow_run_id=? ORDER BY ready_event_seq")
		.all(flowRunId) as Array<{ graph_node_id: string; attempt: number; status: string }>)
		.map((row) => `${row.graph_node_id}#${row.attempt}:${row.status}`);
}

function diagnose(f: Fixture, flowRunId: string) {
	return JSON.stringify({
		nodes: f.db.sqlite.prepare("SELECT graph_node_id, attempt, status, error_json FROM node_runs WHERE flow_run_id=?").all(flowRunId),
		terminal: f.db.sqlite.prepare("SELECT payload_json FROM events WHERE subject_id=? AND event_type='flow_run.terminal'").all(flowRunId),
		recent: f.db.sqlite.prepare("SELECT event_type, substr(payload_json,1,600) AS payload FROM events ORDER BY event_seq DESC LIMIT 8").all(),
	});
}

/**
 * Makes a Run look as if it was recorded before version 7, which kept neither
 * start values nor TypeScript writes. Ended rows are immutable, so the two
 * guarding triggers are set aside for this and restored exactly.
 */
function forgetRecordedVariables(f: Fixture, flowRunId: string) {
	const triggers = ["flow_runs_lifecycle_before_update", "typescript_executions_lifecycle_before_update"].map((name) =>
		(f.db.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string }).sql);
	for (const name of ["flow_runs_lifecycle_before_update", "typescript_executions_lifecycle_before_update"]) f.db.sqlite.exec(`DROP TRIGGER ${name}`);
	f.db.sqlite.prepare("UPDATE flow_runs SET start_variables_json=NULL WHERE flow_run_id=?").run(flowRunId);
	f.db.sqlite.prepare(`UPDATE typescript_executions SET variable_writes_json=NULL
		WHERE node_run_id IN (SELECT node_run_id FROM node_runs WHERE flow_run_id=?)`).run(flowRunId);
	for (const sql of triggers) f.db.sqlite.exec(sql);
}

/** `write` sets x, `target` reports x, `reset` writes x back to 0, hiding the earlier value. */
function hiddenWrite(write: string) {
	return createGraphFixtureBuilder({ contract: { variables: [{ name: "x", type: "json", initial: 0 }], teammate_refs: [] } }).start("start")
		.typeScriptNode("write", { code: `${write} return "constant";`, writes_variables: ["x"] })
		.typeScriptNode("target", { code: `return "target " + JSON.stringify(ctx.variables.get("x"));`, reads_variables: ["x"] })
		.typeScriptNode("reset", { code: `ctx.variables.set("x", 0); return "reset";`, writes_variables: ["x"] })
		.end("end")
		.edge("s", "start", "write").edge("w", "write", "target").edge("t", "target", "reset").edge("e", "reset", "end")
		.build();
}

function attemptOf(f: Fixture, flowRunId: string, graphNodeId: string) {
	return (f.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id=? ORDER BY attempt DESC LIMIT 1")
		.get(flowRunId, graphNodeId) as { node_run_id: string }).node_run_id;
}

function resultOf(f: Fixture, flowRunId: string, graphNodeId: string) {
	return (f.db.sqlite.prepare(`SELECT result.text_body FROM node_results result JOIN node_runs node ON node.node_run_id=result.node_run_id
		WHERE node.flow_run_id=? AND node.graph_node_id=? ORDER BY node.attempt DESC LIMIT 1`).get(flowRunId, graphNodeId) as { text_body: string }).text_body;
}

function restoredFrom(f: Fixture, flowRunId: string) {
	return readContinuationRestoredFromSync(f.db, flowRunId);
}

function variables(f: Fixture, flowRunId: string) {
	return Object.fromEntries((f.db.sqlite
		.prepare("SELECT variable_name, value_json FROM flow_variables WHERE flow_run_id=? AND is_set=1")
		.all(flowRunId) as Array<{ variable_name: string; value_json: string }>)
		.map((row) => [row.variable_name, JSON.parse(row.value_json)]));
}

describe("continuing an ended Run from one of its attempts", () => {
	it("keeps earlier attempts, restores variables at that point, applies overrides and runs on", async () => {
		const f = await redesignFixture(gatedLoop(), (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			const first = await failFirstRun(f);
			const before = JSON.stringify(f.db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id").all(first.flowRunId));
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_gate", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: first.failedCheck, initialVariables: { gate: "open" },
			});
			expect(continued.status).toBe("accepted");
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus, diagnose(f, continued.flowRunId)).toBe("succeeded");
			await f.services.agentRuntime.waitForIdle();

			// Nothing before the failed check ran again; attempts continue the earlier numbering.
			expect(ownAttempts(f, continued.flowRunId)).toEqual([
				"check#2:succeeded", "again#2:succeeded", "build#3:succeeded", "worker#3:succeeded",
				"check#3:succeeded", "again#3:succeeded", "end#1:succeeded",
			]);
			// n and log were restored to their values at the failed check from the recorded writes, gate was overridden.
			expect(variables(f, continued.flowRunId)).toEqual({ n: 3, gate: "open", log: ["built 1", "built 2", "built 3"], meta: { alpha: 3, zeta: 3 } });
			expect(restoredFrom(f, continued.flowRunId)).toBe("records");
			expect(f.db.sqlite.prepare("SELECT start_variables_json FROM flow_runs WHERE flow_run_id=?").get(continued.flowRunId))
				.toEqual({ start_variables_json: '{"gate":"open","log":["built 1","built 2"],"meta":{"alpha":2,"zeta":2},"n":2}' });
			expect(f.db.sqlite.prepare("SELECT continued_from_node_run_id FROM flow_runs WHERE flow_run_id=?").get(continued.flowRunId))
				.toEqual({ continued_from_node_run_id: first.failedCheck });
			expect(f.db.sqlite.prepare("SELECT continue_from_node_run_id FROM commands WHERE client_command_id='continue_gate'").get())
				.toEqual({ continue_from_node_run_id: first.failedCheck });
			// The ended Run is untouched.
			expect(JSON.stringify(f.db.sqlite.prepare("SELECT * FROM node_runs WHERE flow_run_id=? ORDER BY node_run_id").all(first.flowRunId))).toBe(before);
			// The unbound worker keeps its Conversation, and is told once where the Run picks up.
			const conversations = f.db.sqlite
				.prepare("SELECT DISTINCT turn.conversation_id FROM turns turn JOIN node_runs node ON node.node_run_id=turn.node_run_id WHERE node.graph_node_id='worker'")
				.all();
			expect(conversations).toHaveLength(1);
			expect(f.adapter.requests).toHaveLength(3);
			expect(f.adapter.requests.map((request) => requestText(request).includes(CONTINUATION_NOTE))).toEqual([false, false, true]);
			expect(requestText(f.adapter.requests[2])).toContain(first.flowRunId);
			// Retrying the same request is idempotent.
			await expect(f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_gate", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: first.failedCheck, initialVariables: { gate: "open" },
			})).resolves.toMatchObject({ status: "already_applied", flowRunId: continued.flowRunId });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("starts again at a Teammate AINode whose input is an inherited result", async () => {
		const f = await redesignFixture(gatedLoop({ worker: { teammateId: "echoer" } }), (ignoredRequest, ordinal) => `done ${ordinal}`,
			{ teammateRegistry: teammateRegistryFor(teammateDefinition("echoer", "Echoer")) });
		try {
			const first = await failFirstRun(f);
			const worker = f.db.sqlite
				.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='worker' AND attempt=2")
				.get(first.flowRunId) as { node_run_id: string };
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_worker", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: worker.node_run_id, initialVariables: { gate: "open" },
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus, diagnose(f, continued.flowRunId)).toBe("succeeded");
			expect(ownAttempts(f, continued.flowRunId)).toEqual([
				"worker#2:succeeded", "check#2:succeeded", "again#2:succeeded", "build#3:succeeded", "worker#3:succeeded",
				"check#3:succeeded", "again#3:succeeded", "end#1:succeeded",
			]);
			// The worker's message is the inherited build result, as in the first Run.
			expect(requestText(f.adapter.requests[2])).toContain("VISIT_MESSAGE_2");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("continues a Run that itself continued an earlier Run", async () => {
		const f = await redesignFixture(gatedLoop(), (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			const first = await failFirstRun(f);
			const second = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_once", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: first.failedCheck, initialVariables: { gate: "open" },
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: second.flowRunId })).terminalStatus).toBe("succeeded");
			const lastCheck = f.db.sqlite
				.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='check' AND attempt=3")
				.get(second.flowRunId) as { node_run_id: string };
			const third = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_twice", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: lastCheck.node_run_id,
			});
			expect(third.status).toBe("accepted");
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: third.flowRunId })).terminalStatus).toBe("succeeded");
			expect(ownAttempts(f, third.flowRunId)).toEqual(["check#3:succeeded", "again#3:succeeded", "end#1:succeeded"]);
			// gate came from the second Run's override, n and log from both Runs' TypeScript.
			expect(variables(f, third.flowRunId)).toEqual({ n: 3, gate: "open", log: ["built 1", "built 2", "built 3"], meta: { alpha: 3, zeta: 3 } });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses to continue a Run recorded before writes were kept when rerunning a TypeScriptNode cannot reproduce it", async () => {
		const f = await redesignFixture(
			gatedLoop({ buildSource: `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "VISIT_MESSAGE_" + n + "_" + Math.random();` }),
			(ignoredRequest, ordinal) => `done ${ordinal}`,
		);
		try {
			const first = await failFirstRun(f);
			forgetRecordedVariables(f, first.flowRunId);
			// Going back to the second build needs the values before it, which only a rerun can give.
			const refused = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_random", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: attemptOf(f, first.flowRunId, "build"),
			});
			expect(refused).toMatchObject({ status: "rejected", rejection: { code: "flow_continuation_replay_mismatch" } });
			expect(refused.rejection?.message).toContain("build attempt 1");
			expect(f.db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 1 });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("repairs an inherited AINode result that a Guard rejects in the continued Run", async () => {
		const shipOnly = {
			expression: {
				kind: "check" as const,
				checker: { kind: "enum" as const, input: { kind: "data_input" as const, source_node_id: "producer" }, values: ["ship"] },
			},
		};
		const graph = createGraphFixtureBuilder({ contract: { variables: [], teammate_refs: [] } }).start("start")
			.aiNode("producer", { context_mode: "fresh", initial_prompt: "Return ship or draft." })
			.typeScriptNode("consume", { code: `return "consumed " + ctx.handoffText;`, input_guard: shipOnly })
			.end("end")
			.edge("s", "start", "producer").edge("p", "producer", "consume").edge("c", "consume", "end")
			.build();
		const f = await redesignFixture(graph, (ignoredRequest, ordinal) => (ordinal === 1 ? "draft" : "ship"));
		try {
			const first = await f.run();
			expect(ownAttempts(f, first)).toEqual([
				"start#1:succeeded", "producer#1:succeeded", "consume#1:failed", "producer#2:succeeded", "consume#2:succeeded", "end#1:succeeded",
			]);
			const rejected = f.db.sqlite
				.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='consume' AND attempt=1")
				.get(first) as { node_run_id: string };
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_guard", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: rejected.node_run_id,
			});
			expect(continued.status).toBe("accepted");
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus, diagnose(f, continued.flowRunId)).toBe("succeeded");
			// The inherited draft is rejected again and the producer is repaired in the new Run.
			expect(ownAttempts(f, continued.flowRunId)).toEqual([
				"consume#1:failed", "producer#2:succeeded", "consume#2:succeeded", "end#1:succeeded",
			]);
			expect(f.adapter.requests).toHaveLength(3);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it.each([
		["Math.random()", `ctx.variables.set("x", Math.random());`],
		["Intl.DateTimeFormat format() without a date", `ctx.variables.set("x", new Intl.DateTimeFormat("en", { second: "numeric", fractionalSecondDigits: 3 }).format());`],
		["Date.now()", `ctx.variables.set("x", Date.now());`],
	])("restores a value written from %s exactly, even when a later write hides it", async (ignoredApi, write) => {
		const f = await redesignFixture(hiddenWrite(write));
		try {
			const first = await f.run();
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_hidden", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: attemptOf(f, first, "target"),
			});
			expect(continued.status).toBe("accepted");
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus).toBe("succeeded");
			// The continued target reads exactly the value the first Run's target read.
			expect(resultOf(f, continued.flowRunId, "target")).toBe(resultOf(f, first, "target"));
			expect(restoredFrom(f, continued.flowRunId)).toBe("records");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("restores a Run recorded before writes were kept from its final values when nothing wrote after the point", async () => {
		const f = await redesignFixture(hiddenWrite(`ctx.variables.set("x", Math.random());`));
		try {
			const first = await f.run();
			forgetRecordedVariables(f, first);
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_final", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: attemptOf(f, first, "end"),
			});
			expect(continued.status).toBe("accepted");
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus).toBe("succeeded");
			expect(variables(f, continued.flowRunId)).toEqual({ x: 0 });
			expect(restoredFrom(f, continued.flowRunId)).toBe("final_values");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses to recompute a Run recorded before writes were kept when it read randomness, and accepts every variable given", async () => {
		const f = await redesignFixture(hiddenWrite(`ctx.variables.set("x", Math.random());`));
		try {
			const first = await f.run();
			forgetRecordedVariables(f, first);
			const target = attemptOf(f, first, "target");
			const refused = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_legacy_random", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: target,
			});
			// The rerun of write draws another number, so target, which returns it, no longer matches its record.
			expect(refused).toMatchObject({ status: "rejected", rejection: { code: "flow_continuation_replay_mismatch" } });
			expect(refused.rejection?.message).toContain("target attempt 1");
			expect(refused.rejection?.message).toContain("produced a different result than recorded");
			// Giving every variable needs nothing recomputed.
			const given = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_given", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: target, initialVariables: { x: 5 },
			});
			expect(given.status).toBe("accepted");
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: given.flowRunId })).terminalStatus).toBe("succeeded");
			expect(ownAttempts(f, given.flowRunId)).toEqual(["target#1:succeeded", "reset#1:succeeded", "end#1:succeeded"]);
			// A Run started from given values can itself be continued.
			await expect(f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_child", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: attemptOf(f, given.flowRunId, "reset"),
			})).resolves.toMatchObject({ status: "accepted" });
			// A value for an undeclared variable is refused before any Command exists.
			await expect(f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_invalid", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: target, initialVariables: { x: 5, y: 1 },
			})).resolves.toMatchObject({ status: "rejected", rejection: { code: "flow_initial_variables_invalid" } });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses to recompute a Run recorded before writes were kept when its variables end up different", async () => {
		const graph = createGraphFixtureBuilder({ contract: { variables: [{ name: "x", type: "json", initial: 0 }, { name: "y", type: "json", initial: 0 }], teammate_refs: [] } }).start("start")
			.typeScriptNode("write", { code: `ctx.variables.set("x", Math.random()); return "constant";`, writes_variables: ["x"] })
			.typeScriptNode("target", { code: `return "target";` })
			.typeScriptNode("later", { code: `ctx.variables.set("y", 1); return "later";`, writes_variables: ["y"] })
			.end("end")
			.edge("s", "start", "write").edge("w", "write", "target").edge("t", "target", "later").edge("e", "later", "end")
			.build();
		const f = await redesignFixture(graph);
		try {
			const first = await f.run();
			forgetRecordedVariables(f, first);
			// later wrote after the point, so the values there need a rerun; no result shows x, only the final values do.
			const refused = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_final_mismatch", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: attemptOf(f, first, "target"),
			});
			expect(refused).toMatchObject({ status: "rejected", rejection: { code: "flow_continuation_replay_mismatch" } });
			expect(refused.rejection?.message).toContain("did not end with its recorded values (x)");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("restores a Run recorded before writes were kept from its final values at the point where it stopped", async () => {
		const f = await redesignFixture(gatedLoop(), (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			const first = await failFirstRun(f);
			forgetRecordedVariables(f, first.flowRunId);
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_stopped", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: first.failedCheck, initialVariables: { gate: "open" },
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus).toBe("succeeded");
			expect(restoredFrom(f, continued.flowRunId)).toBe("final_values");
			expect(variables(f, continued.flowRunId)).toEqual({ n: 3, gate: "open", log: ["built 1", "built 2", "built 3"], meta: { alpha: 3, zeta: 3 } });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("recomputes a deterministic Run recorded before writes were kept and says so", async () => {
		const f = await redesignFixture(gatedLoop(), (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			const first = await failFirstRun(f);
			forgetRecordedVariables(f, first.flowRunId);
			// Going back to the second build needs the values before it, which only a rerun can give.
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_recompute", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: attemptOf(f, first.flowRunId, "build"), initialVariables: { gate: "open" },
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus).toBe("succeeded");
			expect(variables(f, continued.flowRunId)).toEqual({ n: 3, gate: "open", log: ["built 1", "built 2", "built 3"], meta: { alpha: 3, zeta: 3 } });
			expect(restoredFrom(f, continued.flowRunId)).toBe("recomputation");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("continues on a revised Graph and answers direct chat with the revised node task", async () => {
		const f = await redesignFixture(gatedLoop(), async (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			const first = await failFirstRun(f);
			await persistCompiledGraphRevision(f.db, "redesign_snapshot", "redesign_revision", gatedLoop({ workerPrompt: "REVISED ASSIGNMENT 31" }));
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_revision", clientCommandId: "continue_revision", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: first.failedCheck, initialVariables: { gate: "open" },
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus, diagnose(f, continued.flowRunId)).toBe("succeeded");
			await f.services.agentRuntime.waitForIdle();
			// The worker's third visit ran the revised task in the Conversation it already had.
			expect(requestText(f.adapter.requests[2])).toContain("REVISED ASSIGNMENT 31");
			const conversation = f.adapter.requests[2]!.provenance.conversation_id!;
			expect(f.adapter.requests[0]!.provenance.conversation_id).toBe(conversation);
			expect(submitCommand(f.db, { command_type: "ainode.send_message", conversation_id: conversation, client_command_id: "chat_after",
				input: { text: "What was your task?" } }).kind).toBe("accepted");
			await f.services.agentRuntime.drainReadyTurns();
			await f.services.agentRuntime.waitForIdle();
			const chat = f.adapter.requests.at(-1)!;
			expect(chat.provenance.node_run_id).toBeUndefined();
			expect(requestText(chat)).toContain("REVISED ASSIGNMENT 31");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("shows why a queued continuation was refused when it started", async () => {
		const held = steerGate();
		let hold = false;
		const f = await redesignFixture(gatedLoop(), async (ignoredRequest, ordinal) => {
			if (hold) await held.promise;
			return `done ${ordinal}`;
		});
		try {
			const first = await failFirstRun(f);
			// Another Run is active, so the continuation queues behind it.
			hold = true;
			const blocking = await f.start();
			const running = f.services.flowRuntimeService.kick({ flowRunId: blocking.flowRunId });
			await expect.poll(() => f.adapter.requests.length).toBe(3);
			const queued = await f.services.flowRunService.startSelectedFlowRun!({
				graphId: testGraphIdForVersion("redesign_snapshot"), clientCommandId: "continue_queued", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: first.failedCheck, initialVariables: { gate: "open" },
			});
			expect(queued.status).toBe("retry_same");
			// While it waits, the selected revision declares meta as a string, so the object restored for it no longer fits.
			await persistCompiledGraphRevision(f.db, "redesign_snapshot", "redesign_string_meta", gatedLoop({
				metaType: "string",
				buildSource: `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "VISIT_MESSAGE_" + n;`,
			}));
			hold = false;
			held.release();
			await running;
			await f.services.drainSchedulerUntilIdle({ flowRunId: blocking.flowRunId });
			const refused = f.db.sqlite.prepare("SELECT applied_flow_run_id FROM commands WHERE client_command_id='continue_queued'").get() as { applied_flow_run_id: string };
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: refused.applied_flow_run_id })).terminalStatus).toBe("failed");
			expect(readFlowRunStartRefusalSync(f.db, refused.applied_flow_run_id)).toMatchObject({ code: "flow_continuation_invalid", message: expect.stringContaining("Variable meta") });
			// After a restart, the unreported refusal still reaches Captain, once, with its reason.
			const context = { db: f.db, sessionId: f.db.session.session_id, captainInteractionService: { kickCaptainQueue: async () => undefined } } as unknown as AppServerContext;
			deliverCaptainFlowRunTerminalNotices(context);
			deliverCaptainFlowRunTerminalNotices(context);
			const notices = f.db.sqlite.prepare(`SELECT item.text_body FROM commands command JOIN conversation_items item ON item.item_id=command.input_item_id
				WHERE command.client_command_id=?`).all(`captain_flow_terminal_${refused.applied_flow_run_id}_1`) as Array<{ text_body: string }>;
			expect(notices).toHaveLength(1);
			expect(notices[0]!.text_body).toContain("Variable meta");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it.each([
		[undefined, "alpha"],
		["alpha", "beta"],
		["alpha", undefined],
	] as const)("repairs an inherited %s producer as the revision binds it (%s)", async (from, to) => {
		const shipOnly = {
			expression: {
				kind: "check" as const,
				checker: { kind: "enum" as const, input: { kind: "data_input" as const, source_node_id: "producer" }, values: ["ship"] },
			},
		};
		const guarded = (teammate: string | undefined, prompt: string) => createGraphFixtureBuilder({
			contract: { variables: [], teammate_refs: teammate ? [{ teammateId: teammate }] : [] },
		}).start("start")
			.aiNode("producer", { context_mode: "fresh", initial_prompt: prompt, ...(teammate ? { teammate_ref: { teammateId: teammate } } : {}) })
			.typeScriptNode("consume", { code: `return "consumed " + ctx.handoffText;`, input_guard: shipOnly })
			.end("end")
			.edge("s", "start", "producer").edge("p", "producer", "consume").edge("c", "consume", "end")
			.build();
		const f = await redesignFixture(guarded(from, "Return ship or draft."), (ignoredRequest, ordinal) => (ordinal === 1 ? "draft" : "ship"), {
			teammateRegistry: teammateRegistryFor(teammateDefinition("alpha", "ALPHA RULE 11"), teammateDefinition("beta", "BETA RULE 22")),
		});
		try {
			const first = await f.run();
			const rejected = f.db.sqlite
				.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='consume' AND attempt=1")
				.get(first) as { node_run_id: string };
			await persistCompiledGraphRevision(f.db, "redesign_snapshot", "rebound", guarded(to, "REVISED PRODUCER TASK"), {
				teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } },
			});
			const continued = await f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "rebound", clientCommandId: "continue_rebound", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: rejected.node_run_id,
			});
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: continued.flowRunId })).terminalStatus, diagnose(f, continued.flowRunId)).toBe("succeeded");
			const repair = f.adapter.requests[2]!;
			const turn = f.db.sqlite.prepare("SELECT execution_teammate_id, conversation_id FROM turns WHERE turn_id=?")
				.get(repair.provenance.turn_id!) as { execution_teammate_id: string | null; conversation_id: string };
			expect(turn.execution_teammate_id).toBe(to ?? null);
			expect(requestText(repair)).toContain("REVISED PRODUCER TASK");
			if (to === "alpha") expect(requestText(repair)).toContain("ALPHA RULE 11");
			if (to === "beta") expect(requestText(repair)).toContain("BETA RULE 22");
			if (from === "alpha") expect(requestText(repair)).not.toContain("ALPHA RULE 11");
			expect(turn.conversation_id).not.toBe(f.adapter.requests[0]!.provenance.conversation_id);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("refuses a point that is not an attempt of an ended Run", async () => {
		const f = await redesignFixture(gatedLoop(), (ignoredRequest, ordinal) => `done ${ordinal}`);
		try {
			await expect(f.services.flowRunService.startGraphVersionRun({
				graphVersionId: "redesign_snapshot", clientCommandId: "continue_missing", requestedBy: { actorId: "actor_captain" },
				continueFromNodeRunId: "node_missing",
			})).resolves.toMatchObject({ status: "rejected", rejection: { code: "flow_continuation_invalid" } });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});
