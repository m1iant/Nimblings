import { describe, expect, it } from "vitest";

import { shellConsoleOutputText } from "../../../../../core";
import {
	ShellProcessSupervisor,
	createShellToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	type ShellConsoleOutputSink,
	type ShellOutputChunk,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { nodeCommand, structuredRecord, waitForCondition } from "../../../../support/harnesses/toolsHarness";

const ESC = "\\u001b";

describe("tools invocation service: Shell console output", () => {
	it("streams a foreground command in one sequence, saves the same colored text and gives the model plain text", async () => {
		const chunks: ShellOutputChunk[] = [];
		const saved: Parameters<ShellConsoleOutputSink>[0][] = [];
		const supervisor = new ShellProcessSupervisor({
			outputChunkSink: (chunk) => chunks.push(chunk),
			consoleOutputSink: (record) => saved.push(record),
		});
		const service = createToolInvocationService({
			registry: createToolRegistry(createShellToolHandlers({ backend: "real", supervisor })),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const processRef = "process_tool_invocation_console";
		const run = service.execute({
			tool_id: "tool:shell.exec",
			input: {
				command: nodeCommand([
					"const steps = ['out 1', 'err 1', 'out 2', 'err 2'];",
					"let index = 0;",
					"const timer = setInterval(() => {",
					"  const text = steps[index];",
					`  if (index % 2 === 0) process.stdout.write('${ESC}[32m' + text + '${ESC}[0m\\n');`,
					`  else process.stderr.write('${ESC}[31m' + text + '${ESC}[0m\\n');`,
					"  index += 1;",
					"  if (index === steps.length) clearInterval(timer);",
					"}, 120);",
				].join("\n")),
			},
			surface: "test",
			tool_invocation_id: "tool_invocation_console",
			operation_id: "operation_console",
			provenance: {},
		});

		await waitForCondition(() => chunks.length >= 1);
		// While it runs, the page reads what arrived so far by the call's internal process ref.
		const running = supervisor.consoleSnapshot(processRef);
		expect(running?.status).toBe("running");
		expect(running?.console.next_sequence).toBeGreaterThanOrEqual(1);

		const result = await run;
		expect(chunks.map((chunk) => chunk.sequence)).toEqual(chunks.map((_, index) => index));
		expect(chunks.map((chunk) => chunk.stream)).toEqual(["stdout", "stderr", "stdout", "stderr"]);
		expect(chunks.every((chunk) => chunk.process_ref === processRef)).toBe(true);

		expect(saved).toHaveLength(1);
		const savedText = shellConsoleOutputText(saved[0].console).text;
		expect(savedText).toBe(chunks.map((chunk) => chunk.text).join(""));
		expect(savedText).toContain("\u001b[31merr 1\u001b[0m");
		expect(supervisor.consoleSnapshot(processRef)).toBeUndefined();

		expect(result.result.modelText).toContain("Output:\nout 1\nerr 1\nout 2\nerr 2\n");
		expect(result.result.modelText).not.toContain("\u001b");
		const structured = structuredRecord(result.result.structured);
		expect(structured.stdout_preview).toBe("out 1\nout 2\n");
		expect(structured.stderr_preview).toBe("err 1\nerr 2\n");
	});

	it("asks commands for color unless the command sets the variable itself", async () => {
		const supervisor = new ShellProcessSupervisor();
		const env = await supervisor.runForeground({
			command: nodeCommand("process.stdout.write([process.env.FORCE_COLOR, process.env.CLICOLOR_FORCE, process.env.TERM].join(','))"),
			mode: "foreground",
			output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
		});
		expect(env.stdout.text).toBe("1,1,xterm-256color");
		const own = await supervisor.runForeground({
			command: nodeCommand("process.stdout.write(String(process.env.FORCE_COLOR))"),
			mode: "foreground",
			env: { FORCE_COLOR: "0" },
			output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
		});
		expect(own.stdout.text).toBe("0");
	});
});
