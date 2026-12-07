import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import { postConversationPauseRoute } from "../../../../../server";
import { postCaptainTurnControlRoute } from "../../../../../server/runtime/commandHandlers";
import { cancelFlowRunCommand } from "../../../../../server/flowRuns/flowCommandHandlers";
import { readUndeliveredRuntimeNoticesForTurnSync } from "../../../../../storage";
import { waitUntil } from "../../../../support/common/wait";
import { createGraphFixtureBuilder } from "../../../../support";
import { keepPidAlive, withAsyncKeepWorld, type AsyncKeepWorld, type KeepRequest } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { drainAppServerRuntime } from "../../../../support/harnesses/appServerHarness";
import { testTime } from "../../../../support/common/testTime";

const TEAMMATE = "abort-teammate";
const until = (check: () => boolean | Promise<boolean>, label: string) => waitUntil(check, label, { timeoutMs: 15_000 });

/** The actual current Turn input, excluding the same notice appearing later as conversation history. */
function inputText(world: AsyncKeepWorld, call: KeepRequest) {
	const row = world.db.sqlite.prepare("SELECT input_item_id FROM turns WHERE turn_id=?").get(call.turnId!) as { input_item_id: string };
	return call.request.input.find((item) => item.provenance?.ref === row.input_item_id)?.text ?? "";
}

