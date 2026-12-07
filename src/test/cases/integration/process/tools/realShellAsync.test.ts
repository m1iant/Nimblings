import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import {
	ShellProcessSupervisor,
	createShellToolHandlers,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import type { ShellOutputChunk } from "../../../../../tools";
import {
	freeTcpPort,
	nodeCommand,
	shellQuote,
	structuredRecord,
	tempDir,
	waitForCondition,
} from "../../../../support/harnesses/toolsHarness";

describe("tools invocation service: real shell async", () => {
	it("numbers async stdout and stderr chunks in one sequence before snapshot truncation", async () => {
		const chunks: ShellOutputChunk[] = [];
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			outputChunkSink: (chunk) => chunks.push(chunk),
		});
		const processRef = "process_supervisor_real_async_chunks";
		const result = await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\nvisible-alpha'); process.stderr.write('visible-beta'); setInterval(() => {}, 1000);",
				),
				mode: "background",
				ui_visibility: "visible",
				readiness: { kind: "process_started" },
				output_limit: {
					max_stdout_bytes: 8,
					max_stderr_bytes: 8,
				},
			},
			{ processRef },
		);

		expect(result).toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await waitForCondition(
			() =>
				chunks.some(
					(chunk) =>
						chunk.stream === "stdout" && chunk.text.includes("visible-alpha"),
				) &&
				chunks.some(
					(chunk) =>
						chunk.stream === "stderr" && chunk.text.includes("visible-beta"),
				),
		);
		expect(chunks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					process_ref: processRef,
					stream: "stdout",
					sequence: expect.any(Number),
					text: expect.stringContaining("visible-alpha"),
				}),
				expect.objectContaining({
					process_ref: processRef,
					stream: "stderr",
					sequence: expect.any(Number),
					text: expect.stringContaining("visible-beta"),
				}),
			]),
		);
		expect(chunks.map((chunk) => chunk.sequence)).toEqual(chunks.map((_, index) => index));
		expect(supervisor.snapshot(processRef)?.stdout.truncated).toBe(true);
		await supervisor.stop(processRef);
	});

	it("publishes collapsed async output chunks like any other", async () => {
		const chunks: ShellOutputChunk[] = [];
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
			outputChunkSink: (chunk) => chunks.push(chunk),
		});
		const processRef = "process_supervisor_real_async_collapsed_chunks";
		const result = await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\ncollapsed-alpha'); process.stderr.write('collapsed-beta'); setInterval(() => {}, 1000);",
				),
				mode: "background",
				ui_visibility: "collapsed",
				readiness: { kind: "process_started" },
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			},
			{ processRef },
		);

		expect(result.mode).toBe("background");
		expect(result.process_ref).toBe(processRef);
		expect(result.status).toBe("ready");
		await waitForCondition(
			() =>
				chunks.some(
					(chunk) =>
						chunk.stream === "stdout" && chunk.text.includes("collapsed-alpha"),
				) &&
				chunks.some(
					(chunk) =>
						chunk.stream === "stderr" && chunk.text.includes("collapsed-beta"),
				),
		);
		expect(chunks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					process_ref: processRef,
					stream: "stdout",
					sequence: expect.any(Number),
					text: expect.stringContaining("collapsed-alpha"),
				}),
				expect.objectContaining({
					process_ref: processRef,
					stream: "stderr",
					sequence: expect.any(Number),
					text: expect.stringContaining("collapsed-beta"),
				}),
			]),
		);
		await supervisor.stop(processRef);
	});

	it("keeps async terminal stdout within the configured bounded snapshot", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const processRef = "process_supervisor_real_async_archive";
		const result = await supervisor.startAsync(
			{
				command: nodeCommand(
					[
						"process.stdout.write('ready\\n');",
						"setTimeout(() => process.stdout.write('BEGIN:' + 'x'.repeat(80) + ':MIDDLE:' + 'y'.repeat(80) + ':END'), 25);",
						"setInterval(() => {}, 1000);",
					].join(" "),
				),
				mode: "background",
				readiness: {
					kind: "stdout_regex",
					pattern: "ready",
					timeout_ms: 1000,
				},
				output_limit: {
					max_stdout_bytes: 32,
					max_stderr_bytes: 32,
				},
			},
			{ processRef },
		);

		expect(result).toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await waitForCondition(
			() => (supervisor.snapshot(processRef)?.stdout.bytes ?? 0) > 170,
		);
		const stopped = await supervisor.stop(processRef);

		expect(stopped.stdout.truncated).toBe(true);
		expect(stopped.stdout.text).toContain("[truncated");
		expect(stopped.stdout.text).toContain("BEGIN:");
		expect(stopped.stdout.text).toContain(":END");
		expect(stopped.stdout.text).not.toContain(":MIDDLE:");
		expect(stopped).not.toHaveProperty("stdout_full_text");
	});

	it("uses the bounded async snapshot as complete output before truncation", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const processRef = "process_supervisor_real_async_archive_untruncated";
		const result = await supervisor.startAsync(
			{
				command: nodeCommand(
					[
						"process.stdout.write('ready\\n');",
						"setTimeout(() => process.stdout.write('complete untruncated tail\\n'), 25);",
						"setInterval(() => {}, 1000);",
					].join(" "),
				),
				mode: "background",
				readiness: {
					kind: "stdout_regex",
					pattern: "ready",
					timeout_ms: 1000,
				},
				output_limit: {
					max_stdout_bytes: 1024,
					max_stderr_bytes: 1024,
				},
			},
			{ processRef },
		);

		expect(result).toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await waitForCondition(() =>
			Boolean(
				supervisor
					.snapshot(processRef)
					?.stdout.text.includes("complete untruncated tail"),
			),
		);
		const stopped = await supervisor.stop(processRef);

		expect(stopped.stdout.truncated).toBe(false);
		expect(stopped.stdout.text).toContain("complete untruncated tail");
		expect(stopped).not.toHaveProperty("stdout_full_text");
	});

	it("starts real async shell processes after stdout readiness", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		let processRef: string | undefined;

		try {
			const result = await service.execute({
				tool_id: "tool:shell.exec",
				input: {
					command: nodeCommand(
						"setTimeout(() => process.stdout.write('ready'), 25); setTimeout(() => {}, 5000);",
					),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "ready",
						timeout_ms: 1000,
					},
				},
				surface: "test",
				tool_invocation_id: "tool_invocation_real_async",
				operation_id: "operation_real_async",
				provenance: {},
			});
			processRef = structuredRecord(result.result.structured).process_ref as
				| string
				| undefined;

			expect(result.result).toMatchObject({
				ok: true,
				structured: {
					mode: "background",
					process_ref: "process_tool_invocation_real_async",
					status: "ready",
					readiness: {
						kind: "stdout_regex",
						status: "ready",
						matched: "ready",
					},
				},
			});
			expect(result.result.contentRefs).toBeUndefined();
			expect(persistence.artifacts).toEqual([]);
			expect(result.result.structured).not.toMatchObject({
				stdout_preview: expect.anything(),
				stderr_preview: expect.anything(),
			});
			expect(
				supervisor.snapshot("process_tool_invocation_real_async"),
			).toMatchObject({
				process_ref: "process_tool_invocation_real_async",
				status: "ready",
			});
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
		} finally {
			if (processRef) await supervisor.stop(processRef);
		}
	});

	it("matches anchored stdout readiness on a newline-terminated output line", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const processRef = "process_supervisor_anchored_stdout_readiness";

		try {
			const result = await supervisor.startAsync(
				{
					command: nodeCommand(
						"process.stdout.write('READY 127.0.0.1:43123\\n'); setInterval(() => {}, 1000);",
					),
					mode: "background",
					readiness: {
						kind: "stdout_regex",
						pattern: "^READY 127\\.0\\.0\\.1:[0-9]+$",
						timeout_ms: 1000,
					},
					output_limit: {
						max_stdout_bytes: 1024,
						max_stderr_bytes: 1024,
					},
				},
				{ processRef },
			);

			expect(result).toMatchObject({
				mode: "background",
				process_ref: processRef,
				status: "ready",
				stdout: { text: "READY 127.0.0.1:43123\n", truncated: false },
				readiness: {
					kind: "stdout_regex",
					status: "ready",
					matched: "READY 127.0.0.1:43123",
				},
			});
		} finally {
			await supervisor.stop(processRef);
		}
	});

	it("starts real async shell processes after port_open readiness", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		const port = await freeTcpPort();
		let processRef: string | undefined;

		try {
			const result = await service.execute({
				tool_id: "tool:shell.exec",
				input: {
					command: nodeCommand(
						`const http = require('http'); http.createServer((_req, res) => res.end('ok')).listen(${port}, '127.0.0.1');`,
					),
					mode: "background",
					readiness: {
						kind: "port_open",
						host: "127.0.0.1",
						port,
						timeout_ms: 1000,
					},
				},
				surface: "test",
				tool_invocation_id: "tool_invocation_real_async_port_open",
				operation_id: "operation_real_async_port_open",
				provenance: {},
			});
			processRef = structuredRecord(result.result.structured).process_ref as
				| string
				| undefined;

			expect(result.result).toMatchObject({
				ok: true,
				structured: {
					mode: "background",
					process_ref: "process_tool_invocation_real_async_port_open",
					status: "ready",
					readiness: {
						kind: "port_open",
						status: "ready",
						host: "127.0.0.1",
						port,
						timeout_ms: 1000,
					},
				},
			});
			expect(
				supervisor.snapshot("process_tool_invocation_real_async_port_open"),
			).toMatchObject({
				process_ref: "process_tool_invocation_real_async_port_open",
				status: "ready",
			});
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
		} finally {
			if (processRef) await supervisor.stop(processRef);
		}
	});

	it("starts real async shell processes after http_get readiness", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		const port = await freeTcpPort();
		let processRef: string | undefined;

		try {
			const result = await service.execute({
				tool_id: "tool:shell.exec",
				input: {
					command: nodeCommand(
						`const http = require('http'); http.createServer((_req, res) => { res.statusCode = 204; res.end(); }).listen(${port}, '127.0.0.1');`,
					),
					mode: "background",
					readiness: {
						kind: "http_get",
						url: `http://127.0.0.1:${port}/health`,
						expected_status: 204,
						timeout_ms: 1000,
					},
				},
				surface: "test",
				tool_invocation_id: "tool_invocation_real_async_http_get",
				operation_id: "operation_real_async_http_get",
				provenance: {},
			});
			processRef = structuredRecord(result.result.structured).process_ref as
				| string
				| undefined;

			expect(result.result).toMatchObject({
				ok: true,
				structured: {
					mode: "background",
					process_ref: "process_tool_invocation_real_async_http_get",
					status: "ready",
					readiness: {
						kind: "http_get",
						status: "ready",
						url: `http://127.0.0.1:${port}/health`,
						expected_status: 204,
						status_code: 204,
						timeout_ms: 1000,
					},
				},
			});
			expect(
				supervisor.snapshot("process_tool_invocation_real_async_http_get"),
			).toMatchObject({
				process_ref: "process_tool_invocation_real_async_http_get",
				status: "ready",
			});
			expect(persistence.events.map((event) => event.event_type)).toEqual([
				"tools.tool_invocation.started",
				"tools.tool_invocation.completed",
			]);
		} finally {
			if (processRef) await supervisor.stop(processRef);
		}
	});

	it("times out http_get readiness and cleans up the process", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 100,
			killGraceMs: 25,
		});
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		const port = await freeTcpPort();

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: {
					kind: "http_get",
					url: `http://127.0.0.1:${port}/health`,
					expected_status: 204,
					timeout_ms: 100,
				},
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_async_http_timeout",
			operation_id: "operation_real_async_http_timeout",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_readiness_timeout" },
			structured: {
				mode: "background",
				process_ref: "process_tool_invocation_real_async_http_timeout",
				status: "failed",
				timed_out: true,
				readiness: {
					kind: "http_get",
					status: "timeout",
					url: `http://127.0.0.1:${port}/health`,
					expected_status: 204,
					timeout_ms: 100,
				},
			},
		});
		expect(
			supervisor.snapshot("process_tool_invocation_real_async_http_timeout"),
		).toBe(undefined);
		await expect(
			supervisor.stop("process_tool_invocation_real_async_http_timeout"),
		).resolves.toMatchObject({ found: false, status: "not_found" });
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("times out port_open readiness and cleans up the process", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 100,
			killGraceMs: 25,
		});
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		const port = await freeTcpPort();

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: {
					kind: "port_open",
					host: "127.0.0.1",
					port,
					timeout_ms: 100,
				},
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_async_port_timeout",
			operation_id: "operation_real_async_port_timeout",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_readiness_timeout" },
			structured: {
				mode: "background",
				process_ref: "process_tool_invocation_real_async_port_timeout",
				status: "failed",
				timed_out: true,
				readiness: {
					kind: "port_open",
					status: "timeout",
					host: "127.0.0.1",
					port,
					timeout_ms: 100,
				},
			},
		});
		expect(
			supervisor.snapshot("process_tool_invocation_real_async_port_timeout"),
		).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects invalid real async port_open readiness before spawning", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: {
					kind: "port_open",
					host: "127.0.0.1",
					port: 70000,
				},
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_invalid_port_open",
			operation_id: "operation_real_invalid_port_open",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_readiness_invalid" },
			structured: {
				mode: "background",
				status: "failed",
				readiness: {
					kind: "port_open",
					status: "failed",
				},
			},
		});
		expect(
			supervisor.snapshot("process_tool_invocation_real_invalid_port_open"),
		).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects invalid real async http_get readiness before spawning", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: {
					kind: "http_get",
					url: "file:///tmp/nimblings-health",
				},
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_invalid_http_get",
			operation_id: "operation_real_invalid_http_get",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_readiness_invalid" },
			structured: {
				mode: "background",
				status: "failed",
				readiness: {
					kind: "http_get",
					status: "failed",
				},
			},
		});
		expect(
			supervisor.snapshot("process_tool_invocation_real_invalid_http_get"),
		).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("rejects unsupported real async readiness before spawning", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: { kind: "unix_socket", path: "/tmp/nimblings.sock" },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_unsupported_readiness",
			operation_id: "operation_real_unsupported_readiness",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_readiness_unsupported" },
			structured: {
				mode: "background",
				status: "failed",
				readiness: {
					kind: "unix_socket",
					status: "failed",
				},
			},
		});
		expect(
			supervisor.snapshot("process_tool_invocation_real_unsupported_readiness"),
		).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("returns not_found for unknown real async shell process stops", async () => {
		const supervisor = new ShellProcessSupervisor();

		await expect(supervisor.stop("process_missing")).resolves.toMatchObject({
			process_ref: "process_missing",
			found: false,
			status: "not_found",
			stop_signal: "SIGTERM",
			escalated: false,
			exit_code: null,
			signal: null,
			stdout: { text: "", bytes: 0, truncated: false },
			stderr: { text: "", bytes: 0, truncated: false },
			duration_ms: 0,
		});
	});

	it("stops real async shell processes and removes snapshots", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({ killGraceMs: 1000 });
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		const processRef = "process_tool_invocation_real_async_stop";
		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: { kind: "process_started" },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_async_stop",
			operation_id: "operation_real_async_stop",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				mode: "background",
				process_ref: processRef,
				status: "ready",
			},
		});
		expect(supervisor.snapshot(processRef)).toMatchObject({
			process_ref: processRef,
			status: "ready",
		});

		const stop = await supervisor.stop(processRef);

		expect(stop).toMatchObject({
			process_ref: processRef,
			found: true,
			status: "stopped",
			stop_signal: "SIGTERM",
			escalated: false,
			exit_code: null,
			signal: "SIGTERM",
		});
		expect(supervisor.snapshot(processRef)).toBe(undefined);
	});

	it("interrupts real async shell readiness and removes the managed snapshot", async () => {
		const cwd = tempDir();
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor({
			killGraceMs: 25,
			defaultReadinessTimeoutMs: 1000,
		});
		const cancellation = createToolCancellationController();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});
		const processRef = "process_tool_invocation_real_async_interrupt";

		const execution = service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand(
					"const fs = require('fs'); fs.writeFileSync('started.txt', 'yes'); process.stdout.write('not-yet\\n'); setInterval(() => {}, 5000);",
				),
				mode: "background",
				cwd,
				readiness: {
					kind: "stdout_regex",
					pattern: "never-ready",
					timeout_ms: 1000,
				},
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_async_interrupt",
			operation_id: "operation_real_async_interrupt",
			provenance: {},
			cancellation,
		});
		await waitForCondition(() => existsSync(join(cwd, "started.txt")));
		cancellation.abort("interrupted");
		const result = await execution;

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_interrupted" },
			structured: {
				mode: "background",
				process_ref: processRef,
				timed_out: false,
				status: "failed",
				readiness: {
					kind: "stdout_regex",
					status: "failed",
					timeout_ms: 1000,
				},
			},
		});
		expect(supervisor.snapshot(processRef)).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.interrupted",
		]);
	});

	it("escalates real async shell stops to SIGKILL after the grace period", async () => {
		const cwd = tempDir();
		const scriptPath = join(cwd, "ignore-term.js");
		writeFileSync(
			scriptPath,
			[
				"#!/usr/bin/env node",
				"process.on('SIGTERM', () => {});",
				"process.stdout.write('ready\\n');",
				"setInterval(() => {}, 1000);",
				"",
			].join("\n"),
			"utf8",
		);
		chmodSync(scriptPath, 0o755);
		const supervisor = new ShellProcessSupervisor({ killGraceMs: 50 });
		const processRef = "process_supervisor_real_async_kill";
		const result = await supervisor.startAsync(
			{
				command: `exec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)}`,
				mode: "background",
				readiness: {
					kind: "stdout_regex",
					pattern: "ready",
					timeout_ms: 1000,
				},
				output_limit: {
					max_stdout_bytes: 1024,
					max_stderr_bytes: 1024,
				},
			},
			{ processRef },
		);

		expect(result).toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});

		const stop = await supervisor.stop(processRef);

		expect(stop).toMatchObject({
			process_ref: processRef,
			found: true,
			status: "killed",
			stop_signal: "SIGTERM",
			escalated: true,
			exit_code: null,
			signal: "SIGKILL",
		});
		expect(supervisor.snapshot(processRef)).toBe(undefined);
	});

	it("lists and forgets naturally exited managed async shell processes", async () => {
		const supervisor = new ShellProcessSupervisor({
			defaultReadinessTimeoutMs: 1000,
		});
		const processRef = "process_supervisor_real_async_natural_exit";
		const result = await supervisor.startAsync(
			{
				command: nodeCommand(
					"process.stdout.write('ready\\n'); setTimeout(() => { process.stdout.write('done\\n'); process.exit(0); }, 25);",
				),
				mode: "background",
				readiness: {
					kind: "stdout_regex",
					pattern: "ready",
					timeout_ms: 1000,
				},
				output_limit: {
					max_stdout_bytes: 1024,
					max_stderr_bytes: 1024,
				},
			},
			{ processRef },
		);

		expect(result).toMatchObject({
			mode: "background",
			process_ref: processRef,
			status: "ready",
		});
		await waitForCondition(
			() => supervisor.snapshot(processRef)?.status === "exited",
		);

		expect(supervisor.listExitedProcesses()).toEqual([
			expect.objectContaining({
				process_ref: processRef,
				status: "exited",
				exit_code: 0,
				stdout: expect.objectContaining({
					text: expect.stringContaining("done"),
				}),
			}),
		]);
		expect(supervisor.snapshot(processRef)).toMatchObject({
			status: "exited",
		});
		expect(supervisor.forgetExitedProcess(processRef)).toBe(true);
		expect(supervisor.snapshot(processRef)).toBe(undefined);
	});

	it("rejects false async lifecycle flags before execution", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const supervisor = new ShellProcessSupervisor();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({ backend: "real", supervisor }),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: { kind: "process_started" },
				async_lifecycle: { kill_on_flow_terminal: false },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_async_lifecycle_false",
			operation_id: "operation_async_lifecycle_false",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(
			supervisor.snapshot("process_tool_invocation_async_lifecycle_false"),
		).toBe(undefined);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});
});
