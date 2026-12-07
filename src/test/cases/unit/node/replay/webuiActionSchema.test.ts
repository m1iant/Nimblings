import { describe, expect, it } from "vitest";

import {
	DEFAULT_WEBUI_ACTION_SCHEMA_POLICY,
	WEBUI_ACTION_KINDS,
	WebUIActionSchemaError,
	parseWebUIActions,
} from "../../../../tooling/replay/webuiActionSchema";

const session = { type: "session", scope: "current" } as const;
const graphBindingId = "graph-primary";
const preview = {
	type: "preview",
	scope: "latest",
	graph_binding_id: graphBindingId,
} as const;
const graphVersion = {
	type: "graph_version",
	scope: "current",
	graph_binding_id: graphBindingId,
} as const;
const flowRun = {
	type: "flow_run",
	scope: "last_started",
	graph_binding_id: graphBindingId,
} as const;
const graphNode = {
	type: "graph_node",
	scope: "named",
	graph_binding_id: graphBindingId,
	name: "build_server",
} as const;
const actor = { type: "actor", scope: "for_node", node: graphNode } as const;
const conversation = {
	type: "conversation",
	scope: "for_actor",
	actor,
} as const;
const pendingInput = {
	type: "pending_input",
	scope: "for_node",
	node: graphNode,
} as const;
const operation = {
	type: "operation",
	scope: "for_node",
	node: graphNode,
	operation_kind: "shell",
} as const;
const fileChange = {
	type: "file_change",
	scope: "for_operation",
	operation,
} as const;
const guard = {
	type: "guard",
	scope: "for_node",
	node: graphNode,
	port: "output",
} as const;
const tab = {
	type: "tab",
	scope: "for_target",
	target: operation,
} as const;
const channelTurn = {
	type: "turn",
	scope: "for_channel",
	channel_id: "captain",
	turn_ordinal: 1,
} as const;

type JsonRecord = Record<string, unknown>;

function action(
	kind: (typeof WEBUI_ACTION_KINDS)[number],
	id = kind.replaceAll(".", "-"),
): JsonRecord {
	const targetByKind: Record<string, JsonRecord> = {
		"session.create": { control: "new_session" },
		"captain.prompt.submit": { ref: session },
		"graph.preview.wait": { ref: preview },
		"graph.preview.confirm": { ref: preview },
		"graph.run.start": { ref: graphVersion },
		"conversation.message.submit": { ref: conversation },
		"conversation.interrupt": { ref: { type: "turn", scope: "for_channel", channel_id: "captain", turn_ordinal: 1 } },
		"input.answer": { ref: pendingInput },
		"flow.pause": { ref: flowRun },
		"flow.resume": { ref: flowRun },
		"flow.cancel": { ref: flowRun },
		"process.stop": { ref: channelTurn },
		"process.signal": { ref: channelTurn },
		"reopen_report.send_to_captain": { ref: channelTurn },
		"reopen_report.hand_back": { ref: channelTurn },
		"flow.continue_from": { ref: graphNode },
		"recovery.resume": { ref: flowRun },
		"recovery.restart": { ref: flowRun },
		"tab.open": { ref: operation },
		"tab.focus": { ref: tab },
		"tab.close": { ref: tab },
		"graph.node.open": { ref: graphNode },
		"guard.open": { ref: guard },
		"operation.open": { ref: operation },
		"file_change.open": { ref: fileChange },
		"ui.wait_for": { ref: flowRun },
		"ui.assert_visible": { ref: graphNode },
		"ui.screenshot": { ref: graphNode },
	};
	const payloadByKind: Record<string, JsonRecord> = {
		"session.create": { title: "Action playback" },
		"captain.prompt.submit": { text: "Create a graph" },
		"conversation.message.submit": { text: "Continue", mode: "queue" },
		"input.answer": { text: "staging" },
		"process.stop": { call_ordinal: 1, tool_call_id: "shell_1" },
		"process.signal": { call_ordinal: 1, tool_call_id: "shell_1", signal: "SIGTERM" },
		"flow.continue_from": { run_ordinal: 1, attempt_ordinal: 1 },
		"ui.screenshot": { name: "graph-after-run", full_page: false },
	};
	return {
		action_id: id,
		kind,
		target: targetByKind[kind],
		payload: payloadByKind[kind] ?? {},
		wait_for: { kind: "none" },
		timeout_ms: 1_000,
	};
}

