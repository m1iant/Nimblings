import { ensureWorkspaceStoragePaths } from "../../../../../config";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createManagedAsyncRealShellAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	createInMemoryServerPushBus,
	observeManagedShellProcessNaturalExits,
} from "../../../../../server";
import { createAINodeExecutionServices } from "../../../../../execution";
import {
	type SessionDbHandle,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	createStorageToolInvocationPersistence,
	ensureCaptainActorConversation,
	publishArtifact,
	readOperationDetailFacts,
	markFlowRunRunning,
	startNodeRun,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	createRealShellToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	ShellProcessSupervisor,
} from "../../../../../tools";
import type { ProcessSupervisorObservedChild } from "../../../../../tools/shell/processSupervisor";
import { nodeCommand } from "../../../../support/harnesses/appServerHarness";
import { waitForCondition } from "../../../../support/harnesses/toolsHarness";
import {
	assertIntegrity,
	at,
	TeammateGraphAdapter,
	cleanupFlowRuntimeFixtures,
	count,
	freshDb,
	type ManagedShellFact,
	one,
	operationEvents,
	PRIMARY_ARTIFACT_BYTES,
	SECONDARY_ARTIFACT_BYTES,
	phase2dArtifactTool,
	waitForExitedShellSnapshot,
} from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";

afterEach(cleanupFlowRuntimeFixtures);

/**
 * Starts a managed (async) real Shell command the way a caller that may do so does: Captain's own tool call, outside any graph node.
 * Graph nodes may not start background commands (background_not_allowed_in_graph), so the managed-process mechanisms below
 * (automatic exit persistence, stop fence) are driven from this caller.
 */
async function startCaptainManagedShell(
	db: SessionDbHandle,
	context: ReturnType<typeof createManagedAsyncRealShellAppServerContext>,
	invocationId: string,
	command: string,
	extra: Record<string, unknown> = {},
) {
	const service = context.toolInvocationService;
	if (!service) throw new Error("Managed Shell fixture requires a Tool invocation service.");
	const turnId = seedCaptainTurn(db, invocationId);
	const execution = await service.execute({
		tool_id: "tool:shell.exec",
		input: {
			command,
			mode: "background",
			readiness: { kind: "process_started" },
			...extra,
		} as never,
		surface: "captain_agent_tool_call",
		provenance: { actor_id: "actor_captain", conversation_id: "conversation_captain", turn_id: turnId },
		tool_invocation_id: invocationId,
		operation_id: invocationId,
	});
	expect(execution.result).toMatchObject({ ok: true });
	return execution;
}

/** A running Captain Turn that owns one direct tool call (the rows the Captain lookups read). */
function seedCaptainTurn(db: SessionDbHandle, label: string): string {
	ensureCaptainActorConversation(db, { actor_id: "actor_captain", conversation_id: "conversation_captain", title: "Captain", created_at: at(0) });
	const turnId = `turn_${label}`;
	const ordinal = (db.sqlite.prepare("SELECT COUNT(*) AS n FROM turns WHERE conversation_id='conversation_captain'").get() as { n: number }).n + 1;
	db.sqlite.exec("PRAGMA foreign_keys=OFF");
	db.sqlite.prepare("INSERT INTO conversation_items(item_id, conversation_id, item_ordinal, item_kind, text_body, created_at) VALUES (?, 'conversation_captain', ?, 'user_input', 'go', ?)")
		.run(`item_${label}`, ordinal, at(1));
	db.sqlite.prepare("INSERT INTO turns(turn_id, conversation_id, input_item_id, actor_id, status, turn_ordinal, created_at, started_at) VALUES (?, 'conversation_captain', ?, 'actor_captain', 'running', ?, ?, ?)")
		.run(turnId, `item_${label}`, ordinal, at(1), at(1));
	db.sqlite.exec("PRAGMA foreign_keys=ON");
	return turnId;
}

/** The managed Shell row (and its operation) started by one tool invocation. */
function managedShellByInvocation(db: SessionDbHandle, invocationId: string): ManagedShellFact {
	return one<ManagedShellFact>(
		db,
		`SELECT shell.process_ref, shell.origin_tool_invocation_id,
		        operation.operation_status, operation.outcome, shell.exit_code,
		        shell.signal, shell.timed_out, shell.stdout_bytes, shell.stderr_bytes,
		        shell.stdout_truncated, shell.stderr_truncated,
		        shell.stdout_tail, shell.stderr_tail, shell.diagnostics_json
		 FROM shell_processes shell JOIN operations operation
		   ON operation.operation_id=shell.process_ref
		 WHERE shell.origin_tool_invocation_id=?`,
		invocationId,
	);
}

