import { withReplayCliHome } from "./replayCliHome";
/** Explicitly scoped alternative proof. See docs/replay/request-diff.md. */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { compareUserMessageExports, writeUserMessageSources, type UserMessageReport } from "../engine/replayUserMessages";
import type { runReplayRequestExportCli } from "./replayRequestExport";
import type { runReplayCli } from "../engine/cli";

type Result = { exit_code: 0 | 1 | 2; message: string; report?: UserMessageReport };
export async function runReplayUserMessagesCli(argv: readonly string[]): Promise<Result> {
	try {
		const mode = argv[0];
		if (mode !== "compare" && mode !== "export") throw new Error("Use export or compare subcommand");
		const options = new Map<string, string>(), scenarios: string[] = [];
		const allowed = mode === "compare" ? ["--before", "--after", "--before-repeat", "--out"]
			: ["--checkout-root", "--input-root", "--out", "--global-config", "--expected-commit", "--scenario"];
		for (let n = 1; n < argv.length; n += 2) {
			const key = argv[n]!, value = argv[n + 1];
			if (!allowed.includes(key) || !value || value.startsWith("--")) throw new Error(`Invalid option: ${key}`);
			if (key === "--scenario") scenarios.push(value);
			else { if (options.has(key)) throw new Error(`Duplicate option: ${key}`); options.set(key, value); }
		}
		const required = (key: string) => { const value = options.get(key); if (!value) throw new Error(`Missing ${key}`); return value; };
		if (mode === "compare") {
			const report = compareUserMessageExports(resolve(required("--before")), resolve(required("--after")), resolve(required("--before-repeat")));
			const out = resolve(required("--out"));
			mkdirSync(out, { recursive: true });
			writeFileSync(join(out, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
			writeFileSync(join(out, "report.md"), ["# User-message segment comparison", "", report.scope, "", `Verdict: ${report.verdict}`, "",
				...report.errors,
				...report.scenarios.flatMap(s => [
					`## ${s.scenario_id}`, "", `${s.request_count} coordinates; ${s.source_count} sources; ${s.item_occurrences} complete items; ${s.empty_segments} empty segments.`,
					`input.answer excluded: ${s.input_answers.map(a => a.action_id).join(", ") || "none"}.`, `SHA256: ${s.segment_sha256}`, "",
					...s.coverage.map(c => `- ${c.action_id} → ${c.anchor}: ${c.occurrences}`),
					...s.findings.map(f => `- ${f.side}: ${f.kind} at ${JSON.stringify(f.coordinate)}${f.action_id ? ` (${f.action_id})` : ""}`), "",
				]),
			].join("\n"));
			return { exit_code: report.verdict === "identical" ? 0 : report.verdict === "different" ? 1 : 2,
				message: `User-message segments: ${report.verdict}. Full requests were NOT compared. ${out}`, report };
		}
		if (scenarios.length === 0) throw new Error("export requires explicit --scenario (repeatable)");
		const checkout = realpathSync(resolve(options.get("--checkout-root") ?? process.cwd()));
		if (realpathSync(process.cwd()) !== checkout) throw new Error("Run export from the selected checkout root (cd first)");
		const inputRoot = resolve(options.get("--input-root") ?? "src/test/data/scenarios");
		const out = resolve(required("--out"));
		const commit = execFileSync("git", ["rev-parse", "--verify", `${options.get("--expected-commit") ?? "HEAD"}^{commit}`], { cwd: checkout, encoding: "utf8" }).trim();
		const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: checkout, encoding: "utf8" }).trim();
		if (commit !== head) throw new Error("Selected checkout is not at --expected-commit");
		// Use that checkout's own exporter and runtime; the current tool only observes
		// the completed product snapshot before the original exporter removes it.
		const exporter = await import(pathToFileURL(join(checkout, "src/test/tooling/replay/commands/replayRequestExport.ts")).href) as { runReplayRequestExportCli: typeof runReplayRequestExportCli };
		const runtime = await import(pathToFileURL(join(checkout, "src/test/tooling/replay/engine/cli.ts")).href) as { runReplayCli: typeof runReplayCli };
		const exportArgs = ["--input-root", inputRoot, "--out", out, "--expected-commit", commit, ...scenarios.flatMap(id => ["--scenario", id])];
		if (options.has("--global-config")) exportArgs.push("--global-config", resolve(options.get("--global-config")!));
		const exported = await exporter.runReplayRequestExportCli(exportArgs, { checkout_root: checkout,
			run_replay: async (...args: Parameters<typeof runReplayCli>) => {
				const terminal = await runtime.runReplayCli(...args);
				if (!terminal.ok || !terminal.artifact_path || !terminal.scenario_id || !terminal.cleanup_validation?.ok) {
					throw new Error(`Strict Replay/cleanup failed: ${JSON.stringify(terminal)}`);
				}
				writeUserMessageSources({ artifact_directory: terminal.artifact_path,
					input_directory: join(inputRoot, terminal.scenario_id), out_directory: join(out, terminal.scenario_id),
					scenario_id: terminal.scenario_id, cleanup_ok: terminal.cleanup_validation.ok });
				return terminal;
			},
		});
		return { exit_code: exported.exit_code, message: exported.message };
	} catch (error) {
		return { exit_code: 2, message: error instanceof Error ? error.message : String(error) };
	}
}

if (import.meta.main) {
	const result = await withReplayCliHome(() => runReplayUserMessagesCli(process.argv.slice(2)));
	console.log(JSON.stringify(result));
	process.exitCode = result.exit_code;
}