function jsonl(...rows: JsonRecord[]): string {
	return rows.map((row) => JSON.stringify(row)).join("\n");
}

function schemaError(input: string): WebUIActionSchemaError {
	try {
		parseWebUIActions(input);
	} catch (error) {
		expect(error).toBeInstanceOf(WebUIActionSchemaError);
		return error as WebUIActionSchemaError;
	}
	throw new Error("Expected WebUIActionSchemaError.");
}

function expectDiagnostic(
	input: string,
	code: string,
	line?: number,
): WebUIActionSchemaError {
	const error = schemaError(input);
	expect(error.diagnostics).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				code,
				...(line === undefined ? {} : { line }),
			}),
		]),
	);
	return error;
}

describe("normalized WebUI action schema", () => {
	it("accepts the complete closed action-kind allowlist", () => {
		const rows = WEBUI_ACTION_KINDS.flatMap((kind) => {
			if (kind === "graph.preview.confirm") {
				return [
					action(kind, "confirm-preview"),
					{
						...action("graph.run.start", "run-confirmed-preview"),
						target: { ref: preview },
					},
				];
			}
			if (kind === "graph.run.start") return [];
			return [action(kind)];
		});

		const parsed = parseWebUIActions(`\n${jsonl(...rows)}\n\n`);

		expect(new Set(parsed.map((entry) => entry.kind))).toEqual(
			new Set(WEBUI_ACTION_KINDS),
		);
		expect(parsed).toHaveLength(WEBUI_ACTION_KINDS.length);
	});

	it("rejects the deleted same-Run recovery action", () => {
		expect(() => parseWebUIActions(JSON.stringify({ action_id:"retired",kind:"recovery.resume",payload:{},target:{ref:flowRun} }))).toThrow();
	});

	it("admits recovery controls only with an empty Scenario-authored payload", () => {
		for (const kind of ["recovery.restart"] as const) {
			const [parsed] = parseWebUIActions(jsonl(action(kind)));
			expect(parsed).toMatchObject({
				kind,
				target: { ref: flowRun },
				payload: {},
			});

			for (const payload of [
				{ recovery_id: "recovery_scenario_authored" },
				{ unexpected_id: "unexpected_scenario_authored" },
				{ flow_run_id: "flow_run_scenario_authored" },
			]) {
				expectDiagnostic(
					jsonl({ ...action(kind), payload }),
					"INVALID_PAYLOAD",
					1,
				);
			}
		}
	});

	it("requires exactly the six normalized top-level fields", () => {
		const missing = action("flow.pause");
		delete missing.wait_for;
		expectDiagnostic(jsonl(missing), "ACTION_SHAPE", 1);

		expectDiagnostic(
			jsonl({ ...action("flow.pause"), schema_version: 1 }),
			"ACTION_SHAPE",
			1,
		);
		expectDiagnostic(
			JSON.stringify({
				seq: 1,
				action: "open_graph",
				target: "Graph",
				required: true,
				schema_version: 1,
				step_id: "legacy-1",
				surface: "graph",
			}),
			"ACTION_SHAPE",
			1,
		);
	});

	it("reports malformed non-object JSONL lines without ignoring valid neighbors", () => {
		const error = schemaError(
			`${JSON.stringify(action("flow.pause", "before"))}\nnot-json\n[]\n${JSON.stringify(action("flow.cancel", "after"))}`,
		);

		expect(error.diagnostics).toEqual([
			expect.objectContaining({ line: 2, code: "INVALID_JSON" }),
			expect.objectContaining({ line: 3, code: "ACTION_NOT_OBJECT" }),
		]);
	});

	it("rejects duplicate, blank, traversal-shaped, and oversized action IDs", () => {
		expectDiagnostic(
			jsonl(action("flow.pause", "same"), action("flow.cancel", "same")),
			"DUPLICATE_ACTION_ID",
			2,
		);
		for (const unsafe of ["", " ", "../escape", "a/b", "a\\b", `a${"x".repeat(128)}`]) {
			expectDiagnostic(
				jsonl({ ...action("flow.pause"), action_id: unsafe }),
				"UNSAFE_ACTION_ID",
				1,
			);
		}
	});

	it("requires target, payload, and wait_for to be plain objects", () => {
		for (const [field, value] of [
			["target", null],
			["target", []],
			["payload", "text"],
			["payload", []],
			["wait_for", null],
			["wait_for", []],
		] as const) {
			expectDiagnostic(
				jsonl({ ...action("flow.pause"), [field]: value }),
				"FIELD_NOT_OBJECT",
				1,
			);
		}
	});

	it("rejects unknown and explicit forbidden capability kinds", () => {
		for (const kind of [
			"unknown.action",
			"db.write",
			"event.append",
			"projection.seed",
			"scheduler.kick",
			"runtime.set_state",
			"fixture.load_success",
			"command_client.invoke",
			"ui.reload",
			"ui.sleep",
			"runner.restart",
		]) {
			expectDiagnostic(
				jsonl({ ...action("flow.pause"), kind }),
				"UNKNOWN_ACTION_KIND",
				1,
			);
		}
	});

	it("enforces integer timeouts inside the bounded default policy", () => {
		for (const timeoutMs of [0, -1, 1.5, 900_001, Number.NaN]) {
			expectDiagnostic(
				jsonl({ ...action("flow.pause"), timeout_ms: timeoutMs }),
				"TIMEOUT_POLICY",
				1,
			);
		}
		expect(
			parseWebUIActions(
				jsonl({ ...action("flow.pause"), timeout_ms: 900_000 }),
			)[0]?.timeout_ms,
		).toBe(900_000);
		try {
			parseWebUIActions(
				jsonl({ ...action("flow.pause"), timeout_ms: 180_001 }),
				{ maxTimeoutMs: 180_000 },
			);
			expect.fail("The explicit shorter policy must still reject its excess.");
		} catch (error) {
			expect((error as WebUIActionSchemaError).diagnostics).toEqual([
				expect.objectContaining({ line: 1, code: "TIMEOUT_POLICY" }),
			]);
		}
		expect(parseWebUIActions(jsonl(action("flow.pause")))[0]?.timeout_ms).toBe(
			1_000,
		);
	});

	it("rejects raw CSS, XPath, positional, fixture, expected-state, and direct-command fields", () => {
		for (const injected of [
			{ target: { selector: ".run-button" } },
			{ target: { xpath: "//button[1]" } },
			{ target: { nth: 0 } },
			{ target: { ref: session, first: true } },
			{ target: { fixture_id: "flow_1" } },
			{ wait_for: { kind: "expected_state", status: "succeeded" } },
			{ payload: { command_client: "invoke" } },
			{ payload: { reload: true } },
			{ payload: { sleep_ms: 100 } },
			{ payload: { restart_runner: true } },
		]) {
			expectDiagnostic(
				jsonl({ ...action("flow.pause"), ...injected }),
				"UNSAFE_CAPABILITY",
				1,
			);
		}
	});

	it("accepts only a logical screenshot name and rejects path escapes", () => {
		for (const name of [
			"../outside",
			"screenshots/frame",
			"screenshots\\frame",
			"/tmp/frame",
			"C:\\tmp\\frame",
			"frame\0hidden",
			"..",
		]) {
			expectDiagnostic(
				jsonl({
					...action("ui.screenshot"),
					payload: { name, full_page: false },
				}),
				"UNSAFE_ARTIFACT_NAME",
				1,
			);
		}
	});

	it("validates closed typed reference targets and kind compatibility", () => {
		expectDiagnostic(
			jsonl({ ...action("flow.pause"), target: { ref: graphNode } }),
			"TARGET_KIND_MISMATCH",
			1,
		);
		expectDiagnostic(
			jsonl({
				...action("operation.open"),
				target: {
					ref: { type: "operation", scope: "for_node", node: graphNode },
				},
			}),
			"INVALID_REFERENCE",
			1,
		);
		expectDiagnostic(
			jsonl({
				...action("graph.node.open"),
				target: {
					ref: { ...graphNode, name: "fixture-node", fixture_id: "node_1" },
				},
			}),
			"UNSAFE_CAPABILITY",
			1,
		);
	});

	it("validates the closed wait predicate union", () => {
		const waits = [
			{ kind: "none" },
			{ kind: "command.result", status: "completed" },
			{ kind: "read_model.changed", reference: session },
			{ kind: "event_seq.at_least", flow_run: flowRun, value: 7 },
			{ kind: "business_ref.available", reference: operation },
			{ kind: "ui.visible", reference: graphNode },
			{ kind: "ui.hidden", reference: graphNode },
			{ kind: "flow.status", flow_run: flowRun, status: "succeeded" },
		];
		for (const [index, waitFor] of waits.entries()) {
			expect(
				parseWebUIActions(
					jsonl({
						...action("ui.wait_for", `wait-${index}`),
						wait_for: waitFor,
					}),
				),
			).toHaveLength(1);
		}
		for (const waitFor of [
			{ kind: "arbitrary.callback", code: "return true" },
			{ kind: "ui.visible", selector: "#done" },
			{ kind: "event_seq.at_least", flow_run: flowRun, value: -1 },
			{ kind: "flow.status", flow_run: flowRun, status: "invented" },
		]) {
			expectDiagnostic(
				jsonl({ ...action("ui.wait_for"), wait_for: waitFor }),
				waitFor.kind === "ui.visible"
					? "UNSAFE_CAPABILITY"
					: "INVALID_WAIT",
				1,
			);
		}
	});

	it("requires one adjacent matching preview confirm and Run transaction", () => {
		expectDiagnostic(
			jsonl(action("graph.preview.confirm", "orphan-confirm")),
			"COMPOUND_SEQUENCE",
			1,
		);
		expectDiagnostic(
			jsonl({
				...action("graph.run.start", "orphan-preview-run"),
				target: { ref: preview },
			}),
			"COMPOUND_SEQUENCE",
			1,
		);
		expectDiagnostic(
			jsonl(
				action("graph.preview.confirm", "confirm"),
				{
					...action("graph.run.start", "run"),
					target: { ref: graphVersion },
				},
			),
			"COMPOUND_SEQUENCE",
			2,
		);
		expect(
			parseWebUIActions(
				jsonl(
					action("graph.preview.confirm", "confirm"),
					{
						...action("graph.run.start", "run"),
						target: { ref: preview },
					},
				),
			),
		).toHaveLength(2);
	});

	it("bounds diagnostics and never includes raw line contents", () => {
		const secret = "raw-secret-must-not-appear";
		const error = schemaError(
			Array.from({ length: 20 }, (_, index) =>
				JSON.stringify({ secret, invalid: index }),
			).join("\n"),
		);

		expect(error.diagnostics).toHaveLength(8);
		expect(error.message).not.toContain(secret);
		expect(JSON.stringify(error.diagnostics)).not.toContain(secret);
		expect(error.diagnostics.at(-1)).toEqual(
			expect.objectContaining({ code: "DIAGNOSTIC_LIMIT" }),
		);
	});

	it("counts every nonblank row before parsing past the configured action bound", () => {
		let error: WebUIActionSchemaError | undefined;
		try {
			parseWebUIActions(
				[
					"not-json-one",
					"not-json-two",
					JSON.stringify(action("flow.pause", "must-not-be-parsed")),
					"not-json-four",
				].join("\n"),
				{ maxActions: 2 },
			);
		} catch (candidate) {
			expect(candidate).toBeInstanceOf(WebUIActionSchemaError);
			error = candidate as WebUIActionSchemaError;
		}
		if (!error) throw new Error("Expected row-bound schema failure.");

		expect(error.diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ line: 3, code: "ACTION_LIMIT" }),
			]),
		);
		expect(error.diagnostics).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({ line: 4, code: "INVALID_JSON" }),
			]),
		);
	});

	it("rejects duplicate decoded member names at every JSON object depth", () => {
		const valid = JSON.stringify(action("flow.pause", "duplicate-member"));
		const rows = [
			valid.replace(
				'"action_id":"duplicate-member"',
				'"action_id":"first","action_id":"duplicate-member"',
			),
			valid.replace(
				'"action_id":"duplicate-member"',
				'"action_id":"first","\\u0061ction_id":"duplicate-member"',
			),
			valid.replace(
				'"target":{"ref":',
				'"target":{"ref":null,"ref":',
			),
			valid.replace('"payload":{}', '"payload":{"x":1,"x":2}'),
			valid.replace(
				'"wait_for":{"kind":"none"}',
				'"wait_for":{"kind":"none","\\u006bind":"none"}',
			),
		];

		for (const [index, row] of rows.entries()) {
			expectDiagnostic(row, "DUPLICATE_JSON_KEY", 1);
			expect(row, `duplicate row ${index + 1}`).toBeTypeOf("string");
		}
	});

	it("returns deeply immutable action data", () => {
		const [parsed] = parseWebUIActions(jsonl(action("operation.open")));

		expect(Object.isFrozen(parsed)).toBe(true);
		expect(Object.isFrozen(parsed.target)).toBe(true);
		expect("ref" in parsed.target).toBe(true);
		if (!("ref" in parsed.target)) {
			throw new Error("operation.open must retain its typed reference target");
		}
		expect(Object.isFrozen(parsed.target.ref)).toBe(true);
		expect(Object.isFrozen(parsed.payload)).toBe(true);
		expect(Object.isFrozen(parsed.wait_for)).toBe(true);
		expect(Object.isFrozen(parseWebUIActions(jsonl(action("flow.pause"))))).toBe(
			true,
		);
	});

	it("fails closed on policy overrides above every reviewed absolute ceiling", () => {
		const valid = jsonl(action("flow.pause", "policy-ceiling"));
		const oversizedOverrides = [
			{ maxTimeoutMs: DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxTimeoutMs + 1 },
			{ maxDiagnostics: DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxDiagnostics + 1 },
			{ maxActions: DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxActions + 1 },
			{ maxLineBytes: DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxLineBytes + 1 },
			{ maxTextBytes: DEFAULT_WEBUI_ACTION_SCHEMA_POLICY.maxTextBytes + 1 },
		];

		for (const override of oversizedOverrides) {
			expect(() => parseWebUIActions(valid, override)).toThrow(
				WebUIActionSchemaError,
			);
			try {
				parseWebUIActions(valid, override);
			} catch (error) {
				expect((error as WebUIActionSchemaError).diagnostics).toEqual([
					expect.objectContaining({ line: 0, code: "INVALID_POLICY" }),
				]);
			}
		}
	});

	it("rejects excessive JSON nesting with a bounded schema error instead of recursion failure", () => {
		const depth = 9_000;
		const nested = `${'{"x":'.repeat(depth)}null${"}".repeat(depth)}`;
		const row = JSON.stringify(action("flow.pause", "deep-json")).replace(
			'"payload":{}',
			`"payload":${nested}`,
		);

		let caught: unknown;
		try {
			parseWebUIActions(row);
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(WebUIActionSchemaError);
		expect((caught as WebUIActionSchemaError).diagnostics).toHaveLength(1);
		expect((caught as WebUIActionSchemaError).diagnostics[0]).toMatchObject({
			code: "JSON_NESTING_LIMIT",
		});
		expect(JSON.stringify((caught as WebUIActionSchemaError).diagnostics)).not.toContain(
			nested.slice(0, 100),
		);
	});

	it("uses the exact current CommandResultDTO status vocabulary", () => {
		for (const status of [
			"accepted",
			"completed",
			"failed",
			"command_conflict",
			"already_applied",
		] as const) {
			const row = {
				...action("flow.pause", `command-status-${status}`),
				wait_for: { kind: "command.result", status },
			};
			expect(parseWebUIActions(jsonl(row))).toHaveLength(1);
		}

		for (const obsolete of ["rejected", "conflict"]) {
			expectDiagnostic(
				jsonl({
					...action("flow.pause", `obsolete-${obsolete}`),
					wait_for: { kind: "command.result", status: obsolete },
				}),
				"INVALID_WAIT",
			);
		}
	});
});
