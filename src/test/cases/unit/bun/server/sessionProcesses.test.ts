import { prepareSessionRuntimeStartup } from "../../../../../storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type AppServerContext,
	createInMemoryServerPushBus,
	postShellProcessStopRoute,
	readOperationDetail,
} from "../../../../../server";
import { openShellLiveOutputRoute } from "../../../../../server/live/shellLiveOutputRoute";
import { publishConversationTargetUpdated } from "../../../../../server/live/publish";
import { readShellLiveOutputSnapshot } from "../../../../../server/operations/operationShell";
import {
	readSessionProcesses,
	getSessionProcessesRoute,
} from "../../../../../server/sessions/sessionProcesses";
import {
	resetShellProcessRuntimeStateForTests,
	setShellProcessHostStartedAtForTests,
} from "../../../../../server/operations/shellProcessRuntimeState";
import { createShellProcessCleanupService } from "../../../../../execution";
import { changedProcessOperations } from "../../../../../server/live/publish";
import { createShellProcessExitObserver } from "../../../../../server/operations/shellProcessExitObserver";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	recoverSessionStartup,
	markFlowRunRunning,
	startNodeRun,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import type {
	ManagedShellProcessSnapshot,
	ShellSupervisorStopResult,
} from "../../../../../tools";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { appendNativeDirectToolEvent } from "../../../../support/fixtures/server/nativeToolInvocationFixtures.support";

type Db = Awaited<ReturnType<typeof openTempSessionDb>>;

beforeEach(() => {
	resetShellProcessRuntimeStateForTests();
	// Fixture clocks sit in the past; this host "started" before all of them.
	setShellProcessHostStartedAtForTests(0);
});
afterEach(() => resetShellProcessRuntimeStateForTests());

