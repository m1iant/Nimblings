import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	attemptFixture,
	designSeedScenario,
} from "../../../support/replay/engine/runtimeHarness.support";
import { runReplayRequestExportCli } from "../../../tooling/replay/commands/replayRequestExport";
import { runReplayCli, type ReplayCliTerminal } from "../../../tooling/replay/engine/cli";
import { executeReplayAttempt } from "../../../tooling/replay/engine/runtime";
import {
	createReplayRequestRecorder,
	writeReplayRequestExport,
	type CapturedReplayRequest,
	type ReplayRequestExportInput,
	type ReplayRequestExportLine,
	UNRECOGNIZED_RENDERING_MARKER,
} from "../../../tooling/replay/engine/replayRequestExport";
import {
	REPLAY_REQUEST_FIXTURES,
	TURN_LOOP_REQUEST_FIXTURES,
	REQUEST_EXPORT_FIXTURE_SCENARIO_ID,
	requestExportCaptainAINodeDocuments,
} from "../../../tooling/replay/engine/replayRequestSampleInputs";
import { TURN_LOOP_REPLAY_REPRODUCERS } from "../../../tooling/replay/engine/replayTurnLoopRequestSamples";
import { claimReplayResourceRuntimeQuiescenceAttestation } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";
import { diffReplayRequestExports, readReplayRequestExport } from "../../../tooling/replay/engine/replayRequestDiff";
import { REPLAY_REQUEST_FIXTURE_IDS } from "../../../tooling/replay/engine/replayRequestFixtureIds";
import { DEFAULT_SCENARIO_IDS, loadScenarioInput, parseScenarioInputDocuments, ScenarioInputError } from "../../../tooling/replay/engine/scenarioInput";
import { testTime } from "../../../support/common/testTime";
import { formatIntrospectionModelText } from "../../../../introspection/modelText";
import { TOOL_EXECUTION_PROMPT } from "../../../../prompts/text";

const temporaryRoots = new Set<string>();

function temporaryRoot(label: string): string {
	const root = mkdtempSync(join(tmpdir(), `nimblings-request-export-test-${label}-`));
	temporaryRoots.add(root);
	return root;
}

afterEach(() => {
	for (const root of temporaryRoots) {
		rmSync(root, { recursive: true, force: true });
		expect(existsSync(root)).toBe(false);
	}
	temporaryRoots.clear();
});

const ids = {
	call: `model_call_${"1".repeat(32)}`,
	operation: `operation_${"2".repeat(32)}`,
	turn: `turn_${"3".repeat(32)}`,
	conversation: `conversation_${"4".repeat(32)}`,
	actor: `actor_${"5".repeat(32)}`,
	flow: `flow_run_${"6".repeat(32)}`,
	node: `node_run_${"7".repeat(32)}`,
	item: `item_${"8".repeat(32)}`,
	tool: `tool_invocation_${"9".repeat(32)}`,
	toolCallItem: `item_${"c".repeat(32)}`,
	otherActor: `actor_${"a".repeat(32)}`,
	authored: `node_${"b".repeat(32)}`,
} as const;

const times = {
	started: "2031-02-03T04:05:06.101Z",
	finished: "2031-02-03T04:05:06.202Z",
	shared: "2031-02-03T04:05:06.303Z",
} as const;

function captured(request: unknown, modelCallId: string = ids.call, sequence = 1): CapturedReplayRequest {
	return {
		sequence,
		model_call_id: modelCallId,
		operation_id: ids.operation,
		request_json: JSON.stringify(request),
	};
}

function captainRoute(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model_call_id: ids.call,
		operation_id: ids.operation,
		channel_id: "captain",
		turn_ordinal: 1,
		call_ordinal: 1,
		turn_id: ids.turn,
		conversation_id: ids.conversation,
		actor_id: ids.actor,
		flow_run_id: ids.flow,
		node_run_id: ids.node,
		route_status: "claimed",
		failure_code: null,
		...overrides,
	};
}

/**
 * Synthetic export-reader input only. conversation_items and tool_invocations use the product's column
 * names for what the exporter reads; runtime_times is not a product table.
 */
function exportFixture({ aliasWorkspace = false } = {}) {
	const root = temporaryRoot("facts");
	const inputs = join(root, "inputs");
	const artifacts = join(root, "artifacts");
	const workspace = join(root, "workspace");
	mkdirSync(inputs);
	mkdirSync(join(artifacts, "product-db"), { recursive: true });
	if (aliasWorkspace) {
		const physical = join(root, "workspace-physical");
		mkdirSync(physical);
		symlinkSync(physical, workspace, "dir");
	} else {
		mkdirSync(workspace);
	}
	writeFileSync(join(inputs, "scenario.json"), JSON.stringify({ authored_node_id: ids.authored }));
	writeFileSync(join(inputs, "conversation.jsonl"), "{}\n");
	const writeRoutes = (routes: readonly Record<string, unknown>[]) => {
		writeFileSync(join(artifacts, "channel-routes.json"), JSON.stringify({ routes }));
	};
	writeRoutes([captainRoute()]);
	const db = new Database(join(artifacts, "product-db", "x.sqlite"));
	try {
		db.exec(`
			CREATE TABLE conversation_items (item_id TEXT, conversation_id TEXT, item_ordinal INTEGER, json_body TEXT);
			CREATE TABLE tool_invocations (tool_invocation_id TEXT, source_tool_call_item_id TEXT);
			CREATE TABLE runtime_times (started_at TEXT, finished_at TEXT);
		`);
		db.query("INSERT INTO conversation_items VALUES (?, ?, ?, NULL)").run(ids.item, ids.conversation, 3);
		db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run(ids.toolCallItem, ids.conversation, 2, JSON.stringify({ model_tool_call_id: "call-tool-authored" }));
		db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(ids.tool, ids.toolCallItem);
		db.query("INSERT INTO runtime_times VALUES (?, ?)").run(times.started, times.finished);
		db.query("INSERT INTO runtime_times VALUES (?, ?)").run(times.shared, times.shared);
	} finally {
		db.close();
	}
	let exports = 0;
	const write = (requests: readonly CapturedReplayRequest[], overrides: Partial<ReplayRequestExportInput> = {}) => {
		const output = join(root, `export-${++exports}`, REQUEST_EXPORT_FIXTURE_SCENARIO_ID);
		const manifest = writeReplayRequestExport({
			out_directory: output,
			scenario_id: REQUEST_EXPORT_FIXTURE_SCENARIO_ID,
			input_directory: inputs,
			global_config_sha256: "frozen-config-hash",
			expected_commit: "fixture-commit",
			actual_commit: "fixture-commit",
			checkout_dirty: false,
			terminal: { status: "completed", phase: "completed", failure_code: null },
			captured: requests,
			artifact_directory: artifacts,
			workspace_paths: [workspace],
			...overrides,
		});
		const text = readFileSync(join(output, "requests.jsonl"), "utf8");
		return {
			manifest,
			text,
			lines: text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as ReplayRequestExportLine),
			output,
		};
	};
	return { root, inputs, artifacts, workspace, writeRoutes, write };
}

describe("actual model request export", () => {
	it("writes byte-identical completed Captain and AINode exports from two real isolated attempts", async () => {
		const root = temporaryRoot("real");
		const inputRoot = join(root, "inputs");
		console.info("Request export test resources", { root, pid: process.pid });
		expect(await runReplayRequestExportCli(["--write-fixtures", inputRoot])).toMatchObject({ exit_code: 0 });
		const outputRoots = [join(root, "first"), join(root, "second")];
		for (const output of outputRoots) {
			const result = await runReplayRequestExportCli([
				"--scenario", REQUEST_EXPORT_FIXTURE_SCENARIO_ID,
				"--input-root", inputRoot,
				"--out", output,
			]);
			expect(result.exit_code, result.message).toBe(0);
			expect(result.manifests).toHaveLength(1);
			expect(result.manifests[0]).toMatchObject({ terminal: { status: "completed" }, complete: true, completeness: [] });
			expect(result.manifests[0]!.request_count).toBeGreaterThan(0);
		}
		const directories = outputRoots.map((output) => join(output, REQUEST_EXPORT_FIXTURE_SCENARIO_ID));
		for (const file of ["requests.jsonl", "manifest.json"]) {
			expect(readFileSync(join(directories[0]!, file)).equals(readFileSync(join(directories[1]!, file))), file).toBe(true);
		}
		const lines = readFileSync(join(directories[0]!, "requests.jsonl"), "utf8")
			.trim().split("\n").map((line) => JSON.parse(line) as ReplayRequestExportLine);
		expect([...new Set(lines.map((line) => line.coordinate?.channel_id))].sort()).toEqual(["captain", "flow-1.worker_1"]);
		expect(lines.map((line) => line.coordinate)).toEqual([
			{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 },
			{ channel_id: "captain", turn_ordinal: 1, call_ordinal: 2 },
			{ channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 },
			{ channel_id: "flow-1.worker_1", turn_ordinal: 1, call_ordinal: 1 },
		]);
		const before = readReplayRequestExport(outputRoots[0]!);
		expect(diffReplayRequestExports(before, readReplayRequestExport(outputRoots[1]!)).verdict).toBe("identical");
		const afterFile = join(directories[1]!, "requests.jsonl");
		const original = readFileSync(afterFile, "utf8");
		type RequestBody = { input: { text?: string }[]; tools: unknown[] };
		try {
			for (const mutation of ["one character", "missing request", "tool order"] as const) {
				const changed = original.trim().split("\n").map((text) => JSON.parse(text) as ReplayRequestExportLine);
				if (mutation === "one character") {
					const item = (changed[0]!.request as RequestBody).input.find((entry) => typeof entry.text === "string" && entry.text.length > 0);
					expect(item, "real request must contain model-visible text").toBeDefined();
					item!.text = `${item!.text![0] === "X" ? "Y" : "X"}${item!.text!.slice(1)}`;
				} else if (mutation === "missing request") {
					changed.shift();
				} else {
					const body = changed.map((entry) => entry.request as RequestBody).find((entry) => entry.tools?.length >= 2);
					expect(body, "real request must offer at least two tools").toBeDefined();
					[body!.tools[0], body!.tools[1]] = [body!.tools[1], body!.tools[0]];
				}
				writeFileSync(afterFile, changed.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
				const report = diffReplayRequestExports(before, readReplayRequestExport(outputRoots[1]!));
				expect(report.verdict, mutation).toBe("different");
				const findings = report.scenarios.flatMap((scenario) => scenario.findings);
				expect(findings).toContainEqual(expect.objectContaining({ kind: mutation === "missing request" ? "missing_request" : "request_different" }));
				if (mutation === "tool order") {
					expect(findings.some((finding) => finding.kind === "request_different" && finding.differences.some((difference) => difference.path.startsWith("$.request.tools[")))).toBe(true);
				}
			}
		} finally {
			writeFileSync(afterFile, original);
		}
	}, testTime(120_000));

	it("captures the exact missing authoring request without changing its waiting terminal", async () => {
		const scenario = designSeedScenario({ acceptance: { required_causal_links: ["response_to_model_call"] } });
		const fixture = await attemptFixture("request-export-authoring", scenario.scenario.scenario_id);
		const configPath = join(fixture.root, "global-config.json");
		const skillHome = join(fixture.root, "skill-home");
		writeFileSync(configPath, "{}\n");
		mkdirSync(skillHome);
		const recorder = createReplayRequestRecorder();
		console.info("Request export authoring resources", { root: fixture.root, port: fixture.port, pid: process.pid });
		try {
			const result = await executeReplayAttempt({
				mode: "authoring",
				run_id: fixture.runId,
				scenario_input: scenario,
				artifact_directory: fixture.artifacts,
				authority: fixture.authority,
				binding: fixture.binding,
				product_isolation: { global_config_path: configPath, skill_user_home: skillHome },
				test_hooks: { on_model_request: recorder.on_model_request },
			});
			expect(result).toMatchObject({
				status: "authoring_waiting_response",
				waiting: { coordinate: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1 } },
			});
			const requests = recorder.captured();
			expect(requests).toHaveLength(1);
			expect(new Set(requests.map((request) => request.model_call_id)).size).toBe(requests.length);
			const routes = JSON.parse(readFileSync(join(fixture.artifacts, "channel-routes.json"), "utf8")) as {
				routes: { model_call_id: string; route_status: string; failure_code: string }[];
			};
			expect(routes.routes).toEqual([
				expect.objectContaining({ model_call_id: requests[0]!.model_call_id, route_status: "missing", failure_code: "RESPONSE_MISSING" }),
			]);
			const actual = JSON.parse(requests[0]!.request_json) as { input: { text?: string }[]; tools: unknown[] };
			expect(actual.input.some((item) => item.text?.includes("Author the first normalized response."))).toBe(true);
			expect(actual.tools.length).toBeGreaterThan(0);
		} finally {
			try {
				await fixture.binding.stop_observation();
				const cleanup = await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
				expect(cleanup).toMatchObject({
					status: "completed", cleanup: { status: "completed", errors: [] },
					ledger: { verified: { process_scope_empty: true, owned_paths_removed: true, ports: [{ port: fixture.port, released: true }] } },
				});
			} finally {
				rmSync(fixture.root, { recursive: true, force: true });
				expect(existsSync(fixture.root)).toBe(false);
			}
		}
	}, testTime(60_000));
});

