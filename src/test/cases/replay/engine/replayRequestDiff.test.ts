import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runReplayRequestDiffCli } from "../../../tooling/replay/commands/replayRequestDiff";
import {
	diffReplayRequestExports,
	readReplayRequestExport,
	renderReplayRequestDiffMarkdown,
	type ReplayRequestDiffReport,
} from "../../../tooling/replay/engine/replayRequestDiff";
import { REPLAY_REQUEST_EXPORT_FORMAT_VERSION, type ReplayRequestExportLine, type ReplayRequestExportManifest } from "../../../tooling/replay/engine/replayRequestExport";
import { REPLAY_REQUEST_FIXTURES, writeReplayRequestFixtures, TURN_LOOP_REQUEST_FIXTURES, writeTurnLoopRequestFixtures } from "../../../tooling/replay/engine/replayRequestSampleInputs";
import { TURN_LOOP_REQUEST_FIXTURE_IDS } from "../../../tooling/replay/engine/replayRequestFixtureIds";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { runtimeReferenceManifestPath } from "../../../tooling/replay/engine/runtimeReferenceManifest";
import { DEFAULT_SCENARIO_IDS } from "../../../tooling/replay/engine/scenarioInput";
import { testTime } from "../../../support/common/testTime";
import { TURN_LOOP_REPLAY_REPRODUCERS, TURN_LOOP_REPLAY_RESTRICTIONS, turnLoopMixedDocuments } from "../../../tooling/replay/engine/replayTurnLoopRequestSamples";

const roots = new Set<string>();
const scenarioId = "example-3-parallel-audit";
const sampleIds = REPLAY_REQUEST_FIXTURES.map((fixture) => fixture.scenario_id);

it("writes turn-loop samples in separate roots and explicitly records restricted Replay paths", () => {
	const root = tempRoot("turn-loop-inputs");
	expect(REPLAY_REQUEST_FIXTURES).toHaveLength(5);
	expect(writeTurnLoopRequestFixtures(root)).toEqual(TURN_LOOP_REQUEST_FIXTURES.map(fixture => fixture.sample));
	expect(new Set(TURN_LOOP_REQUEST_FIXTURES.map(fixture => fixture.sample)).size).toBe(TURN_LOOP_REQUEST_FIXTURES.length);
	for (const fixture of TURN_LOOP_REQUEST_FIXTURES) {
		const directory = join(root, fixture.sample, fixture.scenario_id);
		const scenario = readFileSync(join(directory, "scenario.json"), "utf8");
		const conversation = readFileSync(join(directory, "conversation.jsonl"), "utf8");
		expect(() => parseScenarioInputDocuments(scenario, conversation, "request-comparison")).not.toThrow();
		expect(() => parseScenarioInputDocuments(scenario, conversation)).toThrow();
		const rows = conversation.trim().split("\n").map(line => JSON.parse(line));
		if (!fixture.sample.includes("-mixed-")) continue;
		const mixed = rows.find(row => row.entry_id.includes("-mixed-"));
		expect(mixed.tool_calls).toHaveLength(2);
		const corrected = rows.find(row => row.channel_id === mixed.channel_id && row.turn_ordinal === mixed.turn_ordinal && row.call_ordinal === mixed.call_ordinal + 1);
		expect(corrected).toBeDefined();
	}
	expect(TURN_LOOP_REQUEST_FIXTURES.map(fixture => fixture.sample)).toEqual(["captain-forced-compaction", "node-forced-compaction"]);
	expect(TURN_LOOP_REPLAY_REPRODUCERS).toHaveLength(6);
	expect([...TURN_LOOP_REQUEST_FIXTURES, ...TURN_LOOP_REPLAY_REPRODUCERS].map(fixture => fixture.scenario_id)).toEqual([...TURN_LOOP_REQUEST_FIXTURE_IDS]);
	expect(() => turnLoopMixedDocuments("captain", "graph")).toThrow("CAPTAIN_RESPONSE_SHAPE");
	expect(JSON.parse(readFileSync(join(root, "restrictions.json"), "utf8"))).toEqual(TURN_LOOP_REPLAY_RESTRICTIONS);
});

