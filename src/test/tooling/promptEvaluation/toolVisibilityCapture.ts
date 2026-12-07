import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { assertPrivateOutputLocation } from "./resend";
import { refusalScenes } from "./toolRefusalScenes";
import { resetCaptureWorkspace } from "../turnRuntime/requestCaptureWorkspace";

/** Run the fixture through Vitest so it owns its isolated database and clock hooks. No live provider exists in this path. */
export function runVisibilityCapture(args: string[]) {
	if (args.includes("--live")) throw new Error("This command is offline only.");
	const option = (name: string) => {
		const i = args.indexOf(name), value = args[i + 1];
		if (i < 0 || !value || value.startsWith("--")) throw new Error(`Missing ${name}`);
		return value;
	};
	const output = option("--out"), workspace = option("--workspace-root");
	if (!isAbsolute(output) || !isAbsolute(workspace)) throw new Error("Absolute output/workspace paths required.");
	if (existsSync(output)) throw new Error(`Refusing to reuse ${output}`);
	assertPrivateOutputLocation(output); assertPrivateOutputLocation(workspace);
	if (output === workspace || output.startsWith(workspace + "/") || workspace.startsWith(output + "/")) throw new Error("Separate output and workspace roots required.");
	const source = resolve(import.meta.dir, "../../../..");
	const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" });
	if (git.status) throw new Error(git.stderr);
	mkdirSync(output, { mode: 0o700 });
	mkdirSync(workspace, { recursive: true, mode: 0o700 });
	for (const scene of refusalScenes.map(scene => scene.id)) {
		const directory = join(output, scene);
		mkdirSync(directory, { mode: 0o700 });
		const sceneWorkspace = join(workspace, scene);
		resetCaptureWorkspace(sceneWorkspace, `visibility-${scene}`);
		const result = spawnSync("sh", ["scripts/with-localhost-no-proxy.sh", process.execPath, "node_modules/vitest/vitest.mjs", "run",
			"--config", "src/test/tooling/config/vitest.config.ts", "src/test/cases/unit/bun/promptEvaluation/toolVisibilityCapture.test.ts",
			"--maxWorkers", "1", "--no-file-parallelism", "--testNamePattern", `^offline post-refusal provider request capture ${scene}$`], {
			cwd: source, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
			env: { ...process.env, NIMBLINGS_TEST_TIME_SCALE: "10", VITEST_MAX_WORKERS: "1", TMPDIR: sceneWorkspace,
				NIMBLINGS_VISIBILITY_CAPTURE_OUT: directory,
				NIMBLINGS_TURN_REQUEST_CAPTURE: JSON.stringify({ file: join(directory, "trace.jsonl"), scene: `visibility-${scene}`, workspace_root: sceneWorkspace, trace: true }) },
		});
		writeFileSync(join(directory, "run.log"), result.stdout + result.stderr, { mode: 0o600 });
		if (result.error || result.status !== 0) throw new Error(`${scene} capture failed (${result.status}); see ${directory}/run.log`);
	}
	writeFileSync(join(output, "capture.json"), JSON.stringify({ source_commit: git.stdout.trim(), transport: "offline only", scenes: refusalScenes.map(scene => scene.id) }), { mode: 0o600 });
}
if (import.meta.main) runVisibilityCapture(process.argv.slice(2));
