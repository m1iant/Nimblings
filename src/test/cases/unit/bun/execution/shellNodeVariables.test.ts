import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../../../graph";
import { createRealShellToolHandlers } from "../../../../../tools";
import { shellNodeToolInput } from "../../../../../execution/flowRuns/nodes/nodeRuntimeValues";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { readNodeResults, readNodeRunRows } from "../../../../support/harnesses/flowReaders";
import {
	createCurrentTestFlowServices,
	persistCompiledGraph,
} from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const variables = [
	{ name: "round", type: "number" as const, initial: 3 },
	{ name: "plan", type: "json" as const, initial: { domain: "F04", file: "domains/F04.md", steps: [{ name: "StepOne" }], note: "rm -rf /" } },
];

function shellGraph(command: string, extra: { reads_variables?: string[]; shell?: string; nonzero_exit?: "fail" | "result" } = {}) {
	return createGraphFixtureBuilder({ contract: { variables, teammate_refs: [] } })
		.start("start")
		.shellNode("run", { command, ...extra })
		.end("end")
		.edge("e_start", "start", "run")
		.edge("e_end", "run", "end")
		.build();
}

async function codes(draft: ReturnType<typeof shellGraph>): Promise<string[]> {
	const compiled = await compileGraph({
		draft,
		actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true },
		projectRoot: process.cwd(),
	}, {});
	return compiled.ok ? [] : compiled.diagnostics.map((item) => item.code);
}

async function execute(draft: ReturnType<typeof shellGraph>, id: string) {
	const db = await openTempSessionDb();
	await persistCompiledGraph(db, id, draft);
	const clock = createDeterministicClock({ now: "2026-10-20T00:00:00.000Z", step_ms: 1 });
	const ids = createDeterministicIdSource(id);
	const services = createCurrentTestFlowServices({
		db, ids, now: () => clock.tick(), toolInvocationIds: ids,
		extraHandlers: createRealShellToolHandlers({ defaultCwd: db.session.project_root }),
	});
	const started = await services.flowRunService.startGraphVersionRun({
		graphVersionId: id,
		clientCommandId: `command_${id}`,
		requestedBy: { actorId: "actor_captain", conversationId: "conversation_shell", turnId: "turn_shell" },
	});
	const drained = await services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	return { db, flowRunId: started.flowRunId, status: drained.terminalStatus };
}