function tempRoot(label: string) {
	const root = mkdtempSync(join(tmpdir(), `nimblings-request-diff-test-${label}-`));
	roots.add(root);
	return root;
}

afterEach(() => {
	for (const root of roots) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
	}
	roots.clear();
});

function request(text = "Alpha") {
	return {
		input: [{ kind: "instruction", layer: "base_instructions", text, provenance: { component: "system" } }],
		tools: [{ id: "tool:first" }, { id: "tool:second" }],
		provenance: { actor_id: "<actor:root>" },
		metadata: { other_actor_id: "<actor:worker>" },
	};
}

function line(call = 1, text = "Alpha"): ReplayRequestExportLine {
	return {
		coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: call },
		route_status: "claimed", failure_code: null, unrouted_reason: null, request: request(text),
	};
}

function manifest(count: number, overrides: Partial<ReplayRequestExportManifest> = {}): ReplayRequestExportManifest {
	return {
		format_version: REPLAY_REQUEST_EXPORT_FORMAT_VERSION, scenario_id: scenarioId,
		input_sha256: { scenario_json: "scenario-digest", conversation_jsonl: "conversation-digest" },
		global_config_sha256: "config-digest", expected_commit: "fixture-commit", actual_commit: "fixture-commit", checkout_dirty: false,
		runtime: { bun: process.versions.bun ?? "unknown", arch: process.arch },
		terminal: { status: "completed", phase: "completed", failure_code: null },
		request_count: count, complete: true, completeness: [],
		normalization: { rules: [], replacements: {}, unanchored_identities_in_requests: 0, identities_kept_as_in_scenario_input: 0, ambiguous_times_in_requests: 0 },
		...overrides,
	};
}

function writeExport(root: string, name: string, lines: readonly ReplayRequestExportLine[], overrides: Partial<ReplayRequestExportManifest> = {}, id = scenarioId) {
	const directory = join(root, name, id);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest(lines.length, { scenario_id: id, ...overrides })));
	writeFileSync(join(directory, "requests.jsonl"), lines.map((entry) => JSON.stringify(entry)).join("\n") + (lines.length ? "\n" : ""));
	return readReplayRequestExport(join(root, name));
}

function compare(before: readonly ReplayRequestExportLine[], after: readonly ReplayRequestExportLine[], overrides: Partial<ReplayRequestExportManifest> = {}) {
	const root = tempRoot("values");
	return diffReplayRequestExports(writeExport(root, "before", before), writeExport(root, "after", after, overrides));
}

function findings(report: ReplayRequestDiffReport) {
	return report.scenarios.flatMap((scenario) => scenario.findings);
}