it("async control K24: a Teammate's post-terminal cleanup rejection still dispatches its already owed command notice", async () => {
	let world!: AsyncKeepWorld;
	await withAsyncKeepWorld({
		tag: "k24-post-terminal-cleanup-rejection", teammates: [teammateDefinition(TEAMMATE, "Answer the person's task.")],
		script: (call) => {
			if (inputText(world, call).startsWith("[Runtime notice")) return { text: "Read the owed notice." };
			if (call.turnRequest === 1) return { tools: [{ tool_call_id: "prior_background", tool_id: "tool:shell.exec", arguments_json: { command: "while [ ! -f finish-k24 ]; do sleep 0.02; done; echo OWED-K24-$((40+2))", mode: "background" } }] };
			return { text: "Teammate reply." };
		},
	}, async (opened) => {
		world = opened;
		const teammate = world.teammates.get(TEAMMATE)!;
		// This Teammate starts its command earlier in the SAME direct-chat Turn. Its second
		// request is already built when the command exits, so there is no next inline delivery.
		const held = world.model.holdRequest((call) => call.actorId === teammate.actorId && call.turnRequest === 2);
		const sent = await world.sendTeammate(TEAMMATE, "Start the command, then finish this reply.");
		expect(sent.statusCode).toBe(200);
		const child = await held.entered;
		expect(world.db.sqlite.prepare("SELECT parent_turn_id, status FROM turns WHERE turn_id=?").get(child.turnId!)).toEqual({ parent_turn_id: null, status: "running" });
		const runtime = world.context.agentRuntime!;
		// Join the existing drain before it settles. This observes its rejection without scheduling any work.
		const observed = runtime.drainTurn(child.turnId!).then((value) => ({ kind: "resolved" as const, value }), (error: unknown) => ({ kind: "rejected" as const, error }));
		writeFileSync(join(world.db.session.project_root, "finish-k24"), "");
		await until(() => readUndeliveredRuntimeNoticesForTurnSync(world.db, child.turnId!).length === 1, "the earlier real command ended with a notice owed to the busy Teammate");
		const owed = readUndeliveredRuntimeNoticesForTurnSync(world.db, child.turnId!)[0]!;
		expect(world.db.sqlite.prepare("SELECT notice_id FROM captain_runtime_notice_deliveries WHERE notice_id=?").all(owed.notice_id)).toEqual([]);
		const shellEnds = () => world.db.sqlite.prepare("SELECT process_ref, exit_code, signal FROM shell_processes ORDER BY process_ref").all();
		const ended = shellEnds();
		expect(ended).toHaveLength(1); expect(ended[0]).toMatchObject({ exit_code: 0 });
		expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 0 });
		let rejected: unknown;
		const waitForIdle = runtime.waitForIdle.bind(runtime);
		const forget = runtime.teammateLane.forget.bind(runtime.teammateLane);
		const cleanupError = new Error("test-owned Teammate post-terminal lane cleanup failed.");
		const failedCleanupStates: unknown[] = [];
		try {
			// Interrupt now aborts the descendant, so its fenced completion is handled and resolves.
			// Inject once at an existing post-commit dependency instead: the real drain and its
			// real catch/finally stay intact, and all storage/model/shell work remains real.
			runtime.teammateLane.forget = (turnId) => {
				forget(turnId);
				if (turnId !== child.turnId || failedCleanupStates.length > 0) return;
				const state = world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(turnId);
				failedCleanupStates.push(state);
				expect(state, "the Turn committed its end BEFORE the injected cleanup error").toEqual({ status: "completed" });
				throw cleanupError;
			};
			held.release();
			const settled = await observed;
			expect(settled.kind, "the real Teammate drain must reject after its post-terminal cleanup throws").toBe("rejected");
			if (settled.kind !== "rejected") throw new Error("Teammate drain resolved; K24 exceptional path was not exercised");
			rejected = settled.error;
			expect(rejected).toBe(cleanupError);
			expect(failedCleanupStates).toEqual([{ status: "completed" }]);
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(child.turnId!)).toEqual({ status: "completed" });
			// No command end, reminder, recovery, explicit notice scan or drainReadyTurns after this point.
			await until(() => world.model.requests.some((call) => call.actorId === teammate.actorId && call.turnRequest === 1 && inputText(world, call).startsWith("[Runtime notice")), "the exceptional Teammate finalizer dispatches the already owed notice");
			const notices = world.model.requests.filter((call) => call.actorId === teammate.actorId && call.turnRequest === 1 && inputText(world, call).startsWith("[Runtime notice"));
			expect(notices).toHaveLength(1);
			expect(inputText(world, notices[0]!)).toContain("OWED-K24-42");
			await until(async () => (await world.turns(teammate.conversationId)).at(-1)?.status === "completed", "the notice Turn completes");
			expect(world.db.sqlite.prepare("SELECT item.item_id FROM captain_runtime_notice_deliveries delivery JOIN conversation_items item ON item.item_id=delivery.item_id JOIN turns turn ON turn.input_item_id=item.item_id WHERE delivery.notice_id=? AND turn.turn_id=?").all(owed.notice_id, notices[0]!.turnId!)).toHaveLength(1);
			expect(shellEnds()).toEqual(ended);
			expect(world.model.requests.map((call) => call.turnId)).toEqual([child.turnId, child.turnId, notices[0]!.turnId]);
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE actor_id='actor_captain'").get()).toEqual({ n: 0 });
			world.assertSound();
		} finally {
			runtime.teammateLane.forget = forget;
			held.release();
			const result = await observed;
			if (result.kind === "rejected") rejected = result.error;
			// waitForIdle retains drain failures for shutdown. Acknowledge only this exact expected
			// rejection while closing the owned runtime; all other cleanup errors still fail the test.
			if (rejected) runtime.waitForIdle = async () => {
				try { await waitForIdle(); }
				catch (error) {
					expect(error).toBeInstanceOf(AggregateError);
					const errors = (error as AggregateError).errors as Error[];
					expect(errors).toHaveLength(1); expect(errors[0]!.cause).toBe(rejected);
				}
			};
			try { await world.closeComponents(); } finally { runtime.waitForIdle = waitForIdle; }
		}
	});
}, testTime(60_000));

