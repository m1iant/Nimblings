import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { readCaptureLines, writeRequestCapture, type RequestCaptureEntry } from "./requestCapture";
import { REQUEST_CAPTURE_PENDING, REQUEST_CAPTURE_SCENES } from "./requestCaptureScenes";
import { resetCaptureWorkspace } from "./requestCaptureWorkspace";
import { compareTurnTraces, writeTurnTraceChannels } from "./requestCaptureComparison";

function option(args: string[], name: string): string {
	const index = args.indexOf(name);
	if (index < 0 || !args[index + 1] || args[index + 1]!.startsWith("--")) throw new Error(`Missing ${name}`);
	return args[index + 1]!;
}

export function validateCapture(lines: readonly string[]): RequestCaptureEntry[] {
	if (!lines.length) throw new Error("Empty request capture");
	return lines.map((line, index) => {
		const entry = JSON.parse(line) as RequestCaptureEntry;
		if (entry.seq !== index + 1 || entry.kind !== "model_request" || typeof entry.payload.request_json !== "string") {
			throw new Error(`Invalid or missing capture entry ${index + 1}`);
		}
		JSON.parse(entry.payload.request_json);
		return entry;
	});
}

/** No test functions or fake fixtures are imported into this CLI process. Vitest owns all fixture hooks. */
export function runCapture(args: string[]) {
	if (args.includes("--list")) {
		console.log(JSON.stringify({ scenes: REQUEST_CAPTURE_SCENES, pending: REQUEST_CAPTURE_PENDING }, null, 2));
		return;
	}
	if (args.includes("--compare")) {
		const at = args.indexOf("--compare");
		const left = readCaptureLines(join(option(args, "--compare"), "requests.jsonl"));
		const right = readCaptureLines(join(args[at + 2]!, "requests.jsonl"));
		validateCapture(left); validateCapture(right);
		for (const [directory, lines] of [[args[at + 1], left], [args[at + 2], right]] as const) {
			const manifest = JSON.parse(readFileSync(join(directory!, "manifest.json"), "utf8"));
			if (manifest.format !== 1 || manifest.request_count !== lines.length) throw new Error(`Incomplete manifest: ${directory}`);
		}
		const before = JSON.parse(readFileSync(join(args[at + 1]!, "manifest.json"), "utf8"));
		const after = JSON.parse(readFileSync(join(args[at + 2]!, "manifest.json"), "utf8"));
		if (!before.storage_trace || !after.storage_trace || before.scene.key !== after.scene.key || before.scene.test !== after.scene.test || before.workspace !== after.workspace) throw new Error("Different or incomplete scene baselines");
		const result = compareTurnTraces(args[at + 1]!, args[at + 2]!);
		console.log(JSON.stringify(result, null, 2));
		if (!result.equal) process.exitCode = 1;
		return;
	}
	const key = option(args, "--scene");
	const scene = REQUEST_CAPTURE_SCENES.find(candidate => candidate.key === key);
	if (!scene) throw new Error(`Unknown scene ${key}`);
	const workspace = option(args, "--workspace-root"), output = option(args, "--out");
	if (!isAbsolute(workspace) || !isAbsolute(output) || workspace === output) throw new Error("Distinct absolute workspace and output paths required");
	const within = (parent: string, child: string) => !relative(parent, child).startsWith("..") && !isAbsolute(relative(parent, child));
	if (within(workspace, output)) throw new Error("Capture output must be outside its resettable workspace");
	const repeat = Number(option(args, "--repeat"));
	if (repeat !== 1 && repeat !== 2) throw new Error("--repeat must be 1 or 2");
	const source = resolve(import.meta.dir, "../../../..");
	const insideSource = (path: string) => !relative(source, path).startsWith("..") && !isAbsolute(relative(source, path));
	if (insideSource(workspace) || insideSource(output)) throw new Error("Runtime workspace and output must be outside the source checkout");
	const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" });
	if (git.status !== 0) throw new Error(git.stderr);
	const status = spawnSync("git", ["status", "--porcelain"], { cwd: source, encoding: "utf8" });
	if (status.status !== 0) throw new Error(status.stderr);
	mkdirSync(output, { recursive: true });
	for (let run = 1; run <= repeat; run++) {
		const directory = join(output, `run-${run}`);
		if (existsSync(directory)) throw new Error(`Refusing to overwrite ${directory}`);
		resetCaptureWorkspace(workspace, key);
		mkdirSync(directory);
		const capture = join(directory, "requests.jsonl"), report = join(directory, "vitest.json");
		const result = spawnSync("sh", ["scripts/with-localhost-no-proxy.sh", process.execPath,
			"node_modules/vitest/vitest.mjs", "run", "--config", "src/test/tooling/config/vitest.config.ts", scene.file,
			"--maxWorkers", "1", "--no-file-parallelism", "--testNamePattern", scene.test,
			"--reporter=json", "--outputFile", report], {
			cwd: source, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
			env: { ...process.env, NIMBLINGS_TEST_TIME_SCALE: "10", TMPDIR: workspace,
				NIMBLINGS_TEST_RUN_ID: `turn-request-${key}-${run}`, NIMBLINGS_TEST_OUTPUT_DIR: join(directory, "test-output"),
				NIMBLINGS_TURN_REQUEST_CAPTURE: JSON.stringify({ file: capture, scene: key, workspace_root: workspace, trace: true }) },
		});
		writeFileSync(join(directory, "stdout.log"), result.stdout ?? "");
		writeFileSync(join(directory, "stderr.log"), result.stderr ?? "");
		const mutation = args.includes("--capture-failed-test");
		if (result.error || result.status !== 0 && !mutation) throw new Error(`Scene ${key} run ${run} failed (${result.status}): ${result.error ?? result.stderr}`);
		const tests = JSON.parse(readFileSync(report, "utf8"));
		if (!mutation && (!(tests.numPassedTests > 0) || tests.numFailedTests !== 0 || !tests.success)) throw new Error(`No passing scene tests: ${key}`);
		const executed = tests.numPassedTests + tests.numFailedTests;
		if (!(executed > 0)) throw new Error(`No executed scene tests: ${key}`);
		const records = validateCapture(readCaptureLines(capture));
		writeTurnTraceChannels(directory, executed);
		writeRequestCapture(directory, records, { scene, source_commit: git.stdout.trim(), checkout_dirty: !!status.stdout.trim(), passed_tests: tests.numPassedTests,
			failed_tests: tests.numFailedTests, capture_failed_test: mutation, test_exit: result.status,
			workspace, sequence: "local-request-plus-read-only-trace-boundaries", storage_trace: true, pending: REQUEST_CAPTURE_PENDING });
	}
	if (repeat === 2) {
		const result = compareTurnTraces(join(output, "run-1"), join(output, "run-2"));
		writeFileSync(join(output, "comparison.json"), JSON.stringify({ scene: key, ...result }, null, 2) + "\n");
		console.log(JSON.stringify({ scene: key, equal: result.equal, restricted: "restricted" in result ? result.restricted : [], channel: result.channel, first_difference: result.difference?.path }));
		if (!result.equal) process.exitCode = 1;
	}
}

if (import.meta.main) runCapture(process.argv.slice(2));
