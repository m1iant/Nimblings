import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { estimateTextTokens } from "../../../modelContext";
import { assertPrivateOutputLocation } from "./resend";
import { assertOnlyPathsDiffer, assertResendableBody, replaceToolResultsExactlyOnce, sha256Text } from "./resendRequest";
import { refusalScenes } from "./toolRefusalScenes";

/** Both inputs are real captures; never manufacture either arm's error or edit any prompt/tool. */
export function prepareRefusalPair(oldText: string, newText: string) {
	const oldBody = assertResendableBody(JSON.parse(oldText)), newBody = assertResendableBody(JSON.parse(newText));
	for (const body of [oldBody, newBody]) for (const item of body.input as Record<string, unknown>[]) {
		if (item.type === "function_call" && (typeof item.name !== "string" || !item.name || /[^a-zA-Z0-9_.-]/.test(item.name)))
			throw new Error("Invalid provider history function name; fix fixture provenance, never hand-edit the captured body");
	}
	const outputs = (body: typeof oldBody) => (body.input as Record<string, unknown>[]).flatMap((item, index) =>
		item.type === "function_call_output" && item.call_id === "refused" ? [{ index, output: item.output }] : []);
	const a = outputs(oldBody), b = outputs(newBody);
	if (a.length !== 1 || b.length !== 1 || typeof a[0]!.output !== "string" || typeof b[0]!.output !== "string") throw new Error("Exactly one refused output required in each capture");
	if (a[0]!.index !== b[0]!.index || a[0]!.output === b[0]!.output) throw new Error("Refusal positions must match and old/new outputs must differ");
	const path = "input." + a[0]!.index + ".output";
	assertOnlyPathsDiffer(oldBody, newBody, [path]);
	const changed = replaceToolResultsExactlyOnce(oldBody, { old_text: a[0]!.output, new_text: b[0]!.output }, ["refused"]);
	const regenerated = JSON.stringify(changed.body);
	if (regenerated !== newText) throw new Error("Exactly-once replacement is not byte-identical to the actual new capture");
	return { oldOutput: a[0]!.output, newOutput: b[0]!.output, path, newBodyText: regenerated,
		oldBytes: Buffer.byteLength(oldText), newBytes: Buffer.byteLength(newText),
		oldEstimatedTokens: estimateTextTokens(oldText), newEstimatedTokens: estimateTextTokens(newText) };
}

/** Writes twelve real A/B pairs and invokes the existing resend in dry-run mode only. */
export function prepareRefusalDryRuns(args: string[]) {
	if (args.includes("--live")) throw new Error("Preparation is offline only; live requires the lead's separate reply.");
	const option = (key: string) => {
		const index = args.indexOf(key), value = args[index + 1];
		if (index < 0 || !value || value.startsWith("--")) throw new Error("Missing " + key);
		return resolve(value);
	};
	const oldRoot = option("--old-dir"), newRoot = option("--new-dir"), output = option("--out"), projectRoot = option("--project-root");
	if (existsSync(output)) throw new Error("Refusing to reuse " + output);
	assertPrivateOutputLocation(output);
	mkdirSync(output, { mode: 0o700 });
	const source = resolve(import.meta.dir, "../../../.."), rows = [];
	for (const [index, scene] of refusalScenes.entries()) {
		const oldFile = join(oldRoot, scene.id, scene.id + ".json"), newFile = join(newRoot, scene.id, scene.id + ".json");
		const oldText = readFileSync(oldFile, "utf8"), newText = readFileSync(newFile, "utf8"), pair = prepareRefusalPair(oldText, newText);
		const summary = JSON.parse(readFileSync(join(newRoot, scene.id, scene.id + "-summary.json"), "utf8"));
		const directory = join(output, scene.id); mkdirSync(directory, { mode: 0o700 });
		const oldOutput = join(directory, "old-output.txt"), newOutput = join(directory, "new-output.txt");
		writeFileSync(oldOutput, pair.oldOutput, { mode: 0o600 }); writeFileSync(newOutput, pair.newOutput, { mode: 0o600 });
		const command = ["src/test/tooling/promptEvaluation/resend.ts", "--body-file", oldFile, "--replace-old", oldOutput, "--replace-new", newOutput,
			"--tool-result-call-id", "refused", "--repeats", "2", "--seed", String(5500 + index), "--ignore-calibration",
			"--judge", join(source, "src/test/tooling/promptEvaluation/judges/toolRefusalScene.ts"), "--project-root", projectRoot,
			"--out", join(directory, "resend")];
		const result = spawnSync(process.execPath, command, { cwd: source, encoding: "utf8", maxBuffer: 4 * 1024 * 1024,
			env: { ...process.env, NIMBLINGS_REFUSAL_SCENE: scene.id, NIMBLINGS_REFUSAL_PROJECT_ROOT: summary.project_root } });
		writeFileSync(join(directory, "dryrun.log"), result.stdout + result.stderr, { mode: 0o600 });
		if (result.error || result.status !== 0) throw new Error(scene.id + " dry run failed; see " + join(directory, "dryrun.log"));
		const regenerated = readFileSync(join(directory, "resend/body-B.json"), "utf8");
		if (regenerated !== newText) throw new Error(scene.id + " resend B differs from actual capture");
		const experiment = JSON.parse(readFileSync(join(directory, "resend/experiment.json"), "utf8"));
		if (!experiment.calibrate || experiment.repeats_per_arm !== 2 || experiment.plan.length !== 4) throw new Error("Unexpected resend plan");
		rows.push({ scene: scene.id, group: scene.group, calls: 5, bytes_A: pair.oldBytes, bytes_B: pair.newBytes,
			estimated_input_tokens: 3 * pair.oldEstimatedTokens + 2 * pair.newEstimatedTokens,
			A_sha256: sha256Text(oldText), B_sha256: sha256Text(regenerated), only_difference: pair.path,
			project_root: summary.project_root, tools: summary.tool_ids, command, plan: experiment.plan });
	}
	const calls = rows.reduce((n, row) => n + row.calls, 0), inputTokens = rows.reduce((n, row) => n + row.estimated_input_tokens, 0);
	const report = { live: false, calls, estimated_input_tokens: inputTokens, estimate_method: "ceil(actual UTF-8 wire body bytes / 4), not provider usage",
		expected_output_tokens: [calls * 500, calls * 3000], expected_elapsed_minutes: [calls * 20 / 60, calls * 60 / 60], rows };
	writeFileSync(join(output, "dryrun-summary.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
	if (calls > 60 || inputTokens > 1500000) throw new Error("Budget gate exceeded; stop and report to the lead");
	return report;
}

if (import.meta.main) {
	const report = prepareRefusalDryRuns(process.argv.slice(2));
	console.log(JSON.stringify({ live: report.live, calls: report.calls, estimated_input_tokens: report.estimated_input_tokens,
		expected_output_tokens: report.expected_output_tokens, expected_elapsed_minutes: report.expected_elapsed_minutes }));
}