describe("model request export comparison", () => {
	it("accepts identical nonempty completed exports", () => {
		expect(compare([line()], [line()])).toMatchObject({ verdict: "identical", not_comparable_reasons: [], scenarios: [{ findings: [] }] });
	});

	it("locates the exact first changed teammate in a system instruction", () => {
		const result = compare([line()], [line(1, "AlpHa")]);
		expect(result.verdict).toBe("different");
		expect(findings(result)).toEqual([expect.objectContaining({
			kind: "request_different", coordinate: line().coordinate,
			differences: [expect.objectContaining({ path: "$.request.input[0].text", kind: "value", first_difference_at: 3, before: "Alpha", after: "AlpHa" })],
		})]);
	});

	it.each([
		{ label: "tool order", path: "$.request.tools[0].id", kind: "value", mutate: (value: ReturnType<typeof request>) => { value.tools.reverse(); } },
		{ label: "input provenance component", path: "$.request.input[0].provenance.component", kind: "value", mutate: (value: ReturnType<typeof request>) => { value.input[0]!.provenance.component = "tool_result"; } },
		{ label: "anchored identity references", path: "$.request.provenance.actor_id", kind: "value", mutate: (value: ReturnType<typeof request>) => {
			[value.provenance.actor_id, value.metadata.other_actor_id] = [value.metadata.other_actor_id, value.provenance.actor_id];
		} },
	])("reports a change to $label", ({ path, kind, mutate }) => {
		const after = line();
		mutate(after.request as ReturnType<typeof request>);
		const report = compare([line()], [after]);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toContainEqual(expect.objectContaining({ kind: "request_different", differences: expect.arrayContaining([expect.objectContaining({ path, kind })]) }));
	});

	it("reports object key order even when every value is unchanged", () => {
		const after = line();
		const { tools, ...rest } = after.request as ReturnType<typeof request>;
		const report = compare([line()], [{ ...after, request: { tools, ...rest } }]);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toContainEqual(expect.objectContaining({ kind: "request_different", differences: [expect.objectContaining({ path: "$.request", kind: "key_order" })] }));
	});

	it.each([
		{ label: "missing", before: [line(), line(2, "Other")], after: [line()], kind: "missing_request" },
		{ label: "extra", before: [line()], after: [line(), line(2, "Other")], kind: "extra_request" },
	])("reports an $label coordinate", ({ before, after, kind }) => {
		const report = compare(before, after);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toEqual([{ kind, coordinate: line(2).coordinate }]);
	});

	it("detects a coordinate swap between two distinct requests", () => {
		const first = line();
		const second = line(2, "Other");
		const report = compare([first, second], [{ ...first, coordinate: second.coordinate }, { ...second, coordinate: first.coordinate }]);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toEqual([
			expect.objectContaining({ kind: "request_different", coordinate: first.coordinate }),
			expect.objectContaining({ kind: "request_different", coordinate: second.coordinate }),
		]);
	});

	it("rejects duplicate coordinates on either side", () => {
		const report = compare([line(), line()], [line(), line()]);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toEqual([
			{ kind: "duplicate_coordinate", side: "before", coordinate: line().coordinate, count: 2 },
			{ kind: "duplicate_coordinate", side: "after", coordinate: line().coordinate, count: 2 },
		]);
	});

	it("reports an unrouted captured request and its reason", () => {
		const report = compare([line()], [{ ...line(), coordinate: null, unrouted_reason: "routes file missing" }]);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toContainEqual({ kind: "unrouted_request", side: "after", count: 1, reasons: ["routes file missing"] });
	});

	it("reports the failed terminal with phase and failure code", () => {
		const report = compare([line()], [line()], { terminal: { status: "failed", phase: "resource_cleanup", failure_code: "cleanup_failed" } });
		expect(report.verdict).toBe("different");
		expect(findings(report)).toEqual([{ kind: "terminal_not_completed", side: "after", status: "failed", phase: "resource_cleanup", failure_code: "cleanup_failed" }]);
	});

	it("reports incomplete evidence even if the request bytes match", () => {
		const report = compare([line()], [line()], { complete: false, completeness: ["product database snapshot missing"] });
		expect(report.verdict).toBe("different");
		expect(findings(report)).toEqual([{ kind: "export_incomplete", side: "after", completeness: ["product database snapshot missing"] }]);
	});

	it.each([
		{ label: "a truncated JSONL", declared: 2, lines: [line()] },
		{ label: "more JSONL rows than declared", declared: 1, lines: [line(), line(2, "Other")] },
		{ label: "a negative request count", declared: -1, lines: [line()] },
		{ label: "a string request count", declared: "2", lines: [line(), line(2, "Other")] },
		{ label: "a fractional request count", declared: 1.5, lines: [line()] },
	].flatMap((example) => (["before", "after"] as const).map((side) => ({ ...example, side }))))(
		"rejects $label on the $side side even when all remaining request bytes match",
		({ declared, lines, side }) => {
			const root = tempRoot("request-count");
			writeExport(root, "before", lines);
			writeExport(root, "after", lines);
			writeFileSync(join(root, side, scenarioId, "manifest.json"), JSON.stringify({
				...manifest(lines.length), request_count: declared,
			}));
			const report = diffReplayRequestExports(readReplayRequestExport(join(root, "before")), readReplayRequestExport(join(root, "after")));
			expect(report.verdict).toBe("different");
			expect(findings(report)).toEqual([{
				kind: "export_incomplete",
				side,
				completeness: [expect.stringContaining(`request_count ${JSON.stringify(declared)}`)],
			}]);
			expect(findings(report)).toContainEqual(expect.objectContaining({
				kind: "export_incomplete", side,
				completeness: [expect.stringContaining(`${lines.length} line(s) in requests.jsonl`)],
			}));
		},
	);

	it("refuses to compare exports written by different export format versions and says so", () => {
		const report = compare([line()], [line()], { format_version: (REPLAY_REQUEST_EXPORT_FORMAT_VERSION - 1) as never });
		expect(report.verdict).toBe("not_comparable");
		expect(report.not_comparable_reasons).toEqual([
			`${scenarioId}: export format version differs (${REPLAY_REQUEST_EXPORT_FORMAT_VERSION} vs ${REPLAY_REQUEST_EXPORT_FORMAT_VERSION - 1})`,
			`${scenarioId}: after export format ${REPLAY_REQUEST_EXPORT_FORMAT_VERSION - 1} is not ${REPLAY_REQUEST_EXPORT_FORMAT_VERSION}`,
		]);
	});

	it("refuses to compare exports of one format version written under different normalization rules", () => {
		const report = compare([line()], [line()], { normalization: { rules: ["another rule"], replacements: {}, unanchored_identities_in_requests: 0, identities_kept_as_in_scenario_input: 0, ambiguous_times_in_requests: 0 } });
		expect(report.verdict).toBe("not_comparable");
		expect(report.not_comparable_reasons).toEqual([`${scenarioId}: normalization rules differ between the two exports`]);
	});

	it("rejects two empty exports rather than accepting vacuous equality", () => {
		const report = compare([], []);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toEqual([{ kind: "no_requests", side: "before" }, { kind: "no_requests", side: "after" }]);
	});

	it.each([
		{ label: "scenario input", overrides: { input_sha256: { scenario_json: "changed", conversation_jsonl: "conversation-digest" } } },
		{ label: "conversation input", overrides: { input_sha256: { scenario_json: "scenario-digest", conversation_jsonl: "changed" } } },
		{ label: "frozen global configuration", overrides: { global_config_sha256: "changed" } },
	])("refuses to compare a changed $label", ({ overrides }) => {
		const report = compare([line()], [line()], overrides);
		expect(report).toMatchObject({ verdict: "not_comparable", scenarios: [] });
		expect(report.not_comparable_reasons).toHaveLength(1);
	});

	it("refuses to compare different Scenario sets", () => {
		const root = tempRoot("sets");
		const report = diffReplayRequestExports(writeExport(root, "before", [line()]), writeExport(root, "after", [line()], {}, "request-captain-ainode"));
		expect(report).toMatchObject({ verdict: "not_comparable", scenarios: [] });
		expect(report.not_comparable_reasons[0]).toContain("Scenario sets differ");
	});

	it("preserves differences between generated-looking strings in ordinary prose", () => {
		const report = compare([line(1, `Keep node_${"a".repeat(32)}.`)], [line(1, `Keep node_${"b".repeat(32)}.`)]);
		expect(report.verdict).toBe("different");
		expect(findings(report)).toContainEqual(expect.objectContaining({ kind: "request_different", differences: [expect.objectContaining({ path: "$.request.input[0].text", kind: "value" })] }));
	});

	it("marks a repeated unstable path while retaining the different verdict", () => {
		const root = tempRoot("noise");
		const report = diffReplayRequestExports(writeExport(root, "before", [line()]), writeExport(root, "after", [line(1, "Changed")]), {
			before_repeat: writeExport(root, "repeat", [line(1, "Noise")]),
		});
		expect(report.verdict).toBe("different");
		expect(findings(report)).toContainEqual(expect.objectContaining({ kind: "request_different", unstable_in_repeat: true }));
	});

	it("lists where two exports of the before commit differ, with both values, even when the verdict is identical", () => {
		const root = tempRoot("noise-place");
		const report = diffReplayRequestExports(writeExport(root, "before", [line(), line(2)]), writeExport(root, "after", [line(), line(2)]), {
			before_repeat: writeExport(root, "repeat", [line(), line(2, "Noise")]),
		});
		expect(report.verdict).toBe("identical");
		expect(report.scenarios[0]!.repeat_differences).toEqual([{
			coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 2 },
			differences: [expect.objectContaining({ kind: "value", before: expect.stringContaining("Alpha"), after: expect.stringContaining("Noise") })],
		}]);
		const markdown = renderReplayRequestDiffMarkdown(report, []);
		expect(markdown).toContain("Two exports of the before commit differ here");
		expect(markdown).toContain("- captain/1/2");
		expect(markdown).toMatch(/ {2}- \$\.request\.[^\n]*Alpha[^\n]*→[^\n]*Noise/u);
	});
});

