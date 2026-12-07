import {
	existsSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import {
	ShellProcessSupervisor,
	createForegroundRealShellToolHandlers,
	createShellToolHandlers,
	createToolCancellationController,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import {
	nodeCommand,
	structuredRecord,
	tempDir,
	waitForCondition,
} from "../../../../support/harnesses/toolsHarness";

describe("tools invocation service: real shell foreground", () => {
	it("runs real foreground shell processes through the opt-in ProcessSupervisor", async () => {
		const cwd = tempDir();
		writeFileSync(join(cwd, "marker.txt"), "cwd", "utf8");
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
				command: nodeCommand(
					"const fs = require('fs'); process.stdout.write(`${process.env.NIMBLINGS_REAL_SHELL}:${fs.readFileSync('marker.txt', 'utf8')}:${fs.readFileSync(0, 'utf8')}`);",
				),
				mode: "foreground",
				cwd,
				env: { NIMBLINGS_REAL_SHELL: "ok" },
				stdin_text: "stdin",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_shell",
			operation_id: "operation_real_shell",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				mode: "foreground",
				command_display: nodeCommand(
					"const fs = require('fs'); process.stdout.write(`${process.env.NIMBLINGS_REAL_SHELL}:${fs.readFileSync('marker.txt', 'utf8')}:${fs.readFileSync(0, 'utf8')}`);",
				),
				cwd,
				exit_code: 0,
				stdout_preview: "ok:cwd:stdin",
				stderr_preview: "",
				timed_out: false,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("keeps real foreground stdout and stderr in the bounded result only", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({
					backend: "real",
					supervisor: new ShellProcessSupervisor(),
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand(
					"process.stdout.write('out'); process.stderr.write('err');",
				),
				mode: "foreground",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_stdout_stderr",
			operation_id: "operation_real_stdout_stderr",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				stdout_preview: "out",
				stderr_preview: "err",
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
	});

	it("does not archive hidden stdout when the real foreground preview is truncated", async () => {
		const fullStdout = `BEGIN:${"a".repeat(48)}:MIDDLE:${"b".repeat(48)}:END`;
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createForegroundRealShellToolHandlers({
					supervisor: new ShellProcessSupervisor(),
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand(
					`process.stdout.write(${JSON.stringify(fullStdout)});`,
				),
				mode: "foreground",
				output_limit: { max_stdout_bytes: 24, max_stderr_bytes: 1024 },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_stdout_archive",
			operation_id: "operation_real_stdout_archive",
			provenance: {},
		});
		const structured = structuredRecord(result.result.structured);
		const preview = String(structured.stdout_preview);

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				stdout_bytes: Buffer.byteLength(fullStdout),
				stdout_truncated: true,
			},
		});
		expect(preview).not.toBe(fullStdout);
		expect(preview).toContain("[truncated");
		expect(preview).not.toContain(":MIDDLE:");
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
	});

	it("exposes a foreground-only real shell opt-in handler", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createForegroundRealShellToolHandlers({
					supervisor: new ShellProcessSupervisor(),
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("process.stdout.write('foreground-only');"),
				mode: "foreground",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_foreground_only",
			operation_id: "operation_real_foreground_only",
			provenance: {},
		});

		expect(service.getSpec("tool:shell.exec")).toMatchObject({
			spec_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
			namespace: "shell",
			spec_version: 1,
			phase: "phase2",
			annotations: expect.objectContaining({ parallel_safe: false }),
			input_schema: {
				properties: {
					mode: { enum: ["foreground"] },
				},
			},
		});
		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				mode: "foreground",
				exit_code: 0,
				stdout_preview: "foreground-only",
			},
		});
	});

	it("rejects async mode for the foreground-only real shell opt-in handler", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createForegroundRealShellToolHandlers({
					supervisor: new ShellProcessSupervisor(),
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("setTimeout(() => {}, 5000);"),
				mode: "background",
				readiness: { kind: "process_started" },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_foreground_only_async",
			operation_id: "operation_real_foreground_only_async",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "tool_input_schema_invalid" },
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.invalid",
		]);
	});

	it("returns a real non-zero shell exit as a result with its output, like Codex", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({
					backend: "real",
					supervisor: new ShellProcessSupervisor(),
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand("process.stderr.write('bad'); process.exit(7);"),
				mode: "foreground",
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_nonzero",
			operation_id: "operation_real_nonzero",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: expect.stringMatching(/^Exit code: 7\nWall time: \d+\.\d seconds\nOutput:\nbad$/),
			structured: {
				mode: "foreground",
				exit_code: 7,
				stderr_preview: "bad",
				timed_out: false,
			},
		});
		expect(result.result.error).toBeUndefined();
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("terminates real foreground shell processes on timeout", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({
					backend: "real",
					supervisor: new ShellProcessSupervisor({ killGraceMs: 25 }),
				}),
			),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand(
					"process.stdout.write('before-timeout'); setTimeout(() => {}, 5000);",
				),
				mode: "foreground",
				timeout_ms: 300,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_timeout",
			operation_id: "operation_real_timeout",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			error: { code: "shell_timeout" },
			structured: {
				mode: "foreground",
				stdout_preview: "before-timeout",
				timed_out: true,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("interrupts real foreground shell processes through ToolCancellationToken", async () => {
		const cwd = tempDir();
		const persistence = createInMemoryToolInvocationPersistence();
		const cancellation = createToolCancellationController();
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createShellToolHandlers({
					backend: "real",
					supervisor: new ShellProcessSupervisor({ killGraceMs: 25 }),
				}),
			),
			persistence,
		});

		const execution = service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand(
					"const fs = require('fs'); fs.writeFileSync('started.txt', 'yes'); process.stdout.write('ready'); setInterval(() => {}, 5000);",
				),
				mode: "foreground",
				cwd,
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_real_interrupt",
			operation_id: "operation_real_interrupt",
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
				mode: "foreground",
				timed_out: false,
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.interrupted",
		]);
	});
});