describe("request export reference normalization", () => {
	it("preserves an own __proto__ schema property through export and locates its changed type", () => {
		const fixture = exportFixture();
		const source = '{"tools":[{"id":"tool:prototype-property","input_schema":{"type":"object","properties":{"__proto__":{"type":"string"}}}}]}';
		const before = fixture.write([captured(JSON.parse(source))]);
		const after = fixture.write([captured(JSON.parse(source.replace('"string"', '"number"')))]);
		for (const [result, type] of [[before, "string"], [after, "number"]] as const) {
			const request = JSON.parse(readFileSync(join(result.output, "requests.jsonl"), "utf8")).request;
			const properties = request.tools[0].input_schema.properties;
			expect(Object.hasOwn(properties, "__proto__")).toBe(true);
			expect(Object.keys(properties)).toEqual(["__proto__"]);
			expect(properties["__proto__"]).toEqual({ type });
			expect(result.manifest).toMatchObject({ complete: true, request_count: 1 });
		}
		const report = diffReplayRequestExports(
			readReplayRequestExport(dirname(before.output)),
			readReplayRequestExport(dirname(after.output)),
		);
		expect(report.verdict).toBe("different");
		expect(report.scenarios.flatMap((scenario) => scenario.findings)).toEqual([
			expect.objectContaining({
				kind: "request_different",
				differences: [{ path: "$.request.tools[0].input_schema.properties.__proto__.type", kind: "value", before: "string", after: "number", first_difference_at: 0 }],
			}),
		]);
	});

	it("normalizes anchored provenance and structured JSON references while preserving key order", () => {
		const fixture = exportFixture();
		const request = {
			provenance: { actor_id: ids.actor, model_call_id: ids.call },
			input: [{ provenance: { ref: ids.item }, text: `{ "tool_invocation_id" : "${ids.tool}", "actor_id": "${ids.actor}" }` }],
			metadata: { node_run_id: ids.node, operation_id: ids.operation },
		};
		const result = fixture.write([captured(request)]);
		expect(result.manifest).toMatchObject({ complete: true, request_count: 1 });
		expect(result.lines[0]!.request).toEqual({
			provenance: { actor_id: "<actor:captain>", model_call_id: "<model_call:captain/1/1>" },
			input: [{ provenance: { ref: "<item:conversation:captain/3>" }, text: '{ "tool_invocation_id" : "<tool_invocation:conversation:captain/2:call-tool-authored>", "actor_id": "<actor:captain>" }' }],
			metadata: { node_run_id: "<node_run:captain/1>", operation_id: "<operation:captain/1/1>" },
		});
		expect(Object.keys(result.lines[0]!.request as object)).toEqual(Object.keys(request));
	});

	it("normalizes labelled JSON, project context, Flow notice header and effective actor policy separately", () => {
		const fixture = exportFixture();
		const request = { input: [
			{ text: `Evidence: {"actor_id":"${ids.actor}", "started_at":"${times.started}"}` },
			{ layer: "session_project_context", text: `Workspace\nProject root: ${fixture.workspace}\nKeep this line.` },
			{ text: `[Runtime notice, not a user message] FlowRun ${ids.flow} finished.\nFlowRun ${ids.flow} is ordinary prose here.` },
			{ provenance: { policy_id: `policy_effective_actor_${ids.actor}_abc123` } },
		] };
		const result = fixture.write([captured(request)]);
		expect(result.lines[0]!.request).toEqual({ input: [
			{ text: 'Evidence: {"actor_id":"<actor:captain>", "started_at":"<time:runtime_times.started_at>"}' },
			{ layer: "session_project_context", text: "Workspace\nProject root: <workspace>\nKeep this line." },
			{ text: `[Runtime notice, not a user message] FlowRun <flow_run:captain/1> finished.\nFlowRun <flow_run:captain/1> is ordinary prose here.` },
			{ provenance: { policy_id: "policy_effective_actor_<actor:captain>_<hash>" } },
		] });
	});

	it("replaces only grounded runtime values in ordinary prose and preserves changes to that prose", () => {
		const fixture = exportFixture();
		const text = `Actor ${ids.actor}; time ${times.started}; path ${fixture.workspace}; localhost:54321.`;
		const first = fixture.write([captured({ input: [{ text }] })]);
		const second = fixture.write([captured({ input: [{ text: text.replace(ids.actor, ids.otherActor) }] })]);
		expect(first.lines[0]!.request).toEqual({ input: [{ text: "Actor <actor:captain>; time <time:runtime_times.started_at>; path <workspace>; localhost:54321." }] });
		expect(first.text).not.toBe(second.text);
	});

	it("preserves authored generated-looking identities even when a route also anchors them", () => {
		const fixture = exportFixture();
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.query("INSERT INTO conversation_items VALUES (?, ?, ?, NULL)").run(ids.authored, ids.conversation, 4);
		} finally {
			db.close();
		}
		fixture.writeRoutes([captainRoute({ node_run_id: ids.authored })]);
		const request = { provenance: { node_run_id: ids.authored }, input: [{ text: JSON.stringify({ node_id: ids.authored }) }] };
		expect(fixture.write([captured(request)]).lines[0]!.request).toEqual(request);
	});

	it("names unique time values by source column and leaves ambiguous cross-column values intact", () => {
		const fixture = exportFixture();
		const result = fixture.write([captured({ metadata: { started_at: times.started, finished_at: times.finished, observed_at: times.shared } })]);
		expect(result.lines[0]!.request).toEqual({ metadata: {
			started_at: "<time:runtime_times.started_at>", finished_at: "<time:runtime_times.finished_at>", observed_at: times.shared,
		} });
		expect(result.manifest.normalization.ambiguous_times_in_requests).toBe(1);
	});

	it("retains a difference when the same time key changes to a different column's source value", () => {
		const fixture = exportFixture();
		const first = fixture.write([captured({ metadata: { started_at: times.started } })]);
		const second = fixture.write([captured({ metadata: { started_at: times.finished } })]);
		expect(first.lines[0]!.request).toEqual({ metadata: { started_at: "<time:runtime_times.started_at>" } });
		expect(second.lines[0]!.request).toEqual({ metadata: { started_at: "<time:runtime_times.finished_at>" } });
		expect(first.text).not.toBe(second.text);
	});

	it("retains an identity-reference swap instead of renumbering by request occurrence", () => {
		const fixture = exportFixture();
		fixture.writeRoutes([
			captainRoute(),
			captainRoute({ model_call_id: "model_call_worker", channel_id: "worker", actor_id: ids.otherActor }),
		]);
		const other = captured({}, "model_call_worker", 2);
		const first = fixture.write([captured({ metadata: { first_actor_id: ids.actor, second_actor_id: ids.otherActor } }), other]);
		const second = fixture.write([captured({ metadata: { first_actor_id: ids.otherActor, second_actor_id: ids.actor } }), other]);
		expect(first.lines[0]!.request).toEqual({ metadata: { first_actor_id: "<actor:captain>", second_actor_id: "<actor:worker>" } });
		expect(second.lines[0]!.request).toEqual({ metadata: { first_actor_id: "<actor:worker>", second_actor_id: "<actor:captain>" } });
		expect(first.text).not.toBe(second.text);
	});

	it("anchors each ToolInvocation by its source tool-call item and keeps a swap of two of them", () => {
		const fixture = exportFixture();
		const secondTool = `tool_invocation_${"d".repeat(32)}`;
		const secondItem = `item_${"e".repeat(32)}`;
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run(secondItem, ids.conversation, 4, JSON.stringify({ model_tool_call_id: "call-tool-second" }));
			db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(secondTool, secondItem);
		} finally {
			db.close();
		}
		const first = fixture.write([captured({ metadata: { first_tool_invocation_id: ids.tool, second_tool_invocation_id: secondTool } })]);
		const second = fixture.write([captured({ metadata: { first_tool_invocation_id: secondTool, second_tool_invocation_id: ids.tool } })]);
		expect(first.lines[0]!.request).toEqual({ metadata: {
			first_tool_invocation_id: "<tool_invocation:conversation:captain/2:call-tool-authored>",
			second_tool_invocation_id: "<tool_invocation:conversation:captain/4:call-tool-second>",
		} });
		expect(first.manifest.normalization.unanchored_identities_in_requests).toBe(0);
		const report = diffReplayRequestExports(readReplayRequestExport(dirname(first.output)), readReplayRequestExport(dirname(second.output)));
		expect(report.verdict).toBe("different");
		expect(report.scenarios[0]!.findings).toContainEqual(expect.objectContaining({ kind: "request_different" }));
	});

	it("keeps a ToolInvocation whose source item has no model tool_call_id and counts it as unanchored", () => {
		const fixture = exportFixture();
		const bareTool = `tool_invocation_${"f".repeat(32)}`;
		const bareItem = `item_${"0".repeat(32)}`;
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run(bareItem, ids.conversation, 5, JSON.stringify({ tool_id: "tool:example" }));
			db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(bareTool, bareItem);
		} finally {
			db.close();
		}
		const result = fixture.write([captured({ metadata: { tool_invocation_id: bareTool } })]);
		expect(result.lines[0]!.request).toEqual({ metadata: { tool_invocation_id: bareTool } });
		expect(result.manifest.normalization.unanchored_identities_in_requests).toBe(1);
	});

	it("gives two calls that reuse one model tool_call_id different placeholders and reports a moved reference", () => {
		const fixture = exportFixture();
		const [first, second] = [`tool_invocation_${"5".repeat(32)}`, `tool_invocation_${"6".repeat(32)}`];
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			for (const [tool, item, ordinal] of [[first, `item_${"5".repeat(32)}`, 6], [second, `item_${"6".repeat(32)}`, 7]] as const) {
				db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run(item, ids.conversation, ordinal, JSON.stringify({ model_tool_call_id: "call-repeated" }));
				db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(tool, item);
			}
		} finally {
			db.close();
		}
		const before = fixture.write([captured({ metadata: { tool_invocation_id: first } })]);
		const after = fixture.write([captured({ metadata: { tool_invocation_id: second } })]);
		expect(before.lines[0]!.request).toEqual({ metadata: { tool_invocation_id: "<tool_invocation:conversation:captain/6:call-repeated>" } });
		expect(after.lines[0]!.request).toEqual({ metadata: { tool_invocation_id: "<tool_invocation:conversation:captain/7:call-repeated>" } });
		const report = diffReplayRequestExports(readReplayRequestExport(dirname(before.output)), readReplayRequestExport(dirname(after.output)));
		expect(report.verdict).toBe("different");
	});

	describe("several conversations and actors on one channel", () => {
		const later = { conversation: `conversation_${"8".repeat(32)}`, actor: `actor_${"9".repeat(32)}` } as const;
		/** Channel worker: Turn 1 in the first conversation, Turn 2 in another (the node run again in a new FlowRun). */
		function twoRunFixture(order: "forward" | "reverse" = "forward") {
			const fixture = exportFixture();
			const routes = [
				captainRoute({ model_call_id: "model_call_w1", channel_id: "worker", turn_ordinal: 1 }),
				captainRoute({ model_call_id: "model_call_w2", channel_id: "worker", turn_ordinal: 2, turn_id: `turn_${"8".repeat(32)}`, conversation_id: later.conversation, actor_id: later.actor }),
			];
			fixture.writeRoutes(order === "forward" ? routes : [...routes].reverse());
			const write = (metadata: Record<string, string>) => fixture.write(order === "forward"
				? [captured({ metadata }, "model_call_w1", 1), captured({}, "model_call_w2", 2)]
				: [captured({}, "model_call_w2", 1), captured({ metadata }, "model_call_w1", 2)]);
			return { fixture, write };
		}
		const firstRequest = (written: ReturnType<ReturnType<typeof twoRunFixture>["write"]>) =>
			written.lines.find((line) => line.coordinate?.turn_ordinal === 1)!.request;

		it("numbers a channel's later conversation and actor in coordinate order", () => {
			const { write } = twoRunFixture();
			const written = write({ first_conversation_id: ids.conversation, later_conversation_id: later.conversation, first_actor_id: ids.actor, later_actor_id: later.actor });
			expect(firstRequest(written)).toEqual({ metadata: {
				first_conversation_id: "<conversation:worker>", later_conversation_id: "<conversation:worker#2>",
				first_actor_id: "<actor:worker>", later_actor_id: "<actor:worker#2>",
			} });
			const diagnostics = JSON.parse(readFileSync(join(written.output, "diagnostics.json"), "utf8")) as { placeholder_collisions: unknown[] };
			expect(diagnostics.placeholder_collisions).toEqual([]);
		});

		it("takes the numbers from coordinates, not from the order routes or requests were written", () => {
			const forward = twoRunFixture("forward").write({ later_conversation_id: later.conversation });
			const reverse = twoRunFixture("reverse").write({ later_conversation_id: later.conversation });
			expect(firstRequest(forward)).toEqual({ metadata: { later_conversation_id: "<conversation:worker#2>" } });
			expect(firstRequest(reverse)).toEqual(firstRequest(forward));
		});

		it("reports a reference moved from a channel's first conversation to its second", () => {
			const { write } = twoRunFixture();
			const before = write({ conversation_id: ids.conversation });
			const after = write({ conversation_id: later.conversation });
			const report = diffReplayRequestExports(readReplayRequestExport(dirname(before.output)), readReplayRequestExport(dirname(after.output)));
			expect(report.verdict).toBe("different");
			expect(report.scenarios[0]!.findings).toContainEqual(expect.objectContaining({
				kind: "request_different",
				differences: [expect.objectContaining({ path: "$.request.metadata.conversation_id" })],
			}));
		});

		it("reports a tool-call reference moved between two Runs whose calls differ only by the conversation number", () => {
			const { fixture } = twoRunFixture();
			const [firstRun, secondRun] = [`tool_invocation_${"a".repeat(32)}`, `tool_invocation_${"b".repeat(32)}`];
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				// One source tool-call item and ToolInvocation in each of the channel's two conversations,
				// with the same item ordinal and the same model tool_call_id.
				for (const [tool, item, conversation] of [
					[firstRun, `item_${"a".repeat(32)}`, ids.conversation],
					[secondRun, `item_${"b".repeat(32)}`, later.conversation],
				] as const) {
					db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run(item, conversation, 5, JSON.stringify({ model_tool_call_id: "call-same" }));
					db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(tool, item);
				}
			} finally {
				db.close();
			}
			// Routes and facts stay the same; only the raw ToolInvocation id each Run's request names changes.
			const write = (inFirstRun: string, inSecondRun: string) => fixture.write([
				captured({ metadata: { tool_invocation_id: inFirstRun } }, "model_call_w1", 1),
				captured({ metadata: { tool_invocation_id: inSecondRun } }, "model_call_w2", 2),
			]);
			const reference = (written: ReturnType<typeof write>, turn: number) =>
				(written.lines.find((line) => line.coordinate?.turn_ordinal === turn)!.request as { metadata: { tool_invocation_id: string } }).metadata.tool_invocation_id;
			const compare = (left: ReturnType<typeof write>, right: ReturnType<typeof write>) =>
				diffReplayRequestExports(readReplayRequestExport(dirname(left.output)), readReplayRequestExport(dirname(right.output)));
			const findingsAt = (report: ReturnType<typeof compare>) => report.scenarios.flatMap((scenario) => scenario.findings)
				.map((finding) => finding.kind === "request_different"
					? `${formatTurn(finding.coordinate)} ${finding.differences.map((difference) => difference.path).join(",")}`
					: finding.kind);
			const formatTurn = (coordinate: { channel_id: string; turn_ordinal: number; call_ordinal: number }) =>
				`${coordinate.channel_id}/${coordinate.turn_ordinal}/${coordinate.call_ordinal}`;

			const own = write(firstRun, secondRun);
			expect(reference(own, 1)).toBe("<tool_invocation:conversation:worker/5:call-same>");
			expect(reference(own, 2)).toBe("<tool_invocation:conversation:worker#2/5:call-same>");

			// The second Run's request now names the first Run's call.
			const moved = write(firstRun, firstRun);
			expect(compare(own, moved).verdict).toBe("different");
			expect(findingsAt(compare(own, moved))).toEqual(["worker/2/1 $.request.metadata.tool_invocation_id"]);

			// Both directions at once.
			const swapped = write(secondRun, firstRun);
			expect(reference(swapped, 1)).toBe("<tool_invocation:conversation:worker#2/5:call-same>");
			expect(reference(swapped, 2)).toBe("<tool_invocation:conversation:worker/5:call-same>");
			expect(findingsAt(compare(own, swapped))).toEqual([
				"worker/1/1 $.request.metadata.tool_invocation_id",
				"worker/2/1 $.request.metadata.tool_invocation_id",
			]);
		});

		it("keeps the first channel's anchor for a conversation shared with a later channel, without using a number", () => {
			const fixture = exportFixture();
			fixture.writeRoutes([
				captainRoute({ model_call_id: "model_call_a", channel_id: "a-first", turn_ordinal: 1 }),
				captainRoute({ model_call_id: "model_call_b1", channel_id: "b-second", turn_ordinal: 1, turn_id: `turn_${"b".repeat(32)}` }),
				captainRoute({ model_call_id: "model_call_b2", channel_id: "b-second", turn_ordinal: 2, turn_id: `turn_${"c".repeat(32)}`, conversation_id: later.conversation, actor_id: later.actor }),
			]);
			const written = fixture.write([
				captured({ metadata: { shared: ids.conversation, own: later.conversation } }, "model_call_a", 1),
				captured({}, "model_call_b1", 2),
				captured({}, "model_call_b2", 3),
			]);
			expect(written.lines.find((line) => line.coordinate?.channel_id === "a-first")!.request).toEqual({
				metadata: { shared: "<conversation:a-first>", own: "<conversation:b-second>" },
			});
			const ids2 = JSON.parse(readFileSync(join(written.output, "diagnostics.json"), "utf8")) as { identities: Record<string, string> };
			expect(ids2.identities[ids.conversation]).toBe("<conversation:a-first>");
			expect(ids2.identities[later.conversation]).toBe("<conversation:b-second>");
		});
	});

	it("replaces neither value when two would share one placeholder, and says where", () => {
		const fixture = exportFixture();
		const otherTurn = `turn_${"7".repeat(32)}`;
		// Two routes at the same channel and Turn with different Turn ids would both be <turn:captain/1>.
		fixture.writeRoutes([captainRoute(), captainRoute({ model_call_id: "model_call_second", call_ordinal: 2, turn_id: otherTurn })]);
		const written = fixture.write([
			captured({ metadata: { first_turn_id: ids.turn, second_turn_id: otherTurn } }),
			captured({}, "model_call_second", 2),
		]);
		expect(written.lines[0]!.request).toEqual({ metadata: { first_turn_id: ids.turn, second_turn_id: otherTurn } });
		const diagnostics = JSON.parse(readFileSync(join(written.output, "diagnostics.json"), "utf8")) as { placeholder_collisions: string[] };
		expect(diagnostics.placeholder_collisions).toEqual([`<turn:captain/1>: ${ids.turn} and ${otherTurn}`]);
		// Kept as they are, the two references still tell apart.
		const swapped = fixture.write([
			captured({ metadata: { first_turn_id: otherTurn, second_turn_id: ids.turn } }),
			captured({}, "model_call_second", 2),
		]);
		const report = diffReplayRequestExports(readReplayRequestExport(dirname(written.output)), readReplayRequestExport(dirname(swapped.output)));
		expect(report.verdict).toBe("different");
	});

	describe("node result identities", () => {
		const results = {
			firstVisitA: `result_${"1".repeat(32)}`,
			secondVisitA: `result_${"2".repeat(32)}`,
			visitB: `result_${"3".repeat(32)}`,
			unanchored: `result_${"4".repeat(32)}`,
		} as const;
		const runs = {
			firstVisitA: `node_run_${"a1".repeat(16)}`,
			secondVisitA: `node_run_${"a2".repeat(16)}`,
			visitB: `node_run_${"b1".repeat(16)}`,
			unanchored: `node_run_${"c1".repeat(16)}`,
		} as const;
		function resultFixture() {
			const fixture = exportFixture();
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("CREATE TABLE node_results (node_result_id TEXT, node_run_id TEXT, text_body TEXT)");
				for (const key of Object.keys(results) as (keyof typeof results)[]) {
					db.query("INSERT INTO node_results VALUES (?, ?, ?)").run(results[key], runs[key], `Result of ${key}.`);
				}
			} finally {
				db.close();
			}
			fixture.writeRoutes([
				captainRoute({ model_call_id: "model_call_a1", channel_id: "node-a", turn_ordinal: 1, node_run_id: runs.firstVisitA }),
				captainRoute({ model_call_id: "model_call_a2", channel_id: "node-a", turn_ordinal: 2, node_run_id: runs.secondVisitA, turn_id: `turn_${"a".repeat(32)}` }),
				captainRoute({ model_call_id: "model_call_b1", channel_id: "node-b", turn_ordinal: 1, node_run_id: runs.visitB, turn_id: `turn_${"b".repeat(32)}` }),
			]);
			// Every route has its request, so the exports are complete; the first carries the reference.
			const request = (ref: string, body = "Result of firstVisitA.") => [
				captured({ input: [{ provenance: { ref }, text: body }] }, "model_call_a1", 1),
				captured({}, "model_call_a2", 2),
				captured({}, "model_call_b1", 3),
			];
			const compare = (left: ReturnType<typeof fixture.write>, right: ReturnType<typeof fixture.write>) =>
				diffReplayRequestExports(readReplayRequestExport(dirname(left.output)), readReplayRequestExport(dirname(right.output)));
			return { fixture, request, compare };
		}

		it("names a node result after the NodeRun visit that produced it", () => {
			const { fixture, request, compare } = resultFixture();
			const first = fixture.write(request(results.firstVisitA));
			expect(first.lines[0]!.request).toEqual({ input: [{ provenance: { ref: "<node_result:node-a/1>" }, text: "Result of firstVisitA." }] });
			expect(first.manifest.normalization.replacements.provenance).toBeGreaterThan(0);
			expect(compare(first, fixture.write(request(results.firstVisitA))).verdict).toBe("identical");
		});

		it.each([
			["another node's result", results.visitB, "<node_result:node-b/1>"],
			["the same node's second visit", results.secondVisitA, "<node_result:node-a/2>"],
		])("reports a reference moved to %s", (ignoredLabel, moved, placeholder) => {
			const { fixture, request, compare } = resultFixture();
			const before = fixture.write(request(results.firstVisitA));
			const after = fixture.write(request(moved));
			expect((after.lines[0]!.request as { input: { provenance: { ref: string } }[] }).input[0]!.provenance.ref).toBe(placeholder);
			const report = compare(before, after);
			expect(report.verdict).toBe("different");
			expect(report.scenarios[0]!.findings).toContainEqual(expect.objectContaining({
				kind: "request_different",
				differences: [expect.objectContaining({ path: "$.request.input[0].provenance.ref" })],
			}));
		});

		it("reports one changed teammate in the result body", () => {
			const { fixture, request, compare } = resultFixture();
			const before = fixture.write(request(results.firstVisitA));
			const after = fixture.write(request(results.firstVisitA, "Result of firstVisitA!"));
			expect(compare(before, after).verdict).toBe("different");
		});

		it("keeps a result whose NodeRun has no anchor and lists it with its source column", () => {
			const { fixture, request } = resultFixture();
			const written = fixture.write(request(results.unanchored));
			expect(written.lines[0]!.request).toEqual({ input: [{ provenance: { ref: results.unanchored }, text: "Result of firstVisitA." }] });
			expect(written.manifest.normalization.unanchored_identities_in_requests).toBe(1);
			const diagnostics = JSON.parse(readFileSync(join(written.output, "diagnostics.json"), "utf8")) as { unanchored_identities_in_requests: unknown[] };
			expect(diagnostics.unanchored_identities_in_requests).toEqual([{ value: results.unanchored, columns: ["node_results.node_result_id"] }]);
		});
	});

	it("lists a known identity kept because the Scenario input has it, apart from unanchored ones", () => {
		const fixture = exportFixture();
		const written = fixture.write([captured({ metadata: { node_id: ids.authored } })]);
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.query("INSERT INTO conversation_items VALUES (?, ?, ?, NULL)").run(ids.authored, ids.conversation, 9);
		} finally {
			db.close();
		}
		const kept = fixture.write([captured({ metadata: { node_id: ids.authored } })]);
		expect(written.manifest.normalization.identities_kept_as_in_scenario_input).toBe(0);
		expect(kept.lines[0]!.request).toEqual({ metadata: { node_id: ids.authored } });
		expect(kept.manifest.normalization).toMatchObject({ identities_kept_as_in_scenario_input: 1, unanchored_identities_in_requests: 0 });
	});

	describe("tool:file.write workspace path slots", () => {
		type WriteOptions = { path: string; argument?: string; bytes?: number; ok?: boolean; diff?: string | null; content?: string; failure?: string };
		/** A tool_result item shaped like a real one (filesystem-file-tools.ts, prompts/text.ts toolResultFollowup). */
		function writeItem(options: WriteOptions) {
			const bytes = options.bytes ?? 7;
			const content = options.content ?? "Hello.\n";
			const diff = options.diff === undefined
				? `Index: ${options.path}\n${"=".repeat(67)}\n--- ${options.path}\tbefore\n+++ ${options.path}\tafter\n@@ -0,0 +1,1 @@\n+Hello.\n`
				: options.diff;
			const ok = options.ok ?? true;
			const sentence = options.failure ?? `Wrote ${bytes} byte(s) to ${options.path}.`;
			const structured: Record<string, unknown> = ok
				? { after_hash: "a2c0", bytes_written: bytes, created: true, ...(diff === null ? {} : { diff_inline: diff }), path: options.path }
				: { exists: true, path: options.path };
			const modelText = ok ? sentence : `Tool execution: {"ok":false}\n${sentence}\n${JSON.stringify(structured)}`;
			return {
				kind: "tool_result",
				tool_result: {
					toolCallId: "call-write-1", toolId: "tool:file.write", ok,
					summary: sentence, modelText, structured,
					...(ok ? {} : { error: { code: "file_exists", message: sentence, retryable: false } }),
					toolArguments: { content, path: options.argument ?? "note-1.txt" },
				},
				text: `Tool: tool:file.write\nTool call id: call-write-1\nok: ${ok}\nSummary: ${sentence}\nStructured: ${JSON.stringify(structured)}\nModel text:\n${modelText}`,
			};
		}
		function writeFixture() {
			const fixture = exportFixture({ aliasWorkspace: true });
			const root = fixture.workspace;
			const real = realpathSync(root);
			const write = (...items: unknown[]) => fixture.write([captured({ input: items })]);
			const compare = (left: ReturnType<typeof write>, right: ReturnType<typeof write>) =>
				diffReplayRequestExports(readReplayRequestExport(dirname(left.output)), readReplayRequestExport(dirname(right.output)));
			const item = (written: ReturnType<typeof write>, index = 0) =>
				(written.lines[0]!.request as { input: ReturnType<typeof writeItem>[] }).input[index]!;
			const kept = (written: ReturnType<typeof write>) =>
				(JSON.parse(readFileSync(join(written.output, "diagnostics.json"), "utf8")) as { workspace_path_slots_kept: string[] }).workspace_path_slots_kept;
			return { fixture, root, real, write, compare, item, kept };
		}

		it("replaces every slot that names the confirmed path and is stable across workspace roots", () => {
			const { root, real, write, compare, item } = writeFixture();
			expect(real).not.toBe(root);
			const first = write(writeItem({ path: `${root}/note-1.txt` }));
			const written = item(first);
			expect(written.tool_result.summary).toBe("Wrote 7 byte(s) to <workspace>/note-1.txt.");
			expect(written.tool_result.modelText).toBe("Wrote 7 byte(s) to <workspace>/note-1.txt.");
			expect(written.tool_result.structured.path).toBe("<workspace>/note-1.txt");
			expect(written.tool_result.structured.diff_inline).toBe(`Index: <workspace>/note-1.txt\n${"=".repeat(67)}\n--- <workspace>/note-1.txt\tbefore\n+++ <workspace>/note-1.txt\tafter\n@@ -0,0 +1,1 @@\n+Hello.\n`);
			expect(written.text).not.toContain(root);
			expect(written.text).toContain("Summary: Wrote 7 byte(s) to <workspace>/note-1.txt.");
			expect(first.manifest.normalization.replacements.workspace_path).toBeGreaterThan(0);
			// Another attempt's workspace under a different root reads the same.
			const other = exportFixture();
			const again = other.write([captured({ input: [writeItem({ path: `${other.workspace}/note-1.txt` })] })]);
			expect(compare(first, again).verdict).toBe("identical");
		});

		it.each([
			["another file", { path: "ROOT/note-2.txt", argument: "note-2.txt" }],
			["a path outside the workspace", { path: "/elsewhere/note-1.txt", argument: "/elsewhere/note-1.txt" }],
			["success turned failure", { path: "ROOT/note-1.txt", ok: false, failure: "File already exists: ROOT/note-1.txt. Pass overwrite: true to replace it, or use tool:file.update for a targeted change." }],
			["a different byte count", { path: "ROOT/note-1.txt", bytes: 8 }],
			["the realpath spelling", { path: "REAL/note-1.txt" }],
		])("reports a write changed to %s", (ignoredLabel, change) => {
			const { root, real, write, compare } = writeFixture();
			const at = (text: string) => text.replaceAll("ROOT", root).replaceAll("REAL", real);
			const before = write(writeItem({ path: `${root}/note-1.txt` }));
			const after = write(writeItem({
				...change,
				path: at(change.path),
				...("argument" in change ? { argument: at(change.argument) } : {}),
				...("failure" in change ? { failure: at(change.failure) } : {}),
			} as WriteOptions));
			expect(compare(before, after).verdict).toBe("different");
		});

		it("confirms the path from the success sentence when the request carries a shortened structured value", () => {
			const { root, write, item, kept, compare } = writeFixture();
			const shortened = (path: string, argument = "note-1.txt") => {
				const full = writeItem({ path, argument });
				return {
					...full,
					tool_result: { ...full.tool_result, structured: { ok: true } },
					text: full.text.replace(/\nStructured: [^\n]*/u, '\nStructured: {"ok":true}'),
				};
			};
			const confirmed = item(write(shortened(`${root}/note-1.txt`)));
			expect(confirmed.tool_result.summary).toBe("Wrote 7 byte(s) to <workspace>/note-1.txt.");
			expect(confirmed.tool_result.structured).toEqual({ ok: true });
			expect(confirmed.text).not.toContain(root);
			// A sentence naming another file than the call's argument is not confirmed, and the change is reported.
			const first = write(shortened(`${root}/note-1.txt`));
			const other = write(shortened(`${root}/note-2.txt`));
			expect(item(other).tool_result.summary).toBe("Wrote 7 byte(s) to <workspace>/note-2.txt.");
			expect(kept(other)).toHaveLength(1);
			expect(compare(first, other).verdict).toBe("different");
		});

		it("uses the success sentence only for the exact shortened success form", () => {
			const { root, write, item, kept } = writeFixture();
			const full = writeItem({ path: `${root}/note-1.txt` });
			const structured = { ok: true, extra: 1 };
			const notShortened = {
				...full,
				tool_result: { ...full.tool_result, structured },
				text: full.text.replace(/\nStructured: [^\n]*/u, `\nStructured: ${JSON.stringify(structured)}`),
			};
			const written = write(notShortened);
			expect(item(written).tool_result.summary).toBe("Wrote 7 byte(s) to <workspace>/note-1.txt.");
			expect(kept(written)).toHaveLength(1);
		});

		it.each([
			["the rendered Model text", (text: string, root: string) => text.replace(`Model text:\nWrote 7 byte(s) to ${root}/note-1.txt.`, "Model text:\nWrote 7 byte(s) to <workspace>/note-1.txt.")],
			["the rendered Summary line", (text: string, root: string) => text.replace(`Summary: Wrote 7 byte(s) to ${root}/note-1.txt.`, "Summary: Wrote 7 byte(s) to <workspace>/note-1.txt.")],
		])("reports a literal placeholder written into %s alone", (ignoredLabel, edit) => {
			const { root, write, compare } = writeFixture();
			const real = writeItem({ path: `${root}/note-1.txt` });
			const literal = { ...real, text: edit(real.text, root) };
			expect(literal.text).not.toBe(real.text);
			expect(compare(write(real), write(literal)).verdict).toBe("different");
		});

		it.each(["summary", "modelText"] as const)("reports a literal placeholder written into %s alone", (field) => {
			const { root, write, compare } = writeFixture();
			const real = writeItem({ path: `${root}/note-1.txt` });
			const literal = { ...real, tool_result: { ...real.tool_result, [field]: "Wrote 7 byte(s) to <workspace>/note-1.txt." } };
			expect(compare(write(real), write(literal)).verdict).toBe("different");
		});

		it.each([
			["quotes the sentence", (sentence: string) => `Example: ${sentence}`],
			["repeats the sentence", (sentence: string) => `${sentence} ${sentence}`],
		])("keeps the prose of a summary that %s and still reports a change inside it", (ignoredLabel, wrap) => {
			const { root, write, compare, item, kept } = writeFixture();
			const variant = (file: string) => {
				const base = writeItem({ path: `${root}/note-1.txt` });
				const summary = wrap(`Wrote 7 byte(s) to ${root}/${file}.`);
				const result = { ...base.tool_result, summary };
				return { ...base, tool_result: result, text: base.text.replace(/^Summary: .*$/mu, `Summary: ${summary}`) };
			};
			const first = write(variant("note-1.txt"));
			expect(item(first).tool_result.summary).toBe(wrap("Wrote 7 byte(s) to <workspace>/note-1.txt."));
			expect(item(first).tool_result.structured.path).toBe("<workspace>/note-1.txt");
			expect(kept(first).some((why) => why.includes("summary is not a whole generator message"))).toBe(true);
			expect(compare(first, write(variant("note-2.txt"))).verdict).toBe("different");
		});

		it("keeps a rendering it does not recognise and still reports a change inside it", () => {
			const { root, write, compare, item, kept } = writeFixture();
			const variant = (extra: string) => {
				const base = writeItem({ path: `${root}/note-1.txt` });
				return { ...base, text: `${base.text}\n${extra}` };
			};
			const first = write(variant("Trailer one"));
			expect(item(first).text).toContain("<workspace>/note-1.txt");
			expect(kept(first).some((why) => why.includes("rendered text is not the product's rendering"))).toBe(true);
			expect(compare(first, write(variant("Trailer two"))).verdict).toBe("different");
		});

		it.each([
			["not a regular file", "Not a regular file: P (a directory or special file)."],
			["file exists", "File already exists: P. Pass overwrite: true to replace it, or use tool:file.update for a targeted change."],
			["hash mismatch", "File hash mismatch for P: the file changed since the hash you supplied. Read it again with tool:file.read to get the current sha256, then retry."],
		])("replaces the path in the %s failure message wherever the product puts it", (ignoredLabel, template) => {
			const { root, write, item } = writeFixture();
			const written = item(write(writeItem({ path: `${root}/note-1.txt`, ok: false, failure: template.replace("P", `${root}/note-1.txt`) })));
			const expected = template.replace("P", "<workspace>/note-1.txt");
			expect(written.tool_result.summary).toBe(expected);
			expect((written.tool_result as { error?: { message: string } }).error!.message).toBe(expected);
			expect(written.tool_result.modelText).toBe(`Tool execution: {"ok":false}\n${expected}\n${JSON.stringify({ exists: true, path: "<workspace>/note-1.txt" })}`);
			expect(written.text).not.toContain(root);
		});

		it.each([
			["a sibling directory that only shares the root as a prefix", (root: string) => ({ path: `${root}-other/a.txt`, argument: `${root}-other/a.txt` }), (root: string) => `${root}-other/a.txt`],
			["an absolute argument inside the workspace", (root: string) => ({ path: `${root}/sub/a.txt`, argument: `${root}/sub/a.txt` }), () => "<workspace>/sub/a.txt"],
			["the workspace root itself", (root: string) => ({ path: root, argument: root }), () => "<workspace>"],
		])("handles %s", (ignoredLabel, options, expected) => {
			const { root, write, item } = writeFixture();
			expect(item(write(writeItem(options(root)))).tool_result.structured.path).toBe(expected(root));
		});

		it("reports a literal placeholder written into the rendered diff body when the path cannot be replaced", () => {
			const { root, write, compare } = writeFixture();
			const path = `${root}/note-1.txt`;
			const diff = `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\tbefore\n+++ ${path}\tafter\n@@ -0,0 +1,1 @@\n+<literal><workspace>\n`;
			// The argument names another file, so the path is kept: both items differ only in the rendered text.
			const real = writeItem({ path, argument: "note-2.txt", diff });
			const edited = { ...real, text: real.text.replace("+<literal><workspace>\\n", "+<workspace>\\n") };
			expect(edited.text).not.toBe(real.text);
			expect(compare(write(real), write(edited)).verdict).toBe("different");
		});

		it("names the realpath spelling apart from the given one", () => {
			const { real, write, item } = writeFixture();
			expect(item(write(writeItem({ path: `${real}/note-1.txt` }))).tool_result.structured.path).toBe("<workspace:realpath>/note-1.txt");
		});

		it("replaces only the owned root in arguments, file text and other output", () => {
			const { root, write } = writeFixture();
			const content = `${root}/note-1.txt\n`;
			const input = (write(
				writeItem({ path: `${root}/note-1.txt`, content }),
				{ kind: "tool_result", tool_result: { toolId: "tool:shell.exec", ok: true, summary: `cwd ${root}` }, text: `stdout: ${root}` },
				{ kind: "history", text: `Please write to ${root}/note-1.txt.` },
			).lines[0]!.request as { input: { text?: string; tool_result?: { summary?: string; toolArguments?: { content?: string } } }[] }).input;
			expect(input[0]!.tool_result!.toolArguments!.content).toBe("<workspace>/note-1.txt\n");
			expect(input[0]!.tool_result!.summary).toBe("Wrote 7 byte(s) to <workspace>/note-1.txt.");
			expect(input[1]!.tool_result!.summary).toBe("cwd <workspace>");
			expect(input[1]!.text).toBe("stdout: <workspace>");
			expect(input[2]!.text).toBe("Please write to <workspace>/note-1.txt.");
		});

		it("never makes a slot that already reads like a placeholder equal to a replaced one", () => {
			const { root, write, compare, item } = writeFixture();
			const replaced = write(writeItem({ path: `${root}/note-1.txt` }));
			const literal = write(writeItem({ path: "<workspace>/note-1.txt", argument: "note-1.txt" }));
			const escapedOnce = write(writeItem({ path: "<literal><workspace>/note-1.txt", argument: "note-1.txt" }));
			expect(item(literal).tool_result.structured.path).toBe("<literal><workspace>/note-1.txt");
			expect(item(escapedOnce).tool_result.structured.path).toBe("<literal><literal><literal><workspace>/note-1.txt");
			expect(compare(replaced, literal).verdict).toBe("different");
			expect(compare(literal, escapedOnce).verdict).toBe("different");
		});

		it("keeps a diff header that names another path and says so", () => {
			const { root, write, item, kept } = writeFixture();
			const diff = `Index: ${root}/other.txt\n${"=".repeat(67)}\n--- ${root}/other.txt\tbefore\n+++ ${root}/other.txt\tafter\n@@ -0,0 +1,1 @@\n+Hello.\n`;
			const written = write(writeItem({ path: `${root}/note-1.txt`, diff }));
			expect(item(written).tool_result.structured.diff_inline).toBe(diff.replaceAll(root, "<workspace>"));
			expect(kept(written)).toHaveLength(1);
		});

		it("leaves a diff body line that looks like a header", () => {
			const { root, write, item } = writeFixture();
			const path = `${root}/note-1.txt`;
			const diff = `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\tbefore\n+++ ${path}\tafter\n@@ -1,1 +0,0 @@\n--- ${path}\tbefore\n`;
			const replaced = item(write(writeItem({ path, diff }))).tool_result.structured.diff_inline as string;
			expect(replaced.split("\n")[5]).toBe("--- <workspace>/note-1.txt\tbefore");
			expect(replaced.split("\n")[2]).toBe("--- <workspace>/note-1.txt\tbefore");
		});

		it.each([["missing", null], ["cut before its header ends", "Index: ROOT/note-1.txt\n==="]])("handles a diff that is %s without replacing it", (ignoredLabel, diff) => {
			const { root, write, item } = writeFixture();
			const text = diff === null ? null : diff.replace("ROOT", root);
			const written = item(write(writeItem({ path: `${root}/note-1.txt`, diff: text })));
			expect(written.tool_result.structured.path).toBe("<workspace>/note-1.txt");
			expect(written.tool_result.structured.diff_inline).toBe(text === null ? undefined : text.replaceAll(root, "<workspace>"));
		});
	});

	it("keeps a similar root prefix but replaces a grounded root outside project context", () => {
		const fixture = exportFixture();
		const request = { input: [
			{ layer: "session_project_context", text: `Project root: ${fixture.workspace}-other` },
			{ text: `Project root: ${fixture.workspace}` },
		] };
		expect(fixture.write([captured(request)]).lines[0]!.request).toEqual({ input: [request.input[0], { text: "Project root: <workspace>" }] });
	});
});

