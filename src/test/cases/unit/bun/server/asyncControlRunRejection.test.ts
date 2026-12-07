import { expect, it } from "vitest";

import { postSessionStopRoute } from "../../../../../server";
import { postFlowRunRoute, postGraphVersionRunRoute } from "../../../../../server/flowRuns/flowCommandHandlers";
import { postSessionExecutionControlRoute } from "../../../../../server/sessions/sessionExecutionCommands";
import { RUNTIME_NOTICE_COMMAND_PREFIXES } from "../../../../../core";
import { FLOW_RUN_STORAGE_REJECTION_CODES } from "../../../../../execution/flowRuns/flowRunAdmission";
import {
	applyQueuedCommand, cancelQueuedCommand, completeSessionKillInTx, ensureCaptainActorConversation, readCommandQueueStateSync,
	readSessionExecutionStateSync, readSessionKillInProgressSync, selectGraphSnapshot,
	submitCommand, submitQueueManagementCommand, submitSessionStop,
} from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { withAsyncKeepWorld, type AsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { killBody } from "../../../../support/fixtures/server/sessionKillCleanupSupport";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { persistCompiledGraph, persistCompiledGraphRevision, testGraphIdForVersion } from "../../../../support/harnesses/flowHarness";
import { closeTempSessionDb, openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { testTime } from "../../../../support/common/testTime";

const requestedBy = { actor_id: "actor_captain", conversation_id: "conversation_captain" };
const graph = (end = "end") => createGraphFixtureBuilder({ contract: { variables: [{ name: "count", type: "number", initial: 0 }] } })
	.start("start").end(end).edge("done", "start", end).build();
type Saved = Awaited<ReturnType<AsyncKeepWorld["saveGraph"]>>;

function pageRun(world: AsyncKeepWorld, saved: Saved, route: "selected" | "exact", clientId: string, extra: Record<string, unknown> = {}) {
	const body = { client_command_id: clientId, payload: { graph_id: saved.graphId, conversation_id: "conversation_captain", requested_by: requestedBy, ...extra } };
	return route === "selected"
		? postFlowRunRoute(world.context, { sessionId: world.context.sessionId }, body)
		: postGraphVersionRunRoute(world.context, { sessionId: world.context.sessionId, graphVersionId: saved.graphVersionId }, body);
}
const flowRuns = (world: AsyncKeepWorld) => world.db.sqlite.prepare("SELECT flow_run_id FROM flow_runs ORDER BY flow_run_id").all();
function queueControl(world: AsyncKeepWorld, held: boolean) {
	const result = submitQueueManagementCommand(world.db, {
		command_type: held ? "queue.hold" : "queue.release", client_command_id: world.ids.next("run-queue"),
		queue_scope: "session:flow", now: world.now(),
		expected_snapshot_event_seq: readCommandQueueStateSync(world.db, "session:flow").snapshot_event_seq,
	});
	expect(result.kind).toBe("accepted");
}

it.each(["selected", "exact"] as const)("async control run rejection: the %s page route preserves session_execution_paused and its message without creating a FlowRun", async (route) => {
	await withAsyncKeepWorld({ tag: `run-paused-${route}`, script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "paused");
		expect((await postSessionExecutionControlRoute(world.context, { sessionId: world.context.sessionId, action: "pause" }, {
			client_command_id: "pause", payload: { expected_control_sequence: 0, requested_by: requestedBy },
		})).body).toMatchObject({ status: "completed" });
		const response = await pageRun(world, saved, route, "paused-run");
		expect(flowRuns(world)).toEqual([]);
		expect(world.db.sqlite.prepare("SELECT command_id FROM commands WHERE command_type='graph.run'").all()).toEqual([]);
		expect(response).toMatchObject({ http_status: 200, body: { status: "failed", error: { code: "session_execution_paused", message: "Continue the Session before starting Run, recovery or retry." } } });
	});
}, testTime(60_000));

it.each(["selected", "exact"] as const)("async control run rejection: the %s page route preserves session_kill_in_progress while real Kill cleanup is held", async (route) => {
	await withAsyncKeepWorld({ tag: `run-kill-${route}`, script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "kill");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "existing-flow", requestedBy: { actorId: "actor_captain" } });
		expect(started.status).toBe("accepted");
		const original = world.context.executionControlService!.abortCancelledFlowRun!;
		let entered!: () => void;
		let release!: () => void;
		const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
		const gate = new Promise<void>((resolve) => { release = resolve; });
		// The real Kill has committed its fence but cannot write completion until its real Flow cleanup returns.
		world.context.executionControlService!.abortCancelledFlowRun = async (input) => { entered(); await gate; return original(input); };
		let cleanup: Promise<void> | undefined;
		try {
			const killed = await postSessionStopRoute(world.context, { sessionId: world.context.sessionId, action: "kill" }, killBody("kill"));
			expect(killed.body).toMatchObject({ status: "applied" });
			await enteredGate;
			const pendingKill = readSessionKillInProgressSync(world.db)!;
			expect(pendingKill).not.toBeNull();
			cleanup = world.context.sessionKillCleanupService!.run(pendingKill.stop_action_id);
			const before = flowRuns(world);
			const response = await pageRun(world, saved, route, "during-kill");
			expect(flowRuns(world)).toEqual(before);
			expect(world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='during-kill'").all()).toEqual([]);
			expect(response).toMatchObject({ http_status: 200, body: { status: "failed", error: { code: "session_kill_in_progress", message: `A Session Kill is still cleaning up (${pendingKill.stop_action_id}); try again when it has finished.` } } });
		} finally {
			release();
			await cleanup;
			world.context.executionControlService!.abortCancelledFlowRun = original;
		}
	});
}, testTime(60_000));

