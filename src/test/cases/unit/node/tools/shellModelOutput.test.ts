import { describe, expect, it } from "vitest";
import { renderToolResultFollowups } from "../../../../../modelContext";
import { AGENT_SHELL_DEFAULT_TIMEOUT_MS, createRealShellToolHandlers, withAgentShellDefaultTimeout } from "../../../../../tools";
import type { ShellExecInput, ToolExecutionContext } from "../../../../../tools";

const context: ToolExecutionContext = {
	tool_invocation_id: "tool_invocation_shell_output",
	operation_id: "tool_invocation_shell_output",
	surface: "test",
	provenance: {},
};

function input(command: string, extra: Partial<ShellExecInput> = {}): ShellExecInput {
	return { command, mode: "foreground", output_limit: { max_stdout_bytes: 64 * 1024, max_stderr_bytes: 64 * 1024 }, ...extra };
}

async function run(command: string, extra: Partial<ShellExecInput> = {}) {
	const [handler] = createRealShellToolHandlers({});
	if (!handler) throw new Error("Missing Shell handler.");
	return handler.execute(input(command, extra), context);
}

describe("Shell output for the model (Codex shape)", () => {
	it("puts the exit code and wall time first and keeps stdout and stderr in arrival order", async () => {
		const result = await run("printf 'out1\\n'; sleep 0.1; printf 'err1\\n' >&2; sleep 0.1; printf 'out2\\n'");
		expect(result.ok).toBe(true);
		expect(result.modelText).toMatch(/^Exit code: 0\nWall time: \d+\.\d seconds\nOutput:\nout1\nerr1\nout2\n$/);
		expect(result.structured).toMatchObject({ exit_code: 0, stdout_preview: "out1\nout2\n", stderr_preview: "err1\n" });
	});

	it("returns a non-zero exit as a result the model reads, not a Tool failure", async () => {
		const result = await run("printf 'partial\\n'; printf 'boom\\n' >&2; exit 3");
		expect(result.ok).toBe(true);
		expect(result.error).toBeUndefined();
		expect(result.summary).toBe("Shell command exited with code 3.");
		expect(result.modelText).toMatch(/^Exit code: 3\nWall time: \d+\.\d seconds\nOutput:\npartial\nboom\n$/);
	});

	it("keeps the head and tail of a long output and says how long it was", async () => {
		const result = await run("head -c 100000 /dev/zero | tr '\\0' 'a'; printf '\\nEND_MARKER\\n'");
		expect(result.modelText).toContain("Total output: 100012 bytes; the middle is omitted.");
		expect(result.modelText).toContain("END_MARKER");
		expect(Buffer.byteLength(result.modelText ?? "", "utf8")).toBeLessThan(42 * 1024);
	});

	it("applies a requested stdout limit to the real model body, not only the structured preview", async () => {
		const result = await run("head -c 66687 /dev/zero | tr '\\0' 'a'; printf 'END!!'", {
			output_limit: { max_stdout_bytes: 14_000, max_stderr_bytes: 64 * 1024 },
		});
		expect(result.modelText).toContain("Total output: 66692 bytes");
		expect(result.modelText).toContain("END!!");
		expect(Buffer.byteLength(result.modelText ?? "")).toBeLessThan(14_200);
	});

	it("reports a timeout as a Tool failure with what the command printed", async () => {
		const result = await run("printf 'started\\n'; sleep 5", { timeout_ms: 300 });
		expect(result.ok).toBe(false);
		expect(result.error?.code).toBe("shell_timeout");
		// The exit status of a killed process depends on timing (none after SIGTERM, or the shell's own code under load).
		expect(result.modelText).toMatch(/^Timed out after 300 ms\.\nExit code: /);
		expect(result.modelText).toContain("started");
	});

	it("tells the model a command that ran into the limit may be stuck", async () => {
		const result = await run("sleep 5", { timeout_ms: 200 });
		expect(result.error?.code).toBe("shell_timeout");
		expect(result.error?.message).toContain("may be stuck");
	});

	it("gives an agent's foreground command a default limit and leaves Graph steps waiting for the real exit", () => {
		const bare = input("python3 -m unittest");
		for (const surface of ["ai_node_tool_call", "captain_agent_tool_call", "agent_tool_call"] as const)
			expect(withAgentShellDefaultTimeout(bare, surface).timeout_ms).toBe(AGENT_SHELL_DEFAULT_TIMEOUT_MS);
		for (const surface of ["shell_node", "tool_node", "framework"] as const)
			expect(withAgentShellDefaultTimeout(bare, surface).timeout_ms).toBeUndefined();
		expect(withAgentShellDefaultTimeout(input("cargo build", { timeout_ms: 900_000 }), "ai_node_tool_call").timeout_ms).toBe(900_000);
		expect(withAgentShellDefaultTimeout(input("server", { mode: "background" }), "agent_tool_call").timeout_ms).toBeUndefined();
	});

	it("does not tell the model output was omitted when the whole body was shown", async () => {
		const body = "x".repeat(30 * 1024);
		const [rendered] = renderToolResultFollowups([{
			toolId: "tool:shell.exec", toolInvocationId: "tool_invocation_dup", ok: true,
			summary: "done", modelText: `Exit code: 0\nWall time: 0.1 seconds\nOutput:\n${body}`,
			structured: { exit_code: 0, stdout_preview: body, stderr_preview: "" },
		}]);
		const tool = rendered?.tool_result;
		expect(tool?.modelText).toContain(body);
		expect(JSON.stringify(tool?.structured ?? {})).not.toContain("model_projection");
	});
});