it("async control K24: Interrupt Captain's foreground Teammate task still processes the Teammate's already owed command notice exactly once", async () => {
	let world!: AsyncKeepWorld;
	await withAsyncKeepWorld({
		tag: "k24-interrupt-owed-notice", teammates: [teammateDefinition(TEAMMATE, "Answer the person's task.")],
		script: (call) => {
			const text = inputText(world, call);
			if (call.actorId === "actor_captain") return call.turnRequest === 1 && text === "Delegate foreground now."
				? { tools: [{ tool_call_id: "foreground_teammate", tool_id: "tool:agent.spawn", arguments_json: {
					prompt: "K24 foreground Teammate task.", mode: "foreground", target: { kind: "teammate", teammate_id: TEAMMATE },
				} }] }
				: { text: "Captain done." };
			if (text.startsWith("[Runtime notice")) return { text: "Read the owed command notice." };
			if (call.turnRequest === 1) return { tools: [{
				tool_call_id: "prior_background", tool_id: "tool:shell.exec", arguments_json: {
					command: "while [ ! -f finish-k24-interrupt ]; do sleep 0.02; done; echo INTERRUPT-OWED-K24-$((6*7))", mode: "background",
				},
			}] };
			return { text: "Teammate reply." };
		},
	}, async (opened) => {
		world = opened;
		const teammate = world.teammates.get(TEAMMATE)!;
		const held = world.model.holdRequest((call) => call.actorId === teammate.actorId && call.turnRequest === 2);
		const sent = world.sendCaptain("Delegate foreground now.");
		try {
			const child = await held.entered;
			const task = world.db.sqlite.prepare(`SELECT child.parent_turn_id, child.status, spawn.mode FROM turns child
				JOIN agent_spawns spawn ON spawn.child_turn_id=child.turn_id WHERE child.turn_id=?`).get(child.turnId!) as { parent_turn_id: string; status: string; mode: string };
			expect(task).toMatchObject({ parent_turn_id: expect.any(String), status: "running", mode: "foreground" });
			expect(world.db.sqlite.prepare("SELECT actor_id, status FROM turns WHERE turn_id=?").get(task.parent_turn_id)).toEqual({ actor_id: "actor_captain", status: "waiting_agent" });
			writeFileSync(join(world.db.session.project_root, "finish-k24-interrupt"), "");
			// The command began in this same foreground task, before its held second request. No later request read its end inline.
			await until(() => readUndeliveredRuntimeNoticesForTurnSync(world.db, child.turnId!).length === 1, "the earlier command's notice is owed to the busy Teammate");
			const owed = readUndeliveredRuntimeNoticesForTurnSync(world.db, child.turnId!)[0]!;
			const noticeTurns = () => world.db.sqlite.prepare(`SELECT turn_row.turn_id FROM captain_runtime_notice_deliveries delivery
				JOIN turns turn_row ON turn_row.input_item_id=delivery.item_id
				WHERE delivery.notice_id=? AND turn_row.actor_id=?`).all(owed.notice_id, teammate.actorId) as Array<{ turn_id: string }>;
			expect(noticeTurns()).toEqual([]);
			const shellEnds = () => world.db.sqlite.prepare("SELECT process_ref, exit_code, signal FROM shell_processes ORDER BY process_ref").all();
			const ended = shellEnds();
			expect(ended).toHaveLength(1); expect(ended[0]).toMatchObject({ exit_code: 0 });
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 0 });
			expect((await stopCaptain(world, task.parent_turn_id, "Interrupt")).body).toMatchObject({ status: "completed" });
			expect(child.cancellation?.aborted).toBe(true);
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id IN (?,?) ORDER BY turn_id").all(child.turnId!, task.parent_turn_id)).toEqual([{ status: "interrupted" }, { status: "interrupted" }]);
			held.release();
			// Only read observations from here: no extra message, command end, reminder, explicit scan or runtime kick.
			await until(() => noticeTurns().length === 1 && world.model.requests.some((call) => call.turnId === noticeTurns()[0]!.turn_id), "the interrupted Teammate dispatches its already owed notice");
			await sent;
			await world.waitForAgentsIdle();
			expect(noticeTurns()).toHaveLength(1);
			const noticeTurnId = noticeTurns()[0]!.turn_id;
			const noticeRequests = world.model.requests.filter((call) => call.turnId === noticeTurnId && call.turnRequest === 1);
			expect(noticeRequests).toHaveLength(1);
			expect(inputText(world, noticeRequests[0]!)).toContain("INTERRUPT-OWED-K24-42");
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(noticeTurnId)).toEqual({ status: "completed" });
			expect(await world.turns(teammate.conversationId)).toHaveLength(2);
			expect(shellEnds()).toEqual(ended);
			expect(world.db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
			world.assertSound();
		} finally {
			held.release();
			await sent;
		}
	});
}, testTime(60_000));

const requester = { actorId: "actor_captain", conversationId: "conversation_captain" };
const spawn = { tool_call_id: "foreground_child", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Do the delegated work.", mode: "foreground", target: { kind: "new" } } } as const;

async function stopCaptain(world: AsyncKeepWorld, turnId: string, entry: "Interrupt") {
	const body = { client_command_id: world.ids.next("stop"), payload: { conversation_id: "conversation_captain", expected_turn_id: turnId, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } } };
	return postConversationPauseRoute(world.context, { sessionId: world.context.sessionId, conversationId: "conversation_captain" }, body);
}