describe("server Processes read model (ASYNC-WORKFLOW-20261107 S4)", () => {
	it("reads every real way an async process ends: state, reason, stops_with, launcher", async () => {
		type Ending = (ctx: { db: Db; held: Set<string>; context: AppServerContext; process: Launched }) => Promise<void>;
		const cleanupWith = (reason: "flow_terminal" | "session_close" | "turn_interrupted" | "recovery_cancel"): Ending =>
			async ({ db, held, process }) => {
				await cleanupServiceFor(db, held).cleanupManagedProcesses({ flowRunId: process.flowRunId, reason });
			};
		const cases: Array<{ name: string; end: Ending; expected: Record<string, unknown> }> = [
			{
				name: "page stop",
				end: async ({ context, process }) => {
					await postShellProcessStopRoute(context, { sessionId: "session_app_server", operationId: process.operationId }, stopBody("cmd_page_stop"));
				},
				expected: { state: "stopped", end_reason: "page_stop", runtime_owner: "released", can_stop: false },
			},
			{ name: "flow ended", end: cleanupWith("flow_terminal"), expected: { state: "stopped", end_reason: "flow_ended", runtime_owner: "released", can_stop: false } },
			{ name: "session closed", end: cleanupWith("session_close"), expected: { state: "stopped", end_reason: "session_closed", runtime_owner: "released" } },
			{ name: "turn interrupted", end: cleanupWith("turn_interrupted"), expected: { state: "stopped", end_reason: "turn_interrupted", runtime_owner: "released" } },
			{ name: "recovery", end: cleanupWith("recovery_cancel"), expected: { state: "stopped", end_reason: "recovery", runtime_owner: "released" } },
			{
				name: "natural exit 0",
				end: async ({ db, held, process }) => {
					held.delete(process.processRef);
					await cleanupServiceFor(db, held).observeNaturalExitedProcesses({ snapshots: [exitedSnapshot(process.processRef, 0)] });
				},
				expected: { state: "exited", end_reason: "exited", exit_code: 0, runtime_owner: "released", can_stop: false },
			},
			{
				name: "natural exit 3",
				end: async ({ db, held, process }) => {
					held.delete(process.processRef);
					await cleanupServiceFor(db, held).observeNaturalExitedProcesses({ snapshots: [exitedSnapshot(process.processRef, 3)] });
				},
				expected: { state: "exited", end_reason: "exited", exit_code: 3 },
			},
			{
				name: "lost",
				end: async ({ db, held, process }) => {
					held.delete(process.processRef);
					await cleanupServiceFor(db, held).observeLostManagedProcesses({ processRefs: [process.processRef] });
				},
				expected: { state: "lost", end_reason: "lost", runtime_owner: "released", can_stop: false },
			},
			{
				name: "host restart",
				end: async ({ db, held, process }) => {
					held.delete(process.processRef);
					prepareSessionRuntimeStartup(db);
					recoverSessionStartup({ db });
				},
				expected: { state: "unknown", end_reason: "host_restart", runtime_owner: "unknown", can_stop: false },
			},
		];
		for (const entry of cases) {
			const db = await openTempSessionDb();
			const held = new Set<string>();
			const context = contextFor(db, controllerOver(held));
			if (entry.name === "host restart") prepareSessionRuntimeStartup(db);
			const process = launch(db, "ending", 1);
			held.add(process.processRef);
			const running = await readSessionProcesses(context, 50);
			expect(running, entry.name).toMatchObject({
				status: "ok", running_count: 1, ended_total: 0,
				processes: [{ state: "running", runtime_owner: "held", can_stop: true, stops_with: "flow" }],
			});
			await entry.end({ db, held, context, process });
			const read = await readSessionProcesses(context, 50);
			if (read.status !== "ok") throw new Error("expected ok");
			expect(read.processes, entry.name).toHaveLength(1);
			expect(read.processes[0], entry.name).toMatchObject({
				...entry.expected,
				process_ref: process.processRef,
				operation_id: process.operationId,
				command: "java SimpleHttpServer",
				stops_with: "flow",
				launched_by: { target: { kind: "flow_run" } },
			});
			// The launching call's detail says the same thing as the list entry.
			const { launched_by: ignoredLaunchedBy, owner: ignoredOwner, origin: ignoredOrigin, process_ref: ignoredRef, operation_id: ignoredOp, command: ignoredCommand, started_at: ignoredStart, ended_at: ignoredEnd, exit_code: ignoredExit, signal: ignoredSignal, ...listed } = read.processes[0]!;
			expect(await runtimeOf(context, process.operationId), entry.name).toEqual(listed);
		}
	});

	it("keeps a launch cleanup policy that excludes the Flow as session-owned", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db, controllerOver(new Set()));
		const process = launch(db, "session_owned", 1, { lifecycle: { kill_on_flow_terminal: false, kill_on_session_close: true } });
		const read = await readSessionProcesses(context, 50);
		expect(read).toMatchObject({ status: "ok", processes: [{ process_ref: process.processRef, state: "running", stops_with: "session", can_stop: true }] });
	});

	it("walks Stop → failure → reopen from the detail alone → retry → Stopped, without the list", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		let failStop = true;
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const context = contextFor(db, controllerOver(held, () => failStop), bus);

		// The target is the oldest process; 61 newer ended ones push it far off the first list page.
		const target = launch(db, "target", 1, { fromTurn: true });
		held.add(target.processRef);
		const cleanup = cleanupServiceFor(db, held);
		const others = Array.from({ length: 61 }, (_, index) => launch(db, `other_${index}`, 2 + index, { fromTurn: true }));
		await cleanup.observeNaturalExitedProcesses({
			snapshots: others.map((other) => exitedSnapshot(other.processRef, 0)),
		});

		const stopOnce = () => postShellProcessStopRoute(context, {
			sessionId: "session_app_server", operationId: target.operationId,
		}, stopBody(`cmd_stop_${Math.random()}`));

		await drainHints(subscription);
		const failed = await stopOnce();
		// A failed Stop already tells open pages about both the list and the launching call.
		expect(await drainHints(subscription)).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${target.operationId}`]));
		expect(failed.body).toMatchObject({ status: "failed", error: { code: "shell_process_kill_failed" } });

		// Reload: only the launching call's id is known.
		const afterFailure = await runtimeOf(context, target.operationId);
		expect(afterFailure).toMatchObject({
			state: "stop_failed", can_stop: true, runtime_owner: "held",
			stop_attempt: { status: "kill_failed" },
		});

		failStop = false;
		await drainHints(subscription);
		const retried = await stopOnce();
		// So does the retry that lets the runtime go: Stopping becomes Stopped without a manual reload.
		expect(await drainHints(subscription)).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${target.operationId}`]));
		expect(retried.body).toMatchObject({ status: "completed" });
		const afterRetry = await runtimeOf(context, target.operationId);
		expect(afterRetry).toMatchObject({
			state: "stopped", end_reason: "page_stop", runtime_owner: "released", can_stop: false,
		});
		expect(afterRetry.stop_attempt).toBeUndefined();

		// The list entry (found by paging) says exactly what the detail says.
		let cursor: string | undefined;
		let listed: unknown;
		for (let pageIndex = 0; pageIndex < 3 && !listed; pageIndex += 1) {
			const page = await readSessionProcesses(context, 50, cursor ? decode(cursor) : undefined);
			if (page.status !== "ok") throw new Error("expected ok");
			listed = page.processes.find((process) => process.process_ref === target.processRef);
			cursor = page.next_before;
		}
		expect(listed).toMatchObject(afterRetry);
	});

	it("pages ended processes newest first with an exact total and a usable cursor", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const context = contextFor(db, controllerOver(held));
		const cleanup = cleanupServiceFor(db, held);
		const launched = Array.from({ length: 61 }, (_, index) => launch(db, `page_${index}`, index + 1, { fromTurn: true }));
		await cleanup.observeNaturalExitedProcesses({
			snapshots: launched.map((process) => exitedSnapshot(process.processRef, 0)),
		});
		const first = await readSessionProcesses(context, 50);
		if (first.status !== "ok") throw new Error("expected ok");
		expect(first.processes).toHaveLength(50);
		expect(first.ended_total).toBe(61);
		expect(first.running_count).toBe(0);
		expect(first.next_before).toBeDefined();
		expect(first.processes[0]?.process_ref).toBe(launched[60]?.processRef);
		const second = await readSessionProcesses(context, 50, decode(first.next_before ?? ""));
		if (second.status !== "ok") throw new Error("expected ok");
		expect(second.processes).toHaveLength(11);
		expect(second.next_before).toBeUndefined();
		const refs = [...first.processes, ...second.processes].map((process) => process.process_ref);
		expect(new Set(refs).size).toBe(61);
		// The same command, run many times, is many entries.
		expect(new Set([...first.processes, ...second.processes].map((process) => process.command))).toEqual(new Set(["java SimpleHttpServer"]));
	});

	it("shows a restarted host's stored Stop as unconfirmable: unknown, no Stop", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const before = contextFor(db, controllerOver(held, () => true));
		const process = launch(db, "restart_after_stop", 1, { fromTurn: true });
		held.add(process.processRef);
		setShellProcessHostStartedAtForTests(Date.now() - 60_000);
		await postShellProcessStopRoute(before, {
			sessionId: "session_app_server", operationId: process.operationId,
		}, stopBody("cmd_stop_before_restart"));
		expect(await runtimeOf(before, process.operationId)).toMatchObject({ state: "stop_failed", runtime_owner: "held" });

		// The host restarts: nothing holds the process, and the Stop's ending predates this host.
		setShellProcessHostStartedAtForTests(Date.now() + 1_000);
		const after = contextFor(db, controllerOver(new Set()));
		const runtime = await runtimeOf(after, process.operationId);
		expect(runtime).toMatchObject({ state: "unknown", runtime_owner: "unknown", can_stop: false });
		const listed = await readSessionProcesses(after, 50);
		expect(listed).toMatchObject({ status: "ok", processes: [{ state: "unknown", runtime_owner: "unknown", can_stop: false }] });
	});

	it("keeps live output flowing while the host still holds an already-ended process", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const bus = createInMemoryServerPushBus();
		const context = contextFor(db, controllerOver(held, () => true), bus);
		context.shellProcessSnapshotSource = { snapshot: (ref) => (held.has(ref) ? runningSnapshot(ref) : undefined) };
		const process = launch(db, "live_after_end", 1, { fromTurn: true });
		held.add(process.processRef);
		await postShellProcessStopRoute(context, {
			sessionId: "session_app_server", operationId: process.operationId,
		}, stopBody("cmd_stop_live"));

		const snapshot = await readShellLiveOutputSnapshot(context, process.operationId);
		expect(snapshot).toMatchObject({ status: "ok", durable_terminal: true, storage_operation_status: "finished" });
		const attached = await openShellLiveOutputRoute(context, { sessionId: "session_app_server", operationId: process.operationId });
		expect(attached.body.status).toBe("ok");
		if ("stream" in attached.body) attached.body.stream?.close();

		held.delete(process.processRef);
		const released = await readShellLiveOutputSnapshot(context, process.operationId);
		expect(released).toMatchObject({
			status: "not_active",
			process: { runtime: { state: "stopped", runtime_owner: "released" } },
		});
		const detached = await openShellLiveOutputRoute(context, { sessionId: "session_app_server", operationId: process.operationId });
		expect(detached.body.status).toBe("not_active");
	});

	it("announces a launch or ending to the list through the next conversation push, once", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const context = contextFor(db, controllerOver(new Set()), bus);
		const push = () => publishConversationTargetUpdated(context, { conversationId: "conversation_captain", serverMessageId: `push_${Math.random()}` });
		push();
		expect(await drainHints(subscription)).not.toContain("session_processes");
		launch(db, "announced", 1);
		push();
		expect(await drainHints(subscription)).toContain("session_processes");
		push();
		expect(await drainHints(subscription)).not.toContain("session_processes");
	});

	it("tells a Stop under way from a failed cleanup, and keeps the failure askable after reopening", async () => {
		for (const failure of ["kill_failed", "throws"] as const) {
			const db = await openTempSessionDb();
			const held = new Set<string>();
			let mode: "fail" | "ok" = "fail";
			const context = contextFor(db, controllerOver(held, () => mode === "fail"));
			const process = launch(db, `cleanup_failure_${failure}`, 1);
			held.add(process.processRef);
			let release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			const cleanup = createShellProcessCleanupService({
				db,
				now: () => "2026-05-17T00:00:00.000Z",
				shellProcessController: {
					snapshot: (ref) => (held.has(ref) ? runningSnapshot(ref) : undefined),
					async stop({ processRef, signal }) {
						await gate;
						if (mode === "fail") {
							if (failure === "throws") throw new Error("signal could not be sent");
							return stopResult(processRef, signal, "kill_failed");
						}
						held.delete(processRef);
						return stopResult(processRef, signal, "stopped");
					},
				},
			});
			const running = cleanup.cleanupManagedProcesses({ flowRunId: process.flowRunId, reason: "turn_interrupted" });
			// The ending is stored and the signal is still being sent: Stopping, no second Stop.
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(await runtimeOf(context, process.operationId), failure).toMatchObject({ state: "stopping", can_stop: true, runtime_owner: "held" });
			release();
			const result = await running;
			expect(result.failures?.length, failure).toBeGreaterThan(0);
			// Reopened from the launching call alone: failed, held, and askable again.
			expect(await runtimeOf(context, process.operationId), failure).toMatchObject({
				state: "stop_failed", can_stop: true, runtime_owner: "held", end_reason: "turn_interrupted",
				stop_attempt: { status: "kill_failed" },
			});
			const listed = await readSessionProcesses(context, 50);
			expect(listed, failure).toMatchObject({ status: "ok", running_count: 1, processes: [{ state: "stop_failed", can_stop: true }] });
			// The page's Retry stop (same route) lets it go.
			mode = "ok";
			const retried = await postShellProcessStopRoute(context, { sessionId: "session_app_server", operationId: process.operationId }, stopBody(`cmd_retry_${failure}`));
			expect(retried.body, failure).toMatchObject({ status: "completed" });
			held.delete(process.processRef);
			expect(await runtimeOf(context, process.operationId), failure).toMatchObject({ state: "stopped", end_reason: "turn_interrupted", runtime_owner: "released", can_stop: false });
		}
	});

	// P8b (cleanup plan): the ending is stored, the signal failed and the host still holds the process. The launching call's detail and
	// the process's own Operation say the same about Stop and about live output versus saved console, until the host lets go.
	it("a stored ending with the process still held: both details of the shell offer Stop and the live stream alike, and agree after release", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		let failing = true;
		const context = contextFor(db, controllerOver(held, () => failing));
		const process = launch(db, "p8b", 1);
		held.add(process.processRef);
		const cleanup = createShellProcessCleanupService({
			db,
			now: () => "2026-05-17T00:00:00.000Z",
			shellProcessController: {
				snapshot: (ref) => (held.has(ref) ? runningSnapshot(ref) : undefined),
				async stop({ processRef, signal }) { return stopResult(processRef, signal, failing ? "kill_failed" : "stopped"); },
			},
		});
		const result = await cleanup.cleanupManagedProcesses({ flowRunId: process.flowRunId, reason: "turn_interrupted" });
		expect(result.failures?.length).toBeGreaterThan(0);
		const readBoth = async () => {
			const launching = await readOperationDetail(context, process.operationId);
			const own = await readOperationDetail(context, process.processRef);
			if (launching.status !== "ok" || launching.view.kind !== "shell" || own.status !== "ok" || own.view.kind !== "shell") throw new Error("expected two shell details");
			const shape = (detail: typeof launching) => ({
				stop: detail.actions.map((action) => action.action_id),
				live: (detail.view as { live_stream_id?: string }).live_stream_id !== undefined,
				saved: (detail.view as { console_output?: unknown }).console_output !== undefined,
				can_stop: (detail.view as { process?: { runtime?: { can_stop: boolean } } }).process?.runtime?.can_stop,
				state: (detail.view as { process?: { runtime?: { state: string } } }).process?.runtime?.state,
			});
			return { launching: shape(launching), own: shape(own) };
		};
		const held1 = await readBoth();
		expect(held1.launching).toMatchObject({ state: "stop_failed", can_stop: true, stop: ["shell_process.stop"], live: true, saved: false });
		expect(held1.own).toEqual(held1.launching);
		// The host lets go (a later successful Stop): neither detail offers Stop or a live stream any more.
		failing = false;
		const retried = await postShellProcessStopRoute(context, { sessionId: "session_app_server", operationId: process.operationId }, stopBody("cmd_p8b_retry"));
		expect(retried.body).toMatchObject({ status: "completed" });
		const released = await readBoth();
		expect(released.launching).toMatchObject({ state: "stopped", can_stop: false, stop: [], live: false });
		expect(released.own).toEqual(released.launching);
	});

	it("announces a late owner release with no Stop, no reload and no other push", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const context = contextFor(db, controllerOver(held, () => true), bus);
		const cleanup = cleanupServiceFor(db, held);
		context.shellProcessCleanupService = cleanup;
		let wake: () => void = () => undefined;
		const exited = new Set<string>();
		context.shellProcessNaturalExitSource = {
			snapshot: () => undefined,
			listExitedProcesses: () => [...exited].map((ref) => exitedSnapshot(ref, 0)),
			forgetExitedProcess: (ref) => exited.delete(ref),
			subscribeNaturalExits: (listener) => { wake = listener; return () => undefined; },
		};
		const observer = createShellProcessExitObserver(context);
		if (!observer) throw new Error("observer expected");
		const process = launch(db, "late_release", 1, { fromTurn: true });
		held.add(process.processRef);
		await postShellProcessStopRoute(context, { sessionId: "session_app_server", operationId: process.operationId }, stopBody("cmd_late"));
		expect(await runtimeOf(context, process.operationId)).toMatchObject({ state: "stop_failed", runtime_owner: "held" });
		await drainHints(subscription);

		// The host lets go on its own: the stored ending does not change at all.
		held.delete(process.processRef);
		exited.add(process.processRef);
		wake();
		await observer.waitForIdle();
		expect(await drainHints(subscription)).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${process.operationId}`]));
		expect(await runtimeOf(context, process.operationId)).toMatchObject({ state: "stopped", runtime_owner: "released", can_stop: false });
		await observer.close();
	});

	it("names the launching call in the fallback hints when a process starts without any other announcement", async () => {
		const db = await openTempSessionDb();
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const context = contextFor(db, controllerOver(new Set()), bus);
		const push = () => publishConversationTargetUpdated(context, { conversationId: "conversation_captain", serverMessageId: `push_${Math.random()}` });
		push();
		await drainHints(subscription);
		const process = launch(db, "fallback_launch", 1, { fromTurn: true });
		push();
		expect(await drainHints(subscription)).toEqual(expect.arrayContaining(["session_processes", `operation_detail:${process.operationId}`]));
	});

	it("answers from one moment: a process that exits while the list is being read stays running with the earlier event boundary", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const context = contextFor(db, controllerOver(held));
		const process = launch(db, "one_moment", 1, { fromTurn: true });
		held.add(process.processRef);
		const before = (db.sqlite.prepare("SELECT COALESCE(MAX(event_seq), 0) AS n FROM events").get() as { n: number }).n;
		const reading = readSessionProcesses(context, 50);
		held.delete(process.processRef);
		await cleanupServiceFor(db, held).observeNaturalExitedProcesses({ snapshots: [exitedSnapshot(process.processRef, 0)] });
		const read = await reading;
		if (read.status !== "ok") throw new Error("expected ok");
		expect(read).toMatchObject({ running_count: 1, ended_total: 0, latest_event_seq: before, processes: [{ state: "running", runtime_owner: "held" }] });
		const after = await readSessionProcesses(context, 50);
		expect(after).toMatchObject({ running_count: 0, ended_total: 1, processes: [{ state: "exited" }] });
		if (after.status === "ok") expect(after.latest_event_seq).toBeGreaterThan(before);
	});

	it("announces a Flow cleanup's stop as it begins, fails and is retried, with no unrelated push", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const bus = createInMemoryServerPushBus();
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const context = contextFor(db, controllerOver(held), bus);
		context.shellProcessNaturalExitSource = {
			snapshot: () => undefined,
			listExitedProcesses: () => [],
			forgetExitedProcess: () => false,
			subscribeNaturalExits: () => () => undefined,
		};
		context.shellProcessCleanupService = cleanupServiceFor(db, held);
		const observer = createShellProcessExitObserver(context);
		if (!observer) throw new Error("observer expected");
		const process = launch(db, "flow_cleanup_hints", 1);
		held.add(process.processRef);
		let gate!: () => void;
		let barrier = new Promise<void>((resolve) => { gate = resolve; });
		let mode: "fail" | "ok" = "fail";
		const cleanup = createShellProcessCleanupService({
			db,
			now: () => "2026-05-17T00:00:00.000Z",
			shellProcessController: {
				snapshot: (ref) => (held.has(ref) ? runningSnapshot(ref) : undefined),
				async stop({ processRef, signal }) {
					await barrier;
					if (mode === "fail") return stopResult(processRef, signal, "kill_failed");
					held.delete(processRef);
					return stopResult(processRef, signal, "stopped");
				},
			},
		});
		const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
		const expected = ["session_processes", `operation_detail:${process.operationId}`];
		await settle();
		await drainHints(subscription);

		const first = cleanup.cleanupManagedProcesses({ flowRunId: process.flowRunId, reason: "flow_terminal" });
		await settle();
		const during = await drainHints(subscription);
		expect(during).toEqual(expect.arrayContaining(expected));
		gate();
		await first;
		await settle();
		const afterFailure = await drainHints(subscription);
		expect(afterFailure).toEqual(expect.arrayContaining(expected));

		mode = "ok";
		barrier = Promise.resolve();
		await cleanup.cleanupManagedProcesses({ flowRunId: process.flowRunId, reason: "flow_terminal" });
		await settle();
		const afterRetry = await drainHints(subscription);
		expect(afterRetry).toEqual(expect.arrayContaining(expected));
		// Only the two process hints: no Conversation, Flow or tree refresh rode along.
		for (const hints of [during, afterFailure, afterRetry]) {
			expect(hints.every((hint) => hint === "session_processes" || hint.startsWith("operation_detail:"))).toBe(true);
		}
		await observer.close();
	});

	it("keeps one moment when a stop in flight finishes while the list is being read", async () => {
		const db = await openTempSessionDb();
		const held = new Set<string>();
		const context = contextFor(db, controllerOver(held));
		const process = launch(db, "stop_in_flight", 1, { fromTurn: true });
		held.add(process.processRef);
		let gate!: () => void;
		const barrier = new Promise<void>((resolve) => { gate = resolve; });
		const cleanup = createShellProcessCleanupService({
			db,
			now: () => "2026-05-17T00:00:00.000Z",
			shellProcessController: {
				snapshot: (ref) => (held.has(ref) ? runningSnapshot(ref) : undefined),
				async stop({ processRef, signal }) {
					await barrier;
					held.delete(processRef);
					return stopResult(processRef, signal, "stopped");
				},
			},
		});
		const cleaning = cleanup.cleanupManagedProcesses({ reason: "session_close" });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const reading = readSessionProcesses(context, 50);
		gate();
		await cleaning;
		const read = await reading;
		if (read.status !== "ok") throw new Error("expected ok");
		// The stop was under way when the list was taken: Stopping, never a failure that did not happen.
		expect(read.processes[0]).toMatchObject({ state: "stopping", runtime_owner: "held", can_stop: true });
		expect(read.processes[0]?.stop_attempt).toBeUndefined();
		expect(await readSessionProcesses(context, 50)).toMatchObject({ processes: [{ state: "stopped", runtime_owner: "released" }] });
	});

	it("never drops a changed process from the fallback: a capped push leaves the rest for the next one", async () => {
		const db = await openTempSessionDb();
		changedProcessOperations({ db });
		const launched = Array.from({ length: 5 }, (_, index) => launch(db, `capped_${index}`, index + 1, { fromTurn: true }));
		const seen = new Set<string>();
		for (let round = 0; round < 4; round += 1) {
			for (const id of changedProcessOperations({ db }, 2)) seen.add(id);
		}
		expect([...seen].sort()).toEqual(launched.map((process) => process.operationId).sort());
		expect(changedProcessOperations({ db }, 2)).toEqual([]);
	});

	it("rejects a foreign session, an out-of-range limit and a made-up cursor", async () => {
		const db = await openTempSessionDb();
		const context = contextFor(db, controllerOver(new Set()));
		expect((await getSessionProcessesRoute(context, { sessionId: "other_session" })).http_status).toBe(404);
		for (const limit of [0, -1, 1001, Number.NaN]) {
			expect((await getSessionProcessesRoute(context, { sessionId: "session_app_server", limit })).http_status).toBe(400);
		}
		expect((await getSessionProcessesRoute(context, { sessionId: "session_app_server", before: "not a cursor" })).http_status).toBe(400);
		expect(await getSessionProcessesRoute(context, { sessionId: "session_app_server" })).toMatchObject({
			http_status: 200,
			body: { status: "ok", processes: [], running_count: 0, ended_total: 0 },
		});
	});
});

// --- helpers -------------------------------------------------------------

function stopBody(clientCommandId: string) {
	return {
		client_command_id: clientCommandId,
		payload: { requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
	};
}

function decode(cursor: string): { started_at: string; process_ref: string } {
	const [startedAt, processRef] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [string, string];
	return { started_at: startedAt, process_ref: processRef };
}

async function runtimeOf(context: AppServerContext, operationId: string) {
	const detail = await readOperationDetail(context, operationId);
	if (detail.status !== "ok" || detail.view.kind !== "shell" || !detail.view.process?.runtime) {
		throw new Error("expected a shell detail with a runtime block");
	}
	return detail.view.process.runtime;
}

async function drainHints(subscription: ReturnType<ReturnType<typeof createInMemoryServerPushBus>["subscribe"]>): Promise<string[]> {
	const hints: string[] = [];
	while (subscription.pendingCount > 0) {
		const next = await subscription.next();
		const push = next.value;
		if (!push || push.kind !== "target_updated") continue;
		for (const hint of push.read_model_hints) {
			hints.push(hint.kind === "operation_detail" ? `operation_detail:${hint.operation_id}` : hint.kind);
		}
	}
	return hints;
}

function contextFor(
	db: Db,
	controller: NonNullable<AppServerContext["shellProcessController"]>,
	serverPushBus?: AppServerContext["serverPushBus"],
): AppServerContext {
	return {
		sessionId: "session_app_server",
		db,
		shellProcessController: controller,
		...(serverPushBus ? { serverPushBus } : {}),
		flowRunService: {
			async startGraphVersionRun() {
				throw new Error("unused");
			},
		},
	};
}

/** Holds the processes in `held`; a Stop releases them unless `failStop()` says the signal does not land. */
function controllerOver(
	held: Set<string>,
	failStop: () => boolean = () => false,
): NonNullable<AppServerContext["shellProcessController"]> {
	return {
		snapshot: (processRef) => (held.has(processRef) ? runningSnapshot(processRef) : undefined),
		async stop({ processRef, signal }) {
			if (failStop()) return stopResult(processRef, signal, "kill_failed");
			held.delete(processRef);
			return stopResult(processRef, signal, "stopped");
		},
	};
}

function cleanupServiceFor(db: Db, held: Set<string>) {
	return createShellProcessCleanupService({
		db,
		now: () => "2026-05-17T00:00:00.000Z",
		shellProcessController: {
			snapshot: (processRef) => (held.has(processRef) ? runningSnapshot(processRef) : undefined),
			async stop({ processRef, signal }) {
				held.delete(processRef);
				return stopResult(processRef, signal, "stopped");
			},
		},
	});
}

function runningSnapshot(processRef: string): ManagedShellProcessSnapshot {
	return {
		process_ref: processRef,
		command: "java SimpleHttpServer",
		status: "running",
		exit_code: null,
		signal: null,
		stdout: { text: "", bytes: 0, truncated: false },
		stderr: { text: "", bytes: 0, truncated: false },
		duration_ms: 4,
	};
}

function exitedSnapshot(processRef: string, exitCode: number): ManagedShellProcessSnapshot {
	return { ...runningSnapshot(processRef), status: "exited", exit_code: exitCode };
}

function stopResult(
	processRef: string,
	signal: string | undefined,
	status: "kill_failed" | "stopped",
): ShellSupervisorStopResult {
	return {
		process_ref: processRef,
		found: true,
		status,
		stop_signal: signal ?? "SIGTERM",
		escalated: false,
		exit_code: null,
		signal: status === "stopped" ? "SIGTERM" : null,
		stdout: { text: "", bytes: 0, truncated: false },
		stderr: { text: "", bytes: 0, truncated: false },
		duration_ms: 3,
	};
}

type Launched = { suffix: string; operationId: string; processRef: string; flowRunId: string };

type SharedFlow = { flowRunId: string; nodeRunId: string; graphSnapshotId: string; graphNodeId: string };
const sharedFlows = new WeakMap<object, SharedFlow>();

/** A Session holds one live Flow at a time, so every process of a test is started by the same node. */
function flowOf(db: Db): SharedFlow {
	const existing = sharedFlows.get(db);
	if (existing) return existing;
	const flowRun = { flowRunId: "flow_run_procs", nodeRunId: "node_run_procs", graphSnapshotId: "graph_version_procs", graphNodeId: "shell_procs" };
	const graph = createGraphFixtureBuilder()
		.start("start")
		.shellNode(flowRun.graphNodeId, { command: "echo fresh-shell-fixture" })
		.end("end")
		.edge("edge_start_procs", "start", flowRun.graphNodeId)
		.edge("edge_procs_end", flowRun.graphNodeId, "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: "graph_procs",
		graph_snapshot_id: flowRun.graphSnapshotId,
		graph_json: graphSnapshotDocument(graph),
	});
	createFlowRun(db, { flow_run_id: flowRun.flowRunId, graph_snapshot_id: flowRun.graphSnapshotId, created_at: "2026-05-15T00:00:00.000Z" });
	markFlowRunRunning(db, flowRun.flowRunId, "2026-05-15T00:00:01.000Z");
	createNodeRun(db, { node_run_id: flowRun.nodeRunId, flow_run_id: flowRun.flowRunId, graph_node_id: flowRun.graphNodeId, status: "ready", created_at: "2026-05-15T00:00:02.000Z" });
	startNodeRun(db, flowRun.nodeRunId, "2026-05-15T00:00:03.000Z");
	sharedFlows.set(db, flowRun);
	return flowRun;
}

/**
 * Starts an async server through one real launcher Tool call and its process, `minute` apart from the others.
 * Default: a Flow node starts it (stops with the Flow). `fromTurn`: an Agent turn starts it, so many can
 * coexist (stops with the Session); the Session allows only one live Flow, so bulk tests use this.
 */
function launch(
	db: Db,
	suffix: string,
	minute: number,
	options: {
		fromTurn?: boolean;
		lifecycle?: { kill_on_flow_terminal?: boolean; kill_on_session_close?: boolean };
	} = {},
): Launched {
	const lifecycle = options.lifecycle ?? { kill_on_flow_terminal: true, kill_on_session_close: true };
	const at = (second: number) =>
		new Date(Date.UTC(2026, 4, 16, 0, 0, 0) + minute * 60_000 + second * 1000).toISOString();
	const flowRun = options.fromTurn ? undefined : flowOf(db);
	const flowRunId = flowRun?.flowRunId ?? "";
	const nodeRunId = flowRun?.nodeRunId;
	const graphSnapshotId = flowRun?.graphSnapshotId;
	const graphNodeId = flowRun?.graphNodeId;

	const operationId = `tool_invocation_${suffix}`;
	const processRef = `process_${operationId}`;
	const input = { command: "java SimpleHttpServer", mode: "background", async_lifecycle: lifecycle };
	const provenance = flowRun
		? {
				actor_id: "actor_captain",
				flow_run_id: flowRunId,
				node_run_id: nodeRunId,
				graph_version_id: graphSnapshotId,
				graph_node_id: graphNodeId,
			}
		: { actor_id: "actor_proc_owner" };
	appendNativeDirectToolEvent(db, {
		event_id: `evt_${suffix}_started`,
		event_type: "tools.tool_invocation.started",
		occurred_at: at(10),
		...provenance,
		operation_id: operationId,
		payload: {
			tool_invocation_id: operationId,
			operation_id: operationId,
			tool_kind: "shell",
			tool_id: "tool:shell.exec",
			invocation_surface: "shell_node",
			input,
			provenance,
		},
	});
	appendNativeDirectToolEvent(db, {
		event_id: `evt_${suffix}_completed`,
		event_type: "tools.tool_invocation.completed",
		occurred_at: at(11),
		...provenance,
		operation_id: operationId,
		payload: {
			tool_invocation_id: operationId,
			operation_id: operationId,
			operation_status: "finished",
			outcome: "success",
			result: {
				ok: true,
				summary: `Started async shell process ${processRef}.`,
				structured: {
					mode: "background",
					command_display: input.command,
					cwd: db.session.project_root,
					shell: null,
					process_ref: processRef,
					status: "ready",
					timed_out: false,
					duration_ms: 3,
					ownership_scope: "tool_invocation",
				},
			},
		},
	});
	return { suffix, operationId, processRef, flowRunId: flowRunId };
}
