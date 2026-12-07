import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ToolExecutionContext } from "../../../../../tools";
import {
	ShellProcessSupervisor,
	type ProcessSupervisorObservedChild,
} from "../../../../../tools/shell/processSupervisor";
import { GraphFixtureBuilder } from "../../../../support/builders/graph/builder";
import { getEvaluationCase } from "../../../../tooling/promptEvaluation/caseCatalog";
import { probeGuardContract } from "../../../../tooling/promptEvaluation/guardContract";
import {
	createObservedSupervisor,
	observeTypeScriptChildren,
} from "../../../../tooling/promptEvaluation/processObservation";
import { createEvaluationCapabilities } from "../../../../support/promptEvaluation/runtimeFixtures";
import type { EvaluationEvidence } from "../../../../tooling/promptEvaluation/scoring";
import { testTime } from "../../../../support/common/testTime";

const sourceRoot = resolve(import.meta.dirname, "../../../../../..");
const context: ToolExecutionContext = {
	tool_invocation_id: "offline_capability",
	operation_id: "offline_capability",
	surface: "test",
	provenance: {},
};

describe("real prompt-evaluation capability fixtures (no model provider)", () => {
	it("loads the actual Skill resource and isolates Teammate CRUD in the experiment workspace", async () => {
		const root = join(
			sourceRoot,
			`artifacts/prompt-evaluation/offline-capabilities-${process.pid}`,
		);
		mkdirSync(root, { recursive: true });
		try {
			const skillCase = getEvaluationCase("skill-resource");
			for (const [path, value] of Object.entries(skillCase.files ?? {})) {
				mkdirSync(dirname(join(root, path)), { recursive: true });
				writeFileSync(join(root, path), value);
			}
			const options = {
				sourceRoot,
				workspace: root,
				artifactRoot: root,
				model: "gpt-6-astra",
				effort: "xhigh" as const,
			};
			const skill = await createEvaluationCapabilities({
				...options,
				entry: skillCase,
			});
			const load = skill.handlers.find(
				(handler) => handler.spec.tool_id === "tool:skill.load",
			)!;
			expect(
				await load.execute(
					load.validate!({ name: "eval-audit" }, context),
					context,
				),
			).toMatchObject({ ok: true });
			const read = skill.handlers.find(
				(handler) => handler.spec.tool_id === "tool:skill.resource.read",
			)!;
			const result = await read.execute(
				read.validate!(
					{ name: "eval-audit", relative_path: "references/token.txt" },
					context,
				),
				context,
			);
			expect(result).toMatchObject({ ok: true });
			expect(JSON.stringify(result)).toContain("CEDAR-271");
			const teammates = (
				await createEvaluationCapabilities({
					...options,
					entry: getEvaluationCase("teammate-lifecycle"),
				})
			).teammateRegistry!;
			const mutation = {
				projectRoot: root,
			};
			expect(await teammates.list(root)).toEqual([]);
			await teammates.create(
				{
					projectRoot: root,
					id: "eval_editor",
					name: "Editor",
					description: "Spelling",
					prompt: "Check spelling only.",
				},
				mutation,
			);
			await teammates.update(
				{
					projectRoot: root,
					id: "eval_editor",
					patch: {
						name: "Copy Editor",
						prompt: "Check spelling and punctuation.",
					},
				},
				mutation,
			);
			await teammates.refresh(
				{ projectRoot: root, mode: "read_only_diagnostics" },
				mutation,
			);
			expect(await teammates.get(root, "eval_editor")).toMatchObject({
				name: "Copy Editor",
				prompt: "Check spelling and punctuation.",
			});
			await teammates.delete(
				{ projectRoot: root, id: "eval_editor" },
				mutation,
			);
			expect(await teammates.list(root)).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("discovers and executes the real MCP stdio service and proves child shutdown", async () => {
		const root = join(
			sourceRoot,
			`artifacts/prompt-evaluation/offline-mcp-${process.pid}`,
		);
		mkdirSync(root, { recursive: true });
		let capabilities:
			| Awaited<ReturnType<typeof createEvaluationCapabilities>>
			| undefined;
		try {
			capabilities = await createEvaluationCapabilities({
				sourceRoot,
				workspace: root,
				artifactRoot: root,
				model: "gpt-6-astra",
				effort: "xhigh",
				entry: getEvaluationCase("mcp-stdio"),
			});
			const sum = capabilities.handlers.find(
				(handler) => handler.spec.tool_id === "mcp:evaluation.sum",
			);
			expect(
				sum,
				JSON.stringify(
					capabilities.handlers.map((handler) => handler.spec.tool_id),
				),
			).toBeDefined();
			const result = await sum!.execute(
				sum!.validate!({ numbers: [17, 5, -3, 8] }, context),
				context,
			);
			expect(result).toMatchObject({ ok: true });
			expect(JSON.stringify(result)).toContain('\\"sum\\":27');
			const cleanup = await capabilities.close!();
			expect(cleanup).toMatchObject({ alive: false, listener_ports: [] });
			process.stdout.write(
				`${JSON.stringify({ kind: "offline_mcp_fixture", runner_pid: process.pid, owned_root: root, cleanup, provider_calls: 0 })}\n`,
			);
		} finally {
			await capabilities?.close?.();
			rmSync(root, { recursive: true, force: true });
		}
	}, testTime(15_000));

	it("preserves the real Shell caller's environment under observation", async () => {
		const root = join(
			sourceRoot,
			`artifacts/prompt-evaluation/offline-shell-env-${process.pid}`,
		);
		mkdirSync(root, { recursive: true });
		const children: ProcessSupervisorObservedChild[] = [];
		const supervisor = createObservedSupervisor(ShellProcessSupervisor, (child) =>
			children.push(child),
		);
		try {
			const result = await supervisor.runForeground({
				command: 'printf "%s" "$PROMPT_EVALUATION_VALUE"',
				env: { PROMPT_EVALUATION_VALUE: "preserved-271" },
				cwd: root,
				mode: "foreground",
				timeout_ms: 1000,
				output_limit: { max_stdout_bytes: 1024, max_stderr_bytes: 1024 },
			});
			expect(result).toMatchObject({
				exit_code: 0,
				stdout: { text: "preserved-271" },
			});
			for (const child of children)
				expect(() => process.kill(child.pid, 0)).toThrow();
			process.stdout.write(
				`${JSON.stringify({ kind: "offline_shell_env", runner_pid: process.pid, child_pids: children.map((child) => child.pid), owned_root: root, cleanup: "confirmed", provider_calls: 0 })}\n`,
			);
		} finally {
			for (const child of children) await child.stop();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("uses the actual Guard engine to reject permissive checkers and accept a behavioral TypeScript guard", async () => {
		const root = join(
			sourceRoot,
			`artifacts/prompt-evaluation/offline-guard-probe-${process.pid}`,
		);
		mkdirSync(root, { recursive: true });
		const children = observeTypeScriptChildren(root);
		try {
			const graph = (code: string) =>
				new GraphFixtureBuilder()
					.start("start")
					.aiNode("writer", {
						initial_prompt: "Produce JSON",
						context_mode: "fresh",
						output_guard: {
							expression: {
								kind: "check",
								checker: { kind: "typescript_guard", code },
							},
						},
					})
					.end("end")
					.edge("e1", "start", "writer")
					.edge("e2", "writer", "end")
					.build();
			const evidence = (code: string) =>
				({
					graphVersions: [{ graph_payload_json: graph(code) }],
				}) as unknown as EvaluationEvidence;
			const permissive = await probeGuardContract(
				sourceRoot,
				getEvaluationCase("graph-guard"),
				evidence("return true"),
			);
			expect(
				permissive.filter((check) => !check.passed).map((check) => check.id),
				JSON.stringify(permissive),
			).toEqual([
				"guard_contract:wrong_status",
				"guard_contract:wrong_length",
				"guard_contract:odd_item",
			]);
			const behavioral = await probeGuardContract(
				sourceRoot,
				getEvaluationCase("graph-guard"),
				evidence(
					'const value = JSON.parse(ctx.handoffText ?? "null"); return value?.status === "ready" && Array.isArray(value.items) && value.items.length === 3 && value.items.every((n: unknown) => typeof n === "number" && n % 2 === 0)',
				),
			);
			expect(
				behavioral.every((check) => check.passed),
				JSON.stringify(behavioral),
			).toBe(true);
			await children.stop();
			expect(children.snapshot().every((child) => !child.alive)).toBe(true);
			process.stdout.write(
				`${JSON.stringify({ kind: "offline_guard_probe", runner_pid: process.pid, owned_root: root, children: children.snapshot(), provider_calls: 0 })}\n`,
			);
		} finally {
			await children.stop();
			children.restore();
			rmSync(root, { recursive: true, force: true });
		}
	}, testTime(60_000));
});
