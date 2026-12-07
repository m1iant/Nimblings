import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EVALUATION_CASES } from "./caseCatalog";

export const FOCUSED_REPEATS = [
	"captain-nine-results-reload",
	"introspection-runtime-change",
	"guard-diagnostic-repair",
	"teammate-sequential-memory",
] as const;

function argument(name: string) {
	const index = process.argv.indexOf(name);
	return index < 0 ? undefined : process.argv[index + 1];
}

/** Finite provider schedule; each sample is a separate process, workspace and DB. */
export async function runEvaluationBatch(input: {
	sourceRoot: string;
	arm: string;
	models: readonly string[];
	cases?: string[];
	repeats?: boolean;
}) {
	if (
		!Array.isArray(input.models) ||
		input.models.length === 0 ||
		input.models.some(
			(model) => typeof model !== "string" || !model.trim() || model !== model.trim(),
		) ||
		new Set(input.models).size !== input.models.length
	)
		throw new Error("Provide one or more distinct, nonblank model IDs.");
	const models = [...input.models];
	if (!/^[a-z][a-z0-9-]*$/u.test(input.arm))
		throw new Error("Use a simple unique arm label");
	const repository = fileURLToPath(new URL("../../../../", import.meta.url));
	const owned = join(
		repository,
		"artifacts/prompt-evaluation",
	);
	const sourceRoot = realpathSync(resolve(input.sourceRoot));
	if (!sourceRoot.startsWith(`${owned}/`))
		throw new Error("Use a frozen source snapshot inside this task root");
	const batchRoot = join(owned, `${input.arm}-batch`);
	if (existsSync(batchRoot))
		throw new Error("Refusing to reuse a batch directory");
	const ids =
		input.cases ??
		[...EVALUATION_CASES]
			.sort(
				(a, b) => Number(a.split === "holdout") - Number(b.split === "holdout"),
			)
			.map((entry) => entry.id);
	if (ids.some((id) => !EVALUATION_CASES.some((entry) => entry.id === id)))
		throw new Error("Unknown case");
	const cases = [
		...ids.map((id) => ({ id, repeat: 1 })),
		...(input.repeats === false
			? []
			: FOCUSED_REPEATS.filter((id) => ids.includes(id)).map((id) => ({
					id,
					repeat: 2,
				}))),
	];
	const plan = cases.flatMap((entry) =>
		models.map((model) => ({
			...entry,
			model,
			effort: "xhigh",
			max_calls: 24,
			timeout_ms: 420_000,
		})),
	);
	mkdirSync(batchRoot);
	mkdirSync(join(batchRoot, "logs"));
	writeFileSync(
		join(batchRoot, "plan.json"),
		JSON.stringify(
			{
				source_root: sourceRoot,
				arm: input.arm,
				models,
				effort: "xhigh",
				concurrency: 2,
				case_catalog_sha256: createHash("sha256")
					.update(JSON.stringify(EVALUATION_CASES))
					.digest("hex"),
				plan,
			},
			null,
			2,
		),
	);
	const progress = (entry: unknown) =>
		appendFileSync(
			join(batchRoot, "progress.jsonl"),
			`${JSON.stringify({ at: new Date().toISOString(), ...(entry as object) })}\n`,
		);
	const results: unknown[] = [];
	let next = 0;
	let halted = false;
	const active = new Map<number, string>();
	async function worker() {
		while (!halted && next < plan.length) {
			const sample = plan[next++]!;
			const label = `model-${models.indexOf(sample.model) + 1}-${sample.id}-${sample.repeat}`;
			const artifactRoot = join(batchRoot, label);
			const log = join(batchRoot, "logs", `${label}.log`);
			const fd = openSync(log, "wx");
			const child = spawn(
				process.execPath,
				[
					join(repository, "src/test/tooling/promptEvaluation/run.ts"),
					"--live",
					"--source-root",
					sourceRoot,
					"--artifact-root",
					artifactRoot,
					"--model",
					sample.model,
					"--effort",
					"xhigh",
					"--case",
					sample.id,
					"--max-calls",
					String(sample.max_calls),
					"--timeout-ms",
					String(sample.timeout_ms),
				],
				{ cwd: repository, stdio: ["ignore", fd, fd] },
			);
			closeSync(fd);
			if (child.pid) active.set(child.pid, label);
			progress({
				event: "sample_started",
				label,
				pid: child.pid,
				artifact_root: artifactRoot,
				source_root: sourceRoot,
			});
			const exit = await new Promise<{
				code: number | null;
				signal: string | null;
				error?: string;
			}>((done) => {
				child.on("error", (error) =>
					done({ code: null, signal: null, error: error.message }),
				);
				child.on("close", (code, signal) => done({ code, signal }));
			});
			if (child.pid) active.delete(child.pid);
			const path = join(artifactRoot, "summary.json");
			const summary = existsSync(path)
				? JSON.parse(readFileSync(path, "utf8"))
				: undefined;
			const systemic =
				!summary ||
				summary.checks?.some(
					(check: { id: string; passed: boolean }) =>
						[
							"source_unchanged_during_run",
							"owned_resources_stopped",
							"actual_model_and_effort",
						].includes(check.id) && !check.passed,
				) ||
				summary.wire_requests?.some((wire: { http_status?: number }) =>
					[400, 401, 403, 429].includes(wire.http_status ?? 0),
				) ||
				/authentication|unauthori[sz]ed|credentials|quota|rate.limit|api.key/iu.test(
					JSON.stringify(
						summary.model_calls?.map((call: { error?: unknown }) => call.error),
					),
				);
			const result = {
				label,
				...sample,
				pid: child.pid,
				...exit,
				summary_path: path,
				success: summary?.success ?? null,
				task_outcome: summary?.task_outcome ?? "unknown",
				systemic_stop: systemic,
				elapsed_ms: summary?.elapsed_ms,
				usage: summary?.usage,
				execution_metrics: summary?.execution_metrics,
				failed_checks: summary?.checks?.filter(
					(check: { passed: boolean }) => !check.passed,
				),
				cleanup: summary?.cleanup,
			};
			results.push(result);
			progress({ event: "sample_finished", ...result });
			writeFileSync(
				join(batchRoot, "results.json"),
				JSON.stringify(results, null, 2),
			);
			if (systemic) {
				halted = true;
				progress({
					event: "scheduling_halted",
					label,
					reason:
						"Missing summary or possible provider setup/auth/schema/quota error; preserve this attempt for inspection.",
				});
			}
		}
	}
	progress({
		event: "batch_started",
		runner_pid: process.pid,
		samples: plan.length,
	});
	await Promise.all([worker(), worker()]);
	const final = {
		completed: results.length,
		planned: plan.length,
		halted,
		active_pids: [...active.keys()],
		runner_pid: process.pid,
	};
	progress({ event: "batch_finished", ...final });
	return final;
}

if (import.meta.main) {
	const sourceRoot = argument("--source-root");
	const arm = argument("--arm");
	const models = argument("--models");
	if (!process.argv.includes("--live") || !sourceRoot || !arm || !models)
		throw new Error(
			"Explicit --live --source-root SNAPSHOT --arm UNIQUE_LABEL --models MODEL_ID[,MODEL_ID...] required",
		);
	const result = await runEvaluationBatch({
		sourceRoot,
		arm,
		models: models.split(",").map((model) => model.trim()),
		cases: argument("--cases")?.split(","),
		repeats: !process.argv.includes("--no-repeats"),
	});
	console.log(JSON.stringify(result));
	if (result.halted) process.exitCode = 1;
}