// Deliberately standalone: this exporter executes no Nimblings product code or network calls.
const fakeExporter = String.raw`
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { realpathSync } from "node:fs";
const options = new Map();
const scenarios = [];
const args = process.argv.slice(2).filter((value) => value !== "--");
for (let i = 0; i < args.length; i += 2) {
  if (args[i] === "--scenario") scenarios.push(args[i + 1]);
  else options.set(args[i], args[i + 1]);
}
const control = JSON.parse(readFileSync("control.json", "utf8"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
writeFileSync(control.marker, JSON.stringify({ cwd: process.cwd(), pid: process.pid, runtime: process.execPath }));
if (control.sleep) await new Promise((resolve) => setTimeout(resolve, 30000));
if (control.exit) process.exit(control.exit);
for (const id of scenarios) {
  if (control.sidecar) {
    const sidecar = join(options.get("--input-root"), id) + ".runtime-references.json";
    const mapping = JSON.parse(readFileSync(sidecar, "utf8"));
    if (mapping.bindings[0].recorded_value !== "process_fixture") throw new Error("missing process mapping");
    if (control.mutateSidecar) writeFileSync(sidecar, JSON.stringify({ ...mapping, changed: true }));
  }
  if (control.browser) {
    const require = createRequire(join(process.cwd(), "package.json"));
    for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
      const packagePath = realpathSync(require.resolve(name + "/package.json"));
      if (!packagePath.startsWith(realpathSync(process.cwd()) + "/node_modules/")) {
        throw new Error("project Playwright resolved outside checkout: " + packagePath);
      }
    }
  }
  const directory = join(options.get("--out"), id);
  mkdirSync(directory, { recursive: true });
  const manifest = {
    format_version: ${REPLAY_REQUEST_EXPORT_FORMAT_VERSION}, scenario_id: id,
    input_sha256: { scenario_json: "scenario-digest", conversation_jsonl: "conversation-digest" },
    global_config_sha256: "config-digest", expected_commit: options.get("--expected-commit"),
    actual_commit: control.wrongCommit ? "incorrect-commit" : git("rev-parse", "HEAD"),
    checkout_dirty: git("status", "--porcelain").length > 0,
    runtime: { bun: process.versions.bun, arch: process.arch },
    terminal: { status: "completed", phase: "completed", failure_code: null },
    request_count: 1, complete: true, completeness: [],
    normalization: { rules: [], replacements: {}, unanchored_identities_in_requests: 0, identities_kept_as_in_scenario_input: 0, ambiguous_times_in_requests: 0 }
  };
  const request = {
    coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
    route_status: "claimed", failure_code: null, unrouted_reason: null,
    request: { input: [{ text: control.text }] }
  };
  writeFileSync(join(directory, "manifest.json"), JSON.stringify(manifest));
  writeFileSync(join(directory, "requests.jsonl"), JSON.stringify(request) + "\n");
}
`;