/** Only test-finally calls this: the decisive cancellation assertions run BEFORE this cleanup abort or hold release. */
function cleanupEndedChildren(world: AsyncKeepWorld) {
	const rows = world.db.sqlite.prepare("SELECT turn_id FROM turns WHERE parent_turn_id IS NOT NULL AND status IN ('cancelled','interrupted','failed','completed')").all() as Array<{ turn_id: string }>;
	world.context.agentRuntime!.abortFencedTurns(rows.map((row) => row.turn_id));
	world.model.releaseHeldRequests();
}

it.each(["Interrupt"] as const)("async control K37: %s aborts a foreground child's held model request before the provider is released", async (entry) => {
	await withAsyncKeepWorld({
		tag: `k37-${entry}`,
		script: (call) => call.actorId === "actor_captain" && call.turnRequest === 1 ? { tools: [spawn] } : { text: "Late answer." },
	}, async (world) => {
		const held = world.model.holdRequest((call) => call.actorId !== "actor_captain");
		const sent = world.sendCaptain("Delegate in foreground.");
		try {
			const child = await held.entered;
			const row = world.db.sqlite.prepare("SELECT parent_turn_id, status FROM turns WHERE turn_id=?").get(child.turnId!) as { parent_turn_id: string; status: string };
			expect(row.status).toBe("running");
			expect(child.cancellation?.aborted).toBe(false);
			expect((await stopCaptain(world, row.parent_turn_id, entry)).body).toMatchObject({ status: "completed" });
			const terminal = "interrupted";
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id IN (?,?) ORDER BY turn_id").all(child.turnId!, row.parent_turn_id)).toEqual([{ status: terminal }, { status: terminal }]);
			// No provider release, idle/shutdown, or explicit child abort before this assertion.
			expect(child.cancellation?.aborted, "the stopped descendant's live model token, while still held").toBe(true);
		} finally {
			cleanupEndedChildren(world);
			await sent;
		}
	});
}, testTime(60_000));

