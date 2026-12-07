

import { questionnaireArgs } from "../../../../support/fixtures/questionnaire.support";
import { describe, expect, it } from "vitest";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

describe("tools invocation service: framework and deterministic shell", () => {
	it("rejects deferred input requests without normalized persistence", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFrameworkToolHandlers()),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:user.input_request",
			input: questionnaireArgs("Choose target?", "Target"),
			surface: "ai_node_tool_call",
			tool_invocation_id: "tool_invocation_input",
			operation_id: "operation_input",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: false,
			summary: "Normalized input request persistence is unavailable.",
			error: {
				code: "input_request_persistence_unavailable",
				retryable: false,
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.failed",
		]);
	});

	it("runs deterministic foreground shell fixtures through tool:shell.exec", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: { command: "echo hello", mode: "foreground", cwd: "/workspace" },
			surface: "test",
			tool_invocation_id: "tool_invocation_shell_echo",
			operation_id: "operation_shell_echo",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			summary: "hello",
			modelText: "Exit code: 0\nWall time: 0.0 seconds\nOutput:\nhello\n",
			structured: {
				mode: "foreground",
				command_display: "echo hello",
				cwd: "/workspace",
				exit_code: 0,
				stdout_preview: "hello\n",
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
		expect(persistence.events[0]).toMatchObject({
			payload: { tool_kind: "shell", tool_id: "tool:shell.exec" },
			request_identity: {
				input: {
					command: "echo hello",
					mode: "foreground",
					cwd: "/workspace",
				},
			},
		});
	});

	it("does not write shell output content refs for empty captured output", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: { command: "true", mode: "foreground" },
			surface: "test",
			tool_invocation_id: "tool_invocation_shell_empty",
			operation_id: "operation_shell_empty",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				mode: "foreground",
				stdout_preview: "",
				stderr_preview: "",
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
	});

	it("keeps truncated shell output as a bounded preview without archiving it", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "echo 1234567890",
				mode: "foreground",
				output_limit: { max_stdout_bytes: 4 },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_shell_truncated",
			operation_id: "operation_shell_truncated",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				stdout_truncated: true,
				stdout_preview: "1234",
				stdout_bytes: 11,
			},
		});
		expect(result.result.contentRefs).toBeUndefined();
		expect(persistence.artifacts).toEqual([]);
	});

	it("returns a non-zero deterministic shell exit as a result, like Codex", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: { command: "exit 7", mode: "foreground" },
			surface: "test",
			tool_invocation_id: "tool_invocation_shell_exit",
			operation_id: "operation_shell_exit",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			modelText: expect.stringContaining("Exit code: 7\n"),
			structured: {
				mode: "foreground",
				command_display: "exit 7",
				exit_code: 7,
				stderr_preview: "exit 7\n",
				timed_out: false,
			},
		});
		expect(result.result.error).toBeUndefined();
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});

	it("starts deterministic async shell fixtures through tool:shell.exec", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});

		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "serve app",
				mode: "background",
				readiness: { kind: "process_started" },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_shell_async",
			operation_id: "operation_shell_async",
			provenance: {},
		});

		expect(result.result).toMatchObject({
			ok: true,
			structured: {
				mode: "background",
				command_display: "serve app",
				process_ref: "process_tool_invocation_shell_async",
				status: "ready",
				readiness: {
					kind: "process_started",
					status: "ready",
				},
			},
		});
		expect(persistence.events.map((event) => event.event_type)).toEqual([
			"tools.tool_invocation.started",
			"tools.tool_invocation.completed",
		]);
	});
});
