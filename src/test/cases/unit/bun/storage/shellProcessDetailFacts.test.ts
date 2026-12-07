import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	readOperationDetailAtEventSeq,
} from "../../../../../server";
import {
	completeToolInvocation,
	readOperationDetailFacts,
	readShellProcess,
	readLatestEventSeq,
	readOperationDetailSnapshot,
	settleManagedShell,
	startToolInvocation,
} from "../../../../../storage";
import { OperationDetailFactError } from "../../../../../storage/operations/operationDetailFactErrors";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	appendManagedAsyncShellProcessRow,
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("Fresh managed ShellProcess detail facts", () => {
	it("materializes truthful current/fixed-S detail, survives reopen, and rejects late mutation", async () => {
		let db = await openTempSessionDb();
		const launcherId = "tool_shell_fixed";
		const processRef = "process_shell_fixed";
		await appendManagedAsyncShellProcessRow(db, {
			suffix: "shell_fixed",
			operationId: launcherId,
			processRef,
		});
		const launcherTerminalS = eventSeq(db, launcherId, "operation.terminal");
		const processStartingS = eventSeq(db, processRef, "operation.starting");
		const processRunningS = eventSeq(db, processRef, "operation.running");

		const beforeChild = await readOperationDetailSnapshot(
			db,
			launcherId,
			launcherTerminalS,
		);
		expect(beforeChild?.toolInvocation).toMatchObject({
			tool_invocation_id: launcherId,
			result_json: {
				structured: expect.objectContaining({ process_ref: processRef }),
			},
		});
		expect(beforeChild?.shellProcess).toBeUndefined();

		const starting = await readOperationDetailSnapshot(
			db,
			launcherId,
			processStartingS,
		);
		expect(starting?.shellProcess).toMatchObject({
			process_ref: processRef,
			origin_tool_invocation_id: launcherId,
			operation: { operation_status: "starting" },
			command: "java SimpleHttpServer",
			flow_run_id: "flow_run_shell_fixed",
			node_run_id: "node_run_shell_fixed",
			graph_snapshot_id: "graph_version_shell_fixed",
			graph_node_id: "shell_shell_fixed",
		});
		expect(starting?.shellProcess?.readiness_json).toBeUndefined();
		expect(starting?.shellProcess?.terminal).toBeUndefined();

		const running = await readOperationDetailSnapshot(
			db,
			launcherId,
			processRunningS,
		);
		expect(running?.shellProcess).toMatchObject({
			operation: { operation_status: "running" },
			readiness_json: { kind: "process_started", status: "ready" },
		});
		expect(running?.shellProcess?.terminal).toBeUndefined();
		expect(running?.shellProcess?.stdout).toBeUndefined();

		const privateTail =
			`access_token=SHELL_PRIVATE_TOKEN\n${db.session.project_root}/private/output.txt\n` +
			"x".repeat(20_000);
		expect(
			settleManagedShell(db, {
				process_ref: processRef,
				outcome: "success",
				exit_code: 0,
				timed_out: false,
				stdout_bytes: Buffer.byteLength(privateTail),
				stderr_bytes: 0,
				stdout_truncated: true,
				stderr_truncated: false,
				stdout_tail: privateTail,
				stderr_tail: "",
				diagnostics: {
					observation_kind: "natural_exit",
					secret: "SHELL_DIAGNOSTIC_PRIVATE_TOKEN",
					path: `${db.session.project_root}/diagnostics/private.json`,
				},
				terminal_at: "2026-05-16T00:18:12.000Z",
			}),
		).toMatchObject({ kind: "settled" });
		const terminalS = eventSeq(db, processRef, "operation.terminal");
		const fixedTerminal = await readOperationDetailSnapshot(
			db,
			launcherId,
			terminalS,
		);
		expect(fixedTerminal?.shellProcess).toMatchObject({
			operation: {
				operation_status: "finished",
				outcome: "success",
				terminal_at: "2026-05-16T00:18:12.000Z",
			},
			terminal: { kind: "exit", exit_code: 0, timed_out: false },
			stdout: {
				bytes: Buffer.byteLength(privateTail),
				truncated: true,
				tail: privateTail,
			},
		});

		const context: AppServerContext = {
			sessionId: "session_app_server",
			db,
			flowRunService: {
				async startGraphVersionRun() {
					throw new Error("unused");
				},
			},
		};
		const publicDetail = await readOperationDetailAtEventSeq(
			context,
			launcherId,
			terminalS,
		);
		expect(publicDetail).toMatchObject({
			status: "ok",
			detail_kind: "shell",
			view: {
				kind: "shell",
				process: {
					terminal: { kind: "exit", exit_code: 0, timed_out: false },
					stdout: {
						truncated: true,
						tail_omitted: true,
						tail_omitted_chars: expect.any(Number),
					},
				},
			},
		});
		const serializedPublic = JSON.stringify(publicDetail);
		expect(Buffer.byteLength(serializedPublic)).toBeLessThan(64 * 1024);
		// stdout is shown as written; diagnostic bodies stay summarized by shape.
		expect(serializedPublic).toContain("access_token=SHELL_PRIVATE_TOKEN");
		expect(serializedPublic).not.toContain("SHELL_DIAGNOSTIC_PRIVATE_TOKEN");

		const beforeLate = await readLatestEventSeq(db);
		expect(
			settleManagedShell(db, {
				process_ref: processRef,
				outcome: "failure",
				exit_code: 9,
				timed_out: false,
				stdout_bytes: 4,
				stderr_bytes: 4,
				stdout_truncated: false,
				stderr_truncated: false,
				stdout_tail: "late",
				stderr_tail: "late",
				terminal_at: "2026-05-16T00:18:13.000Z",
			}),
		).toEqual({ kind: "already_terminal" });
		expect(await readLatestEventSeq(db)).toBe(beforeLate);

		db = await reopenTempSessionDb(db);
		expect(
			await readOperationDetailSnapshot(db, launcherId, terminalS),
		).toEqual(fixedTerminal);
		expect(await readShellProcess(db, processRef)).toMatchObject({
			terminal: { kind: "exit", exit_code: 0, timed_out: false },
			stdout: { tail: privateTail },
		});
	});

	it("keeps valid terminal shapes explicit and denied/invalid launchers childless", async () => {
		const cases = [
			{
				name: "exit_success",
				settlement: {
					outcome: "success" as const,
					exit_code: 0,
					timed_out: false,
				},
				terminal: { kind: "exit", exit_code: 0, timed_out: false },
			},
			{
				name: "exit_failure",
				settlement: {
					outcome: "failure" as const,
					exit_code: 7,
					timed_out: false,
				},
				terminal: { kind: "exit", exit_code: 7, timed_out: false },
			},
			{
				name: "signal",
				settlement: {
					outcome: "failure" as const,
					signal: "SIGTERM",
					timed_out: false,
				},
				terminal: { kind: "signal", signal: "SIGTERM", timed_out: false },
			},
			{
				name: "timeout",
				settlement: {
					outcome: "failure" as const,
					signal: "SIGKILL",
					timed_out: true,
				},
				terminal: {
					kind: "timeout",
					timed_out: true,
					signal: "SIGKILL",
				},
			},
			{
				name: "cancelled",
				settlement: { outcome: "cancelled" as const },
				terminal: { kind: "cancelled" },
			},
			{
				name: "interrupted",
				settlement: { outcome: "interrupted" as const },
				terminal: { kind: "interrupted" },
			},
			{
				name: "unknown",
				settlement: {
					outcome: "unknown" as const,
					diagnostics: { observation_kind: "lost" },
				},
				terminal: { kind: "unknown" },
			},
			{
				name: "crashed",
				settlement: {
					outcome: "unknown" as const,
					diagnostics: { observation_kind: "runtime_crash" },
				},
				terminal: { kind: "crashed" },
			},
		];
		for (const entry of cases) {
			const db = await openTempSessionDb();
			const processRef = `process_shape_${entry.name}`;
			await appendManagedAsyncShellProcessRow(db, {
				suffix: `shape_${entry.name}`,
				operationId: `tool_shape_${entry.name}`,
				processRef,
			});
			settleManagedShell(db, {
				process_ref: processRef,
				...entry.settlement,
				terminal_at: "2026-05-16T00:19:00.000Z",
			});
			await expect(
				readShellProcess(db, processRef),
			).resolves.toMatchObject({
				terminal: entry.terminal,
			});
		}

		for (const outcome of ["denied", "invalid"] as const) {
			const db = await openTempSessionDb();
			const suffix = `childless_${outcome}`;
			const nodeRunId = `node_run_${suffix}`;
			await createRunningGraphNodeFixture(db, {
				graphVersionId: `graph_version_${suffix}`,
				flowRunId: `flow_run_${suffix}`,
				nodeRunId,
				graphNodeId: "shell",
				draft: createGraphFixtureBuilder()
					.start("start")
					.shellNode("shell", { command: "false" })
					.end("end")
					.edge("edge_start_shell", "start", "shell")
					.edge("edge_shell_end", "shell", "end")
					.build(),
			});
			const launcherId = `tool_${suffix}`;
			startToolInvocation(db, {
				tool_invocation_id: launcherId,
				tool_id: "tool:shell.exec",
				direct: {
					node_run_id: nodeRunId,
					input: { command: "false", mode: "background" },
				},
			});
			completeToolInvocation(db, {
				tool_invocation_id: launcherId,
				outcome,
				error: { code: `shell_${outcome}`, retryable: false },
			});
			const detail = await readOperationDetailFacts(db, launcherId);
			expect(detail?.toolInvocation).toMatchObject({ outcome });
			expect(detail?.shellProcess).toBeUndefined();
			expect(
				(
					db.sqlite
						.prepare("SELECT COUNT(*) AS total FROM shell_processes")
						.get() as {
						total: number;
					}
				).total,
			).toBe(0);
		}
	});

	it("fails closed for contradictory terminal columns", async () => {
		for (const corruption of [
			"exit_and_signal",
			"cancelled_with_exit",
		] as const) {
			const db = await openTempSessionDb();
			const processRef = `process_corrupt_${corruption}`;
			await appendManagedAsyncShellProcessRow(db, {
				suffix: `corrupt_${corruption}`,
				operationId: `tool_corrupt_${corruption}`,
				processRef,
			});
			settleManagedShell(db, {
				process_ref: processRef,
				...(corruption === "exit_and_signal"
					? { outcome: "success" as const, exit_code: 0, timed_out: false }
					: { outcome: "cancelled" as const }),
			});
			db.sqlite.exec("DROP TRIGGER shell_processes_monotonic_before_update");
			db.sqlite.exec("DROP TRIGGER shell_processes_lifecycle_before_update");
			db.sqlite
				.prepare(
					corruption === "exit_and_signal"
						? "UPDATE shell_processes SET signal='SIGTERM' WHERE process_ref=?"
						: "UPDATE shell_processes SET exit_code=9 WHERE process_ref=?",
				)
				.run(processRef);
			await expect(
				readOperationDetailFacts(db, processRef),
			).rejects.toBeInstanceOf(OperationDetailFactError);
		}
	});
});

function eventSeq(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	operationId: string,
	eventType: "operation.starting" | "operation.running" | "operation.terminal",
): number {
	const row = db.sqlite
		.prepare(
			"SELECT event_seq FROM events WHERE operation_id=? AND event_type=? ORDER BY event_seq",
		)
		.get(operationId, eventType) as { event_seq: number } | undefined;
	if (!row) throw new Error(`Missing ${eventType} for ${operationId}.`);
	return row.event_seq;
}