it("async control K37: Interrupt stops the child's real foreground command, while a background command and reminder survive", async () => {
	await withAsyncKeepWorld({
		tag: "k37-foreground-process",
		script: (call) => {
			if (call.actorId !== "actor_captain") return call.turnRequest === 1
				? { tools: [{ tool_call_id: "child_fg", tool_id: "tool:shell.exec", arguments_json: { command: "echo $$ > k37-fg.pid; sleep 120" } }] }
				: { text: "Child done." };
			if (call.turnRequest === 1) return { tools: [{ tool_call_id: "bg", tool_id: "tool:shell.exec", arguments_json: { command: "echo $$ > k37-bg.pid; sleep 120", mode: "background" } }] };
			if (call.turnRequest === 2) return { tools: [{ tool_call_id: "reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 3600, note: "K37 reminder survives Interrupt" } }] };
			return call.turnRequest === 3 ? { tools: [spawn] } : { text: "Captain done." };
		},
	}, async (world) => {
		const sent = world.sendCaptain("Start background work and a reminder, then delegate foreground work.");
		try {
			const pid = await pidFile(world, "k37-fg.pid");
			const backgroundPid = await pidFile(world, "k37-bg.pid");
			const child = world.db.sqlite.prepare("SELECT turn_id, parent_turn_id FROM turns WHERE parent_turn_id IS NOT NULL").get() as { turn_id: string; parent_turn_id: string };
			const reminders = world.db.sqlite.prepare("SELECT * FROM reminders").all();
			expect(reminders).toHaveLength(1);
			expect(keepPidAlive(pid)).toBe(true);
			expect((await stopCaptain(world, child.parent_turn_id, "Interrupt")).body).toMatchObject({ status: "completed" });
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id=?").get(child.turn_id)).toEqual({ status: "interrupted" });
			expect(keepPidAlive(backgroundPid)).toBe(true);
			expect(world.db.sqlite.prepare("SELECT * FROM reminders").all()).toEqual(reminders);
			await expect.poll(() => keepPidAlive(pid), { timeout: testTime(15_000), message: "Interrupt must kill the child's foreground OS process" }).toBe(false);
		} finally {
			cleanupEndedChildren(world);
			await sent;
		}
	});
}, testTime(60_000));

async function pidFile(world: AsyncKeepWorld, name: string) {
	const file = join(world.db.session.project_root, name);
	await until(() => existsSync(file) && readFileSync(file, "utf8").trim() !== "", `${name} contains the actual shell PID`);
	return Number(readFileSync(file, "utf8").trim());
}

function teammateGraph() {
	const graph = createGraphFixtureBuilder({ contract: { teammate_refs: [{ teammateId: TEAMMATE }] } }).start("start")
		.aiNode("work", { context_mode: "fresh", initial_prompt: "Delegate the node task.", teammate_ref: { teammateId: TEAMMATE } })
		.end("end").edge("in", "start", "work").edge("out", "work", "end").build();
	graph.nodes.find((node) => node.graph_node_id === "work")!.ability_request = {
		id: "k37-node-tools", profile: "custom", tools: { toolIds: { allow: ["tool:agent.spawn", "tool:shell.exec", "tool:ai_node.complete"] } },
	};
	return graph;
}

it("async control K37: Stop Run aborts the held model request of a Teammate node's foreground child", async () => {
	let nodeActor: string | undefined;
	await withAsyncKeepWorld({
		tag: "k37-flow-child", teammates: [teammateDefinition(TEAMMATE, "Delegate the node task.")],
		script: (call) => call.actorId === nodeActor && call.turnRequest === 1 ? { tools: [spawn] } : { text: "Late child answer." },
	}, async (world) => {
		nodeActor = world.teammates.get(TEAMMATE)!.actorId;
		const held = world.model.holdRequest((call) => call.actorId !== nodeActor && call.actorId !== "actor_captain");
		const saved = await world.saveGraph(teammateGraph(), "k37-flow");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "k37-flow-run", requestedBy: requester });
		expect(started.status).toBe("accepted");
		const driving = drainAppServerRuntime(world.context, started.flowRunId).catch((error: unknown) => error);
		try {
			const child = await held.entered;
			const parent = world.db.sqlite.prepare("SELECT parent.turn_id, parent.actor_id, parent.node_run_id FROM turns child JOIN turns parent ON parent.turn_id=child.parent_turn_id WHERE child.turn_id=?").get(child.turnId!) as { turn_id: string; actor_id: string; node_run_id: string };
			expect(parent).toMatchObject({ actor_id: nodeActor, node_run_id: expect.any(String) });
			expect(child.cancellation?.aborted).toBe(false);
			expect(await cancelFlowRunCommand(world.context, { flowRunId: started.flowRunId, clientCommandId: "k37-flow-stop", requestedBy: requester })).toMatchObject({ status: "completed" });
			expect(world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "cancelled" });
			expect(world.db.sqlite.prepare("SELECT status FROM turns WHERE turn_id IN (?,?) ORDER BY turn_id").all(child.turnId!, parent.turn_id)).toEqual([{ status: "cancelled" }, { status: "cancelled" }]);
			expect(child.cancellation?.aborted, "Stop Run must abort the descendant's held provider call").toBe(true);
		} finally {
			cleanupEndedChildren(world);
			await driving;
		}
	});
}, testTime(60_000));

