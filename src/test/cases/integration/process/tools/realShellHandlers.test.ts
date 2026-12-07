import { describe, expect, it } from "vitest";
import {
	ShellProcessSupervisor,
	createForegroundRealShellToolHandlers,
	createShellToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { nodeCommand, structuredRecord } from "../../../../support/harnesses/toolsHarness";

// shell.wait is gone. The real Shell registers shell.exec only; a background command
// (mode "background") still returns its process_ref and is tracked by the supervisor, and its end is reported by the runtime, not awaited.
describe("tools invocation service: real Shell without shell.wait", () => {
	it("registers shell.exec only, for every backend", () => {
		const ids = (handlers: { spec: { tool_id: string } }[]) => handlers.map((handler) => handler.spec.tool_id);
		expect(ids(createShellToolHandlers({ backend: "real" }))).toEqual(["tool:shell.exec"]);
		expect(ids(createForegroundRealShellToolHandlers())).toEqual(["tool:shell.exec"]);
	});

	it("starts a background command, keeps it tracked, and has no tool to wait for it", async () => {
		const supervisor = new ShellProcessSupervisor({ defaultReadinessTimeoutMs: 1000, killGraceMs: 25 });
		const service = createToolInvocationService({
			registry: createToolRegistry(createShellToolHandlers({ backend: "real", supervisor })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const call = (toolId: string, input: Record<string, unknown>, n: number) => service.execute({
			tool_id: toolId, input: input as never, surface: "test", tool_invocation_id: `tool_invocation_real_${n}`, operation_id: `operation_real_${n}`, provenance: {},
		});
		const started = await call("tool:shell.exec", { command: nodeCommand("setInterval(() => {}, 1000);"), mode: "background" }, 1);
		try {
			expect(started.result.ok).toBe(true);
			const processRef = structuredRecord(started.result.structured).process_ref as string;
			expect(supervisor.snapshot(processRef)?.status).toBe("ready");
			expect(started.result.modelText ?? "").not.toContain("shell.wait");
			let outcome = "";
			try {
				const waited = await call("tool:shell.wait", { process_ref: processRef, wait_timeout_ms: 1000 }, 2);
				outcome = JSON.stringify(waited.result);
			} catch (error) {
				outcome = error instanceof Error ? error.message : String(error);
			}
			expect(outcome).toMatch(/shell\.wait|not[_ ]found|unknown/i);
			expect(supervisor.snapshot(processRef)?.status).toBe("ready");
			await supervisor.stop(processRef);
		} finally {
			await supervisor.stop(structuredRecord(started.result.structured).process_ref as string).catch(() => undefined);
		}
	});
});
