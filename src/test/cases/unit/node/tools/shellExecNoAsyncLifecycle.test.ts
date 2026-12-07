import { describe, expect, it } from "vitest";

import {
	buildToolArgumentPolicyEvidence,
	createRealShellToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

// shell.exec has no async_lifecycle argument: nothing in the tool starts a command differently because of it,
// so the schema does not offer it, a call that passes it is refused, and the audit record does not list it.

describe("shell.exec without async_lifecycle", () => {
	it("does not offer async_lifecycle in the schema of the real or the fixture shell", () => {
		for (const [handler] of [createRealShellToolHandlers(), createFakeShellToolHandlers()]) {
			const properties = ((handler as NonNullable<typeof handler>).spec.input_schema as { properties: Record<string, unknown> }).properties;
			expect(properties).not.toHaveProperty("async_lifecycle");
		}
	});

	it("refuses a call that passes async_lifecycle, even with the values it used to accept", async () => {
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(createFakeShellToolHandlers()),
			persistence,
		});
		const result = await service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: "echo hi",
				mode: "background",
				readiness: { kind: "process_started" },
				async_lifecycle: { kill_on_flow_terminal: true, kill_on_session_close: true },
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_no_async_lifecycle",
			operation_id: "operation_no_async_lifecycle",
			provenance: {},
		});
		expect(result.result).toMatchObject({ ok: false, error: { code: "tool_input_schema_invalid" } });
	});

	it("keeps async_lifecycle out of the audit action of a shell call", () => {
		const evidence = buildToolArgumentPolicyEvidence({
			tool_id: "tool:shell.exec",
			rawInput: { command: "echo hi", async_lifecycle: { kill_on_flow_terminal: true } },
			surface: "test",
		});
		expect(JSON.stringify(evidence.action)).not.toContain("async_lifecycle");
	});
});