describe("normalized Phase 2D Shell and Artifact production vertical", () => {
	it.each([false, true])(
		"automatically persists real managed exit, including exit before launcher commit: %s",
		async (exitBeforeCommit) => {
			const db = await freshDb(`http_shell_exit_${exitBeforeCommit}`);
			const children: ProcessSupervisorObservedChild[] = [];
			const supervisor = new ShellProcessSupervisor({
				spawnObserver: {
					prepareSpawn: () => ({
						environment: Object.fromEntries(
							Object.entries(process.env).filter(
								(entry): entry is [string, string] => entry[1] !== undefined,
							),
						),
						spawned: (child) => {
							children.push(child);
						},
					}),
				},
			});
			const adapter = new TeammateGraphAdapter();
			const bus = createInMemoryServerPushBus();
			const pushes: unknown[] = [];
			const publish = bus.publish.bind(bus);
			bus.publish = (push) => {
				pushes.push(push);
				publish(push);
			};
			const context = createManagedAsyncRealShellAppServerContext({
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db,
				model: { provider_id: adapter.id, model_id: "unused" },
				adapter,
				shellSupervisor: supervisor,
				serverPushBus: bus,
			});
			const exitCode = exitBeforeCommit ? 0 : 7;
			if (exitBeforeCommit) {
				const startAsync = supervisor.startAsync.bind(supervisor);
				supervisor.startAsync = async (...args) => {
					const started = await startAsync(...args);
					await waitForExitedShellSnapshot(supervisor, args[1].processRef);
					await context.shellProcessExitObserver?.waitForIdle();
					expect(count(db, "shell_processes")).toBe(0);
					expect(supervisor.snapshot(args[1].processRef)?.status).toBe(
						"exited",
					);
					return started;
				};
			}
			const invocationId = "tool_invocation_http_shell_exit";
			try {
				await startCaptainManagedShell(
					db,
					context,
					invocationId,
					nodeCommand(
						`process.stdout.write('HTTP-EXIT-STDOUT'); process.stderr.write('HTTP-EXIT-STDERR'); setTimeout(() => process.exit(${exitCode}), 200);`,
					),
				);
				await waitForCondition(
					() => managedShellByInvocation(db, invocationId).operation_status === "finished",
				);
				await context.shellProcessExitObserver?.waitForIdle();
				const terminal = managedShellByInvocation(db, invocationId);
				expect(terminal).toMatchObject({
					operation_status: "finished",
					outcome: exitCode === 0 ? "success" : "failure",
					exit_code: exitCode,
					signal: null,
					timed_out: 0,
					stdout_tail: "HTTP-EXIT-STDOUT",
					stderr_tail: "HTTP-EXIT-STDERR",
				});
				expect(supervisor.snapshot(terminal.process_ref)).toBeUndefined();
				expect(pushes).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							kind: "target_updated",
							read_model_hints: expect.arrayContaining([
								expect.objectContaining({
									kind: "operation_detail",
									operation_id: terminal.process_ref,
								}),
							]),
						}),
					]),
				);
				const events = operationEvents(db, terminal.process_ref);
				expect(events).toEqual([
					"operation.starting",
					"operation.running",
					"operation.terminal",
				]);
				expect(
					one<{ outcome: string }>(
						db,
						"SELECT outcome FROM operations WHERE operation_id=?",
						terminal.origin_tool_invocation_id,
					).outcome,
				).toBe("success");
				// Cleaning up after the exit changes nothing: the terminal fact is already durable.
				await context.shellProcessCleanupService?.cleanupManagedProcesses({ reason: "session_close" });
				expect(managedShellByInvocation(db, invocationId)).toEqual(terminal);
				expect(operationEvents(db, terminal.process_ref)).toEqual(events);
				assertIntegrity(db);
			} finally {
				await Promise.allSettled(children.map((child) => child.stop()));
				await context.shellProcessExitObserver?.close();
				for (const child of children) expect(child.isTreeAlive()).toBe(false);
				console.info(
					"HTTP_SHELL_EXIT_EVIDENCE",
					JSON.stringify({
						root: db.session.project_root,
						exitBeforeCommit,
						children: children.map((child) => ({
							pid: child.pid,
							process_ref: child.process_ref,
							alive: child.isTreeAlive(),
						})),
					}),
				);
			}
		},
	);

	it("runs real foreground and managed Shell through Fresh facts, then fences a real late exit behind Stop", async () => {
		const db = await freshDb("phase2d_fresh_real_shell");
		const foregroundStdout = "FOREGROUND-STDOUT-ABCDEFGHIJ";
		const foregroundStderr = "FOREGROUND-STDERR-ABCDEFGHIJ";
		const naturalStdout = "NATURAL-STDOUT-ABCDEFGHIJ";
		const naturalStderr = "NATURAL-STDERR-ABCDEFGHIJ";
		const lateStdout = "LATE-STDOUT-ABCDEFGHIJ";
		const lateStderr = "LATE-STDERR-ABCDEFGHIJ";

		const foregroundGraph = createGraphFixtureBuilder()
			.start("start")
			.shellNode("shell_foreground", {
				command: nodeCommand(
					`process.stdout.write(${JSON.stringify(foregroundStdout)}); process.stderr.write(${JSON.stringify(foregroundStderr)});`,
				),
				cwd: db.session.project_root,
				timeout_ms: 1_000,
			})
			.end("end")
			.edge("edge_start_shell", "start", "shell_foreground")
			.edge("edge_shell_end", "shell_foreground", "end")
			.build();
		const foregroundNode = foregroundGraph.nodes.find(
			(node) => node.graph_node_id === "shell_foreground",
		);
		if (!foregroundNode)
			throw new Error("Foreground Shell fixture is missing.");
		foregroundNode.ability_request = {
			id: "policy_phase2d_foreground_shell",
			profile: "custom",
			shell: {
				enabled: true,
				commands: { allow: "*" },
				cwd: { allow: "*" },
				timeout_ms: { max: 1_000 },
				output: { max_bytes: 16 },
			},
		};

		for (const [suffix, graph] of [["foreground", foregroundGraph]] as const) {
			createGraphWithSnapshot(db, {
				graph_id: `graph_phase2d_shell_${suffix}`,
				graph_snapshot_id: `snapshot_phase2d_shell_${suffix}`,
				graph_json: graphSnapshotDocument(graph),
			});
		}

		const children: ProcessSupervisorObservedChild[] = [];
		const environment: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined) environment[key] = value;
		}
		const supervisor = new ShellProcessSupervisor({
			killGraceMs: 100,
			spawnObserver: {
				prepareSpawn() {
					return {
						environment,
						spawned(child) {
							children.push(child);
						},
					};
				},
			},
		});
		const adapter = new TeammateGraphAdapter();
		const clock = createDeterministicClock({ now: at(500), step_ms: 1 });
		const context = createManagedAsyncRealShellAppServerContext({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("phase2d-fresh-real-shell"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			shellSupervisor: supervisor,
		});
		// This existing writer-race test deliberately controls delivery itself;
		// automatic production delivery is covered above with real children.
		await context.shellProcessExitObserver?.close();
		const flowRuntime = context.flowRuntimeService;
		if (!flowRuntime) {
			throw new Error("Phase 2D managed Shell fixture requires Flow runtime.");
		}
		try {
			const foreground = await context.flowRunService.startGraphVersionRun({
				graphId: "graph_phase2d_shell_foreground",
				graphVersionId: "snapshot_phase2d_shell_foreground",
				clientCommandId: "client_phase2d_shell_foreground",
				requestedBy: { actorId: "actor_captain" },
			});
			expect(
				(
					await flowRuntime.kick({
						flowRunId: foreground.flowRunId,
					})
				).result,
			).toMatchObject({ kind: "terminal", status: "succeeded" });
			const foregroundTool = one<{
				tool_invocation_id: string;
				result_json: string;
			}>(
				db,
				`SELECT tool.tool_invocation_id, tool.result_json
				 FROM tool_invocations tool JOIN node_runs node
				   ON node.node_run_id=tool.direct_node_run_id
				 WHERE node.flow_run_id=? AND node.graph_node_id='shell_foreground'`,
				foreground.flowRunId,
			);
			const foregroundResult = JSON.parse(foregroundTool.result_json) as {
				stdout_bytes: number;
				stderr_bytes: number;
				stdout_truncated: boolean;
				stderr_truncated: boolean;
			};
			expect(foregroundResult).toMatchObject({
				stdout_bytes: Buffer.byteLength(foregroundStdout),
				stderr_bytes: Buffer.byteLength(foregroundStderr),
				stdout_truncated: true,
				stderr_truncated: true,
			});
			expect(
				(
					await readOperationDetailFacts(
						db,
						foregroundTool.tool_invocation_id,
						{
							resolveToolKind: (toolId) =>
								context.toolInvocationService?.getSpec(toolId)?.kind,
						},
					)
				)?.toolInvocation,
			).toMatchObject({
				tool_kind: "shell",
				invocation_surface: "shell_node",
				graph_node_id: "shell_foreground",
			});
			expect(count(db, "shell_processes")).toBe(0);
			const foregroundChild = children.find(
				(child) => child.process_ref === null,
			);
			expect(foregroundChild?.pid).toBeGreaterThan(0);
			expect(foregroundChild?.isTreeAlive()).toBe(false);

			const naturalInvocationId = "tool_invocation_phase2d_shell_natural";
			await startCaptainManagedShell(
					db,
				context,
				naturalInvocationId,
				nodeCommand(
					`process.stdout.write(${JSON.stringify(naturalStdout)}); process.stderr.write(${JSON.stringify(naturalStderr)}); setTimeout(() => process.exit(0), 40);`,
				),
				{ output_limit: { max_stdout_bytes: 12, max_stderr_bytes: 11 } },
			);
			const naturalShell = managedShellByInvocation(db, naturalInvocationId);
			expect(naturalShell).toMatchObject({
				operation_status: "running",
				outcome: null,
			});
			expect(naturalShell.process_ref).toBe(
				`process_${naturalShell.origin_tool_invocation_id}`,
			);
			const naturalDetail = await readOperationDetailFacts(
				db,
				naturalShell.origin_tool_invocation_id,
				{
					resolveToolKind: (toolId) =>
						context.toolInvocationService?.getSpec(toolId)?.kind,
				},
			);
			expect(naturalDetail?.toolInvocation).toMatchObject({
				tool_invocation_id: naturalShell.origin_tool_invocation_id,
				operation_id: naturalShell.origin_tool_invocation_id,
				tool_kind: "shell",
			});
			expect(naturalDetail?.shellProcess).toMatchObject({
				process_ref: naturalShell.process_ref,
				origin_tool_invocation_id: naturalShell.origin_tool_invocation_id,
				operation: { operation_id: naturalShell.process_ref },
			});
			expect(naturalShell.process_ref).not.toBe(
				naturalShell.origin_tool_invocation_id,
			);
			const naturalChild = children.find(
				(child) => child.process_ref === naturalShell.process_ref,
			);
			expect(naturalChild?.pid).toBeGreaterThan(0);
			const naturalSnapshot = await waitForExitedShellSnapshot(
				supervisor,
				naturalShell.process_ref,
			);
			expect(naturalChild?.isTreeAlive()).toBe(false);
			const observedNatural =
				await observeManagedShellProcessNaturalExits(context);
			expect(observedNatural).toMatchObject({
				status: "completed",
				observed_process_refs: [naturalShell.process_ref],
			});
			const naturalTerminal = managedShellByInvocation(db, naturalInvocationId);
			expect(naturalTerminal).toMatchObject({
				operation_status: "finished",
				outcome: "success",
				exit_code: 0,
				signal: null,
				timed_out: 0,
				stdout_bytes: Buffer.byteLength(naturalStdout),
				stderr_bytes: Buffer.byteLength(naturalStderr),
				stdout_truncated: 1,
				stderr_truncated: 1,
				stdout_tail: naturalSnapshot.stdout.text,
				stderr_tail: naturalSnapshot.stderr.text,
			});
			expect(operationEvents(db, naturalShell.process_ref)).toEqual([
				"operation.starting",
				"operation.running",
				"operation.terminal",
			]);
			expect(supervisor.snapshot(naturalShell.process_ref)).toBeUndefined();
			const stopInvocationId = "tool_invocation_phase2d_shell_stop_late";
			await startCaptainManagedShell(
					db,
				context,
				stopInvocationId,
				nodeCommand(
					`process.stdout.write(${JSON.stringify(lateStdout)}); process.stderr.write(${JSON.stringify(lateStderr)}); setTimeout(() => process.exit(0), 40);`,
				),
				{ output_limit: { max_stdout_bytes: 12, max_stderr_bytes: 11 } },
			);
			const stopShell = managedShellByInvocation(db, stopInvocationId);
			const stopChild = children.find(
				(child) => child.process_ref === stopShell.process_ref,
			);
			expect(stopChild?.pid).toBeGreaterThan(0);
			const realLateSnapshot = await waitForExitedShellSnapshot(
				supervisor,
				stopShell.process_ref,
			);
			expect(stopChild?.isTreeAlive()).toBe(false);
			const controller = context.shellProcessController;
			if (!controller) throw new Error("Shell controller fixture is missing.");
			const originalStop = controller.stop.bind(controller);
			let markControllerEntered: (() => void) | undefined;
			const controllerEntered = new Promise<void>((resolve) => {
				markControllerEntered = resolve;
			});
			let controllerAttempts = 0;
			let releaseController: (() => void) | undefined;
			const controllerRelease = new Promise<void>((resolve) => {
				releaseController = resolve;
			});
			controller.stop = async (input) => {
				controllerAttempts += 1;
				markControllerEntered?.();
				await controllerRelease;
				if (controllerAttempts === 1) {
					const retained = supervisor.snapshot(input.processRef);
					if (!retained) throw new Error("Expected retained process owner.");
					return {
						process_ref: input.processRef,
						found: true,
						status: "kill_failed",
						stop_signal: input.signal ?? "SIGTERM",
						escalated: true,
						exit_code: retained.exit_code,
						signal: retained.signal,
						stdout: retained.stdout,
						stderr: retained.stderr,
						duration_ms: retained.duration_ms,
					};
				}
				return originalStop(input);
			};
			const stopPromise =
				context.shellProcessCleanupService?.cleanupManagedProcesses({
					reason: "session_close",
				});
			if (!stopPromise) throw new Error("Shell cleanup fixture is missing.");
			await controllerEntered;
			const fencedBeforeSignal = managedShellByInvocation(db, stopInvocationId);
			expect(fencedBeforeSignal).toMatchObject({
				operation_status: "finished",
				outcome: "success",
			});
			// task32 / 66ac508e: an observed natural exit wins before the cleanup fence.
			const endingEvents = () => operationEvents(db, stopShell.process_ref);
			const eventCountBeforeLate = endingEvents().length;
			const late =
				await context.shellProcessCleanupService?.observeNaturalExitedProcesses(
					{
						snapshots: [realLateSnapshot],
					},
				);
			expect(late?.observations).toEqual([]);
			expect(late?.skipped).toEqual([
				expect.objectContaining({
					processRef: stopShell.process_ref,
					reason: "inactive",
				}),
			]);
			releaseController?.();
			const stop = await stopPromise;
			expect(controllerAttempts).toBe(2);
			expect(supervisor.snapshot(stopShell.process_ref)).toBeUndefined();
			expect(stop?.observations).toEqual([
				expect.objectContaining({
					processRef: stopShell.process_ref,
					operationId: stopShell.process_ref,
					status: "exited",
				}),
			]);
			const stoppedTerminal = managedShellByInvocation(db, stopInvocationId);
			expect(stoppedTerminal).toMatchObject({
				operation_status: "finished",
				outcome: "success",
				exit_code: realLateSnapshot.exit_code,
				signal: realLateSnapshot.signal,
				timed_out: 0,
				stdout_bytes: Buffer.byteLength(lateStdout),
				stderr_bytes: Buffer.byteLength(lateStderr),
				stdout_tail: realLateSnapshot.stdout.text,
				stderr_tail: realLateSnapshot.stderr.text,
			});
			expect(JSON.parse(stoppedTerminal.diagnostics_json)).toMatchObject({
				observation_kind: "natural_exit",
				status: "exited",
			});
			expect(JSON.parse(stoppedTerminal.diagnostics_json)).not.toHaveProperty("cleanup_reason");
			expect(endingEvents()).not.toContain("shell_process.end_confirmed");
			expect(endingEvents()).toHaveLength(eventCountBeforeLate);
			expect(
				one<{ total: number }>(
					db,
					`SELECT COUNT(*) AS total FROM operations
					 WHERE operation_kind='shell'
					   AND operation_status NOT IN ('finished','crashed')`,
				).total,
			).toBe(0);
			for (const child of children) expect(child.isTreeAlive()).toBe(false);
			console.info(
				"PHASE2D_SHELL_PROCESS_EVIDENCE",
				JSON.stringify(
					children.map((child) => ({
						pid: child.pid,
						process_ref: child.process_ref,
						isTreeAlive: child.isTreeAlive(),
					})),
				),
			);
			assertIntegrity(db);
		} finally {
			await Promise.allSettled(children.map((child) => child.stop()));
		}
	});

	it("refuses a managed Shell started by a graph node, and starts no process", async () => {
		const db = await freshDb("phase2d_graph_node_managed_shell_refused");
		const children: ProcessSupervisorObservedChild[] = [];
		const supervisor = new ShellProcessSupervisor({
			spawnObserver: {
				prepareSpawn: () => ({
					environment: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
					spawned: (child) => { children.push(child); },
				}),
			},
		});
		const adapter = new TeammateGraphAdapter();
		const context = createManagedAsyncRealShellAppServerContext({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			shellSupervisor: supervisor,
		});
		const graph = createGraphFixtureBuilder()
			.start("start")
			.toolNode("managed_shell", {
				tool_name: "tool:shell.exec",
				input: { command: nodeCommand("setTimeout(() => {}, 30_000);"), mode: "background", readiness: { kind: "process_started" } },
			})
			.end("end")
			.edge("start_shell", "start", "managed_shell")
			.edge("shell_end", "managed_shell", "end")
			.build();
		const node = graph.nodes.find((candidate) => candidate.graph_node_id === "managed_shell");
		if (!node) throw new Error("Missing Shell test node.");
		node.ability_request = { id: "graph_refused_shell_policy", profile: "custom", tools: { toolIds: { allow: ["tool:shell.exec"] }, mutating: "allow" } };
		createGraphWithSnapshot(db, {
			graph_id: "graph_refused_shell",
			graph_snapshot_id: "snapshot_refused_shell",
			graph_json: graphSnapshotDocument(graph),
		});
		try {
			const flowRun = await context.flowRunService.startGraphVersionRun({
				graphId: "graph_refused_shell",
				graphVersionId: "snapshot_refused_shell",
				clientCommandId: "start_refused_shell",
				requestedBy: { actorId: "actor_captain" },
			});
			await context.flowRuntimeService?.kick({ flowRunId: flowRun.flowRunId });
			const tool = one<{ result_json: string | null; error_json: string | null }>(db, "SELECT result_json, error_json FROM tool_invocations WHERE tool_id='tool:shell.exec'");
			expect(`${tool.result_json}${tool.error_json}`).toContain("background_not_allowed_in_graph");
			expect(count(db, "shell_processes")).toBe(0);
			expect(children).toHaveLength(0);
		} finally {
			await Promise.allSettled(children.map((child) => child.stop()));
			await context.shellProcessExitObserver?.close();
		}
	});

	it("proves managed Shell launch survives a terminal-persistence failure without a durable Shell owner", async () => {
		const db = await freshDb("phase2d_shell_terminal_persistence_failure");
		const graph = createGraphFixtureBuilder()
			.start("start")
			.toolNode("managed_shell", {
				tool_name: "tool:shell.exec",
				input: { command: "unused" },
			})
			.end("end")
			.edge("edge_start_shell", "start", "managed_shell")
			.edge("edge_shell_end", "managed_shell", "end")
			.build();
		createGraphWithSnapshot(db, {
			graph_id: "graph_phase2d_shell_terminal_failure",
			graph_snapshot_id: "snapshot_phase2d_shell_terminal_failure",
			graph_json: graphSnapshotDocument(graph),
		});
		createFlowRun(db, {
			flow_run_id: "flow_run_phase2d_shell_terminal_failure",
			graph_snapshot_id: "snapshot_phase2d_shell_terminal_failure",
			created_at: at(700),
		});
		markFlowRunRunning(db, "flow_run_phase2d_shell_terminal_failure", at(701));
		createNodeRun(db, {
			node_run_id: "node_run_phase2d_shell_terminal_failure",
			flow_run_id: "flow_run_phase2d_shell_terminal_failure",
			graph_node_id: "managed_shell",
			status: "ready",
			created_at: at(702),
		});
		startNodeRun(db, "node_run_phase2d_shell_terminal_failure", at(703));

		const children: ProcessSupervisorObservedChild[] = [];
		const environment: Record<string, string> = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined) environment[key] = value;
		}
		const supervisor = new ShellProcessSupervisor({
			killGraceMs: 100,
			spawnObserver: {
				prepareSpawn() {
					return {
						environment,
						spawned(child) {
							children.push(child);
						},
					};
				},
			},
		});
		const persistence = createStorageToolInvocationPersistence({
			db,
			now: () => at(704),
		});
		const appendEvent = persistence.appendEvent.bind(persistence);
		let injected = false;
		persistence.appendEvent = async (event) => {
			if (event.event_type === "tools.tool_invocation.completed" && !injected) {
				injected = true;
				throw new Error("injected terminal persistence failure");
			}
			await appendEvent(event);
		};
		const invocationId = "tool_invocation_shell_terminal_failure";
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createRealShellToolHandlers({
					supervisor,
					defaultCwd: db.session.project_root,
				}),
			),
			persistence,
			now: () => at(704),
		});

		try {
			const execution = await service.execute({
				tool_id: "tool:shell.exec",
				input: {
					command: nodeCommand("setTimeout(() => {}, 30_000);"),
					mode: "background",
					readiness: { kind: "process_started" },
				},
				surface: "shell_node",
				provenance: {
					node_run_id: "node_run_phase2d_shell_terminal_failure",
					flow_run_id: "flow_run_phase2d_shell_terminal_failure",
				},
				tool_invocation_id: invocationId,
				operation_id: invocationId,
			});
			expect(execution.result).toMatchObject({
				ok: false,
				error: { code: "tool_terminal_persistence_failed" },
			});
			expect(injected).toBe(true);
			expect(
				one<{ operation_status: string; outcome: string | null }>(
					db,
					"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
					invocationId,
				),
			).toEqual({ operation_status: "finished", outcome: "failure" });
			expect(count(db, "shell_processes")).toBe(0);
			expect(supervisor.snapshot(`process_${invocationId}`)).toBeUndefined();
			expect(children).toHaveLength(1);
			expect(children[0]?.process_ref).toBe(`process_${invocationId}`);
			expect(children[0]?.isTreeAlive()).toBe(false);
			expect(operationEvents(db, invocationId)).toEqual([
				"operation.starting",
				"operation.running",
				"operation.terminal",
			]);
			assertIntegrity(db);
		} finally {
			await Promise.allSettled(children.map((child) => child.stop()));
		}
	});

	it("publishes Artifact bytes through real ToolNodes with normalized cardinalities and a rollback fence", async () => {
		const db = await freshDb("phase2d_artifact_tool_node");
		const graph = createGraphFixtureBuilder()
			.start("start")
			.toolNode("artifact_tool", {
				tool_name: "tool:phase2d.artifact",
				input: { publish: true },
			})
			.end("end")
			.edge("edge_start_artifact", "start", "artifact_tool")
			.edge("edge_artifact_end", "artifact_tool", "end")
			.build();
		const artifactNode = graph.nodes.find(
			(node) => node.graph_node_id === "artifact_tool",
		);
		if (!artifactNode) throw new Error("Artifact Tool fixture is missing.");
		artifactNode.ability_request = {
			id: "policy_phase2d_artifact_tool",
			profile: "custom",
			tools: {
				toolIds: { allow: ["tool:phase2d.artifact"] },
				mutating: "allow",
			},
		};
		for (const suffix of ["first", "second"] as const) {
			createGraphWithSnapshot(db, {
				graph_id: `graph_phase2d_artifact_${suffix}`,
				graph_snapshot_id: `snapshot_phase2d_artifact_${suffix}`,
				graph_json: graphSnapshotDocument(graph),
			});
		}
		const adapter = new TeammateGraphAdapter();
		const clock = createDeterministicClock({ now: at(600), step_ms: 1 });
		const services = createAINodeExecutionServices({
			db,
			ids: createDeterministicIdSource("phase2d-artifact-tool"),
			now: () => clock.tick(),
			model: { provider_id: adapter.id, model_id: "unused" },
			adapter,
			extraHandlers: [phase2dArtifactTool()],
		});

		const operationIds: string[] = [];
		for (const suffix of ["first", "second"] as const) {
			const started = await services.flowRunService.startGraphVersionRun({
				graphId: `graph_phase2d_artifact_${suffix}`,
				graphVersionId: `snapshot_phase2d_artifact_${suffix}`,
				clientCommandId: `client_phase2d_artifact_${suffix}`,
				requestedBy: { actorId: "actor_captain" },
			});
			expect(
				(
					await services.flowRuntimeService.kick({
						flowRunId: started.flowRunId,
					})
				).result,
			).toMatchObject({ kind: "terminal", status: "succeeded" });
			const tool = one<{
				tool_invocation_id: string;
				result_json: string;
				node_text: string;
			}>(
				db,
				`SELECT tool.tool_invocation_id, tool.result_json,
				        json_extract(result.json_body, '$.text') AS node_text
				 FROM tool_invocations tool JOIN node_runs node
				   ON node.node_run_id=tool.direct_node_run_id
				 JOIN node_results result ON result.node_run_id=node.node_run_id
				 WHERE node.flow_run_id=? AND node.graph_node_id='artifact_tool'`,
				started.flowRunId,
			);
			operationIds.push(tool.tool_invocation_id);
			expect(JSON.parse(tool.result_json)).toEqual({ published: true });
			expect(tool.node_text).toBe("Artifact publication completed.");
			expect(tool.result_json).not.toContain("artifact_");
			expect(tool.node_text).not.toContain("artifact_");
		}

		expect(count(db, "artifacts")).toBe(4);
		expect(count(db, "artifact_links")).toBe(6);
		expect(
			db.sqlite
				.prepare(
					"SELECT l.artifact_id FROM artifact_links l JOIN artifacts a USING(artifact_id) WHERE l.node_result_id IS NOT NULL AND a.artifact_kind='output'",
				)
				.all(),
		).toHaveLength(2);
		expect(
			db.sqlite
				.prepare(
					`SELECT operation_id, COUNT(*) AS total
					 FROM artifact_links WHERE operation_id IS NOT NULL GROUP BY operation_id ORDER BY operation_id`,
				)
				.all(),
		).toEqual([
			{ operation_id: operationIds.slice().sort()[0], total: 2 },
			{ operation_id: operationIds.slice().sort()[1], total: 2 },
		]);
		expect(
			db.sqlite
				.prepare(
					`SELECT artifact_id, COUNT(*) AS total
					 FROM artifact_links WHERE operation_id IS NOT NULL GROUP BY artifact_id ORDER BY artifact_id`,
				)
				.all(),
		).toEqual([
			expect.objectContaining({ total: 1 }),
			expect.objectContaining({ total: 1 }),
			expect.objectContaining({ total: 1 }),
			expect.objectContaining({ total: 1 }),
		]);
		expect(
			one<{ invalid: number; unique_slots: number; total: number }>(
				db,
				`SELECT SUM(
				   (operation_id IS NOT NULL) +
				   (conversation_item_id IS NOT NULL) +
				   (node_result_id IS NOT NULL) <> 1
				 ) AS invalid,
				 COUNT(DISTINCT operation_id || ':' || role || ':' || ordinal)
				   AS unique_slots,
				 COUNT(*) AS total
				 FROM artifact_links WHERE operation_id IS NOT NULL`,
			),
		).toEqual({ invalid: 0, unique_slots: 4, total: 4 });

		const fileArtifacts = db.sqlite
			.prepare(
				`SELECT artifact_id, storage_kind, storage_path, size_bytes, sha256
				 FROM artifacts WHERE artifact_kind='diagnostic'`,
			)
			.all() as Array<{
			artifact_id: string;
			storage_kind: string;
			storage_path: string;
			size_bytes: number;
			sha256: string;
		}>;
		expect(fileArtifacts).toHaveLength(2);
		expect(
			new Set(fileArtifacts.map((artifact) => artifact.artifact_id)).size,
		).toBe(2);
		for (const fileArtifact of fileArtifacts) {
			expect(fileArtifact.storage_kind).toBe("file");
			expect(fileArtifact.size_bytes).toBe(
				SECONDARY_ARTIFACT_BYTES.length,
			);
			expect(fileArtifact.sha256).toMatch(/^[0-9a-f]{64}$/);
			expect(Uint8Array.from(readFileSync(fileArtifact.storage_path))).toEqual(
				SECONDARY_ARTIFACT_BYTES,
			);
		}
		const inlineArtifacts = db.sqlite
			.prepare(
				"SELECT artifact_id, storage_kind, inline_bytes FROM artifacts WHERE artifact_kind='output'",
			)
			.all() as Array<{
			artifact_id: string;
			storage_kind: string;
			inline_bytes: Uint8Array;
		}>;
		expect(inlineArtifacts).toHaveLength(2);
		expect(
			new Set(inlineArtifacts.map((artifact) => artifact.artifact_id)).size,
		).toBe(2);
		for (const inlineArtifact of inlineArtifacts) {
			expect(inlineArtifact.storage_kind).toBe("inline");
			expect(Uint8Array.from(inlineArtifact.inline_bytes)).toEqual(
				PRIMARY_ARTIFACT_BYTES,
			);
		}
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM events WHERE event_type='artifact.published'",
			).total,
		).toBe(4);

		const artifactCountBeforeFence = count(db, "artifacts");
		const linkCountBeforeFence = count(db, "artifact_links");
		const fencedId = "artifact_phase2d_fenced";
		const fencedPath = join(ensureWorkspaceStoragePaths(db.session.project_root).sessionArtifactsDir(db.session.session_id),
			"ph",
			`${fencedId}.artifact`,
		);
		expect(() =>
			publishArtifact(db, {
				artifact_id: fencedId,
				artifact_kind: "late",
				mime: "application/octet-stream",
				bytes: Uint8Array.from([9, 8, 7, 6]),
				storage_preference: "file",
				links: [
					{
						operation_id: operationIds[0] as string,
						role: "attachment",
						ordinal: 0,
					},
				],
			}),
		).toThrow(/artifact_operation_fenced/);
		expect(count(db, "artifacts")).toBe(artifactCountBeforeFence);
		expect(count(db, "artifact_links")).toBe(linkCountBeforeFence);
		expect(existsSync(fencedPath)).toBe(false);
		expect(
			one<{ total: number }>(
				db,
				`SELECT COUNT(*) AS total FROM operations
				 WHERE operation_status NOT IN ('finished','crashed')`,
			).total,
		).toBe(0);
		assertIntegrity(db);
	});
});