describe("incomplete request export evidence", () => {
	it("still writes requests and a failed terminal after runtime or cleanup failure", () => {
		const fixture = exportFixture();
		const normal = fixture.write([captured({ provenance: { actor_id: ids.actor } })]);
		const terminal = { status: "failed", phase: "resource_cleanup", failure_code: "replay_resource_cleanup_failed" } as const;
		const result = fixture.write([captured({ provenance: { actor_id: ids.actor } })], { terminal });
		expect(result.manifest.terminal).toEqual(terminal);
		expect(result.manifest.request_count).toBe(1);
		expect(JSON.parse(readFileSync(join(result.output, "manifest.json"), "utf8")).terminal).toEqual(terminal);
		expect(result.lines).toHaveLength(1);
		const report = diffReplayRequestExports(readReplayRequestExport(dirname(normal.output)), readReplayRequestExport(dirname(result.output)));
		expect(report.verdict).toBe("different");
		expect(report.scenarios[0]!.findings).toContainEqual(expect.objectContaining({ kind: "terminal_not_completed", side: "after" }));
	});

	it("keeps captured requests with null coordinates when channel routes were not exported", () => {
		const fixture = exportFixture();
		const normal = fixture.write([captured({ provenance: { actor_id: ids.actor } })]);
		rmSync(join(fixture.artifacts, "channel-routes.json"));
		const result = fixture.write([captured({ provenance: { actor_id: ids.actor } })]);
		expect(result.manifest.complete).toBe(false);
		expect(result.manifest.completeness).toEqual(expect.arrayContaining([
			expect.stringContaining("routes file missing"), expect.stringContaining("without a coordinate: 1"),
		]));
		expect(result.lines[0]).toMatchObject({ coordinate: null, unrouted_reason: "routes file missing", request: { provenance: { actor_id: ids.actor } } });
		const report = diffReplayRequestExports(readReplayRequestExport(dirname(normal.output)), readReplayRequestExport(dirname(result.output)));
		expect(report.verdict).toBe("different");
		expect(report.scenarios[0]!.findings).toEqual(expect.arrayContaining([
			expect.objectContaining({ kind: "export_incomplete", side: "after" }), expect.objectContaining({ kind: "unrouted_request", side: "after" }),
		]));
	});

	it("keeps identities unnormalized when the product database snapshot is missing", () => {
		const fixture = exportFixture();
		const request = { provenance: { actor_id: ids.actor }, metadata: { model_call_id: ids.call, started_at: times.started } };
		const normal = fixture.write([captured(request)]);
		rmSync(join(fixture.artifacts, "product-db"), { recursive: true });
		const result = fixture.write([captured(request)]);
		expect(result.manifest.complete).toBe(false);
		expect(result.manifest.completeness).toContain("product database snapshot missing (identities and times were not normalized)");
		expect(result.lines[0]!.request).toEqual(request);
		const report = diffReplayRequestExports(readReplayRequestExport(dirname(normal.output)), readReplayRequestExport(dirname(result.output)));
		expect(report.verdict).toBe("different");
		expect(report.scenarios[0]!.findings).toContainEqual(expect.objectContaining({ kind: "export_incomplete", side: "after" }));
	});

	it("reports a ledger route for which no adapter request was captured", () => {
		const fixture = exportFixture();
		fixture.writeRoutes([captainRoute(), captainRoute({ model_call_id: "model_call_uncaptured", call_ordinal: 2 })]);
		const result = fixture.write([captured({})]);
		expect(result.manifest.complete).toBe(false);
		expect(result.manifest.completeness).toContain("routes without a captured request: 1");
	});

	it("reports duplicate route identities rather than silently accepting the last route", () => {
		const fixture = exportFixture();
		fixture.writeRoutes([captainRoute(), captainRoute({ channel_id: "wrong-channel" })]);
		const result = fixture.write([captured({})]);
		expect(result.manifest.complete).toBe(false);
		expect(result.manifest.completeness).toEqual(expect.arrayContaining([expect.stringContaining("route identity duplicated")]));
		expect(result.lines[0]!.coordinate?.channel_id).toBe("captain");
	});
});