function repositoryFixture(options: { afterText?: string; exit?: number; sleep?: boolean; wrongCommit?: boolean; missingScript?: boolean; changedLock?: boolean; inputs?: "samples" | "mixed"; sidecar?: boolean; mutateSidecar?: boolean; browser?: boolean } = {}) {
	const root = tempRoot("git");
	const repository = join(root, "repository");
	mkdirSync(repository);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-q");
	git("config", "user.name", "Request diff test");
	git("config", "user.email", "request-diff@example.invalid");
	git("config", "commit.gpgsign", "false");
	git("config", "core.hooksPath", "/dev/null");
	const marker = join(root, "export-started.json");
	const control = { marker, text: "Same request", ...options };
	const packageJson = { scripts: { "replay:requests:export": `${process.execPath} export.ts` } };
	writeFileSync(join(repository, "package.json"), JSON.stringify(packageJson));
	writeFileSync(join(repository, "export.ts"), fakeExporter);
	writeFileSync(join(repository, "control.json"), JSON.stringify(control));
	writeFileSync(join(repository, "bun.lock"), "fixture-lock\n");
	const inputs = join(repository, "inputs", scenarioId);
	mkdirSync(inputs, { recursive: true });
	writeFileSync(join(inputs, "scenario.json"), "{}\n");
	writeFileSync(join(inputs, "conversation.jsonl"), "{}\n");
	if (options.sidecar) writeFileSync(runtimeReferenceManifestPath(inputs), JSON.stringify({
		schema_version: 1, scenario_id: scenarioId, bindings: [{
			kind: "process_ref", recorded_value: "process_fixture",
			source: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "call-shell" },
			result_path: ["structured", "process_ref"],
		}],
	}));
	if (options.browser) {
		writeFileSync(join(inputs, "scenario.json"), JSON.stringify({ resource_policy: { browser_runtime: "project_playwright" } }));
		writeFileSync(join(repository, ".gitignore"), "node_modules/\n");
		for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
			const installed = join(root, "installed", name);
			mkdirSync(installed, { recursive: true });
			writeFileSync(join(installed, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
			const link = join(repository, "node_modules", name);
			mkdirSync(dirname(link), { recursive: true });
			symlinkSync(installed, link);
		}
	}
	if (options.inputs) {
		writeReplayRequestFixtures(join(repository, "inputs"));
		// Mixed: the last sample's directory no longer holds the sample bytes.
		if (options.inputs === "mixed") writeFileSync(join(repository, "inputs", sampleIds.at(-1)!, "scenario.json"), "{}\n");
	}
	const commit = (message: string) => {
		git("add", ".");
		git("commit", "-qm", message);
		return git("rev-parse", "HEAD");
	};
	const before = commit("before request export");
	writeFileSync(join(repository, "revision.txt"), "after\n");
	if (options.afterText !== undefined) {
		writeFileSync(join(repository, "control.json"), JSON.stringify({ ...control, text: options.afterText }));
	}
	if (options.missingScript) writeFileSync(join(repository, "package.json"), JSON.stringify({ scripts: {} }));
	if (options.changedLock) writeFileSync(join(repository, "bun.lock"), "different-lock\n");
	const after = commit("after request export");
	const output = join(root, "report");
	const run = (signal?: AbortSignal, scenarios: readonly string[] = [scenarioId]) => runReplayRequestDiffCli([
		"--before", before, "--after", after, ...scenarios.flatMap((id) => ["--scenario", id]),
		"--input-root", join(repository, "inputs"), "--out", output, "--no-noise-check", "--timeout-ms", String(testTime(5000)),
	], { repo_root: repository, tool_root: repository, signal });
	return { root, repository, marker, before, after, output, git, run };
}

