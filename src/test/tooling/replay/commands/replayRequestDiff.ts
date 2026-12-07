/**
 * `replay:requests:diff` — exports the model requests of the same frozen inputs
 * at two commits, each with that commit's own exporter, and compares them.
 *
 * Usage:
 *   D=$(mktemp -d)
 *   bun run replay:requests:export -- --write-fixtures "$D/inputs"
 *   bun run replay:requests:diff -- --before <commit> --after <commit> \
 *     --input-root "$D/inputs" --scenario request-captain-ainode --scenario request-teammate \
 *     --out "$D/report"
 *
 * `--write-fixtures` writes every focused sample (REPLAY_REQUEST_FIXTURES), each
 * under a fixed request fixture ID; list one `--scenario` per sample to compare.
 *
 * Options: --scenario (repeatable; default all registered Scenarios),
 * --input-root (default src/test/data/scenarios of this tree), --global-config,
 * --out (required), --no-noise-check, --timeout-ms (per export).
 *
 * Each side runs in a temporary detached git worktree created by this run.
 * Cleanup removes only the exact paths this run created, after its child
 * processes have exited. Each checkout has an `owner.json` beside it (pid,
 * start time, tool commit). To clean a leftover by hand: find it with
 * `git worktree list`, read the `owner.json` next to it, confirm that process
 * is gone (`ps -p <pid>`), then `git worktree remove --force <path>`. Never
 * remove a checkout without an owner file or whose process is still running.
 *
 * The comparison covers the complete ModelRequest handed to the model adapter;
 * the provider wire serialization below it is not compared.
 */
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

import {
	diffReplayRequestExports,
	readReplayRequestExport,
	renderReplayRequestDiffMarkdown,
	type ReplayRequestDiffReport,
	type ReplayRequestExport,
} from "../engine/replayRequestDiff";
import { REPLAY_REQUEST_FIXTURES } from "../engine/replayRequestSampleInputs";
import { DEFAULT_SCENARIO_IDS } from "../engine/scenarioInput";
import { runtimeReferenceManifestPath } from "../engine/runtimeReferenceManifest";

export const REPLAY_REQUEST_EXPORT_SCRIPT = "replay:requests:export";

export type ReplayRequestDiffCliResult = Readonly<{
	exit_code: 0 | 1 | 2;
	message: string;
	report?: ReplayRequestDiffReport;
	commits?: Readonly<{
		tool: string | null;
		tool_dirty: boolean | null;
		before: string;
		after: string;
	}>;
}>;

type DiffOptions = {
	before?: string;
	after?: string;
	scenarios: string[];
	inputRoot?: string;
	globalConfig?: string;
	out?: string;
	noiseCheck: boolean;
	timeoutMs?: number;
};