type SampleInputItem = { layer?: string; text?: string; provenance?: Record<string, unknown> };
type SampleRequest = {
	provenance?: Record<string, unknown>;
	input: SampleInputItem[];
};

/** Writes every sample, exports one of them twice for real, and checks the shared promises. */
async function exportSampleTwice(scenarioId: string) {
	const root = temporaryRoot(`sample-${scenarioId}`);
	const inputRoot = join(root, "inputs");
	console.info("Request export sample resources", { scenarioId, root, pid: process.pid });
	expect(await runReplayRequestExportCli(["--write-fixtures", inputRoot])).toMatchObject({ exit_code: 0 });
	const outputRoots = [join(root, "first"), join(root, "second")];
	const terminals: ReplayCliTerminal[] = [];
	for (const output of outputRoots) {
		const result = await runReplayRequestExportCli(["--scenario", scenarioId, "--input-root", inputRoot, "--out", output], {
			run_replay: async (mode, argv, dependencies) => {
				// Observe real restart evidence without replacing the exporter recorder or runtime.
				const terminal = await runReplayCli(mode, argv, dependencies);
				terminals.push(terminal);
				return terminal;
			},
		});
		expect(result.exit_code, result.message).toBe(0);
		expect(result.manifests).toHaveLength(1);
		expect(result.manifests[0]).toMatchObject({ terminal: { status: "completed" }, complete: true, completeness: [] });
		expect(result.manifests[0]!.request_count).toBeGreaterThan(0);
	}
	const directories = outputRoots.map((output) => join(output, scenarioId));
	// Known identities left without an anchor must be the same values in both runs (fixed names and
	// content hashes); a run-specific one would mean a missing rule.
	const unanchored = directories.map((directory) =>
		(JSON.parse(readFileSync(join(directory, "diagnostics.json"), "utf8")) as { unanchored_identities_in_requests: unknown[] })
			.unanchored_identities_in_requests);
	expect(unanchored[1], "unanchored identities differ between the two runs").toEqual(unanchored[0]);
	// Every identity left without an anchor comes only from these columns (fixed names, the Session id,
	// Graph and snapshot content hashes); one from any other column means an anchor went missing.
	const allowed = new Set([
		"model_calls.model_id", "model_calls.provider_id", "storage_metadata.session_id",
		"commands.target_graph_id", "events.subject_id", "graph_snapshots.graph_id", "graphs.graph_id",
		"commands.target_graph_snapshot_id", "flow_runs.graph_snapshot_id", "graph_snapshots.graph_snapshot_id", "graphs.selected_snapshot_id",
	]);
	// events.subject_id names anything; a value seen only there has no column that says what it is.
	const dedicated = new Set([...allowed].filter((column) => column !== "events.subject_id"));
	const outside = (unanchored[0] as { value: string; columns: string[] }[])
		.filter((entry) => entry.columns.some((column) => !allowed.has(column)) || !entry.columns.some((column) => dedicated.has(column)));
	expect(outside, "unanchored identities from columns outside the allowed list, or without a dedicated column").toEqual([]);
	for (const directory of directories) {
		const diagnostics = JSON.parse(readFileSync(join(directory, "diagnostics.json"), "utf8")) as {
			placeholder_collisions: unknown[];
			workspace_path_slots_kept: unknown[];
		};
		expect(diagnostics.placeholder_collisions, "placeholder collisions").toEqual([]);
		expect(diagnostics.workspace_path_slots_kept, "workspace path slots kept as written").toEqual([]);
	}
	for (const file of ["requests.jsonl", "manifest.json"]) {
		expect(readFileSync(join(directories[0]!, file)).equals(readFileSync(join(directories[1]!, file))), file).toBe(true);
	}
	const afterFile = join(directories[1]!, "requests.jsonl");
	const original = readFileSync(afterFile, "utf8");
	const lines = original.trim().split("\n").map((line) => JSON.parse(line) as ReplayRequestExportLine);
	const before = readReplayRequestExport(outputRoots[0]!);
	expect(diffReplayRequestExports(before, readReplayRequestExport(outputRoots[1]!)).verdict).toBe("identical");
	const at = (channel: string, turn: number, call: number) => {
		const line = lines.find((entry) =>
			entry.coordinate?.channel_id === channel && entry.coordinate.turn_ordinal === turn && entry.coordinate.call_ordinal === call);
		expect(line, `${channel}/${turn}/${call}`).toBeDefined();
		return line!.request as SampleRequest;
	};
	/**
	 * Changes one character of the chosen input item (one that belongs to this kind of
	 * request) of the request at the coordinate in the exported file (the input hashes stay
	 * as they are), and returns the coordinates the comparison reports.
	 */
	const differingCoordinatesAfterEditing = (
		channel: string,
		turn: number,
		call: number,
		pick: (item: SampleInputItem) => boolean,
	): string[] => {
		const changed = original.trim().split("\n").map((text) => JSON.parse(text) as ReplayRequestExportLine);
		const target = changed.find((entry) =>
			entry.coordinate?.channel_id === channel && entry.coordinate.turn_ordinal === turn && entry.coordinate.call_ordinal === call);
		const items = (target!.request as SampleRequest).input.filter(pick);
		expect(items, "exactly one chosen item").toHaveLength(1);
		const item = items[0]!;
		expect(item.text?.length, "the chosen item must hold model-visible text").toBeGreaterThan(0);
		item!.text = `${item!.text![0] === "X" ? "Y" : "X"}${item!.text!.slice(1)}`;
		writeFileSync(afterFile, changed.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
		try {
			const report = diffReplayRequestExports(before, readReplayRequestExport(outputRoots[1]!));
			expect(report.verdict).toBe("different");
			const findings = report.scenarios.flatMap((scenario) => scenario.findings);
			expect(findings.every((finding) => finding.kind === "request_different")).toBe(true);
			return findings.map((finding) => finding.kind === "request_different"
				? `${finding.coordinate.channel_id}/${finding.coordinate.turn_ordinal}/${finding.coordinate.call_ordinal}`
				: finding.kind);
		} finally {
			writeFileSync(afterFile, original);
		}
	};
	return { lines, at, terminals, differingCoordinatesAfterEditing };
}

describe("request export samples", () => {
	it("keeps the independent Captain and AINode sample byte for byte", () => {
		const documents = requestExportCaptainAINodeDocuments();
		const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
		expect(digest(documents.scenario_json)).toBe("738f6961c6b1608ad87eb263044625539252707e285800c1bddbc95c6b40ef00");
		expect(digest(documents.conversation_jsonl)).toBe("7f789b2b449b050d1ac530b964ad5b9cde315be3c711e2362e2bfd6acc4f8919");
		expect(REPLAY_REQUEST_FIXTURES[0]).toMatchObject({ scenario_id: REQUEST_EXPORT_FIXTURE_SCENARIO_ID, sample: "captain-ainode" });
	});

	it("gives every sample its own fixed ID outside the normalized registry", () => {
		const ids = REPLAY_REQUEST_FIXTURES.map((fixture) => fixture.scenario_id);
		expect(ids).toEqual([...REPLAY_REQUEST_FIXTURE_IDS]);
		expect(new Set(ids).size).toBe(ids.length);
		for (const id of ids) expect(DEFAULT_SCENARIO_IDS as readonly string[]).not.toContain(id);
	});

	it("admits fixture IDs only for request comparison and rejects unknown IDs in both modes", async () => {
		const root = temporaryRoot("fixture-admission");
		expect(await runReplayRequestExportCli(["--write-fixtures", root])).toMatchObject({ exit_code: 0 });
		for (const fixture of [...REPLAY_REQUEST_FIXTURES, ...TURN_LOOP_REQUEST_FIXTURES, ...TURN_LOOP_REPLAY_REPRODUCERS]) {
			const directory = join(root, fixture.scenario_id);
			const documents = fixture.documents();
			mkdirSync(directory, { recursive: true });
			writeFileSync(join(directory, "scenario.json"), documents.scenario_json);
			writeFileSync(join(directory, "conversation.jsonl"), documents.conversation_jsonl);
			let rejected: unknown;
			try { loadScenarioInput(directory); } catch (error) { rejected = error; }
			expect(rejected).toBeInstanceOf(ScenarioInputError);
			expect((rejected as ScenarioInputError).diagnostics).toContainEqual(expect.objectContaining({ code: "SCENARIO_ID", path: "scenario_id" }));
			expect(loadScenarioInput(directory, "request-comparison").scenario.scenario_id).toBe(fixture.scenario_id);
			const executeAttempt = async () => { throw new Error("A fixture must never reach a formal Replay attempt"); };
			for (const mode of ["author", "strict"] as const) {
				expect(await runReplayCli(mode, ["--scenario", fixture.scenario_id, "--run-id", "fixture-refused", "--input-root", root, "--artifact-root", join(root, "artifacts")], { executeAttempt })).toMatchObject({ phase: "scenario_load", failure_code: "scenario_load_failed" });
			}
			const unknown = documents.scenario_json.replace(fixture.scenario_id, "request-not-registered");
			for (const kind of ["registered", "request-comparison"] as const) {
				let rejected: unknown;
				try { parseScenarioInputDocuments(unknown, documents.conversation_jsonl, kind); } catch (error) { rejected = error; }
				expect(rejected).toBeInstanceOf(ScenarioInputError);
				expect((rejected as ScenarioInputError).diagnostics).toContainEqual(expect.objectContaining({ code: "SCENARIO_ID", path: "scenario_id" }));
			}
		}
	});

	it("exports the named Teammate's spawned and node-bound requests under one Teammate anchor", async () => {
		const sample = await exportSampleTwice("request-teammate");
		const spawned = sample.at("agent-writer", 1, 1);
		const writer = sample.at("graph-gather", 1, 2);
		const bound = sample.at("graph-review", 1, 2);
		const captain = sample.at("captain", 1, 1);
		expect(spawned.provenance?.actor_id).toBe("<actor:agent-writer>");
		expect(writer.provenance?.actor_id).toBe("<actor:agent-writer>");
		expect(bound.provenance?.actor_id).toBe("<actor:agent-writer>");
		expect(bound.provenance?.graph_node_id).toBe("review_1");
		expect(captain.provenance?.actor_id).toBe("<actor:captain>");
		expect(sample.lines.filter((line) => line.coordinate?.channel_id === "agent-writer")).toHaveLength(1);
		// The Teammate's own definition item, in its spawned and its bound requests.
		const teammateDefinition = (item: SampleInputItem) => item.layer === "actor_definition";
		expect(sample.differingCoordinatesAfterEditing("agent-writer", 1, 1, teammateDefinition)).toEqual(["agent-writer/1/1"]);
		expect(sample.differingCoordinatesAfterEditing("graph-review", 1, 2, teammateDefinition)).toEqual(["graph-review/1/2"]);
	}, testTime(120_000));

	it("exports a Teammate node's file writes with workspace path slots, located by tool-result provenance", async () => {
		const sample = await exportSampleTwice("request-teammate");
		type WriteResult = SampleInputItem & { kind?: string; tool_result?: { toolId?: string; toolCallId?: string; summary?: string } };
		const writes = (sample.at("graph-gather", 1, 2).input as WriteResult[])
			.filter((item) => item.kind === "tool_result" && item.tool_result?.toolId === "tool:file.write");
		expect(writes.map((item) => item.tool_result!.toolCallId)).toEqual(["call-gather-write-1", "call-gather-write-2"]);
		expect(writes.map((item) => item.tool_result!.summary)).toEqual([
			"Wrote 48000 byte(s) to <workspace>/note-1.txt.",
			"Wrote 48000 byte(s) to <workspace>/note-2.txt.",
		]);
		// The Teammate has one conversation, anchored at the first channel that owns it (its spawned child).
		for (const item of writes) expect(String(item.provenance?.ref)).toMatch(/^<item:conversation:agent-writer\/\d+>$/u);
		// The product's own rendering of these results matched the exporter's copy of it byte for byte:
		// otherwise the text would carry the unrecognised-rendering marker.
		for (const item of writes) {
			expect(item.text?.startsWith("Tool: tool:file.write\n"), "product rendering recognised").toBe(true);
			expect(item.text).not.toContain(UNRECOGNIZED_RENDERING_MARKER);
		}
		const firstWrite = (item: SampleInputItem) => (item as WriteResult).tool_result?.toolCallId === "call-gather-write-1";
		expect(sample.differingCoordinatesAfterEditing("graph-gather", 1, 2, firstWrite)).toEqual(["graph-gather/1/2"]);
	}, testTime(120_000));

	it("exports a Teammate's second bound visit that compacts first and keeps the earlier node result", async () => {
		const sample = await exportSampleTwice("request-teammate");
		const compaction = sample.at("graph-review", 1, 1) as SampleRequest & { tool_choice?: unknown };
		const after = sample.at("graph-review", 1, 2);
		expect(compaction.tool_choice).toBe("none");
		expect(compaction.input).toContainEqual(expect.objectContaining({
			provenance: { component: "llm-context", ref: "context-compaction-request" },
		}));
		const kept = (item: SampleInputItem) => item.provenance?.ref === "<node_result:graph-gather/1>";
		expect(after.input.filter(kept)).toHaveLength(1);
		expect(after.input.filter((item) => item.provenance?.component === "storage")).toHaveLength(1);
		expect(after.input.length * 2).toBeLessThan(compaction.input.length);
		expect(sample.differingCoordinatesAfterEditing("graph-review", 1, 2, kept)).toEqual(["graph-review/1/2"]);
	}, testTime(120_000));

	it("exports Captain's compaction request and the shorter request after it, located by provenance", async () => {
		const sample = await exportSampleTwice("request-compaction");
		const compaction = sample.at("captain", 10, 1) as SampleRequest & { tool_choice?: unknown };
		const after = sample.at("captain", 10, 2);
		const ordinary = sample.at("captain", 9, 1);
		expect(compaction.tool_choice).toBe("none");
		expect(compaction.input).toContainEqual(expect.objectContaining({
			provenance: { component: "llm-context", ref: "context-compaction-request" },
		}));
		expect(ordinary.input.some((item) => item.provenance?.ref === "context-compaction-request")).toBe(false);
		// The checkpoint the compaction stored replaces the history in the next request.
		const checkpoints = after.input.filter((item) => item.provenance?.component === "storage");
		expect(checkpoints).toHaveLength(1);
		expect(String(checkpoints[0]!.provenance?.ref)).toMatch(/^<item:conversation:captain\/\d+>$/);
		expect(after.input.some((item) => item.provenance?.ref === "context-compaction-request")).toBe(false);
		expect(after.input.length * 2).toBeLessThan(compaction.input.length);
		// The compaction instruction, and the stored checkpoint in the request after it.
		expect(sample.differingCoordinatesAfterEditing("captain", 10, 1, (item) => item.provenance?.ref === "context-compaction-request")).toEqual(["captain/10/1"]);
		expect(sample.differingCoordinatesAfterEditing("captain", 10, 2, (item) => item.provenance?.component === "storage")).toEqual(["captain/10/2"]);
	}, testTime(180_000));

	it("exports a direct questionnaire answer in the first serial node, located by tool-result provenance", async () => {
		const sample = await exportSampleTwice("request-input-answer");
		const question = sample.at("flow-1.approve_1", 1, 1);
		const answered = sample.at("flow-1.approve_1", 1, 2);
		// The real product snapshot identifies Item 6 as this questionnaire's ToolResult.
		const resultRef = "<item:conversation:flow-1.approve_1/6>";
		// Host reopen holds the Flow notice: two Captain calls plus four questionnaire calls.
		expect(sample.lines).toHaveLength(6);
		expect(sample.lines.filter(line => line.coordinate?.channel_id === "captain")).toHaveLength(2);
		expect(answered.provenance?.turn_id).toBe(question.provenance?.turn_id);
		expect(question.input.some((item) => item.provenance?.ref === resultRef)).toBe(false);
		expect(answered.input).toContainEqual(expect.objectContaining({
			kind: "tool_result",
			provenance: { component: "llm-context", ref: resultRef },
			tool_result: expect.objectContaining({
				toolId: "tool:user.input_request", toolCallId: "call-approve-question", ok: true,
				structured: expect.objectContaining({ kind: "user.input_response", tool_invocation_id: "<tool_invocation:conversation:flow-1.approve_1/5:call-approve-question>" }),
			}),
		}));
		for (const terminal of sample.terminals) {
			const links = terminal.causal_report!.links;
			const invocation = links.find((link) => link.link_id === "tool:response-approve-question:call-approve-question")!;
			const completion = links.find((link) => link.link_kind === "response_to_model_call" && link.source.id === "response-approve-complete")!;
			expect(invocation).toMatchObject({ status: "verified", target: { kind: "tool_invocation" } });
			expect(completion).toMatchObject({ status: "verified", target: { kind: "model_call" } });
			expect(links).toContainEqual(expect.objectContaining({
				link_kind: "input_wait_to_resume", status: "verified",
				source: { kind: "input_request", id: invocation.target.id }, target: completion.target,
			}));
			expect(links.filter((link) => link.link_kind === "recovery_no_rerun" && link.source.id === invocation.target.id)).toEqual([]);
		}
		expect(sample.differingCoordinatesAfterEditing("flow-1.approve_1", 1, 2, (item) => item.provenance?.component === "llm-context" && item.provenance.ref === resultRef)).toEqual(["flow-1.approve_1/1/2"]);
	}, testTime(120_000));

	it("keeps the questionnaire's Turn and input across a real host restart before its answer", async () => {
		const sample = await exportSampleTwice("request-input-answer");
		const before = sample.at("flow-1.worker_1", 1, 1);
		const after = sample.at("flow-1.worker_1", 1, 2);
		expect(sample.lines.filter((line) => line.coordinate?.channel_id === "flow-1.worker_1")).toHaveLength(2);
		for (const field of ["conversation_id", "actor_id", "flow_run_id", "node_run_id", "turn_id"]) {
			expect(before.provenance?.[field], field).toBeDefined();
			expect(after.provenance?.[field], field).toBe(before.provenance?.[field]);
		}
		const originalInput = (item: SampleInputItem) => item.provenance?.component === "messages" &&
			item.provenance.ref === "<item:conversation:flow-1.worker_1/1>";
		expect(before.input.filter(originalInput)).toHaveLength(1);
		expect(after.input.filter(originalInput)).toEqual(before.input.filter(originalInput));
		const resultRef = "<item:conversation:flow-1.worker_1/6>";
		expect(after.input).toContainEqual(expect.objectContaining({
			kind: "tool_result", provenance: { component: "llm-context", ref: resultRef },
			tool_result: expect.objectContaining({
				toolCallId: "call-worker-question",
				structured: expect.objectContaining({ tool_invocation_id: "<tool_invocation:conversation:flow-1.worker_1/5:call-worker-question>" }),
			}),
		}));
		expect(sample.differingCoordinatesAfterEditing("flow-1.worker_1", 1, 2, (item) => item.provenance?.component === "llm-context" && item.provenance.ref === resultRef)).toEqual(["flow-1.worker_1/1/2"]);
		// Each export must actually close/reopen the same pending input and resume its ModelCall.
		expect(sample.terminals).toHaveLength(2);
		for (const terminal of sample.terminals) {
			expect(terminal.causal_report?.ok).toBe(true);
			const continued = terminal.causal_report!.links.filter(link => link.source.kind === "reopened_flow_run");
			expect(continued).toHaveLength(1);
			expect(continued[0]).toMatchObject({ status: "verified", target: { kind: "continued_flow_run", id: continued[0]!.source.id } });
			const links = terminal.causal_report!.links;
			const completed = links.filter((link) => link.link_kind === "response_to_model_call" && link.source.id === "response-worker-complete");
			const question = links.filter((link) => link.link_id === "tool:response-worker-question:call-worker-question");
			const reopens = links.filter((link) => link.link_kind === "recovery_no_rerun" && link.source.kind === "reopened_input_request");
			expect(completed).toHaveLength(1);
			expect(question).toHaveLength(1);
			expect(reopens).toHaveLength(1);
			expect(completed[0]).toMatchObject({ status: "verified", target: { kind: "model_call" } });
			expect(question[0]).toMatchObject({ status: "verified", target: { kind: "tool_invocation" } });
			expect(reopens[0]).toMatchObject({
				status: "verified", failure_code: null,
				source: { id: question[0]!.target.id }, target: completed[0]!.target,
			});
			expect(links).toContainEqual(expect.objectContaining({
				link_kind: "input_wait_to_resume", status: "verified",
				source: { kind: "input_request", id: question[0]!.target.id }, target: completed[0]!.target,
			}));
		}
	}, testTime(120_000));

	it("exports queued guidance as the node's exact second-Turn input, located by message provenance", async () => {
		const sample = await exportSampleTwice("request-queued-guidance");
		const first = sample.at("flow-1.worker_1", 1, 1);
		const queued = sample.at("flow-1.worker_1", 2, 1);
		// The real command normalized_worker-queue-01 points to Item 6, also Turn 2's input_item_id.
		const messageRef = "<item:conversation:flow-1.worker_1/6>";
		expect(sample.lines).toHaveLength(7);
		expect(first.provenance?.turn_id).toBe("<turn:flow-1.worker_1/1>");
		expect(queued.provenance?.turn_id).toBe("<turn:flow-1.worker_1/2>");
		expect(first.input.some((item) => item.provenance?.ref === messageRef)).toBe(false);
		expect(queued.input).toContainEqual(expect.objectContaining({
			kind: "history", role_hint: "user", layer: "owning_actor_history",
			provenance: { component: "messages", ref: messageRef },
		}));
		expect(sample.differingCoordinatesAfterEditing("flow-1.worker_1", 2, 1, (item) => item.provenance?.component === "messages" && item.provenance.ref === messageRef)).toEqual(["flow-1.worker_1/2/1"]);
	}, testTime(120_000));

	it("numbers the same node's new conversation and Actor in a second FlowRun", async () => {
		// The shared export checks also require empty collisions/path slots and identical bytes twice.
		const sample = await exportSampleTwice("request-queued-guidance");
		const first = sample.at("flow-1.worker_1", 1, 1);
		const queued = sample.at("flow-1.worker_1", 2, 1);
		const second = sample.at("flow-1.worker_1", 3, 1);
		expect(sample.lines.filter((line) => line.coordinate?.channel_id === "flow-1.worker_1").map((line) => line.coordinate)).toEqual([
			{ channel_id: "flow-1.worker_1", turn_ordinal: 1, call_ordinal: 1 },
			{ channel_id: "flow-1.worker_1", turn_ordinal: 2, call_ordinal: 1 },
			{ channel_id: "flow-1.worker_1", turn_ordinal: 3, call_ordinal: 1 },
		]);
		for (const request of [first, queued]) {
			expect(request.provenance?.conversation_id).toBe("<conversation:flow-1.worker_1>");
			expect(request.provenance?.actor_id).toBe("<actor:flow-1.worker_1>");
		}
		expect(second.provenance?.conversation_id).toBe("<conversation:flow-1.worker_1#2>");
		expect(second.provenance?.actor_id).toBe("<actor:flow-1.worker_1#2>");
		expect(second.provenance?.turn_id).toBe("<turn:flow-1.worker_1/3>");
		for (const field of ["flow_run_id", "node_run_id"]) {
			expect(first.provenance?.[field], field).toBeDefined();
			expect(queued.provenance?.[field], field).toBe(first.provenance?.[field]);
			expect(second.provenance?.[field], field).toBeDefined();
			expect(second.provenance?.[field], field).not.toBe(first.provenance?.[field]);
		}
		expect(second.provenance?.graph_version_id).toBe(first.provenance?.graph_version_id);
		expect(second.provenance?.graph_node_id).toBe("worker_1");
		// The real second Run's initial input is Item 1 of its own new conversation.
		const secondInputRef = "<item:conversation:flow-1.worker_1#2/1>";
		expect(second.input).toContainEqual(expect.objectContaining({
			kind: "history", role_hint: "user", layer: "owning_actor_history",
			provenance: { component: "messages", ref: secondInputRef },
		}));
		expect(first.input.some((item) => item.provenance?.ref === secondInputRef)).toBe(false);
		expect(second.input.some((item) => item.provenance?.ref === "<item:conversation:flow-1.worker_1/1>")).toBe(false);
		expect(sample.differingCoordinatesAfterEditing("flow-1.worker_1", 3, 1, (item) => item.provenance?.component === "messages" && item.provenance.ref === secondInputRef)).toEqual(["flow-1.worker_1/3/1"]);
	}, testTime(120_000));
});


// WP11/task96: export-reader fixtures for differences witnessed in the eight frozen A/B runs.
// These rows are test inputs to the reader, not a forged product/runtime execution.
describe("WP11 task96 grounded runtime fact normalization", () => {
	function compare(first: ReturnType<ReturnType<typeof exportFixture>["write"]>, second: ReturnType<ReturnType<typeof exportFixture>["write"]>) {
		return diffReplayRequestExports(readReplayRequestExport(dirname(first.output)), readReplayRequestExport(dirname(second.output)));
	}

	it.each(["owned workspace prefix", "generated invocation ID", "DB timestamp", "structured duration_ms"] as const)(
		"makes independent A/B requests identical for %s",
		(kind) => {
			const runs = (["A", "B"] as const).map((side) => {
				const fixture = exportFixture();
				// Deliberately use values without a UUID shape. The source item anchors both runs
				// to the same behavioral invocation, independently of their textual first occurrence.
				const invocation = `runtime-invocation-${side}`;
				const startedAt = side === "A" ? times.started : "2031-03-04T05:06:07.101Z";
				const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
				try {
					db.query("UPDATE tool_invocations SET tool_invocation_id=? WHERE tool_invocation_id=?").run(invocation, ids.tool);
					db.query("UPDATE runtime_times SET started_at=? WHERE started_at=?").run(startedAt, times.started);
				} finally {
					db.close();
				}
				let request: unknown;
				switch (kind) {
					case "owned workspace prefix":
						// Seen in all four recordings: file-read summaries and duplicated model text.
						request = { input: [{ text: `Read ${fixture.workspace}/notes.txt; keep notes.txt unchanged.` }] };
						break;
					case "generated invocation ID":
						// Desk provenance/toolInvocationId and example-5 repair.how/base retain these today.
						request = { input: [{ text: `Inspect ${invocation}; evidence still belongs to ${invocation}.` }] };
						break;
					case "DB timestamp":
						// HTTP/gallery behavioral read text embeds timestamps as well as structured values.
						request = { input: [{ text: `Started at ${startedAt}; keep this sentence.` }] };
						break;
					case "structured duration_ms":
						// All four recordings retain shell/search duration_ms despite identical content.
						const structured = { duration_ms: side === "A" ? 11 : 17, stdout_preview: "same output" };
						const saved = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
						try {
							saved.exec("ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
							saved.query("UPDATE tool_invocations SET result_item_id=?, tool_id='tool:shell.exec'").run(ids.item);
							saved.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "shell_output", structured } }), ids.item);
						} finally { saved.close(); }
						request = { input: [{ provenance: { ref: ids.item }, tool_result: { toolId: "tool:shell.exec", structured } }] };
				}
				return fixture.write([captured(request)]);
			});
			expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
		},
	);

	it("anchors native reminder columns despite a coincident outcome timestamp and interrupt command refs", () => {
		const runs = ["A", "B"].map(side => {
			const fixture = exportFixture();
			const created = side === "A" ? "2033-01-01T01:00:00.001Z" : "2033-01-02T01:00:00.001Z";
			const due = side === "A" ? "2033-01-01T01:00:30.001Z" : "2033-01-02T01:00:30.001Z";
			const command = `interrupt-${side}`;
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("CREATE TABLE reminders (reminder_id TEXT, created_at TEXT, due_at TEXT, outcome_at TEXT); CREATE TABLE commands (command_id TEXT, command_type TEXT, target_turn_id TEXT)");
				db.query("INSERT INTO reminders VALUES (?, ?, ?, ?)").run(ids.tool, created, due, side === "A" ? due : "2033-01-02T01:00:30.002Z");
				db.query("INSERT INTO commands VALUES (?, ?, ?)").run(command, "conversation.interrupt", ids.turn);
			} finally { db.close(); }
			return fixture.write([captured({ input: [
				{ tool_result: { toolId: "tool:captain.reminder_set", structured: { reminder_id: ids.tool, due_at: due }, summary: `Reminder set for ${due}.` } },
				{ text: `[Runtime notice, not a user message] Reminder ${ids.tool} (set at ${created} for 30 s): keep this note.` },
				{ provenance: { ref: command } },
			] })]);
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
	});

	it("retains verified physical roots after cleanup and distinguishes literal role placeholders", () => {
		const fixture = exportFixture();
		const home = join(fixture.root, "owned-home");
		const target = join(fixture.root, "physical-home");
		mkdirSync(target);
		symlinkSync(target, home, "dir");
		const physical = realpathSync(home);
		expect(physical).not.toBe(home);
		rmSync(home);
		rmSync(target, { recursive: true });
		const result = fixture.write([captured({ input: [{ text: `${physical}/file.txt; literal <home:realpath>/file.txt` }] })], {
			owned_paths: { home }, owned_realpaths: { home: physical },
		});
		expect(JSON.stringify(result.lines[0]!.request)).toContain("<home:realpath>/file.txt; literal <literal><home:realpath>/file.txt");
		writeFileSync(join(fixture.artifacts, "checkpoint-lineage.json"), JSON.stringify({ original_roots: { home }, original_realpaths: { home: physical } }));
		const restored = fixture.write([captured({ input: [{ text: `${physical}/file.txt; literal <home:realpath>/file.txt` }] })]);
		expect(restored.lines[0]!.request).toEqual(result.lines[0]!.request);
	});

	it.each(["tools", "tools-multiline", "results", "results-inline", "summary"])("normalizes proven native behavioral %s fields while preserving program JSON", kind => {
		const program = '{"duration_ms":100}';
		const runs = [100, 200].map(duration => {
			const fixture = exportFixture();
			const created = `2034-01-01T00:00:00.${duration}Z`;
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("CREATE TABLE operations (operation_id TEXT, created_at TEXT, terminal_at TEXT); CREATE TABLE node_results (node_result_id TEXT, node_run_id TEXT, created_at TEXT); CREATE TABLE node_runs (node_run_id TEXT, created_at TEXT, started_at TEXT); CREATE TABLE flow_runs (flow_run_id TEXT, created_at TEXT, started_at TEXT); ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
				db.query("INSERT INTO operations VALUES (?, ?, ?)").run(ids.tool, created, new Date(Date.parse(created) + duration).toISOString());
				db.query("INSERT INTO node_results VALUES (?, ?, ?)").run("native-result", ids.node, created);
				db.query("INSERT INTO node_runs VALUES (?, ?, ?)").run(ids.node, created, created);
				db.query("INSERT INTO flow_runs VALUES (?, ?, ?)").run(ids.flow, created, created);
			} finally { db.close(); }
			const data: Parameters<typeof formatIntrospectionModelText>[0] = kind.startsWith("tools") ? { items: [{ tool_invocation_id: ids.tool, created_at: created, duration_ms: duration, target: kind === "tools-multiline" ? "python3 - <<PY\nprint(1)\nPY" : "file.txt", summary: program }] } :
				kind.startsWith("results") ? { items: [{ node_result_id: "native-result", created_at: created, value: { available: true, value: { data: { duration_ms: duration, stdout_preview: program }, text: kind === "results" ? "keep".repeat(60) : "keep" } } }] } :
				{ flow_run_id: ids.flow, started_at: created, current_nodes: { items: [{ node_run_id: ids.node, created_at: created, started_at: created }] } };
			const native = { kind: "introspection.result", text_format: "yaml", domain: kind.startsWith("tools") ? "query" : "flow", view: kind.startsWith("tools") ? "tools" : kind === "results-inline" ? "results" : kind, data: { ...data, complete: true } };
			const structured = { ...native, data: { complete: true, ...data } };
			const modelText = formatIntrospectionModelText(native);
			const toolId = kind.startsWith("tools") ? "tool:introspection.query" : "tool:introspection.flow";
			const saved = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				saved.query("UPDATE tool_invocations SET result_item_id=?, tool_id=?").run(ids.item, toolId);
				saved.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "introspection.result", structured, model_text: modelText } }), ids.item);
			} finally { saved.close(); }
			const result = fixture.write([captured({ input: [{ provenance: { ref: ids.item }, text: `Model text:\n${modelText}`, tool_result: { toolId, ok: true, structured, modelText } }] })]);
			const request = result.lines[0]!.request as { input: { tool_result: { modelText: string } }[] };
			expect(request.input[0]!.tool_result.modelText).not.toContain(created);
			if (kind.startsWith("tools")) {
				expect(request.input[0]!.tool_result.modelText).toContain("<duration_ms>");
			}
			if (kind !== "summary") expect(request.input[0]!.tool_result.modelText).toContain(kind === "results" ? JSON.stringify(program) : program);
			return result;
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe(kind.startsWith("results") ? "different" : "identical");
	});

	it.each([false, true])("retains node business duration through export, readback and comparison (stored rendering=%s)", stored => {
		const runs = [100, 200].map(duration => {
			const fixture = exportFixture();
			const native = { kind: "introspection.result", domain: "flow", view: "results", text_format: "yaml",
				data: { items: [{ node_result_id: "native-result", value: { available: true, value: { duration_ms: duration } } }], complete: true } };
			const modelText = formatIntrospectionModelText(native);
			const structured = stored ? { ...native, data: { complete: true, items: native.data.items } } : native;
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("CREATE TABLE node_results (node_result_id TEXT, node_run_id TEXT); ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
				db.query("INSERT INTO node_results VALUES (?, ?)").run("native-result", ids.node);
				db.query("UPDATE tool_invocations SET result_item_id=?, tool_id='tool:introspection.flow'").run(ids.item);
				db.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "introspection.result", structured, model_text: modelText } }), ids.item);
			} finally { db.close(); }
			return fixture.write([captured({ input: [{ provenance: { ref: ids.item }, text: `Model text:\n${modelText}`, tool_result: { toolId: "tool:introspection.flow", structured, modelText } }] })]);
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("different");
		for (const [index, run] of runs.entries()) {
			const loaded = readReplayRequestExport(dirname(run.output));
			expect(loaded).toBeDefined();
			expect(run.text).toContain(`\"duration_ms\":${index === 0 ? 100 : 200}`);
		}
	});

	it.each(["tool:typescript.exec", "tool:shell.exec", "tool:search.grep"])("retains unproven duration slots for %s through the full comparison", toolId => {
		const fixture = exportFixture();
		const runs = [100, 200].map(duration => fixture.write([captured({ input: [{
			provenance: { ref: ids.item }, tool_result: { toolId, structured: { duration_ms: duration, business: { duration_ms: duration } } },
		}] })]));
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("different");
	});

	it("keeps program JSON equal to the visible native projection instead of replacing its duration", () => {
		const runs = [100, 101].map(duration => {
			const fixture = exportFixture(), metadata = { omitted: true };
			const structured = { duration_ms: duration, model_projection: metadata };
			const stdout = JSON.stringify(structured);
			const native = { duration_ms: duration, exit_code: 0, signal: null, timed_out: false, stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0 };
			const modelText = `Tool execution: ${JSON.stringify({ ok: true, model_projection: metadata })}\nExit code: 0\nWall time: 0.1 seconds\nOutput:\n${stdout}`;
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
				db.query("UPDATE tool_invocations SET result_item_id=?, tool_id='tool:shell.exec'").run(ids.item);
				db.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "shell_output", structured: native } }), ids.item);
			} finally { db.close(); }
			return fixture.write([captured({ input: [{ provenance: { ref: ids.item }, tool_result: { toolId: "tool:shell.exec", ok: true, modelText, structured } }] })]);
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("different");
	});

	it("anchors failed native shell references and durations without a persisted process row", () => {
		const runs = ["a", "b"].map(side => {
			const fixture = exportFixture(), invocation = `tool_invocation_${side.repeat(32)}`, processRef = `process_${invocation}`, duration = side === "a" ? 97 : 211;
			const summary = "Shell process exited before readiness (code 2, signal null).";
			const error = { code: "shell_readiness_failed", message: summary, retryable: false };
			const structured = { command_display: "python3 -u servcie.py", duration_ms: duration, mode: "background", process_ref: processRef,
				readiness: { kind: "stdout_regex", message: summary, status: "failed", timeout_ms: 10000 }, status: "failed" };
			const savedBody = { tool_invocation_id: invocation,ok: false,payload_kind: "tool_result",render_profile: "toolResult",error,payload: { summary,structured } };
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
				db.query("UPDATE tool_invocations SET tool_invocation_id=?,result_item_id=?,tool_id='tool:shell.exec'").run(invocation,ids.item);
				db.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify(savedBody),ids.item);
			} finally { db.close(); }
			const modelText = TOOL_EXECUTION_PROMPT({ metadata: JSON.stringify({ ok: false,status: structured.status,readiness: structured.readiness,process_ref: processRef }),failure: summary,body: JSON.stringify({ summary,error,result: structured },null,2) });
			const native = { toolId: "tool:shell.exec",ok: false,summary,structured,modelText };
			const write = (result = native) => fixture.write([captured({ input: [{ provenance: { ref: ids.item },text: `Structured: ${JSON.stringify(result.structured)}\nModel text:\n${result.modelText}`,tool_result: result }] })]);
			const result = write();
			expect(result.text).not.toContain(processRef);
			const request = result.lines[0]!.request as { input: { tool_result: typeof native }[] };
			expect(request.input[0]!.tool_result.modelText).toContain('"duration_ms": "<duration_ms>"');
			expect(request.input[0]!.tool_result.ok).toBe(false);
			expect(request.input[0]!.tool_result.structured.status).toBe("failed");
			expect(compare(result,write({ ...native,modelText: modelText + "\nprogram-time=17ms" })).verdict).toBe("different");
			const db2 = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try { db2.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ ...savedBody,tool_invocation_id: "wrong-owner" }),ids.item); } finally { db2.close(); }
			const unproven = write();
			expect(unproven.text).toContain(processRef);
			return result;
		});
		expect(compare(runs[0]!,runs[1]!).verdict).toBe("identical");
	});

	it.each([false, true])("anchors query event times by their actual event row (stored order=%s)", storedOrder => {
		const runs = ["A", "B"].map(side => {
			const fixture = exportFixture(), first = side === "A" ? "2036-01-01T00:00:00.100Z" : "2036-01-02T00:00:00.100Z";
			const second = side === "A" ? first : "2036-01-02T00:00:00.101Z";
			const events = [{ event_seq: 7, event_type: "actor.created", subject_kind: "actor", subject_id: ids.actor, operation_id: null, occurred_at: first },
				{ event_seq: 8, event_type: "actor.lifecycle_changed", subject_kind: "actor", subject_id: ids.actor, operation_id: null, occurred_at: second }];
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("CREATE TABLE events (event_seq INTEGER,event_type TEXT,subject_kind TEXT,subject_id TEXT,operation_id TEXT,occurred_at TEXT); CREATE TABLE operations (operation_id TEXT,created_at TEXT,terminal_at TEXT); ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
				for (const row of events) db.query("INSERT INTO events VALUES (?,?,?,?,?,?)").run(row.event_seq,row.event_type,row.subject_kind,row.subject_id,row.operation_id,row.occurred_at);
				db.query("INSERT INTO operations VALUES (?,?,?)").run(ids.tool,first,second);
			} finally { db.close(); }
			const write = (patch: { subject_id?: string; occurred_at?: string; event_seq?: number; event_type?: string } = {}) => {
				const native = { kind: "introspection.result", text_format: "yaml", domain: "query", view: "events", data: { items: [{ ...events[0]!, ...patch },events[1]!] } };
				const structured = storedOrder ? { ...native, data: { items: native.data.items.map(row => ({ occurred_at: row.occurred_at,operation_id: row.operation_id,subject_id: row.subject_id,subject_kind: row.subject_kind,event_type: row.event_type,event_seq: row.event_seq })) } } : native;
				const modelText = formatIntrospectionModelText(native);
				if (storedOrder) {
					const saved = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
					try {
						saved.query("UPDATE tool_invocations SET result_item_id=?,tool_id='tool:introspection.query'").run(ids.item);
						saved.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "introspection.result", structured, model_text: modelText } }),ids.item);
					} finally { saved.close(); }
				}
				return fixture.write([captured({ input: [{ provenance: { ref: ids.item },text: `Model text:\n${modelText}`,tool_result: { toolId: "tool:introspection.query",structured,modelText } }] })]);
			};
			const result = write();
			expect(result.text).not.toContain(first);
			expect(result.text).not.toContain(second);
			for (const patch of [{ subject_id: "unknown-owner" },{ occurred_at: "unproven time" },{ event_seq: 9 },{ event_type: "wrong.event" }]) expect(compare(result,write(patch)).verdict).toBe("different");
			const request = result.lines[0]!.request as { input: { tool_result: { structured: { data: { items: { event_seq: number }[] } } } }[] };
			expect(request.input[0]!.tool_result.structured.data.items.map(x => x.event_seq)).toEqual([7,8]);
			return result;
		});
		expect(compare(runs[0]!,runs[1]!).verdict).toBe("identical");
	});

	it.each([{ view: "tools", column: "created_at" }, { view: "spawns", column: "created_at" }, { view: "spawns", column: "child_started_at" }, { view: "spawns", column: "child_terminal_at" }])("anchors native $view grep $column to its actual owner, preserving other text", ({ view, column }) => {
		for (const storedOrder of [false, true]) {
			const runs = ["A", "B"].map(side => {
				const fixture = exportFixture(), created = side === "A" ? "2035-01-01T00:00:00.100Z" : "2035-01-02T00:00:00.100Z";
				const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
				try {
					db.exec("CREATE TABLE operations (operation_id TEXT, created_at TEXT, terminal_at TEXT); CREATE TABLE agent_spawns (agent_spawn_id TEXT, child_turn_id TEXT); CREATE TABLE turns (turn_id TEXT, created_at TEXT); CREATE TABLE events (subject_kind TEXT, subject_id TEXT, event_type TEXT, event_seq INTEGER, occurred_at TEXT); ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
					db.query("INSERT INTO operations VALUES (?, ?, ?)").run(ids.tool, created, created);
					db.query("INSERT INTO agent_spawns VALUES (?, ?)").run(ids.tool, ids.turn);
					db.query("INSERT INTO turns VALUES (?, ?)").run(ids.turn, "not-the-admission-time");
					db.query("INSERT INTO events VALUES ('turn', ?, 'turn.ready', 1, ?)").run(ids.turn, created);
					db.query("INSERT INTO events VALUES ('turn', ?, 'turn.ready', 2, ?)").run(ids.turn, "later-ready");
					db.query("INSERT INTO events VALUES ('turn', ?, 'turn.running', 3, ?)").run(ids.turn, created);
					db.query("INSERT INTO events VALUES ('turn', ?, 'turn.terminal', 4, ?)").run(ids.turn, "earlier-terminal");
					db.query("INSERT INTO events VALUES ('turn', ?, 'turn.terminal', 5, ?)").run(ids.turn, created);
				} finally { db.close(); }
				const write = (id: string, value: string) => {
					const sourceLine = { line: 19, matched: false, text: `${column.replaceAll("_", " ")}: ${value}`, start_char: 10, end_char: 45 };
					const native = { kind: "introspection.result", text_format: "yaml", domain: "query", view,
						data: { matches: [{ object_id: id, field: "items[0]", lines: [sourceLine, { line: 20, matched: true, text: "summary: program-time=17ms" }] }], matched_lines: 1 } };
					const structured = storedOrder ? { ...native, data: { matched_lines: 1, matches: native.data.matches.map(x => ({ field: x.field, lines: x.lines, object_id: x.object_id })) } } : native;
					const modelText = formatIntrospectionModelText(native);
					if (storedOrder) {
						const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
						try {
							db.query("UPDATE tool_invocations SET result_item_id=?,tool_id='tool:introspection.query'").run(ids.item);
							db.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "introspection.result", structured, model_text: modelText } }), ids.item);
						} finally { db.close(); }
					}
					return fixture.write([captured({ input: [{ provenance: { ref: ids.item }, text: `Model text:\n${modelText}`, tool_result: { toolId: "tool:introspection.query", structured, modelText } }] })]);
				};
				const result = write(ids.tool, created);
				expect(result.text).not.toContain(created);
				expect(result.text).toContain("summary: program-time=17ms");
				expect(compare(result, write("unknown-owner", created)).verdict).toBe("different");
				expect(compare(result, write(ids.tool, "unproven value")).verdict).toBe("different");
				const prose = fixture.write([captured({ input: [{ text: `created at: ${created}` }] })]);
				expect((prose.lines[0]!.request as { input: { text: string }[] }).input[0]!.text).toBe(`created at: ${created}`);
				return result;
			});
			expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
		}
	});

	it("keeps longest literal facts and refusal boundaries with overlapping generated IDs", () => {
		const fixture = exportFixture(), short = "native+[x]", long = `${short}long`;
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.query("UPDATE tool_invocations SET tool_invocation_id=?").run(short);
			db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run("long-call-item", ids.conversation, 4, JSON.stringify({ model_tool_call_id: "call-long" }));
			db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(long, "long-call-item");
		} finally { db.close(); }
		const result = fixture.write([captured({ input: [{ text: `${short} | ${long} | ${long}er` }] })]);
		expect(result.lines[0]!.request).toEqual({ input: [{ text: "<tool_invocation:conversation:captain/2:call-tool-authored> | <tool_invocation:conversation:captain/4:call-long> | native+[x]longer" }] });
	});

	it("resolves JSON-escaped fact boundaries while retaining unrelated escapes and spacing", () => {
		const runs = ["A", "B"].map(side => {
			const fixture = exportFixture();
			const home = join(fixture.root, `owned-home-${side}`);
			const text = `Structured: { "stdout_preview" : ${JSON.stringify(`${fixture.workspace}\n`)}, "array" : [${JSON.stringify(`${home}\t`)}, "<workspace>", "\\u0061"] }`;
			const result = fixture.write([captured({ input: [{ text }] })], { owned_paths: { home } });
			expect((result.lines[0]!.request as { input: { text: string }[] }).input[0]!.text).toBe(
				'Structured: { "stdout_preview" : "<workspace>\\n", "array" : ["<home>\\t", "<literal><workspace>", "\\u0061"] }',
			);
			return result;
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
	});

	it.each([false, true])("proves ambiguous agent times with stored-key-order=%s and preserves unproven prose and mismatches", storedOrder => {
		const runs = ["A", "B"].map(side => {
			const fixture = exportFixture();
			const created = side === "A" ? "2033-01-01T01:00:00.001Z" : "2033-01-02T01:00:00.001Z";
			const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
			try {
				db.exec("CREATE TABLE actors (actor_id TEXT, created_at TEXT, updated_at TEXT)");
				db.query("INSERT INTO actors VALUES (?, ?, ?)").run(ids.actor, created, created);
			} finally { db.close(); }
			const write = (timestamp: string) => {
				const native = { kind: "introspection.result", text_format: "yaml", domain: "query", view: "agents", data: { items: [{ actor_id: ids.actor, created_at: timestamp }], complete: true } };
				const structured = storedOrder ? { ...native, data: { complete: true, items: native.data.items } } : native;
				const modelText = formatIntrospectionModelText(native);
				if (storedOrder) {
					const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
					try {
						if (!(db.query("PRAGMA table_info(tool_invocations)").all() as { name: string }[]).some(c => c.name === "result_item_id")) db.exec("ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
						db.query("UPDATE tool_invocations SET result_item_id=?, tool_id='tool:introspection.query'").run(ids.item);
						db.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "introspection.result", structured, model_text: modelText } }), ids.item);
					} finally { db.close(); }
				}
				return fixture.write([captured({ input: [{ provenance: { ref: ids.item }, text: `Tool: tool:introspection.query\nModel text:\n${modelText}`, tool_result: { toolId: "tool:introspection.query", structured, modelText } }] })]);
			};
			const result = write(created);
			expect(result.text).toContain("<time:actor:captain/created_at>");
			expect(compare(result, write("unproven timestamp")).verdict).toBe("different");
			const prose = fixture.write([captured({ input: [{ text: created }] })]);
			expect((prose.lines[0]!.request as { input: { text: string }[] }).input[0]!.text).toBe(created);
			return result;
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
	});

	it("uses owned home/tmp facts literally, preserving sibling roots and unknown values", () => {
		const runs = ["A", "B"].map(side => {
			const fixture = exportFixture(), home = `${fixture.root}/home+[${side}]`, tmp = `${fixture.root}/tmp.${side}`;
			const result = fixture.write([captured({ input: [{ text: `home=${home}/a; tmp=${tmp}/b; 2039-01-01T00:00:00.000Z; uuid_1234; 12345` }] })], { owned_paths: { home, tmpdir: tmp } });
			expect(result.lines[0]!.request).toEqual({ input: [{ text: "home=<home>/a; tmp=<tmpdir>/b; 2039-01-01T00:00:00.000Z; uuid_1234; 12345" }] });
			const sibling = fixture.write([captured({ input: [{ text: `${home}-sibling/a` }] })], { owned_paths: { home } });
			expect(sibling.lines[0]!.request).toEqual({ input: [{ text: `${home}-sibling/a` }] });
			return result;
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
	});

	it.each(["structured", "JSON text", "labelled JSON text"])("preserves granted port number versus string through export/read/compare in %s", representation => {
		const fixture = exportFixture();
		const granted = { host: "127.0.0.1", port: 59511, environment_variable: "NIMBLINGS_REPLAY_PORT" };
		writeFileSync(join(fixture.artifacts, "resource-cleanup.json"), JSON.stringify({ ledger: { declared: { ports: [granted] }, granted: { ports: [granted] } } }));
		const write = (port: string | number) => {
			const value = { port };
			return fixture.write([captured({ input: [representation === "structured"
				? { tool_result: { structured: value } }
				: { text: `${representation === "labelled JSON text" ? "Structured: " : ""}${JSON.stringify(value)}` }] })]);
		};
		const number = write(59511), string = write("59511");
		expect(compare(number, string).verdict).toBe("different");
		expect(number.text).toContain("<port:NIMBLINGS_REPLAY_PORT:number>");
		expect(string.text).toContain("<port:NIMBLINGS_REPLAY_PORT:string>");
	});

	it.each(["identity", "time", "path"])("preserves %s source types through export/read/compare", kind => {
		const fixture = exportFixture();
		fixture.writeRoutes([captainRoute({ actor_id: "123456" })]);
		const first = kind === "identity" ? { actor_id: "123456" }
			: kind === "time" ? { started_at: times.started } : { path: fixture.workspace };
		const second = kind === "identity" ? { actor_id: 123456 }
			: kind === "time" ? { started_at: Date.parse(times.started) } : { path: [fixture.workspace] };
		const write = (structured: unknown) => fixture.write([captured({ input: [{ tool_result: { structured } }] })]);
		expect(compare(write(first), write(second)).verdict).toBe("different");
	});

	it("replaces only declared AND granted ports by grant role, preserving ungranted numbers and reference swaps", () => {
		const runs = [59511, 60483].map(port => {
			const fixture = exportFixture();
			const granted = { host: "127.0.0.1", port, environment_variable: "NIMBLINGS_REPLAY_PORT" };
			const other = { host: "127.0.0.1", port: port + 1, environment_variable: "OTHER_PORT" };
			const declaredOnly = { host: "127.0.0.1", port: 55555 };
			writeFileSync(join(fixture.artifacts, "resource-cleanup.json"), JSON.stringify({ ledger: { declared: { ports: [granted, other, declaredOnly] }, granted: { ports: [granted, other] } } }));
			const write = (text: string) => fixture.write([captured({ input: [{ text, tool_result: { structured: { port } } }] })]);
			const original = write(`first=${port}; second=${port + 1}; repeated=${port}; ungranted=55555; unknown=54321`);
			expect(original.lines[0]!.request).toEqual({ input: [{ text: "first=<port:NIMBLINGS_REPLAY_PORT:string>; second=<port:OTHER_PORT:string>; repeated=<port:NIMBLINGS_REPLAY_PORT:string>; ungranted=55555; unknown=54321", tool_result: { structured: { port: "<port:NIMBLINGS_REPLAY_PORT:number>" } } }] });
			expect(compare(original, write(`first=${port + 1}; second=${port}; repeated=${port + 1}; ungranted=55555; unknown=54321`)).verdict).toBe("different");
			expect(compare(original, write("first=<port:NIMBLINGS_REPLAY_PORT:string>; second=<port:OTHER_PORT:string>; repeated=<port:NIMBLINGS_REPLAY_PORT:string>; ungranted=55555; unknown=54321")).verdict).toBe("different");
			return original;
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
	});

	it.each(["plain", "visible", "stored"])("normalizes the native shell duration header with projection=%s while preserving program timing and JSON", projection => {
		const runs = [100, 200].map(duration => {
			const fixture = exportFixture();
			const stdout = 'Bundled 1 module in 5ms\nWall time: 0.1 seconds\n{"duration_ms":100}';
			const metadata = { omitted: true, reason: "Output shortened; stored result unchanged." };
			const prefix = projection !== "plain" ? `Tool execution: ${JSON.stringify({ ok: true, model_projection: metadata })}\n` : "";
			const modelText = `${prefix}Exit code: 0\nWall time: ${(duration / 1000).toFixed(1)} seconds\nOutput:\n${stdout}`;
			const native = { duration_ms: duration, exit_code: 0, signal: null, timed_out: false, stdout_preview: stdout, stderr_preview: "", stdout_bytes: Buffer.byteLength(stdout), stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false };
			const structured = projection === "stored" ? { ok: true, model_projection: metadata } : { ...native, ...(projection !== "plain" ? { model_projection: metadata } : {}) };
			{
				const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
				try {
					db.exec("ALTER TABLE tool_invocations ADD COLUMN result_item_id TEXT; ALTER TABLE tool_invocations ADD COLUMN tool_id TEXT");
					db.query("UPDATE tool_invocations SET result_item_id=?, tool_id='tool:shell.exec'").run(ids.item);
					db.query("UPDATE conversation_items SET json_body=? WHERE item_id=?").run(JSON.stringify({ payload: { codec: "boundedStructured", model_render: "shell_output", structured: native } }), ids.item);
				} finally { db.close(); }
			}
			const result = fixture.write([captured({ input: [{ provenance: { ref: ids.item }, text: `Structured: ${JSON.stringify(structured)}\nModel text:\n${modelText}`, tool_result: { toolId: "tool:shell.exec", ok: true, modelText, structured, toolArguments: { content: '{"duration_ms":100}' } } }] })]);
			const request = result.lines[0]!.request as { input: { tool_result: { structured: typeof structured; modelText: string; toolArguments: { content: string } } }[] };
			if (projection !== "stored") expect((request.input[0]!.tool_result.structured as Record<string, unknown>).stdout_preview).toBe(stdout);
			expect(request.input[0]!.tool_result.toolArguments.content).toBe('{"duration_ms":100}');
			expect(request.input[0]!.tool_result.modelText).toBe(`${prefix}Exit code: 0\nWall time: <duration_ms> seconds\nOutput:\n${stdout}`);
			return result;
		});
		expect(compare(runs[0]!, runs[1]!).verdict).toBe("identical");
	});

	it("keeps two timestamps from different records distinct even when their source column matches", () => {
		const fixture = exportFixture();
		const other = "node-run-second", otherCall = "call-second";
		fixture.writeRoutes([captainRoute(), captainRoute({ model_call_id: otherCall, turn_ordinal: 2, turn_id: "turn-second", node_run_id: other })]);
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.exec("CREATE TABLE node_runs (node_run_id TEXT, created_at TEXT)");
			db.query("INSERT INTO node_runs VALUES (?, ?)").run(ids.node, "2031-04-01T00:00:01.000Z");
			db.query("INSERT INTO node_runs VALUES (?, ?)").run(other, "2031-04-01T00:00:02.000Z");
		} finally { db.close(); }
		const write = (first: string, second: string) => fixture.write([captured({ input: [{ text: `first=${first}; second=${second}; repeated=${first}` }] }), captured({}, otherCall, 2)]);
		const first = write("2031-04-01T00:00:01.000Z", "2031-04-01T00:00:02.000Z");
		const swapped = write("2031-04-01T00:00:02.000Z", "2031-04-01T00:00:01.000Z");
		expect(compare(first, swapped).verdict).toBe("different");
		expect(first.lines[0]!.request).toEqual({ input: [{ text: "first=<time:node_run:captain/1/created_at>; second=<time:node_run:captain/2/created_at>; repeated=<time:node_run:captain/1/created_at>" }] });
	});

	it("detects a one-teammate edit beside an otherwise identical grounded path", () => {
		const fixture = exportFixture();
		const write = (word: string) => fixture.write([captured({ input: [{ text: `Read ${fixture.workspace}/notes.txt: ${word}` }] })]);
		expect(compare(write("cat"), write("bat")).verdict).toBe("different");
	});

	it("detects two same-type references swapped in prose without first-occurrence numbering", () => {
		const fixture = exportFixture();
		const secondInvocation = "runtime-invocation-second";
		const db = new Database(join(fixture.artifacts, "product-db", "x.sqlite"));
		try {
			db.query("INSERT INTO conversation_items VALUES (?, ?, ?, ?)").run("source-item-second", ids.conversation, 4, JSON.stringify({ model_tool_call_id: "call-tool-second" }));
			db.query("INSERT INTO tool_invocations VALUES (?, ?)").run(secondInvocation, "source-item-second");
		} finally {
			db.close();
		}
		const write = (first: string, second: string) => fixture.write([captured({ input: [{ text: `first=${first}; second=${second}; repeated=${first}` }] })]);
		expect(compare(write(ids.tool, secondInvocation), write(secondInvocation, ids.tool)).verdict).toBe("different");
	});

	it.each(["missing field", "array order"] as const)("preserves %s as a third counterexample", (mutation) => {
		const fixture = exportFixture();
		const result = { path: `${fixture.workspace}/notes.txt`, names: ["requirements", "policy"], content: "keep" };
		const changed = mutation === "missing field"
			? { path: result.path, names: result.names }
			: { ...result, names: [...result.names].reverse() };
		const write = (structured: unknown) => fixture.write([captured({ input: [{ tool_result: { structured } }] })]);
		expect(compare(write(result), write(changed)).verdict).toBe("different");
	});
});
