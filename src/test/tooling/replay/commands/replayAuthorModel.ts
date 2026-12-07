import { appendAuthoringModelResponse, configuredAuthoringModel } from "../engine/replayAuthorModel";
import { readFileSync } from "node:fs";
import { ScenarioInputError } from "../engine/scenarioInput";

/** No retry loop, provider subprocess or automatic recording: one exported request, at most one call. */
const args = new Map<string, string>();
const allowed = new Set(["--handoff", "--input-directory", "--max-calls", "--allow-over-60", "--allow-unlimited", "--project-root"]);
try {
	for (let index = 2; index < process.argv.length; index += 2) {
		const key = process.argv[index]!;
		const value = process.argv[index + 1];
		if (!allowed.has(key) || !value || value.startsWith("--") || args.has(key)) throw new Error("Invalid author-model arguments.");
		args.set(key, value);
	}
	const required = (key: string) => { const value = args.get(key); if (!value) throw new Error(`${key} is required.`); return value; };
	if (args.has("--allow-unlimited") && args.get("--allow-unlimited") !== "true") throw new Error("--allow-unlimited requires true.");
	const result = await appendAuthoringModelResponse({
		handoff_path: required("--handoff"), input_directory: required("--input-directory"),
		max_calls: Number(args.get("--max-calls") ?? "60"),
		...(args.has("--allow-over-60") ? { allow_over_60: Number(args.get("--allow-over-60")) } : {}),
		...(args.has("--allow-unlimited") ? { allow_unlimited: true } : {}),
	}, configuredAuthoringModel(required("--project-root"), JSON.parse(readFileSync(required("--handoff"), "utf8")).channel_kind));
	console.log(JSON.stringify(result));
} catch (error) {
	console.error(error instanceof Error ? error.message : "Authoring failed.");
	if (error instanceof ScenarioInputError) console.error(JSON.stringify(error.diagnostics));
	process.exitCode = 1;
}
