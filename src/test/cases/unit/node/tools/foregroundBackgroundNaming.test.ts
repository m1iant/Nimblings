import { describe, expect, it } from "vitest";

import { AGENT_SPAWN_TOOL_DESCRIPTION, AGENT_STOP_TOOL_DESCRIPTION, FLOW_RUN_TOOL_DESCRIPTION, SHELL_REAL_TOOL_DESCRIPTION } from "../../../../../prompts";
import { AGENT_SPAWN_TOOL_SPEC, createAgentSpawnToolHandlers, createRealShellToolHandlers, createToolRegistry, validateAgentSpawnToolInput, type ToolExecutionContext } from "../../../../../tools";

const context = (): ToolExecutionContext => ({ tool_invocation_id: "tool_invocation_naming", operation_id: "operation_naming", surface: "test", provenance: {} });
const properties = (schema: unknown) => (schema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties;

// The model reads foreground/background everywhere, and only those two writings are accepted as input.
describe("shell.exec mode naming", () => {
	const [handler] = createRealShellToolHandlers();

	it("shows foreground and background, not async", () => {
		expect(properties(handler!.spec.input_schema).mode!.enum).toEqual(["foreground", "background"]);
		expect(handler!.spec.description).not.toMatch(/\basync\b/i);
		expect(handler!.spec.description).toContain("background");
		expect(handler!.spec.description).toContain("You can go on with other work meanwhile; when you have nothing left to do but wait for that result, end your Turn; the notice brings you back.");
		expect(handler!.spec.description).toContain("If what you need to wait for will not send a runtime notice, set a reminder (captain.reminder_set) before ending your Turn.");
	});

	it("accepts background and foreground, stores the mode as written, and refuses every older writing", () => {
		expect(handler!.acceptedInputSchema).toBeUndefined();
		const stored = (mode: string) => (handler!.validate!({ command: "true", mode } as never, context()) as { mode: string }).mode;
		expect(stored("background")).toBe("background");
		expect(stored("foreground")).toBe("foreground");
		for (const mode of ["async", "notify", "sync", "wait", "later"]) expect(() => stored(mode), mode).toThrow(/foreground or background/);
	});

	it("tells a handback caller about background, not async", () => {
		expect(() => handler!.validate!({ command: "true", mode: "background", handback_seconds: 30 } as never, context())).toThrow(/mode "background"/);
	});
});

// Changing the label of the real Shell's spec_hash must not change its phase (F17-C3): it stays a phase2 tool.
describe("the real Shell's catalog metadata", () => {
	it("is still a phase2 tool once registered", () => {
		const handlers = createRealShellToolHandlers();
		expect(handlers[0]!.spec.phase).toBe("phase2");
		expect(createToolRegistry(handlers).getSpec("tool:shell.exec")?.phase).toBe("phase2");
	});
});

describe("agent.spawn mode naming", () => {
	it("offers mode (foreground or background) and no completion_mode to the model", () => {
		const schema = properties(AGENT_SPAWN_TOOL_SPEC.input_schema);
		expect(schema.mode!.enum).toEqual(["foreground", "background"]);
		expect(schema.completion_mode).toBeUndefined();
		expect(AGENT_SPAWN_TOOL_DESCRIPTION).not.toMatch(/completion_mode|"wait"|"notify"/);
		expect(AGENT_SPAWN_TOOL_DESCRIPTION).toContain("background");
	});

	it("reads mode as written (foreground or background) and refuses the older parameter and the older writings", () => {
		const read = (input: Record<string, string>) => validateAgentSpawnToolInput({ prompt: "p", ...input }).mode;
		expect(read({ mode: "background" })).toBe("background");
		expect(read({ mode: "foreground" })).toBe("foreground");
		expect(read({})).toBeUndefined();
		for (const value of ["async", "notify", "sync", "wait", "later"]) expect(() => read({ mode: value }), value).toThrow(/foreground or background/);
		expect(() => read({ completion_mode: "notify" })).toThrow(/completion_mode/);
		expect(() => read({ requested_kind: "nimbling" })).toThrow(/requested_kind/);
	});

	it("validates against the schema the model is shown, with no wider accepted schema", () => {
		const handler = createAgentSpawnToolHandlers({ assertAgentSpawnAuthority: () => ({ allowed: true }), spawnAgent: () => ({ ok: true, summary: "x" }) })[0]!;
		expect(handler.acceptedInputSchema).toBeUndefined();
	});
});

describe("model-facing texts use foreground/background", () => {
	it("keeps the old parameter and value names out of the descriptions the model reads", () => {
		for (const text of [AGENT_STOP_TOOL_DESCRIPTION, SHELL_REAL_TOOL_DESCRIPTION, AGENT_SPAWN_TOOL_DESCRIPTION, FLOW_RUN_TOOL_DESCRIPTION])
			expect(text).not.toMatch(/completion_mode|mode "async"|mode "notify"|an async command|schedule_wakeup|cancel_wakeup/);
	});
});