it("async control K41: Stop Run preserves its exact cleanup error and still delivers this Flow's end to an actual Captain model request", async () => {
	let nodeActor: string | undefined;
	let projectRoot: string | undefined;
	await withAsyncKeepWorld({
		tag: "k41-cleanup-error", teammates: [teammateDefinition(TEAMMATE, "Delegate the node task.")],
		script: (call) => {
			if (call.actorId === "actor_captain") return { text: "Read the Flow end." };
			if (call.actorId === nodeActor) return call.turnRequest === 1 ? { tools: [spawn] } : { text: "Node done." };
			return call.turnRequest === 1 ? { tools: [{ tool_call_id: "k41_command", tool_id: "tool:shell.exec", arguments_json: { command: "echo $$ > k41-fg.pid; sleep 120", cwd: projectRoot! } }] } : { text: "Child done." };
		},
	}, async (world) => {
		nodeActor = world.teammates.get(TEAMMATE)!.actorId;
		projectRoot = world.db.session.project_root;
		const saved = await world.saveGraph(teammateGraph(), "k41-flow");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "k41-run", requestedBy: requester });
		expect(started.status).toBe("accepted");
		const driving = drainAppServerRuntime(world.context, started.flowRunId).catch((error: unknown) => error);
		const tools = world.context.toolInvocationService!;
		const retryCleanup = tools.retryPendingTerminalPersistenceCleanups.bind(tools);
		const cleanupError = new Error("test-owned Flow command cleanup failed.");
		let failures = 0;
		try {
			const pid = await pidFile(world, "k41-fg.pid");
			expect(keepPidAlive(pid)).toBe(true);
			// Inject an I/O failure at the existing command-cleanup dependency, inside
			// cleanupManagedShellProcesses, after the real Flow stop commits. No forged process rows.
			tools.retryPendingTerminalPersistenceCleanups = async (...args) => {
				if (failures++ === 0) throw cleanupError;
				return retryCleanup(...args);
			};
			expect(world.model.requests.filter((call) => call.actorId === "actor_captain")).toEqual([]);
			const stopping = cancelFlowRunCommand(world.context, { flowRunId: started.flowRunId, clientCommandId: "k41-stop", requestedBy: requester });
			await expect(stopping).rejects.toBe(cleanupError);
			await expect(stopping).rejects.toThrow(/^test-owned Flow command cleanup failed\.$/);
			expect(failures).toBeGreaterThanOrEqual(1);
			expect(world.db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id=?").get(started.flowRunId)).toEqual({ status: "cancelled" });
			// No new input, explicit notice scan or runtime kick: only this failed Stop Run can dispatch the owed end.
			await expect.poll(() => world.model.requests.filter((call) => call.actorId === "actor_captain" && inputText(world, call).includes(`FlowRun ${started.flowRunId} `)), { timeout: testTime(15_000), message: "the failed Stop Run still dispatches its own terminal notice to Captain" }).toHaveLength(1);
			const notice = world.model.requests.find((call) => call.actorId === "actor_captain")!;
			expect(inputText(world, notice)).toContain("has ended: cancelled.");
			await world.waitForCaptainIdle();
		} finally {
			tools.retryPendingTerminalPersistenceCleanups = retryCleanup;
			cleanupEndedChildren(world);
			await world.context.executionControlService!.abortCancelledFlowRun!({ flowRunId: started.flowRunId });
			await driving;
		}
	});
}, testTime(60_000));

it("async control K41: Stop Run rejected as flow_stale creates no extra terminal event or Captain notice", async () => {
	await withAsyncKeepWorld({ tag: "k41-stale", script: () => ({ text: "Read the Flow end." }) }, async (world) => {
		const saved = await world.saveGraph(createGraphFixtureBuilder().start("start").end("end").edge("done", "start", "end").build(), "k41-stale");
		const started = await world.context.flowRunService.startGraphVersionRun({ ...saved, clientCommandId: "k41-finish", requestedBy: requester });
		await drainAppServerRuntime(world.context, started.flowRunId);
		await world.waitForCaptainIdle();
		const ends = () => world.db.sqlite.prepare("SELECT event_seq FROM events WHERE event_type='flow_run.terminal' AND subject_id=?").all(started.flowRunId);
		const before = ends();
		expect(before).toHaveLength(1);
		const requests = world.model.requests.length;
		const deliveries = () => world.db.sqlite.prepare("SELECT * FROM captain_flow_terminal_deliveries").all();
		const delivered = deliveries();
		expect(delivered).toHaveLength(1);
		// A stale Stop Run returns a failed receipt; a DTO validation exception is a regression.
		// Also keep the assertion on the real service's underlying rejection.
		const service = world.context.executionControlService!;
		const cancel = service.cancelFlowRun.bind(service);
		const seen: Awaited<ReturnType<typeof cancel>>[] = [];
		service.cancelFlowRun = async (input) => { const result = await cancel(input); seen.push(result); return result; };
		try {
			const response = await cancelFlowRunCommand(world.context, { flowRunId: started.flowRunId, clientCommandId: "k41-stale-stop", requestedBy: requester });
			expect(response).toMatchObject({ status: "failed", error: { code: "flow_stale" } });
			expect(seen).toHaveLength(1);
			expect(seen[0]).toMatchObject({ status: "failed", diagnostics: [{ code: "flow_stale", message: "Flow is already terminal." }] });
		} finally { service.cancelFlowRun = cancel; }
		await world.waitForCaptainIdle();
		expect(ends()).toEqual(before);
		expect(deliveries()).toEqual(delivered);
		expect(world.model.requests).toHaveLength(requests);
	});
}, testTime(60_000));