it("async control run rejection: a queued Run's failed variable validation reaches the page as flow_initial_variables_invalid", async () => {
	await withAsyncKeepWorld({ tag: "run-invalid-variables", script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "variables");
		queueControl(world, true);
		const extra = { initial_variables: { count: "not a number" } };
		expect((await pageRun(world, saved, "selected", "variables-run", extra)).body).toMatchObject({ status: "accepted" });
		expect(world.db.sqlite.prepare("SELECT status, applied_flow_run_id FROM commands WHERE client_command_id='variables-run'").get()).toEqual({ status: "queued", applied_flow_run_id: null });
		// The storage queue writer releases admission without kicking a different application owner;
		// retrying this actual page command now applies this same queued command.
		queueControl(world, false);
		const response = await pageRun(world, saved, "selected", "variables-run", extra);
		const failed = world.db.sqlite.prepare("SELECT status, failure_code, failure_json, applied_flow_run_id FROM commands WHERE client_command_id='variables-run'").get() as { status: string; failure_code: string; failure_json: string; applied_flow_run_id: string | null };
		expect(failed).toMatchObject({ status: "failed", failure_code: "flow_initial_variables_invalid", applied_flow_run_id: null });
		expect(flowRuns(world)).toEqual([]);
		expect(response).toMatchObject({ http_status: 200, body: { status: "failed", error: { code: "flow_initial_variables_invalid", message: JSON.parse(failed.failure_json).message } } });
	});
}, testTime(60_000));

it("async control run rejection: a queued continuation whose selection changes during revalidation preserves flow_continuation_invalid", async () => {
	await withAsyncKeepWorld({ tag: "run-invalid-continuation", script: () => ({ text: "Read the end." }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "continuation");
		const parent = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "parent", requestedBy: { actorId: "actor_captain" } });
		await drainAppServerRuntime(world.context, parent.flowRunId);
		await world.waitForCaptainIdle();
		const point = world.db.sqlite.prepare("SELECT node_run_id FROM node_runs WHERE flow_run_id=? AND graph_node_id='end'").get(parent.flowRunId) as { node_run_id: string };
		// Both revisions are legal. The later one intentionally has no node named "end".
		await persistCompiledGraphRevision(world.db, saved.graphVersionId, "continuation_without_end", graph("replacement_end"));
		const select = (snapshot: string) => selectGraphSnapshot(world.db, saved.graphId, snapshot, world.now());
		select(saved.graphVersionId);
		queueControl(world, true);
		const extra = { continue_from_node_run_id: point.node_run_id };
		expect((await pageRun(world, saved, "selected", "continuation-run", extra)).body).toMatchObject({ status: "accepted" });
		expect(world.db.sqlite.prepare("SELECT status, applied_flow_run_id FROM commands WHERE client_command_id='continuation-run'").get()).toEqual({ status: "queued", applied_flow_run_id: null });
		queueControl(world, false);
		const before = flowRuns(world);
		// startSelectedFlowRun has synchronously read the old selection and awaits its continuation
		// preparation. A concurrent real selection edit wins before the queued command's transaction.
		const response = pageRun(world, saved, "selected", "continuation-run", extra);
		select("continuation_without_end");
		const received = await response;
		const failed = world.db.sqlite.prepare("SELECT status, failure_code, failure_json, applied_flow_run_id FROM commands WHERE client_command_id='continuation-run'").get() as { failure_json: string };
		expect(failed).toMatchObject({ status: "failed", failure_code: "flow_continuation_invalid", applied_flow_run_id: null });
		expect(flowRuns(world)).toEqual(before);
		expect(received).toMatchObject({ http_status: 200, body: { status: "failed", error: { code: "flow_continuation_invalid", message: JSON.parse(failed.failure_json).message } } });
	});
}, testTime(60_000));

