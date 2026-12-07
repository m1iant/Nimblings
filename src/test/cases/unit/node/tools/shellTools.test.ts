import { describe, expect, it } from "vitest";

import type { JsonValue } from "../../../../../core";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import { SHELL_REAL_TOOL_DESCRIPTION } from "../../../../../prompts";
import {
	createForegroundRealShellToolHandlers,
	createRealShellToolHandlers,
	createShellToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	DEFAULT_SHELL_OUTPUT_BYTES,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import type { ToolExecutionContext } from "../../../../../tools";

describe("shell tool handlers", () => {
	it("uses defaultCwd when shell input omits cwd", () => {
		const [handler] = createRealShellToolHandlers({
			defaultCwd: "/workspace/project",
		});
		const validated = handler.validate?.(
			{ command: "pwd" },
			toolContext(),
		);
		expect(validated).toMatchObject({
			command: "pwd",
			cwd: "/workspace/project",
			timeout_ms: undefined,
			output_limit: {
				max_stdout_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
				max_stderr_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
			},
		});
	});

	it("resolves an omitted timeout from policy while preserving an explicit timeout", async () => {
		const [handler] = createRealShellToolHandlers();
		const context = toolContext(shellPolicy());

		const defaulted = await handler.validate?.({ command: "pwd" }, context);
		expect(defaulted).toMatchObject({
			timeout_ms: 120_000,
			output_limit: {
				max_stdout_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
				max_stderr_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
			},
		});
		const explicit = await handler.validate?.(
			{ command: "pwd", timeout_ms: 30_000 },
			context,
		);
		expect(explicit).toMatchObject({
			timeout_ms: 30_000,
		});
	});

	it.each<{
		label: string;
		outputLimit?: Record<string, number>;
		policyMax: number;
		expected: Record<string, number>;
	}>([
		{
			label: "both omitted below the ordinary default",
			outputLimit: undefined,
			policyMax: 32_768,
			expected: { max_stdout_bytes: 32_768, max_stderr_bytes: 32_768 },
		},
		{
			label: "stdout explicit and stderr omitted",
			outputLimit: { max_stdout_bytes: 12_000 },
			policyMax: 32_768,
			expected: { max_stdout_bytes: 12_000, max_stderr_bytes: 32_768 },
		},
		{
			label: "stderr explicit and stdout omitted",
			outputLimit: { max_stderr_bytes: 14_000 },
			policyMax: 32_768,
			expected: { max_stdout_bytes: 32_768, max_stderr_bytes: 14_000 },
		},
		{
			label: "policy cap above the ordinary default",
			outputLimit: undefined,
			policyMax: 131_072,
			expected: {
				max_stdout_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
				max_stderr_bytes: DEFAULT_SHELL_OUTPUT_BYTES,
			},
		},
	])("derives $label per stream", ({ outputLimit, policyMax, expected }) => {
		const [handler] = createRealShellToolHandlers();
		const input: Record<string, JsonValue> = { command: "pwd" };
		if (outputLimit !== undefined) input.output_limit = outputLimit;
		const validated = handler.validate?.(
			input,
			toolContext(shellPolicy(policyMax)),
		);

		expect(validated).toMatchObject({ output_limit: expected });
	});

});

function shellPolicy(outputMaxBytes?: number) {
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		nodeGuardPolicy: {
			id: "policy_shell_defaults",
			profile: "custom",
			shell: {
				timeout_ms: { max: 120_000 },
				...(outputMaxBytes === undefined
					? {}
					: { output: { max_bytes: outputMaxBytes } }),
			},
		},
		now: () => "2026-07-25T00:00:00.000Z",
	}).effectivePolicy;
}

// A background command always tells its owner when it ends; there is no notify_on_exit parameter.
describe("shell.exec has no notify_on_exit", () => {
	it("does not offer the flag in the schema, in the real or the foreground-only Shell, and refuses a call that passes it", async () => {
		for (const [handler] of [createRealShellToolHandlers(), createForegroundRealShellToolHandlers()]) {
			const properties = (handler!.spec.input_schema as { properties: Record<string, unknown> }).properties;
			expect(properties).not.toHaveProperty("notify_on_exit");
		}
		const service = createToolInvocationService({ registry: createToolRegistry(createRealShellToolHandlers()), persistence: createInMemoryToolInvocationPersistence() });
		const result = await service.execute({
			tool_id: "tool:shell.exec", input: { command: "echo hi", mode: "background", notify_on_exit: true },
			surface: "test", tool_invocation_id: "tool_invocation_no_notify_flag", operation_id: "operation_no_notify_flag", provenance: {},
		});
		expect(result.result).toMatchObject({ ok: false, error: { code: "tool_input_schema_invalid" } });
	});

	it("tells the model that a background command's end reaches it by itself, and says nothing about a flag", () => {
		const [handler] = createRealShellToolHandlers();
		expect(handler.spec.description).toMatch(/notifies you automatically/i);
		expect(handler.spec.description).not.toMatch(/notify_on_exit|deprecated/);
	});

	it("limits the refusal to graph nodes, Nimblings and a Teammate outside any graph during a Flow, and keeps Captain's exception", () => {
		const [handler] = createRealShellToolHandlers();
		const description = handler.spec.description;
		expect(description).toMatch(/Teammate chatting outside any graph while a FlowRun is active/);
		expect(description).toMatch(/Captain may/);
		expect(description).not.toMatch(/as a Nimbling, or while a FlowRun runs/);
	});

	it("builds the real Shell when no backend is named: the deterministic fixture is not a production backend", () => {
		const [handler] = createShellToolHandlers();
		expect(handler.spec.description).toBe(SHELL_REAL_TOOL_DESCRIPTION);
		expect(handler.spec.phase).toBe("phase2");
	});
});

function toolContext(
	effectivePolicy?: ToolExecutionContext["effectivePolicy"],
): ToolExecutionContext {
	return {
		tool_invocation_id: "tool_invocation_shell_default_cwd",
		operation_id: "operation_shell_default_cwd",
		surface: "test",
		provenance: {},
		effectivePolicy,
	};
}
