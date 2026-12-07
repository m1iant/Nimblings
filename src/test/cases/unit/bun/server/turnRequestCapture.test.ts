import { mkdtempSync, rmSync, readFileSync, appendFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { KeepModelAdapter } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { RestartModelAdapter } from "../../../../support/fixtures/server/restartHostModel.support";
import { storageModelRequest } from "../../../../support/harnesses/storageHarness";
import { compareRequestCaptures, createRequestCapture, fileRequestObserver, readCaptureLines, writeRequestCapture } from "../../../../tooling/turnRuntime/requestCapture";
import { environmentRequestObserver } from "../../../../tooling/turnRuntime/requestCaptureEnvironment";
import { validateCapture } from "../../../../tooling/turnRuntime/requestCaptureRunner";
import { requestCaptureDirectory, resetCaptureWorkspace } from "../../../../tooling/turnRuntime/requestCaptureWorkspace";
import { closeTempSessionDb, openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { withAsyncKeepWorld } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { beginTurnRequestTrace, finishTurnRequestTrace } from "../../../../support/fixtures/server/turnRequestTrace.support";
import { advanceCaptureClock, captureTracePosition } from "../../../../tooling/turnRuntime/requestCaptureTrace";
import { compareTurnTraces, readTrace, writeTurnTraceChannels } from "../../../../tooling/turnRuntime/requestCaptureComparison";
import { traceBytes, assertTraceEqual } from "../../../../support/common/turnLoopTrace";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { installTurnLoopSources } from "../../../../support/storage/turnLoopSources";
import * as storageUtils from "../../../../../storage/utils";
import { waitUntil } from "../../../../support/common/wait";

describe("raw turn request capture", () => {
	it("keeps fixture wait deadlines bounded while source capture freezes Date", async () => {
		const sources = installTurnLoopSources("bounded-wait");
		try { await expect(waitUntil(() => false, "a deliberately closed gate", { timeoutMs: 5, intervalMs: 1 })).rejects.toThrow("Timed out waiting"); }
		finally { sources.restore(); }
	});
	it("uses the same source implementation and raw trajectory in Vitest and standalone Restart Bun", () => {
		const directory = mkdtempSync(join(tmpdir(), "restart-source-driver-"));
		try {
			const child = spawnSync(process.execPath, [resolve("src/test/support/fixtures/server/restartCaptureBootstrap.support.ts"), "--source-probe"], {
				encoding: "utf8", env: { ...process.env, NIMBLINGS_TURN_REQUEST_CASE: "1", NIMBLINGS_TURN_REQUEST_CAPTURE: JSON.stringify({ trace: true, scene: "probe", file: join(directory, "requests.jsonl") }) },
			});
			expect(child.status, child.stderr).toBe(0);
			const sources = installTurnLoopSources("probe:case-1:child");
			try {
				const values = [sources.ids.next("runtime"), storageUtils.newStorageId("stored"), storageUtils.nowIso(), sources.clock.advanceBy(1234), Date.now(), new Date().toISOString(), Date()];
				expect(child.stdout).toBe(traceBytes({ values, ids: sources.entries, time: sources.time }) + "\n");
			} finally { sources.restore(); }
		} finally { rmSync(directory, { recursive: true, force: true }); }
	});
	it("captures real Captain requests and all storage channels before close, without allocating IDs at a boundary", async () => {
		const previous = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
		const directory = mkdtempSync(join(tmpdir(), "turn-full-trace-"));
		const workspace = join(directory, "fixed");
		try {
			for (const run of [1, 2]) {
				resetCaptureWorkspace(workspace, "captain-trace");
				const output = join(directory, `run-${run}`);
				process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = JSON.stringify({ file: join(output, "requests.jsonl"), scene: "captain-trace", workspace_root: workspace, trace: true });
				beginTurnRequestTrace();
				let db: Awaited<ReturnType<typeof openTempSessionDb>> | undefined;
				try {
					await withAsyncKeepWorld({ tag: "trace-roundtrip", script: () => ({ text: "DONE" }) }, async world => {
						db = world.db;
						await world.sendCaptain("A real request"); await world.waitForCaptainIdle();
						const before = captureTracePosition();
						assertTraceEqual(before, captureTracePosition());
						expect(before).toMatchObject({ case: 1, writes: [{ connection: 1 }] });
						expect(advanceCaptureClock(10)).toBe(true);
						expect(captureTracePosition()?.time).toBe(Number(before?.time) + 1);
					});
				} finally { if (db) closeTempSessionDb(db); finishTurnRequestTrace(); }
				writeTurnTraceChannels(output, 1);
				const request = JSON.parse(readCaptureLines(join(output, "requests.jsonl"))[0]!);
				expect(request.payload.trace_position.ids).toBeGreaterThan(0);
				expect(request.payload.trace_position.writes[0].entries).toBeGreaterThan(0);
			}
			const first = join(directory, "run-1"), second = join(directory, "run-2");
			expect(compareTurnTraces(first, second)).toMatchObject({ equal: true });
			const writes = readTrace(join(second, "writes.trace.json")) as any[];
			writes[0].connections[0].entries[0].sql += " ";
			writeFileSync(join(second, "writes.trace.json"), traceBytes(writes) + "\n");
			expect(compareTurnTraces(first, second)).toMatchObject({ equal: false, channel: "writes", difference: { path: "$[0].connections[0].entries[0].sql" } });
		} finally {
			if (previous === undefined) delete process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
			else process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = previous;
			rmSync(directory, { recursive: true, force: true });
		}
	});
	it("roundtrips the complete storage encoding, including undefined, binary and sparse members", () => {
		const directory = mkdtempSync(join(tmpdir(), "trace-encoding-"));
		try {
			const sparse = new Array(3); sparse[2] = undefined;
			const value = { missing: undefined, nil: null, binary: new Uint8Array([0, 255]), integer: 7n, negative: -0, nan: NaN, sparse, date: new Date("2030-01-01T00:00:00Z") };
			const file = join(directory, "trace.json"); writeFileSync(file, traceBytes(value) + "\n");
			assertTraceEqual(value, readTrace(file));
		} finally { rmSync(directory, { recursive: true, force: true }); }
	});
	it("recreates the caller's fixture workspace and database paths without changing ordinary allocations", async () => {
		const previous = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
		const directory = mkdtempSync(join(tmpdir(), "request-capture-workspace-"));
		const workspace = join(directory, "fixed");
		try {
			for (let run = 1; run <= 2; run++) {
				resetCaptureWorkspace(workspace, "fixed-scene");
				expect(existsSync(join(workspace, "previous-run"))).toBe(false);
				process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = JSON.stringify({ file: join(directory, "requests.jsonl"), scene: "fixed-scene", workspace_root: workspace });
				for (const ordinal of [1, 2]) {
					const db = await openTempSessionDb();
					try {
						expect(db.session.project_root).toBe(join(workspace, `session-${ordinal}`));
						expect(db.session.db_path.startsWith(db.session.project_root + "/")).toBe(true);
					} finally { closeTempSessionDb(db); }
				}
				expect(requestCaptureDirectory("restart")).toBe(join(workspace, "restart-1"));
				writeFileSync(join(workspace, "previous-run"), "must be removed before the next run");
			}
			for (const capture of [undefined, JSON.stringify({ file: join(directory, "requests.jsonl"), scene: "capture-without-path" })]) {
				if (capture === undefined) delete process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
				else process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = capture;
				expect(requestCaptureDirectory("restart")).toBeUndefined();
				const db = await openTempSessionDb();
				try { expect(db.session.project_root).toContain("/nimblings-test-session-"); }
				finally { closeTempSessionDb(db); }
			}
		} finally {
			if (previous === undefined) delete process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
			else process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = previous;
			rmSync(directory, { recursive: true, force: true });
		}
	});
	it("refuses to reset a nonempty workspace belonging to another caller", () => {
		const directory = mkdtempSync(join(tmpdir(), "request-capture-ownership-"));
		try {
			writeFileSync(join(directory, "keep"), "foreign data");
			expect(() => resetCaptureWorkspace(directory, "scene")).toThrow("unowned");
			expect(readFileSync(join(directory, "keep"), "utf8")).toBe("foreign data");
		} finally { rmSync(directory, { recursive: true, force: true }); }
	});
	it("shares the opt-in sequence across fixture adapters and rejects a missing dispatch", async () => {
		const previous = process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
		const directory = mkdtempSync(join(tmpdir(), "request-capture-env-"));
		try {
			delete process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
			expect(environmentRequestObserver("disabled")).toBeUndefined();
			const file = join(directory, "requests.jsonl");
			process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = JSON.stringify({ file, scene: "handoff" });
			const keep = new KeepModelAdapter(() => ({ text: "one" }));
			const restart = new RestartModelAdapter(() => ({ text: "two" }));
			for await (const _ of keep.stream({ request: storageModelRequest() })) { /* dispatch */ }
			for await (const _ of restart.stream({ request: storageModelRequest() })) { /* dispatch */ }
			const lines = readCaptureLines(file);
			expect(validateCapture(lines).map(record => record.seq)).toEqual([1, 2]);
			expect(() => validateCapture(lines.slice(1))).toThrow("Invalid or missing");
			expect(() => validateCapture([])).toThrow("Empty");
			appendFileSync(file, "\n");
			expect(() => readCaptureLines(file)).toThrow("Blank capture line");
		} finally {
			if (previous === undefined) delete process.env.NIMBLINGS_TURN_REQUEST_CAPTURE;
			else process.env.NIMBLINGS_TURN_REQUEST_CAPTURE = previous;
			rmSync(directory, { recursive: true, force: true });
		}
	});
	it("serializes before the script and retains exact context and request key order", async () => {
		const capture = createRequestCapture();
		const input = { request: storageModelRequest(), call_context: { model_call_id: "call-exact", operation_id: "operation-exact" } };
		const original = JSON.stringify(input.request);
		const adapter = new KeepModelAdapter(() => {
			expect(capture.records).toHaveLength(1);
			input.request.input[0]!.text = "changed after dispatch";
			return { text: "finished" };
		}, false, capture.observe("observer", "KeepModelAdapter"));
		for await (const _ of adapter.stream(input)) { /* exhaust the real adapter */ }
		expect(capture.records[0]).toMatchObject({ seq: 1, kind: "model_request", payload: {
			call_context_present: true, call_context: input.call_context, request_json: original,
		} });
		expect(adapter.requests).toHaveLength(1);
	});
	it("is optional and observer errors propagate instead of producing a complete export", async () => {
		const input = { request: storageModelRequest() };
		const off = new KeepModelAdapter(() => ({ text: "unchanged" }));
		const events = [];
		for await (const event of off.stream(input)) events.push(event.kind);
		expect(events).toEqual(["text_delta", "completed"]);
		const on = new KeepModelAdapter(() => { throw new Error("must not run"); }, false, () => { throw new Error("capture failed"); });
		await expect(on.stream(input)[Symbol.asyncIterator]().next()).rejects.toThrow("capture failed");
	});
	it("shares the caller sequence without consuming its own IDs", async () => {
		const capture = createRequestCapture();
		capture.sink.record("transaction", { state: "begin" });
		const adapter = new RestartModelAdapter(() => ({ text: "done" }), undefined, capture.observe("restart", "RestartModelAdapter"));
		for await (const _ of adapter.stream({ request: storageModelRequest() })) { /* exhaust */ }
		expect(capture.records.map(record => [record.seq, record.kind])).toEqual([[1, "transaction"], [2, "model_request"]]);
		expect(capture.records[1]!.payload).toMatchObject({ call_context_present: false, call_context: null });
	});
	it("compares byte for byte, reports ordered field paths, and rejects missing/extra/empty records", () => {
		const capture = createRequestCapture();
		capture.observe("compare", "KeepModelAdapter")({ request: storageModelRequest() });
		const before = capture.records.map(record => JSON.stringify(record));
		expect(compareRequestCaptures(before, [...before])).toBeNull();
		const bad = structuredClone(capture.records[0]!);
		const request = JSON.parse(bad.payload.request_json as string);
		request.input[0].text = "one byte changes the verdict";
		bad.payload.request_json = JSON.stringify(request);
		expect(compareRequestCaptures(before, [JSON.stringify(bad)])).toMatchObject({ entry: 1, seq: 1, path: "$.payload.request_json.input[0].text", before: before[0] });
		expect(compareRequestCaptures(before, [...before, before[0]!])).toMatchObject({ entry: 2, before: null });
		expect(() => compareRequestCaptures([], [])).toThrow("Empty");
	});
	it("appends synchronously across closed-writer handoff and writes truthful manifests", () => {
		const root = mkdtempSync(join(tmpdir(), "turn-capture-format-"));
		try {
			const file = join(root, "requests.jsonl"), input = { request: storageModelRequest() };
			fileRequestObserver(file, "reopen", "RestartModelAdapter")(input);
			fileRequestObserver(file, "reopen", "RestartModelAdapter")(input);
			const records = readCaptureLines(file).map(line => JSON.parse(line));
			expect(records.map(record => [record.seq, record.payload.request_ordinal])).toEqual([[1, 1], [2, 2]]);
			writeRequestCapture(join(root, "export"), records, { scene: "reopen", complete: true });
			expect(JSON.parse(readFileSync(join(root, "export/manifest.json"), "utf8"))).toMatchObject({ scene: "reopen", request_count: 2 });
			expect(() => writeRequestCapture(join(root, "empty"), [], {})).toThrow("No model requests");
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
});

describe("write-error stack comparison scope", () => {
	const stack = "Error: source text stays at file.ts:7:8\n    at first (/task/source.ts:11:2)\n    at /task/second.ts:22:3\n    at nativeFrame (native)";
	const moved = () => stack.replace(":11:2)", ":110:20)").replace(":22:3\n", ":220:30\n");
	const specimen = () => [{ case: 1, generation: "parent", connections: [{ connection: 1, session: "session", entries: [{
		sequence: 1, kind: "boundary", action: "ROLLBACK", sql: null, method: "default",
		bindings: [{ stack }], prepareBindings: [], targets: [], transaction: { id: 1, depth: 1, parent: null },
		outcome: { status: "threw", error: { name: "Error", message: "source text stays at file.ts:7:8", stack, code: "EXACT", detail: { stack } } },
	}] }] }];
	type Snapshot = ReturnType<typeof specimen>;
	const errorOf = (value: Snapshot) => value[0]!.connections[0]!.entries[0]!.outcome.error;

	function compareChanged(
		change: (value: Snapshot) => void,
		channel = "writes",
		changeFile?: (right: string) => void,
	) {
		const root = mkdtempSync(join(tmpdir(), "turn-stack-comparison-"));
		try {
			const left = join(root, "left"), right = join(root, "right");
			const capture = createRequestCapture(), request = storageModelRequest();
			request.input[0]!.text = stack;
			capture.observe("stack-rule", "self-check")({ request });
			writeRequestCapture(left, capture.records, {});
			writeRequestCapture(right, capture.records, {});
			const before = specimen(), after = structuredClone(before);
			change(after);
			for (const name of ["writes", "events", "checkpoints", "ids", "time"]) {
				writeFileSync(join(left, `${name}.trace.json`), traceBytes(name === channel ? before : []) + "\n");
				writeFileSync(join(right, `${name}.trace.json`), traceBytes(name === channel ? after : []) + "\n");
			}
			changeFile?.(right);
			const originalLeft = readFileSync(join(left, "writes.trace.json"));
			const originalRight = readFileSync(join(right, "writes.trace.json"));
			const result = compareTurnTraces(left, right);
			expect(readFileSync(join(left, "writes.trace.json"))).toEqual(originalLeft);
			expect(readFileSync(join(right, "writes.trace.json"))).toEqual(originalRight);
			return result;
		} finally { rmSync(root, { recursive: true, force: true }); }
	}

	it("ignores only frame line/column suffixes in both stack formats, preserving raw files", () => {
		expect(compareChanged(value => { errorOf(value).stack = moved(); })).toMatchObject({ equal: true });
	});

	const changedErrors: Array<[string, (value: Snapshot) => void]> = [
		["frame function", value => { errorOf(value).stack = stack.replace("at first (", "at changed ("); }],
		["frame file", value => { errorOf(value).stack = stack.replace("/task/source.ts", "/other/source.ts"); }],
		["frame order", value => { const lines = stack.split("\n"); errorOf(value).stack = [lines[0], lines[2], lines[1], lines[3]].join("\n"); }],
		["frame count", value => { errorOf(value).stack = stack.split("\n").filter((_, index) => index !== 2).join("\n"); }],
		["stack header", value => { errorOf(value).stack = stack.replace("file.ts:7:8", "file.ts:70:80"); }],
		["error name", value => { errorOf(value).name = "ChangedError"; }],
		["error message", value => { errorOf(value).message = "source text stays at file.ts:70:80"; }],
		["other own error property", value => { errorOf(value).code = "CHANGED"; }],
		["nested stack property", value => { errorOf(value).detail.stack = moved(); }],
		["write binding stack property", value => { value[0]!.connections[0]!.entries[0]!.bindings[0]!.stack = moved(); }],
	];
	it.each(changedErrors)("still rejects a changed %s", (ignoredName, change) => {
		expect(compareChanged(change)).toMatchObject({ equal: false, channel: "writes" });
	});

	it("does not treat non-frame stack text as a source location", () => {
		expect(compareChanged(value => { errorOf(value).stack += "\nsource text /task/file.ts:10:20"; })).toMatchObject({ equal: false, channel: "writes" });
	});

	it.each(["events", "checkpoints", "ids", "time"])("keeps %s stack-looking values byte-exact", channel => {
		expect(compareChanged(value => { errorOf(value).stack = moved(); }, channel)).toMatchObject({ equal: false, channel });
	});

	it("keeps stack-looking request text byte-exact", () => {
		expect(compareChanged(() => {}, "writes", right => {
			const file = join(right, "requests.jsonl"), entry = JSON.parse(readFileSync(file, "utf8"));
			const request = JSON.parse(entry.payload.request_json);
			request.input[0].text = moved();
			entry.payload.request_json = JSON.stringify(request);
			writeFileSync(file, JSON.stringify(entry) + "\n");
		})).toMatchObject({ equal: false, channel: "requests" });
	});

	describe("turn-loop layer frames (QUESTION-14-7)", () => {
		const root = "/repo/src";
		const below = [
			"TurnSteerContinuationRequiredError: Accepted Steer requires another ModelCall in the same Turn.",
			`    at ${root}/storage/agents/agentSpawnFactOwner.ts:331:7`,
			`    at completeAgentRound (${root}/execution/agents/agentRuntime.ts:1850:3)`,
		];
		const oldStack = [...below, `    at drainAgentTurn (${root}/execution/agents/agentRuntime.ts:920:5)`, "    at processTicksAndRejections (native)"].join("\n");
		const newStack = [...below,
			`    at inspectBody (${root}/execution/agents/agentRuntime.ts:930:9)`,
			`    at inRoundCatch (${root}/execution/agents/agentRuntime.ts:1033:20)`,
			`    at inspect (${root}/execution/agents/agentRuntime.ts:940:11)`,
			`    at phases (${root}/turnLoop/modelTurnLoop.ts:44:30)`,
			`    at runModelTurn (${root}/turnLoop/modelTurnLoop.ts:63:18)`,
		].join("\n");
		const compareStacks = (left: string, right: string, channel = "writes") => compareChanged(value => { errorOf(value).stack = right; }, channel, file => {
			const leftFile = join(file, "..", "left", `${channel}.trace.json`);
			const snapshot = specimen();
			snapshot[0]!.connections[0]!.entries[0]!.outcome.error.stack = left;
			writeFileSync(leftFile, traceBytes(snapshot) + "\n");
		});

		it("treats the old loop frame and the new phase/driver frames as the same layer", () => {
			expect(compareStacks(oldStack, newStack)).toMatchObject({ equal: true });
		});

		it("pairs the old Captain entry with each approved Captain phase and synchronous finish frame", () => {
			const inner = ["Error: actual failure", `    at actualBusinessHelper (${root}/server/captain/captainToolSet.ts:9:2)`];
			const oldCaptainStack = [...inner, `    at runCaptainAgentMessage (${root}/server/captain/captainExecution.ts:782:5)`].join("\n");
			for (const phase of ["initialize", "enterRound", "prepareRound", "beforeModel", "obtainResponse", "afterResponse", "inspect", "runTools", "finishCaptainMessage"]) {
				const currentCaptainStack = [...inner, `    at CaptainTurnOwner.${phase} (${root}/server/captain/captainExecution.ts:900:8)`,
					`    at phases (${root}/turnLoop/modelTurnLoop.ts:44:30)`].join("\n");
				expect(compareStacks(oldCaptainStack, currentCaptainStack), phase).toMatchObject({ equal: true });
			}
		});

		it("still rejects a changed frame below the loop layer", () => {
			expect(compareStacks(oldStack, newStack.replace("at completeAgentRound (", "at failAgentRound ("))).toMatchObject({ equal: false, channel: "writes" });
		});

		it("rejects an unlisted frame in the loop-layer position", () => {
			const unlisted = newStack.replace(`    at inspectBody (`, `    at helperBody (${root}/execution/agents/agentRuntime.ts:1:1)\n    at inspectBody (`);
			expect(compareStacks(oldStack, unlisted)).toMatchObject({ equal: false, channel: "writes" });
		});

		it("does not accept a listed function name from another file", () => {
			const elsewhere = newStack.replace(`inspectBody (${root}/execution/agents/agentRuntime.ts`, `inspectBody (${root}/execution/agents/otherRuntime.ts`);
			expect(compareStacks(oldStack, elsewhere)).toMatchObject({ equal: false, channel: "writes" });
		});

		it("rejects a stack that lost its loop layer", () => {
			expect(compareStacks(oldStack, below.join("\n"))).toMatchObject({ equal: false, channel: "writes" });
		});

		it("cuts only write-error stacks, not other channels", () => {
			expect(compareStacks(oldStack, newStack, "events")).toMatchObject({ equal: false, channel: "events" });
		});
	});

	it("keeps write-file encoding changes byte-exact", () => {
		expect(compareChanged(() => {}, "writes", right => appendFileSync(join(right, "writes.trace.json"), "\n")))
			.toMatchObject({ equal: false, channel: "writes", difference: { path: "$[bytes]" } });
	});
});