describe("ShellNode Graph Variable placeholders and exit codes", () => {
	it("checks placeholders when the Graph is compiled", async () => {
		expect(await codes(shellGraph("echo {{var.round}}", { reads_variables: ["round"] }))).toEqual([]);
		// A value has no shell-special characters, so a placeholder may stand anywhere, inside quotes too.
		expect(await codes(shellGraph("printf '%s\\n' \"round {{var.round}}\" '{{var.round}}' r{{var.round}}.log", { reads_variables: ["round"] }))).toEqual([]);
		expect(await codes(shellGraph("echo {{var.round}}"))).toContain("GRAPH_SHELL_NODE_VARIABLE_NOT_READ");
		expect(await codes(shellGraph("echo {{var.missing}}", { reads_variables: ["missing"] }))).toContain("GRAPH_VARIABLE_REFERENCE_INVALID");
		expect(await codes(shellGraph("echo {{var.round}}", { reads_variables: ["round"], shell: "fish" }))).toContain("GRAPH_SHELL_NODE_VARIABLE_SHELL");
		// Other template syntax in a command is not a placeholder.
		expect(await codes(shellGraph("docker ps --format '{{.ID}}' || true"))).toEqual([]);
	});

	it("inserts values and nested fields as plain text", async () => {
		const run = await execute(shellGraph(
			"printf '[%s] [%s] [%s] [%s]\\n' {{var.round}} {{var.plan.domain}} \"{{var.plan.file}}\" {{var.plan.steps.0.name}}",
			{ reads_variables: ["round", "plan"] },
		), "shell-vars");
		expect(run.status, JSON.stringify(readNodeRunRows(run.db, run.flowRunId))).toBe("succeeded");
		const result = JSON.parse(String(readNodeResults(run.db, run.flowRunId).find((row) => row.graph_node_id === "run")?.json_body)) as { text: string; data: { exit_code: number; command_display: string } };
		expect(result.text).toBe("[3] [F04] [domains/F04.md] [StepOne]");
		// The record shows the command that actually ran.
		expect(result.data.command_display).toBe("printf '[%s] [%s] [%s] [%s]\\n' 3 F04 \"domains/F04.md\" StepOne");
	});

	it("does not run the command when a value has teammates outside the allowed set or is empty", () => {
		const node = { kind: "ShellNode", graph_node_id: "run", config: { command: "printf '%s' {{var.x}}", reads_variables: ["x"] } } as unknown as Parameters<typeof shellNodeToolInput>[0];
		for (const x of ["a b", "$(id)", "a`id`", "it's", "a\"b", "a\\b", "a;b", "a|b", "a&b", "a>b", "*", "a?", "[a]", "{a}", "~", "#x", "=x", "a\nb", ""]) {
			const resolved = shellNodeToolInput(node, { x });
			expect(resolved, JSON.stringify(x)).toMatchObject({ ok: false, diagnostic: { code: "shell_node_variable_invalid" } });
		}
		expect(shellNodeToolInput(node, { x: "a b" })).toMatchObject({ diagnostic: { message: expect.stringContaining("may contain only letters, digits and _ - . / : , @ + %") } });
		expect(shellNodeToolInput(node, { x: "" })).toMatchObject({ diagnostic: { message: expect.stringContaining("empty string") } });
		for (const x of ["F04", "-1.5", "domains/F04.md", "a_b-c.d:e,f@g+h%i", "あい", true, 42])
			expect(shellNodeToolInput(node, { x }), JSON.stringify(x)).toMatchObject({ ok: true, input: { command: `printf '%s' ${String(x)}` } });
	});

	it("fails before running when a placeholder has no primitive value", async () => {
		for (const [index, [command, problem]] of ([["echo {{var.plan.steps}}", "is an array"], ["echo {{var.plan.missing}}", "has no value"], ["echo {{var.plan.note}}", "may contain only letters"]] as const).entries()) {
			const run = await execute(shellGraph(command, { reads_variables: ["plan"] }), `shell-vars-invalid-${index}`);
			expect(run.status).toBe("failed");
			const node = readNodeRunRows(run.db, run.flowRunId).find((row) => row.graph_node_id === "run");
			expect(JSON.stringify(node)).toContain("shell_node_variable_invalid");
			expect(JSON.stringify(node)).toContain(problem);
			expect(readNodeResults(run.db, run.flowRunId).some((row) => row.graph_node_id === "run")).toBe(false);
		}
	});

	it("fails the step on a non-zero exit by default", async () => {
		const run = await execute(shellGraph("echo nope; exit 4"), "shell-nonzero-fail");
		expect(run.status).toBe("failed");
		const node = readNodeRunRows(run.db, run.flowRunId).find((row) => row.graph_node_id === "run");
		expect(JSON.stringify(node)).toContain("shell_exit_nonzero");
	});

	it("hands a non-zero exit to a Decision when the ShellNode asks for it", async () => {
		const draft = createGraphFixtureBuilder()
			.start("start")
			.shellNode("tests", { command: "echo '1 failed'; exit 1", nonzero_exit: "result" })
			.decisionNode("route", { label: "Route", code: "return (ctx.handoff as any).data.exit_code === 0 ? 'pass' : 'fix';" })
			.typeScriptNode("fix", { code: "return 'FIX: ' + String((ctx.handoff as any).text);" })
			.typeScriptNode("pass", { code: "return 'PASSED';" })
			.end("end")
			.edge("e_start", "start", "tests")
			.edge("e_route", "tests", "route")
			.edge("e_fix", "route", "fix", { condition: { kind: "decision_case", value: "fix" } })
			.edge("e_pass", "route", "pass", { condition: { kind: "decision_case", value: "pass" } })
			.edge("e_fix_end", "fix", "end")
			.edge("e_pass_end", "pass", "end")
			.build();
		const run = await execute(draft, "shell-nonzero-result");
		expect(run.status).toBe("succeeded");
		const results = readNodeResults(run.db, run.flowRunId);
		expect(results.find((row) => row.graph_node_id === "fix")?.text_body).toBe("FIX: 1 failed");
		expect(results.some((row) => row.graph_node_id === "pass")).toBe(false);
	});
});