it("async control run rejection: a genuinely invalid selected Graph still returns graph_stale", async () => {
	await withAsyncKeepWorld({ tag: "run-real-stale", script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "stale");
		const response = await pageRun(world, { ...saved, graphId: "missing_graph" }, "selected", "stale-run");
		expect(response.body).toMatchObject({ status: "failed", error: { code: "graph_stale", message: "Graph selector is missing or mismatched." } });
		expect(flowRuns(world)).toEqual([]);
	});
}, testTime(60_000));

it.each(["selected", "exact"] as const)("async control run rejection: the %s page route retains queued_graph_run_exists when another Run waits", async (route) => {
	await withAsyncKeepWorld({ tag: `run-already-queued-${route}`, script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "queued");
		queueControl(world, true);
		expect((await pageRun(world, saved, route, "first")).body).toMatchObject({ status: "accepted" });
		const first = world.db.sqlite.prepare("SELECT command_id, status FROM commands WHERE client_command_id='first'").get();
		expect(first).toMatchObject({ status: "queued" });
		expect((await pageRun(world, saved, route, "second")).body).toMatchObject({ status: "failed", error: { code: "queued_graph_run_exists" } });
		expect(world.db.sqlite.prepare("SELECT command_id, status FROM commands WHERE command_type='graph.run'").all()).toEqual([first]);
		expect(flowRuns(world)).toEqual([]);
	});
}, testTime(60_000));

it.each(["selected", "exact"] as const)("async control run rejection: the %s page route resubmitting a cancelled queued Run returns graph_run_cancelled", async (route) => {
	await withAsyncKeepWorld({ tag: `run-cancelled-${route}`, script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "cancelled");
		queueControl(world, true);
		expect((await pageRun(world, saved, route, "cancelled-run")).body).toMatchObject({ status: "accepted" });
		const command = world.db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='cancelled-run'").get() as { command_id: string };
		cancelQueuedCommand(world.db, command.command_id, world.now());
		const response = await pageRun(world, saved, route, "cancelled-run");
		expect(response.body).toMatchObject({
			status: "failed",
			error: { code: "graph_run_cancelled", message: "This queued FlowRun was cancelled. Submit a new Run to execute it." },
		});
		expect(flowRuns(world)).toEqual([]);
	});
}, testTime(60_000));

it.each(["selected", "exact"] as const)("async control run rejection: the %s page route refuses a client command id reserved for runtime notices", async (route) => {
	await withAsyncKeepWorld({ tag: `run-reserved-id-${route}`, script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "reserved");
		queueControl(world, true);
		for (const prefix of RUNTIME_NOTICE_COMMAND_PREFIXES) {
			const response = await pageRun(world, saved, route, `${prefix}from_a_user`);
			expect({ prefix, http_status: response.http_status, body: response.body }).toMatchObject({
				prefix,
				http_status: 400,
				body: {
					status: "invalid_request",
					code: "reserved_client_command_id",
					message: "client_command_id may not start with agent_spawn_notice_, captain_runtime_notice_, captain_flow_terminal_: the runtime uses these for its own notices.",
				},
			});
		}
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM commands WHERE command_type='graph.run'").get()).toEqual({ n: 0 });
		// An ordinary id on the same route still queues the Run.
		expect((await pageRun(world, saved, route, "ordinary-run")).body).toMatchObject({ status: "accepted" });
		expect(flowRuns(world)).toEqual([]);
	});
}, testTime(60_000));