function parseDiffOptions(argv: readonly string[]): DiffOptions {
	const options: DiffOptions = { scenarios: [], noiseCheck: true };
	for (let index = 0; index < argv.length; index += 1) {
		const key = argv[index]!;
		if (key === "--no-noise-check") {
			options.noiseCheck = false;
			continue;
		}
		const value = argv[index + 1];
		index += 1;
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}.`);
		if (key === "--before") options.before = value;
		else if (key === "--after") options.after = value;
		else if (key === "--scenario") options.scenarios.push(value);
		else if (key === "--input-root") options.inputRoot = resolve(value);
		else if (key === "--global-config") options.globalConfig = resolve(value);
		else if (key === "--out") options.out = resolve(value);
		else if (key === "--timeout-ms") options.timeoutMs = Number.parseInt(value, 10);
		else throw new Error(`Unknown argument ${key}.`);
	}
	return options;
}

export async function runReplayRequestDiffCli(
	argv: readonly string[],
	dependencies: Readonly<{
		/** Git repository whose commits are compared; defaults to the current directory. */
		repo_root?: string;
		/** Tree that runs this command (node_modules, bun.lock, default inputs). */
		tool_root?: string;
		signal?: AbortSignal;
	}> = {},
): Promise<ReplayRequestDiffCliResult> {
	let options: DiffOptions;
	try {
		options = parseDiffOptions(argv);
	} catch (error) {
		return { exit_code: 2, message: errorText(error) };
	}
	if (!options.before || !options.after || !options.out) {
		return { exit_code: 2, message: "--before, --after and --out are required." };
	}
	const repoRoot = dependencies.repo_root ?? process.cwd();
	const toolRoot = dependencies.tool_root ?? process.cwd();
	const scenarios = options.scenarios.length > 0 ? options.scenarios : [...DEFAULT_SCENARIO_IDS];
	const inputRoot = options.inputRoot ?? join(toolRoot, "src/test/data/scenarios");
	const started = new Date().toISOString();

	let before: string;
	let after: string;
	try {
		before = git(repoRoot, ["rev-parse", "--verify", `${options.before}^{commit}`]);
		after = git(repoRoot, ["rev-parse", "--verify", `${options.after}^{commit}`]);
	} catch (error) {
		return { exit_code: 2, message: `Cannot resolve the commits: ${errorText(error)}` };
	}
	const tool = tryGit(toolRoot, ["rev-parse", "HEAD"]);
	const toolStatus = tryGit(toolRoot, ["status", "--porcelain"]);
	const commits = Object.freeze({
		tool,
		tool_dirty: toolStatus === null ? null : toolStatus.length > 0,
		before,
		after,
	});

	const workRoot = mkdtempSync(join(tmpdir(), "nimblings-request-diff-"));
	const created: string[] = [];
	try {
		// Freeze the inputs and the global config once; both sides read these copies.
		const frozenInputs = join(workRoot, "inputs");
		let needsProjectPlaywright = false;
		for (const id of scenarios) {
			const source = join(inputRoot, id);
			if (!existsSync(source)) {
				const hint = options.scenarios.length === 0
					? " Without --scenario every registered Scenario ID is compared; pass one --scenario per input directory you have (for the focused samples, one per sample)."
					: "";
				return { exit_code: 2, message: `Missing Scenario input: ${source}.${hint}`, commits };
			}
			cpSync(source, join(frozenInputs, id), { recursive: true });
			// The loader reads this sibling, not a file inside the Scenario directory.
			const references = runtimeReferenceManifestPath(source);
			if (existsSync(references)) cpSync(references, runtimeReferenceManifestPath(join(frozenInputs, id)));
			const scenario = JSON.parse(readFileSync(join(frozenInputs, id, "scenario.json"), "utf8"));
			needsProjectPlaywright ||= scenario.resource_policy?.browser_runtime === "project_playwright";
		}
		const inputDigest = digestDirectory(frozenInputs);
		// Module resolution walks up from each checkout to this shared link, so the checkouts stay clean.
		symlinkSync(join(toolRoot, "node_modules"), join(workRoot, "node_modules"));
		const configPath = join(workRoot, "global-config.json");
		writeFileSync(configPath, options.globalConfig ? readFileSync(options.globalConfig, "utf8") : "{}\n", "utf8");

		// Both sides run with this tree's node_modules, so their lock files must match it.
		const toolLock = readFileSync(join(toolRoot, "bun.lock"), "utf8");
		for (const [label, commit] of [["before", before], ["after", after]] as const) {
			const lock = tryGit(repoRoot, ["show", `${commit}:bun.lock`], false);
			if (lock !== toolLock) {
				return {
					exit_code: 2,
					message: `Not comparable: the ${label} commit's bun.lock differs from the tool tree's; dependencies cannot be shared.`,
					commits,
				};
			}
		}

		const checkout = async (label: string, commit: string): Promise<string> => {
			const path = join(workRoot, `checkout-${label}`);
			// Record the exact path before creating it, so a partly created checkout is still cleaned.
			created.push(path);
			git(repoRoot, ["worktree", "add", "--detach", path, commit]);
			writeFileSync(
				join(workRoot, `checkout-${label}.owner.json`),
				`${JSON.stringify({ pid: process.pid, started_at: started, tool_commit: tool, checkout: path }, null, 2)}\n`,
				"utf8",
			);
			const scripts = (JSON.parse(readFileSync(join(path, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
			if (!scripts[REPLAY_REQUEST_EXPORT_SCRIPT]) {
				throw new NotComparableError(`Commit ${commit} has no request exporter (package script ${REPLAY_REQUEST_EXPORT_SCRIPT}); it cannot be compared.`);
			}
			if (needsProjectPlaywright) {
				// Resource supervision requires real package directories inside the checkout.
				// Prepare them before the child starts resolving modules; other dependencies
				// still use the shared link, and the identical lock check above still applies.
				const require = createRequire(join(toolRoot, "package.json"));
				for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
					cpSync(dirname(require.resolve(`${name}/package.json`)), join(path, "node_modules", name), {
						recursive: true,
						dereference: true,
					});
				}
			}
			return path;
		};
		const exportAt = async (path: string, commit: string, out: string): Promise<ReplayRequestExport> => {
			const args = [
				"run", REPLAY_REQUEST_EXPORT_SCRIPT, "--",
				"--out", out,
				"--input-root", frozenInputs,
				"--global-config", configPath,
				"--expected-commit", commit,
				...scenarios.flatMap((id) => ["--scenario", id]),
			];
			await runChild(process.execPath, args, path, options.timeoutMs, dependencies.signal, join(workRoot, `${out.split("/").pop()}.log`));
			if (digestDirectory(frozenInputs) !== inputDigest) {
				throw new NotComparableError("The frozen inputs changed while a side was running.");
			}
			const exported = readReplayRequestExport(out);
			for (const scenario of exported.scenarios.values()) {
				if (scenario.manifest.actual_commit !== commit) {
					throw new NotComparableError(`${scenario.scenario_id}: the export ran at ${String(scenario.manifest.actual_commit)}, expected ${commit}.`);
				}
				if (scenario.manifest.checkout_dirty !== false) {
					throw new NotComparableError(`${scenario.scenario_id}: the ${commit} checkout was not clean while exporting.`);
				}
			}
			return exported;
		};

		const beforePath = await checkout("before", before);
		const afterPath = await checkout("after", after);
		const beforeExport = await exportAt(beforePath, before, join(workRoot, "export-before"));
		const afterExport = await exportAt(afterPath, after, join(workRoot, "export-after"));
		const repeatExport = options.noiseCheck
			? await exportAt(beforePath, before, join(workRoot, "export-before-repeat"))
			: undefined;
		const report = diffReplayRequestExports(beforeExport, afterExport, repeatExport ? { before_repeat: repeatExport } : {});
		mkdirSync(options.out, { recursive: true });
		const header = [
			`tool commit: ${tool ?? "unknown"}${commits.tool_dirty ? " (with uncommitted changes)" : ""}`,
			`before: ${options.before} = ${before}`,
			`after: ${options.after} = ${after}`,
			`inputs: ${inputRoot} (frozen copy sha256 ${inputDigest})`,
			describeInputs(frozenInputs, scenarios),
			`bun.lock: identical on both sides and in the tool tree`,
			`noise check: ${options.noiseCheck ? "before commit exported twice" : "off"}`,
			"compared: the complete ModelRequest handed to the model adapter; provider wire serialization is not compared",
		];
		writeFileSync(join(options.out, "report.json"), `${JSON.stringify({ commits, header, report }, null, 2)}\n`, "utf8");
		writeFileSync(join(options.out, "report.md"), renderReplayRequestDiffMarkdown(report, header), "utf8");
		for (const name of ["export-before", "export-after", "export-before-repeat"]) {
			if (existsSync(join(workRoot, name))) cpSync(join(workRoot, name), join(options.out, name), { recursive: true });
		}
		return {
			exit_code: report.verdict === "identical" ? 0 : report.verdict === "different" ? 1 : 2,
			message: `Verdict: ${report.verdict}. Report: ${join(options.out, "report.md")}`,
			report,
			commits,
		};
	} catch (error) {
		return {
			exit_code: 2,
			message: error instanceof NotComparableError ? `Not comparable: ${error.message}` : errorText(error),
			commits,
		};
	} finally {
		// Children have exited (runChild waits for exit even on abort). Remove only what this run created.
		for (const path of created) {
			try {
				git(repoRoot, ["worktree", "remove", "--force", path]);
			} catch {}
		}
		rmSync(workRoot, { recursive: true, force: true });
	}
}

class NotComparableError extends Error {}

function runChild(
	command: string,
	args: readonly string[],
	cwd: string,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	logPath: string,
): Promise<void> {
	return new Promise((resolvePromise, reject) => {
		if (signal?.aborted) {
			reject(new Error("Cancelled before the export started."));
			return;
		}
		const env = { ...process.env };
		for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) delete env[key];
		env.NO_PROXY = "localhost,127.0.0.1,::1";
		env.no_proxy = env.NO_PROXY;
		const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
		const output: Buffer[] = [];
		child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => output.push(chunk));
		let reason: string | undefined;
		const stop = (why: string) => {
			reason ??= why;
			child.kill("SIGTERM");
		};
		const onAbort = () => stop("cancelled");
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = timeoutMs ? setTimeout(() => stop(`timed out after ${timeoutMs} ms`), timeoutMs) : undefined;
		child.once("error", (error) => {
			signal?.removeEventListener("abort", onAbort);
			if (timer) clearTimeout(timer);
			reject(error);
		});
		child.once("exit", (code) => {
			signal?.removeEventListener("abort", onAbort);
			if (timer) clearTimeout(timer);
			writeFileSync(logPath, Buffer.concat(output));
			if (reason) reject(new Error(`Export ${reason}.`));
			else if (code !== 0) reject(new Error(`Export exited with ${code}: ${Buffer.concat(output).toString("utf8").slice(-2000)}`));
			else resolvePromise();
		});
	});
}

function git(cwd: string, args: readonly string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function tryGit(cwd: string, args: readonly string[], trim = true): string | null {
	try {
		const output = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		return trim ? output.trim() : output;
	} catch {
		return null;
	}
}

function digestDirectory(root: string): string {
	const hash = createHash("sha256");
	const walk = (directory: string, prefix: string) => {
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
			const path = join(directory, entry.name);
			if (entry.isDirectory()) walk(path, `${prefix}${entry.name}/`);
			else {
				hash.update(`${prefix}${entry.name}\0`);
				hash.update(readFileSync(path));
				hash.update("\0");
			}
		}
	};
	walk(root, "");
	return hash.digest("hex");
}

/** Says which frozen inputs are focused samples written by `--write-fixtures` (byte for byte) and which are as given. */
function describeInputs(frozenInputs: string, scenarios: readonly string[]): string {
	const samples = new Map<string, string>();
	for (const id of scenarios) {
		const fixture = REPLAY_REQUEST_FIXTURES.find((candidate) => candidate.scenario_id === id);
		if (!fixture) continue;
		const documents = fixture.documents();
		try {
			if (
				readFileSync(join(frozenInputs, id, "scenario.json"), "utf8") === documents.scenario_json &&
				readFileSync(join(frozenInputs, id, "conversation.jsonl"), "utf8") === documents.conversation_jsonl
			) {
				samples.set(id, fixture.sample);
			}
		} catch {}
	}
	const named = scenarios.filter((id) => samples.has(id)).map((id) => `${id} = sample "${samples.get(id)}"`);
	if (named.length === scenarios.length) {
		return `input kind: focused samples (replay:requests:export -- --write-fixtures) under fixed request fixture IDs, not the formal Scenarios: ${named.join("; ")}`;
	}
	if (named.length === 0) return "input kind: Scenario inputs as given (not the focused samples)";
	return `input kind: focused samples under fixed request fixture IDs for ${named.join("; ")}; the others as given`;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) {
	const controller = new AbortController();
	process.once("SIGINT", () => controller.abort());
	process.once("SIGTERM", () => controller.abort());
	const result = await runReplayRequestDiffCli(process.argv.slice(2), { signal: controller.signal });
	console.log(JSON.stringify({ exit_code: result.exit_code, message: result.message, commits: result.commits }));
	process.exitCode = result.exit_code;
}