function readMarker(path: string): { cwd: string; pid: number; runtime: string } {
	return JSON.parse(readFileSync(path, "utf8"));
}

function registeredPaths(fixture: ReturnType<typeof repositoryFixture>) {
	return fixture.git("worktree", "list", "--porcelain").split("\n")
		.filter((entry) => entry.startsWith("worktree ")).map((entry) => realpathSync(entry.slice("worktree ".length))).sort();
}

describe("request diff checkout orchestration", () => {
	it("freezes the loader's adjacent runtime reference mapping along with the Scenario", async () => {
		const fixture = repositoryFixture({ sidecar: true });
		const result = await fixture.run();
		expect(result.exit_code, result.message).toBe(0);
		expect(result.report?.verdict).toBe("identical");
	});

	it("includes the adjacent runtime reference mapping in the frozen input digest", async () => {
		const fixture = repositoryFixture({ sidecar: true, mutateSidecar: true });
		const result = await fixture.run();
		expect(result.exit_code).toBe(2);
		expect(result.message).toContain("The frozen inputs changed while a side was running");
	});

	it("prepares real checkout-local Playwright packages before starting an exporter that needs them", async () => {
		const fixture = repositoryFixture({ browser: true });
		const result = await fixture.run();
		expect(result.exit_code, result.message).toBe(0);
		expect(result.report?.verdict).toBe("identical");
		expect(registeredPaths(fixture)).toEqual([realpathSync(fixture.repository)]);
	});

	it("records all three commits and accepts equal requests from distinct commits", async () => {
		const fixture = repositoryFixture();
		const result = await fixture.run();
		expect(result.exit_code, result.message).toBe(0);
		expect(result.report?.verdict).toBe("identical");
		expect(result.commits).toEqual({ before: fixture.before, after: fixture.after, tool: fixture.after, tool_dirty: false });
		expect(registeredPaths(fixture)).toEqual([realpathSync(fixture.repository)]);
		expect(existsSync(dirname(readMarker(fixture.marker).cwd))).toBe(false);
	});

	it("writes a readable report and exits one when the second commit changes requests", async () => {
		const fixture = repositoryFixture({ afterText: "Changed request" });
		const result = await fixture.run();
		expect(result.exit_code, result.message).toBe(1);
		expect(result.report?.verdict).toBe("different");
		const report = readFileSync(join(fixture.output, "report.md"), "utf8");
		expect(report).toContain("request differs at captain/1/1");
		expect(report.split("\n")).toContain("- input kind: Scenario inputs as given (not the focused samples)");
	});

	it("names every focused sample and its fixed fixture ID in the report header", async () => {
		const fixture = repositoryFixture({ inputs: "samples" });
		const result = await fixture.run(undefined, sampleIds);
		expect(result.exit_code, result.message).toBe(0);
		const named = REPLAY_REQUEST_FIXTURES.map((sample) => `${sample.scenario_id} = sample "${sample.sample}"`);
		expect(readFileSync(join(fixture.output, "report.md"), "utf8").split("\n")).toContain(
			`- input kind: focused samples (replay:requests:export -- --write-fixtures) under fixed request fixture IDs, not the formal Scenarios: ${named.join("; ")}`,
		);
	});

	it("tells focused samples from inputs as given when the two are mixed", async () => {
		const fixture = repositoryFixture({ inputs: "mixed" });
		const result = await fixture.run(undefined, sampleIds);
		expect(result.exit_code, result.message).toBe(0);
		const named = REPLAY_REQUEST_FIXTURES.slice(0, -1).map((sample) => `${sample.scenario_id} = sample "${sample.sample}"`);
		expect(readFileSync(join(fixture.output, "report.md"), "utf8").split("\n")).toContain(
			`- input kind: focused samples under fixed request fixture IDs for ${named.join("; ")}; the others as given`,
		);
	});

	it("explains that every registered ID is required when --scenario is left out", async () => {
		const fixture = repositoryFixture({ inputs: "samples" });
		const result = await fixture.run(undefined, []);
		const absent = DEFAULT_SCENARIO_IDS.find((id) => !existsSync(join(fixture.repository, "inputs", id)));
		if (absent === undefined) {
			// Every registered ID has a sample, so the default compares them all.
			expect(result.exit_code, result.message).toBe(0);
			return;
		}
		expect(result.exit_code).toBe(2);
		expect(result.message).toContain(`Missing Scenario input: ${join(fixture.repository, "inputs", absent)}.`);
		expect(result.message).toContain("Without --scenario every registered Scenario ID is compared; pass one --scenario per input directory you have");
		expect(registeredPaths(fixture)).toEqual([realpathSync(fixture.repository)]);
	});

	it.each([
		{ label: "export script", options: { missingScript: true }, message: "no request exporter" },
		{ label: "dependency lock", options: { changedLock: true }, message: "Not comparable" },
		{ label: "actual exporter commit", options: { wrongCommit: true }, message: "incorrect-commit" },
	])("refuses an incompatible $label and exits two", async ({ options, message }) => {
		const fixture = repositoryFixture(options);
		const result = await fixture.run();
		expect(result.exit_code, result.message).toBe(2);
		expect(result.message).toContain(message);
		expect(registeredPaths(fixture)).toEqual([realpathSync(fixture.repository)]);
	});

	it.each(["success", "export failure", "cancellation"] as const)("preserves another registered worktree during %s cleanup", async (outcome) => {
		const fixture = repositoryFixture({ exit: outcome === "export failure" ? 1 : 0, sleep: outcome === "cancellation" });
		const foreignRoot = join(fixture.root, "nimblings-request-diff-other-run");
		const foreignCheckout = join(foreignRoot, "checkout-before");
		mkdirSync(foreignRoot);
		fixture.git("worktree", "add", "--detach", foreignCheckout, fixture.before);
		const owner = join(foreignRoot, "checkout-before.owner.json");
		const ownerText = JSON.stringify({ pid: process.pid, started_at: "2000-01-01T00:00:00Z", checkout: foreignCheckout, run_id: "other-run" });
		writeFileSync(owner, ownerText);
		const registeredBefore = registeredPaths(fixture);
		const controller = new AbortController();
		let pending: ReturnType<typeof fixture.run> | undefined;
		let childPid: number | undefined;
		try {
			pending = fixture.run(controller.signal);
			if (outcome === "cancellation") {
				const deadline = Date.now() + testTime(5000);
				while (!existsSync(fixture.marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
				expect(existsSync(fixture.marker), "fake exporter must start before cancellation").toBe(true);
				childPid = readMarker(fixture.marker).pid;
				controller.abort();
			}
			const result = await pending;
			expect(result.exit_code, result.message).toBe(outcome === "success" ? 0 : 2);
			if (outcome === "cancellation") expect(result.message.toLowerCase()).toContain("cancel");
			expect(registeredPaths(fixture)).toEqual(registeredBefore);
			expect(readFileSync(owner, "utf8")).toBe(ownerText);
			expect(existsSync(join(foreignCheckout, "export.ts"))).toBe(true);
			const marker = readMarker(fixture.marker);
			expect(marker.runtime).toBe(process.execPath);
			expect(existsSync(dirname(marker.cwd))).toBe(false);
			if (childPid) {
				let running = true;
				try { process.kill(childPid, 0); } catch { running = false; }
				expect(running, "cancelled exporter must exit before its checkout is removed").toBe(false);
			}
		} finally {
			controller.abort();
			await pending;
			if (childPid) {
				try { process.kill(childPid, "SIGTERM"); } catch {}
			}
			fixture.git("worktree", "remove", "--force", foreignCheckout);
		}
	}, testTime(15_000));
});