it("async control run rejection: a future unrecognized application refusal keeps its code and message", async () => {
	await withAsyncKeepWorld({ tag: "run-unknown-code", script: () => ({ text: "unused" }) }, async (world) => {
		const saved = await world.saveGraph(graph(), "unknown-code");
		queueControl(world, true);
		expect((await pageRun(world, saved, "selected", "unknown-code-run")).body).toMatchObject({ status: "accepted" });
		const command = world.db.sqlite.prepare("SELECT command_id, status FROM commands WHERE client_command_id='unknown-code-run'").get() as { command_id: string };
		expect(command).toMatchObject({ status: "queued" });
		queueControl(world, false);
		// A future preflight refusal through the existing queued-application dependency seam;
		// the real command writer commits the failure, with no forged row or runtime event.
		const refusal = { code: "future_graph_run_admission_refusal", message: "A future preflight rejected this queued Run." };
		expect(applyQueuedCommand(world.db, command.command_id, {}, world.now(), {
			flowRunPreflight: () => ({ ok: false, ...refusal }),
		})).toMatchObject({ status: "failed", failure_code: refusal.code, applied_flow_run_id: null });
		const response = await pageRun(world, saved, "selected", "unknown-code-run");
		expect(flowRuns(world)).toEqual([]);
		expect(response.body).toMatchObject({ status: "failed", error: refusal });
	});
}, testTime(60_000));

it("async control run rejection: known storage rejection codes equal the refusals actually returned in all four admission states", async () => {
	const codes = new Set<string>();
	for (const state of ["kill_cleaning", "paused", "invalid_selector", "run_queued"] as const) {
		// Each state owns a fresh database: no earlier refusal can mask the state being exercised.
		const db = await openTempSessionDb();
		const at = "2030-01-01T00:00:00.000Z";
		const version = `codes_${state}`;
		const graphId = testGraphIdForVersion(version);
		let killId: string | undefined;
		try {
			ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", created_at: at });
			await persistCompiledGraph(db, version, graph());
			if (state === "kill_cleaning") {
				const message = submitCommand(db, {
					command_type: "captain.send_message", client_command_id: "codes_captain_message", conversation_id: "conversation_captain",
					input: { text: "A real Turn for Kill to end." }, now: at,
				});
				expect(message.kind).toBe("accepted");
				if (message.kind !== "accepted") throw new Error(`Captain message setup failed: ${JSON.stringify(message)}`);
				expect(applyQueuedCommand(db, message.command.command_id, { turn_id: "codes_captain_turn" }, at).status).toBe("applied");
				// The real Kill writer commits its fence; completion has not been recorded yet.
				const killed = submitSessionStop(db, { kind: "kill", client_command_id: "codes_kill", requested_by: { kind: "user" }, now: at });
				expect(killed.kind).toBe("applied");
				if (killed.kind !== "applied") throw new Error(`Kill setup failed: ${JSON.stringify(killed)}`);
				killId = killed.action.stop_action_id;
				expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id='codes_captain_turn'").get()).toEqual({ status: "cancelled" });
				expect(readSessionKillInProgressSync(db)?.stop_action_id).toBe(killId);
			} else if (state === "paused") {
				expect(submitCommand(db, { command_type: "session.pause", client_command_id: "codes_pause", expected_control_sequence: 0, now: at }).kind).toBe("accepted");
				expect(readSessionExecutionStateSync(db).status).toBe("paused");
			} else if (state === "run_queued") {
				const first = submitCommand(db, { command_type: "graph.run", client_command_id: "codes_first_run", graph_id: graphId, graph_snapshot_id: version, now: at });
				expect(first.kind).toBe("accepted");
				if (first.kind !== "accepted") throw new Error(`Queued Run setup failed: ${JSON.stringify(first)}`);
				expect(first.command).toMatchObject({ status: "queued", applied_flow_run_id: null });
			}
			const refused = submitCommand(db, {
				command_type: "graph.run", client_command_id: "codes_refused_run", graph_id: graphId,
				graph_snapshot_id: state === "invalid_selector" ? "missing_snapshot" : version, now: at,
			});
			expect(refused.kind, state).toBe("rejected");
			if (refused.kind !== "rejected") throw new Error(`${state} did not refuse graph.run: ${JSON.stringify(refused)}`);
			codes.add(refused.code);
			expect(db.sqlite.prepare("SELECT command_id FROM commands WHERE client_command_id='codes_refused_run'").all()).toEqual([]);
			expect(db.sqlite.prepare("SELECT flow_run_id FROM flow_runs").all()).toEqual([]);
		} finally {
			try {
				if (killId) db.transaction((tx) => completeSessionKillInTx(tx, killId!, at));
			} finally { closeTempSessionDb(db); }
		}
	}
	expect(codes.size).toBe(4);
	expect(codes).toEqual(new Set(FLOW_RUN_STORAGE_REJECTION_CODES));
}, testTime(60_000));
