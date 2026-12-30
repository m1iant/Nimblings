import { withReplayCliHome } from "./replayCliHome";
/**
 * `replay:requests:export` — runs the strict Replay of each selected Scenario
 * with this checkout's own code and writes every model request it sent (see
 * ../engine/replay-request-export.ts for the file format and the
 * normalization rules).
 *
 * Usage:
 *   bun run replay:requests:export -- --write-fixtures <dir>
 *       (writes every focused sample under its fixed request fixture ID)
 *   bun run replay:requests:export -- --out <dir> [--scenario <id>]... [--input-root <dir>]
 *       [--global-config <file>] [--expected-commit <sha>]
 *
 * Host-level inputs are pinned without touching HOME: the product host gets a
 * frozen global config file (default `{}`) and an empty skill home through its
 * own start options.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { runReplayCli } from "../engine/cli";
import { executeReplayAttempt } from "../engine/runtime";
import type { ReplayResourceRuntimeBinding } from "../engine/replayResourceRuntimeBinding";
import {
	createReplayRequestRecorder,
	writeReplayRequestExport,
	type ReplayRequestExportManifest,
} from "../engine/replayRequestExport";
import { REPLAY_REQUEST_FIXTURES, writeReplayRequestFixtures } from "../engine/replayRequestSampleInputs";
import { DEFAULT_SCENARIO_IDS } from "../engine/scenarioInput";

export type ReplayRequestExportCliResult = Readonly<{
	exit_code: 0 | 2;
	message: string;
	manifests: readonly ReplayRequestExportManifest[];
}>;

type ExportOptions = {
	scenarios: string[];
	inputRoot: string;
	out?: string;
	globalConfig?: string;
	expectedCommit?: string;
	writeFixtures?: string;
};

function parseExportOptions(argv: readonly string[]): ExportOptions {
	const options: ExportOptions = {
		scenarios: [],
		inputRoot: resolve("src/test/data/scenarios"),
	};
	for (let index = 0; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}.`);
		if (key === "--scenario") options.scenarios.push(value);
		else if (key === "--input-root") options.inputRoot = resolve(value);
		else if (key === "--out") options.out = resolve(value);
		else if (key === "--global-config") options.globalConfig = resolve(value);
		else if (key === "--expected-commit") options.expectedCommit = value;
		else if (key === "--write-fixtures") options.writeFixtures = resolve(value);
		else throw new Error(`Unknown argument ${key}.`);
	}
	return options;
}

export async function runReplayRequestExportCli(
	argv: readonly string[],
	dependencies: Readonly<{
		/** Focused tests only: replaces the strict Replay entry. */
		run_replay?: typeof runReplayCli;
		/** Directory whose git HEAD is recorded; defaults to the current directory. */
		checkout_root?: string;
	}> = {},
): Promise<ReplayRequestExportCliResult> {
	let options: ExportOptions;
	try {
		options = parseExportOptions(argv);
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error));
	}
	if (options.writeFixtures) {
		writeReplayRequestFixtures(options.writeFixtures);
		const written = REPLAY_REQUEST_FIXTURES.map((fixture) => `${fixture.scenario_id} = sample "${fixture.sample}"`);
		return Object.freeze({
			exit_code: 0,
			message: `Wrote focused samples under fixed request fixture IDs (not the formal Scenarios) in ${options.writeFixtures}: ${written.join("; ")}.`,
			manifests: [],
		});
	}
	if (!options.out) return failure("--out is required.");
	const scenarios = options.scenarios.length > 0 ? options.scenarios : [...DEFAULT_SCENARIO_IDS];
	const checkoutRoot = dependencies.checkout_root ?? process.cwd();
	const commit = readCheckoutCommit(checkoutRoot);
	const runReplay = dependencies.run_replay ?? runReplayCli;
	const workRoot = mkdtempSync(join(tmpdir(), "nimblings-request-export-"));
	const manifests: ReplayRequestExportManifest[] = [];
	try {
		const configText = options.globalConfig ? readFileSync(options.globalConfig, "utf8") : "{}\n";
		const globalConfigPath = join(workRoot, "global-config.json");
		writeFileSync(globalConfigPath, configText, "utf8");
		const skillHome = join(workRoot, "skill-home");
		mkdirSync(skillHome);
		for (const [index, scenarioId] of scenarios.entries()) {
			const recorder = createReplayRequestRecorder();
			const artifactRoot = join(workRoot, `artifacts-${index + 1}`);
			const runId = "request-export";
			let workspacePaths: string[] = [];
			let ownedPaths: ReplayResourceRuntimeBinding["owned_paths"] | undefined;
			let ownedRealpaths: ReplayResourceRuntimeBinding["owned_paths"] | undefined;
			const terminal = await runReplay("strict", [
				"--scenario", scenarioId,
				"--run-id", runId,
				"--input-root", options.inputRoot,
				"--artifact-root", artifactRoot,
			], {
				inputKind: "request-comparison",
				executeAttempt: async (attempt) => {
					const normalized = attempt as Parameters<typeof executeReplayAttempt>[0];
					const binding = normalized.binding as ReplayResourceRuntimeBinding;
					workspacePaths = [binding.owned_paths.workspace, realpathSync(binding.owned_paths.workspace)];
					ownedPaths = binding.owned_paths;
					ownedRealpaths = Object.fromEntries(Object.entries(ownedPaths).map(([role, path]) => [role, realpathSync(path)])) as ReplayResourceRuntimeBinding["owned_paths"];
					return executeReplayAttempt({
						...normalized,
						test_hooks: { on_model_request: recorder.on_model_request },
						product_isolation: {
							global_config_path: globalConfigPath,
							skill_user_home: skillHome,
						},
					});
				},
			});
			manifests.push(writeReplayRequestExport({
				out_directory: join(options.out, scenarioId),
				scenario_id: scenarioId,
				input_directory: join(options.inputRoot, scenarioId),
				global_config_sha256: createHash("sha256").update(configText, "utf8").digest("hex"),
				expected_commit: options.expectedCommit ?? null,
				actual_commit: commit.head,
				checkout_dirty: commit.dirty,
				terminal: {
					status: terminal.ok ? "completed" : "failed",
					phase: terminal.phase,
					failure_code: terminal.failure_code,
				},
				captured: recorder.captured(),
				artifact_directory: terminal.artifact_path ?? join(artifactRoot, runId, scenarioId),
				workspace_paths: workspacePaths, owned_paths: ownedPaths, owned_realpaths: ownedRealpaths,
			}));
		}
	} catch (error) {
		return failure(error instanceof Error ? error.message : String(error), manifests);
	} finally {
		rmSync(workRoot, { recursive: true, force: true });
	}
	return Object.freeze({
		exit_code: 0,
		message: `Exported ${manifests.length} Scenario(s) to ${options.out}.`,
		manifests: Object.freeze(manifests),
	});
}

function readCheckoutCommit(root: string): { head: string | null; dirty: boolean | null } {
	try {
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
		return { head, dirty: status.trim().length > 0 };
	} catch {
		return { head: null, dirty: null };
	}
}

function failure(
	message: string,
	manifests: readonly ReplayRequestExportManifest[] = [],
): ReplayRequestExportCliResult {
	return Object.freeze({ exit_code: 2, message, manifests: Object.freeze([...manifests]) });
}

if (import.meta.main) {
	const result = await withReplayCliHome(() => runReplayRequestExportCli(process.argv.slice(2)));
	console.log(JSON.stringify({
		exit_code: result.exit_code,
		message: result.message,
		scenarios: result.manifests.map((manifest) => ({
			scenario_id: manifest.scenario_id,
			terminal: manifest.terminal,
			request_count: manifest.request_count,
			complete: manifest.complete,
		})),
	}));
	process.exitCode = result.exit_code;
}
