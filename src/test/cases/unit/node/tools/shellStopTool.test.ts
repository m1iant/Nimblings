import { describe, expect, it } from "vitest";

import { createShellStopToolHandlers, SHELL_STOP_TOOL_ID, type ShellStopOutcome } from "../../../../../tools";
import type { ToolExecutionContext } from "../../../../../tools";

const context = (): ToolExecutionContext => ({
	tool_invocation_id: "tool_invocation_shell_stop",
	operation_id: "operation_shell_stop",
	surface: "test",
	provenance: {},
});

const handlerFor = (named: boolean, outcome?: ShellStopOutcome) =>
	createShellStopToolHandlers({
		callerIsNamedAgent: () => named,
		stop: (input) => outcome ?? { status: "stopped", process_ref: input.process_ref, owner: "Teammate tester" },
	})[0]!;

// A named Agent outside any graph may stop a background shell command another one started.
describe("tool:shell.stop", () => {
	it("is a shell tool named tool:shell.stop and takes only a non-empty process_ref", () => {
		const handler = handlerFor(true);
		expect(SHELL_STOP_TOOL_ID).toBe("tool:shell.stop");
		expect(handler.spec.tool_id).toBe("tool:shell.stop");
		expect(handler.spec.kind).toBe("shell");
		expect(handler.spec.description).toContain("only when the user asks");
		expect(handler.validate?.({ process_ref: " process_1 " }, context())).toEqual({ process_ref: "process_1" });
		for (const bad of [{}, { process_ref: "" }, { process_ref: 5 }, { process_ref: "a", signal: "SIGKILL" }, [], "x"])
			expect(() => handler.validate?.(bad as never, context())).toThrow(expect.objectContaining({ code: "tool_input_invalid" }));
	});

	it("lists the same tool for every caller but refuses everyone except a named Agent outside any graph, correctably", async () => {
		const result = await handlerFor(false).execute({ process_ref: "process_1" }, context());
		expect(result).toMatchObject({ ok: false, error: { code: "shell_stop_named_agent_only", message: "shell.stop is available only to a named Agent outside any graph (Captain, or a Teammate that is not running inside a graph node). Commands you start here run in the foreground and end with their call (use timeout_ms); if earlier work needs stopping, report it in your result to whoever started you or the user.", retryable: false } });
		expect((result as { error: { message: string } }).error.message).toContain("outside any graph");
	});

	it("reports a stop, an already ended command and a refusal differently", async () => {
		const stopped = await handlerFor(true).execute({ process_ref: "process_1" }, context());
		expect(stopped).toMatchObject({ ok: true, structured: { status: "stopped", process_ref: "process_1" } });
		expect((stopped as { modelText: string }).modelText).toContain("Teammate tester");
		const ended = await handlerFor(true, { status: "already_ended", process_ref: "process_1" }).execute({ process_ref: "process_1" }, context());
		expect(ended).toMatchObject({ ok: true, structured: { status: "already_ended" } });
		for (const code of ["shell_process_not_found", "shell_stop_forbidden", "shell_stop_failed"] as const) {
			const refused = await handlerFor(true, { status: "refused", code, message: `no: ${code}` }).execute({ process_ref: "process_1" }, context());
			expect(refused).toMatchObject({ ok: false, error: { code, retryable: false } });
		}
	});
});
