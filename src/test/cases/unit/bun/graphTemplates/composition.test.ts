import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution";
import type { JsonValue } from "../../../../../core";
import { stringify } from "yaml";
import { compileGraph, parseGraphSource, parallelStructure, GRAPH_FORCE_HINT_CODES, type DraftGraph } from "../../../../../graph";
import { createGraphTemplateCatalog, resolveGraphTemplateReferences } from "../../../../../graphTemplates";

let workspace: string;
beforeAll(async () => { workspace = await mkdtemp(join(tmpdir(), "nimblings-template-composition-")); });
afterAll(async () => { await rm(workspace, { recursive: true, force: true }); });

const ts = (code: string, extra: Record<string, unknown> = {}) => ({ kind: "TypeScriptNode", code, ...extra });
const agent = (initialPrompt: string, extra: Record<string, unknown> = {}) => ({ kind: "AINode", initial_prompt: initialPrompt, ...extra });
const check = () => ({ kind: "ShellNode", command: "true", nonzero_exit: "result" });
const base = () => ({
	name: "Bundled template composition",
	execution_profile: { rerun: "safe", recovery: "restart", reason: "Only task-owned project files are overwritten." },
});
async function compile(source: object): Promise<DraftGraph> {
	const resolved = await resolveGraphTemplateReferences(stringify(source, { defaultStringType: "QUOTE_DOUBLE" }), createGraphTemplateCatalog(workspace));
	expect(resolved.diagnostics).toEqual([]);
	const parsed = parseGraphSource(resolved.text, { templates: resolved.templates });
	expect(parsed.ok, JSON.stringify(!parsed.ok && parsed.diagnostics)).toBe(true);
	if (!parsed.ok) throw new Error("Template composition did not parse");
	const draft = parsed.revision.draft_graph;
	const compiled = await compileGraph({ draft, actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true }, projectRoot: workspace });
	expect(compiled.ok, JSON.stringify(compiled.diagnostics, null, 2)).toBe(true);
	expect(compiled.diagnostics.filter(d => GRAPH_FORCE_HINT_CODES.has(d.code))).toEqual([]);
	return draft;
}

// Decisions preserve the check envelope. A TypeScript relay returning only text
// would erase data.exit_code/verdict before list_loop records the item's result.
const relay = () => ({ kind: "DecisionNode", code: 'return "next";' });

function listSource() {
	return {
		...base(),
		templates: { list: { from: "list_loop" }, retry: { from: "count_loop" } },
		uses: {
			list: [{ each: "attempt_1", out: "report_1", reset: "attempts_1" }],
			retry: [{ do: "work_1", check: "check_1", out: "next_1", stop: "rejected_1", budget: 3 }],
		},
		nodes: {
			start_1: { kind: "StartNode" },
			work_1: agent("Implement the item in your incoming message. Run the focused tests for your change."),
			check_1: check(),
			rejected_1: relay(),
			report_1: ts('return JSON.stringify(ctx.variables.get("list_results_1"));', { reads_variables: ["list_results_1"] }),
			publish_1: { kind: "OutputNode", format: "plain_text" },
			done_1: { kind: "EndNode", label: "Done" },
		},
		edges: {
			"start_1 > next_1": null,
			"rejected_1 > next_1": { case: "next" },
			"report_1 > publish_1": null, "publish_1 > done_1": null,
		},
	};
}

function boardSource(withRetries = false) {
	const source = {
			...base(),
			templates: {
				board: { from: "task_board" }, lane: { from: "board_lane" },
				item: {
					params: [],
					nodes: {
						"msg_<%_n_%>": ts('const c = (ctx.variables.get("current_1") ?? {}) as Record<string, string>; return "Implement item: " + c["lane_<%_n_%>"];', { reads_variables: ["current_1"] }),
						"work_<%_n_%>": agent("Implement only the independent item in your incoming message."),
						"check_<%_n_%>": check(),
					},
					edges: { "msg_<%_n_%> > work_<%_n_%>": null, "work_<%_n_%> > check_<%_n_%>": null },
				},
			},
			uses: {
				board: [{ lanes: 2, out: "report_1" }],
				lane: [1, 2].map(n => ({ board: "board_1", current: "current_1", fork: "fork_1", join: "join_1", work: `msg_${n}`, work_end: `check_${n}` })),
				item: [{}, {}],
			},
			nodes: { start_1: { kind: "StartNode" }, report_1: { kind: "OutputNode", format: "plain_text" }, done_1: { kind: "EndNode" } },
			edges: { "start_1 > fork_1": null, "report_1 > done_1": null },
	};
	if (!withRetries) return source;
	return {
		...source,
		templates: {
			...source.templates, retry: { from: "count_loop" },
			item: {
				...source.templates.item,
				nodes: {
					...source.templates.item.nodes,
					"msg_<%_n_%>": ts('ctx.variables.set("attempts_<%_n_%>", 0); const c = (ctx.variables.get("current_1") ?? {}) as Record<string, string>; return "Implement item: " + c["lane_<%_n_%>"];', { reads_variables: ["current_1"], writes_variables: ["attempts_<%_n_%>"] }),
					"failed_<%_n_%>": ts("return JSON.stringify(ctx.handoff ?? null);"),
				},
				edges: {
					"msg_<%_n_%> > attempt_<%_n_%>": null,
				},
			},
		},
		uses: {
			...source.uses,
			lane: source.uses.lane.map((lane, i) => ({ ...lane, work_end: `failed_${i + 1}` })),
			retry: [1, 2].map(n => ({ do: `work_${n}`, check: `check_${n}`, out: `record_${n}`, stop: `failed_${n}`, budget: 3 })),
		},
	};
}

function stackSource() {
	return {
			...base(), templates: { stack: { from: "stack_loop" } },
			uses: { stack: [{ open: "open_1", close: "close_1", out: "report_1", folder: "research", max_depth: 3, max_items: 8 }] },
			nodes: {
				start_1: { kind: "StartNode" },
				open_1: agent("Answer the sub-question and write notes to the path in your incoming message. Return only needed sub-questions as data.new_items.", {
					conversation_scope: "visit", data_schema: { type: "object", properties: { new_items: { type: "array", items: { type: "string" } } }, required: ["new_items"] },
				}),
				close_1: agent("Combine the notes and completed child results into the requested result file.", { conversation_scope: "visit" }),
				report_1: ts('return JSON.stringify({frames: ctx.variables.get("frames_1"), left: ctx.variables.get("left_1")});', { reads_variables: ["frames_1", "left_1"] }),
				publish_1: { kind: "OutputNode", format: "plain_text" }, done_1: { kind: "EndNode", label: "Done" },
			},
			edges: { "start_1 > init_1": null, "report_1 > publish_1": null, "publish_1 > done_1": null },
	};
}

describe("bundled skeletons compiled in complete Graphs", () => {
	it.each(["check", "attempt"])("count_loop supports the %s-first entry and stop_path", async (entry) => {
		const graph = await compile({
			...base(),
			templates: { retry: { from: "count_loop" }, stop: { from: "stop_path" } },
			uses: { retry: [{ do: "work_1", check: "check_1", out: "report_1", stop: "note_1", budget: 3 }], stop: [{ end: "stopped_1" }] },
			nodes: {
				start_1: { kind: "StartNode" }, check_1: { ...check(), ...(entry === "check" ? { loop_label: "Fix the tests" } : {}) },
				work_1: agent("Fix the failing project tests in the incoming message; preserve the checker's files."),
				report_1: { kind: "OutputNode", format: "plain_text" }, done_1: { kind: "EndNode", label: "Done" },
				stopped_1: { kind: "EndNode", label: "Stopped with the user's decision" },
			},
			edges: { [`start_1 > ${entry === "check" ? "check_1" : "attempt_1"}`]: null, "report_1 > done_1": null },
		});
		expect(graph.nodes.filter(n => n.kind === "EndNode")).toHaveLength(2);
	});

	it("rejects connecting count_loop pass and stop to the same external node", async () => {
		const source = listSource();
		source.uses.retry[0]!.out = "next_1";
		source.uses.retry[0]!.stop = "next_1";
		const resolved = await resolveGraphTemplateReferences(stringify(source, { defaultStringType: "QUOTE_DOUBLE" }), createGraphTemplateCatalog(workspace));
		expect(resolved.diagnostics).toEqual([]);
		expect(parseGraphSource(resolved.text, { templates: resolved.templates })).toMatchObject({ ok: false, diagnostics: expect.arrayContaining([expect.objectContaining({ code: "graph_source_duplicate_edge" })]) });
	});

	it("list_loop surrounds a per-item count_loop, preserving both result envelopes on return", async () => {
		const graph = await compile(listSource());
		expect(parallelStructure(graph).sections).toHaveLength(0);
		expect(graph.contract.variables.map(v => v.name)).toEqual(expect.arrayContaining(["list_items_1", "list_results_1", "attempts_1"]));
	});

	it("task_board joins two board_lanes, each with its own instantiated per-item work", async () => {
		const graph = await compile(boardSource());
		const sections = parallelStructure(graph).sections;
		expect(sections).toHaveLength(1);
		expect(graph.nodes.filter(n => n.kind === "AINode").map(n => n.graph_node_id)).toEqual(["work_1", "work_2"]);
	});

	it("task_board also supports a separate bounded count_loop inside each lane", async () => {
		const graph = await compile(boardSource(true));
		expect(parallelStructure(graph).sections).toHaveLength(1);
		expect(graph.contract.variables.map(v => v.name)).toEqual(expect.arrayContaining(["attempts_1", "attempts_2"]));
	});

	it("stack_loop opens separate-visit AINodes, closes parents and reports remaining items", async () => {
		await compile(stackSource());
	});
});

// Exercise the shipped programs through the real TypeScript service/child runner;
// no provider, product database or handwritten copy of a template's program.
let execution = 0;
function stateOf(graph: DraftGraph): Record<string, JsonValue> {
	return Object.fromEntries(graph.contract.variables.map(v => [v.name, v.initial ?? null]));
}
async function run(graph: DraftGraph, id: string, variables: Record<string, JsonValue>, handoff?: JsonValue): Promise<string | boolean> {
	const node = graph.nodes.find(n => n.graph_node_id === id)!;
	if (node.kind !== "TypeScriptNode" && node.kind !== "DecisionNode") throw new Error("Expected code node");
	const operation = `template_execution_${++execution}`;
	const request = {
		code: node.kind === "DecisionNode" ? node.config.code : node.config.code ?? "",
		operationRef: { typescriptExecutionId: operation, operationId: operation },
		compileBindings: { variables: graph.contract.variables.map(({ name, type }) => ({ name, type })) },
		variableSnapshot: variables, handoffValue: handoff,
		handoffText: typeof handoff === "string" ? handoff : (handoff && typeof handoff === "object" && !Array.isArray(handoff) && typeof handoff.text === "string" ? handoff.text : ""),
	};
	const service = createTypeScriptExecutionService();
	if (node.kind === "DecisionNode") {
		const outcome = await service.runTypeScriptDecision(request);
		expect(outcome.kind, JSON.stringify(outcome)).toBe("succeeded");
		if (outcome.kind !== "succeeded") throw new Error("Decision execution failed");
		return outcome.value;
	}
	const outcome = await service.runTypeScriptNode(request);
	expect(outcome.kind, JSON.stringify(outcome)).toBe("succeeded");
	if (outcome.kind !== "succeeded") throw new Error("TypeScriptNode execution failed");
	for (const write of outcome.requestedVariableWrites) variables[write.name] = write.value;
	return outcome.resultText;
}

describe("bundled template control state", () => {
	it("records special item names and resets attempts only when starting another item", async () => {
		const graph = await compile(listSource());
		const state = stateOf(graph);
		state.list_items_1 = ["none", "constructor", "__proto__"];
		const passed = { text: "Checks passed", data: { exit_code: 0 } };
		for (const item of state.list_items_1) {
			expect(await run(graph, "next_1", state, passed)).toBe(item);
			expect(await run(graph, "list_has_1", state, item)).toBe("item");
			expect(state.attempts_1).toBe(0);
			state.attempts_1 = 2;
		}
		expect(await run(graph, "next_1", state, passed)).toBe("none");
		expect(await run(graph, "list_has_1", state, "none")).toBe("none");
		expect(state.list_results_1).toEqual({ none: "passed", constructor: "passed", ["__proto__"]: "passed" });
		expect(state.attempts_1).toBe(2);
	});

	it("does not count the initial check as an implementation attempt and stops after the total attempt budget", async () => {
		const graph = await compile(listSource());
		const state = stateOf(graph);
		const failed = { text: "Test failed", data: { exit_code: 1 } };
		expect(await run(graph, "passed_1", state, failed)).toBe("retry");
		expect(state.attempts_1).toBe(0);
		for (let attempt = 1; attempt <= 3; attempt++) {
			expect(await run(graph, "attempt_1", state, failed)).toContain(`Attempt ${attempt} of 3.`);
			expect(await run(graph, "passed_1", state, failed)).toBe(attempt === 3 ? "stop" : "retry");
		}
		expect(await run(graph, "passed_1", state, { text: "Pass", data: { verdict: "pass" } })).toBe("pass");
	});

	it("closes leaves in code, explores siblings depth-first, then closes the parent", async () => {
		const graph = await compile(stackSource());
		const state = stateOf(graph);
		state.root_1 = "Captain";
		await run(graph, "init_1", state);
		await run(graph, "push_1", state, { text: "Captain notes", data: { new_items: ["First", "Second"] } });
		expect(state.stack_1).toEqual(["1", "3", "2"]);
		for (const child of ["First", "Second"]) {
			expect(await run(graph, "top_1", state)).toBe("open");
			expect(await run(graph, "open_msg_1", state)).toContain(`Path from the root: Captain > ${child}`);
			await run(graph, "push_1", state, { text: "Leaf notes", data: { new_items: [] } });
		}
		expect(await run(graph, "top_1", state)).toBe("close");
		const message = await run(graph, "close_msg_1", state);
		expect(message).toContain("notes/2.md");
		expect(message).toContain("notes/3.md");
		expect(message).not.toContain("(not finished)");
		await run(graph, "pop_1", state);
		expect(await run(graph, "top_1", state)).toBe("empty");
		expect(state.stack_1).toEqual([]);
		expect(state.frames_1).toMatchObject({ "1": { result: ".nimblings/work/research/results/1.md" } });
	});
});

describe("template edge cases", () => {
	it("two board lanes claim different items and preserve mixed check outcomes for special names", async () => {
		const graph = await compile(boardSource());
		const state = stateOf(graph);
		state.items_1 = ["none", "__proto__", "constructor"];
		await run(graph, "fork_1", state);
		expect(await run(graph, "claim_1", state)).toBe("none");
		expect(await run(graph, "has_1", state, "none")).toBe("work");
		expect(await run(graph, "claim_2", state)).toBe("__proto__");
		await run(graph, "record_1", state, { text: "Pass", data: { exit_code: 0 } });
		expect(await run(graph, "claim_1", state)).toBe("constructor");
		await run(graph, "record_2", state, { text: "Fail", data: { exit_code: 1 } });
		await run(graph, "record_1", state, { text: "Pass", data: { verdict: "pass" } });
		await run(graph, "claim_1", state);
		expect(await run(graph, "has_1", state, "none")).toBe("none");
		expect(state.board_1).toEqual({ todo: [], taken: {}, done: { none: "passed", ["__proto__"]: "failed", constructor: "passed" } });
	});

	it("stop_path preserves structured reviewer points in the message to its asking AINode", async () => {
		const graph = await compile({
			...base(), templates: { stop: { from: "stop_path" } }, uses: { stop: [{ end: "stopped_1" }] },
			nodes: { start_1: { kind: "StartNode" }, stopped_1: { kind: "EndNode", label: "Stopped" } },
			edges: { "start_1 > note_1": null },
		});
		const points = [{ file: "src/a.ts", line: 7, reason: "Incorrect result" }];
		expect(await run(graph, "note_1", stateOf(graph), { text: "Needs repair", data: { verdict: "revise", points } })).toContain(JSON.stringify(points));
	});

	it.each([{ max_depth: 0, max_items: 8 }, { max_depth: 3, max_items: 1 }])("stack_loop retains items excluded by limits %j", async (limits) => {
		const source = stackSource();
		Object.assign(source.uses.stack[0]!, limits);
		const graph = await compile(source);
		const state = stateOf(graph);
		state.root_1 = "Captain";
		await run(graph, "init_1", state);
		await run(graph, "push_1", state, { text: "Captain", data: { new_items: ["A", "B"] } });
		expect(state.left_1).toEqual(["A", "B"]);
		expect(Object.keys(state.frames_1!)).toHaveLength(1);
		expect(await run(graph, "top_1", state)).toBe("empty");
	});

	it("stack_loop treats prototype-like names as real unseen items", async () => {
		const graph = await compile(stackSource());
		const state = stateOf(graph);
		state.root_1 = "Captain";
		await run(graph, "init_1", state);
		await run(graph, "push_1", state, { text: "Captain", data: { new_items: ["constructor", "__proto__"] } });
		expect(state.seen_1).toEqual({ Captain: "1", constructor: "2", ["__proto__"]: "3" });
		expect(state.stack_1).toEqual(["1", "3", "2"]);
	});
});

describe("shared and recursive discoveries", () => {
	it("completes a queued shared child before its referencing parent and ignores active back-links", async () => {
		const graph = await compile(stackSource());
		const state = stateOf(graph);
		state.root_1 = "Captain";
		await run(graph, "init_1", state);
		await run(graph, "push_1", state, { text: "Captain notes", data: { new_items: ["A", "B", "A"] } });
		expect(state.stack_1).toEqual(["1", "3", "2"]);
		await run(graph, "push_1", state, { text: "A notes", data: { new_items: ["B", "B"] } });
		expect(state.stack_1).toEqual(["1", "2", "3"]);
		expect(await run(graph, "top_1", state)).toBe("open");
		await run(graph, "push_1", state, { text: "B notes", data: { new_items: ["Captain", "A", "B"] } });
		// B's only links are to active ancestors or itself, so it closes as a leaf.
		expect(await run(graph, "top_1", state)).toBe("close");
		expect(state.frames_1).toMatchObject({ "2": { children: ["3"] }, "3": { children: [], result: ".nimblings/work/research/notes/3.md" } });
		const aMessage = await run(graph, "close_msg_1", state);
		expect(aMessage).toContain("- B: .nimblings/work/research/notes/3.md");
		expect(aMessage).not.toContain("(not finished)");
		await run(graph, "pop_1", state);
		expect(await run(graph, "top_1", state)).toBe("close");
		expect(await run(graph, "close_msg_1", state)).not.toContain("(not finished)");
		await run(graph, "pop_1", state);
		expect(await run(graph, "top_1", state)).toBe("empty");
		expect(Object.keys(state.frames_1!)).toHaveLength(3);
	});
});

describe("different skeleton families in one Graph", () => {
	it("runs a task board then a list with an inner count loop without colliding internal names", async () => {
		const board = boardSource();
		const rename: Record<string, string> = { work_1: "fix_1", check_1: "tests_1", report_1: "listreport_1", publish_1: "listpublish_1" };
		const list = JSON.parse(JSON.stringify(listSource()).replace(/\b(work_1|check_1|report_1|publish_1)\b/g, id => rename[id]!));
		const edges = { ...board.edges, ...list.edges };
		delete edges["start_1 > next_1"];
		delete edges["report_1 > done_1"];
		edges["report_1 > next_1"] = null;
		const graph = await compile({
			...base(), templates: { ...board.templates, ...list.templates },
			uses: { ...board.uses, ...list.uses }, nodes: { ...board.nodes, ...list.nodes }, edges,
		});
		expect(parallelStructure(graph).sections).toHaveLength(1);
		expect(graph.contract.variables.map(v => v.name)).toEqual(expect.arrayContaining(["items_1", "current_1", "list_items_1", "list_current_1", "list_results_1"]));
	});
});

describe("per-item retry outcome transport", () => {
	it("records a direct success and an exhausted loop returned through work_end", async () => {
		const graph = await compile(boardSource(true));
		const state = stateOf(graph);
		state.items_1 = ["bad", "good"];
		await run(graph, "fork_1", state);
		await run(graph, "claim_1", state);
		await run(graph, "claim_2", state);
		const failedCheck = { text: "The item failed its check", data: { exit_code: 1 } };
		const returned = await run(graph, "failed_1", state, failedCheck);
		expect(typeof returned).toBe("string");
		await run(graph, "record_1", state, returned);
		await run(graph, "record_2", state, { text: "Checks passed", data: { exit_code: 0 } });
		expect(state.board_1).toEqual({ todo: [], taken: {}, done: { bad: "failed", good: "passed" } });
	});
});

function newCheckSource(withProjectLoop = false) {
	const outcome = { type: "object", properties: { changed: { type: "boolean" }, dispute: { type: "string" } }, required: ["changed", "dispute"] };
	const source = {
		...base(),
		templates: { retry: { from: "new_check_loop" }, stop: { from: "stop_path" } } as Record<string, unknown>,
		uses: { retry: [{ do: "build_1", check: "tests_1", check_author: "tester_reply_1", out: "report_1", stop: "note_1", budget: 3, disputes: 2 }], stop: [{ end: "stopped_1" }] } as Record<string, unknown[]>,
		nodes: {
			start_1: { kind: "StartNode" },
			write_1: agent("Write the test cases and the runner for the converter under tests/; run it once and confirm it fails while nothing is built."),
			tests_1: { ...check(), loop_label: "Pass the new tests" },
			build_1: agent("Implement the converter under src/ from the request; never change tests/.", { data_schema: outcome }),
			tester_reply_1: agent("Settle a dispute about the tests under tests/: correct a wrong case or answer why it stands; change only tests/."),
			report_1: { kind: "OutputNode", format: "plain_text" }, done_1: { kind: "EndNode", label: "Done" },
			stopped_1: { kind: "EndNode", label: "Stopped with the user's decision" },
		} as Record<string, unknown>,
		edges: { "start_1 > write_1": null, "write_1 > tests_1": null, "report_1 > done_1": null } as Record<string, unknown>,
	};
	if (!withProjectLoop) return source;
	source.templates.project = { from: "count_loop" };
	source.uses.project = [{ do: "fix_1", check: "project_tests_1", out: "tests_1", stop: "note_1", budget: 2 }];
	source.nodes.project_tests_1 = check();
	source.nodes.fix_1 = agent("Make the project's own tests pass; never change them.");
	source.edges = { "start_1 > write_1": null, "write_1 > project_tests_1": null, "report_1 > done_1": null };
	return source;
}

describe("new_check_loop", () => {
	it("compiles entered at the check, with stop_path", async () => {
		const graph = await compile(newCheckSource());
		expect(graph.contract.variables.map(v => v.name)).toEqual(expect.arrayContaining(["nc_attempts_1", "nc_disputes_1", "nc_next_1", "nc_reply_1"]));
	});

	it("compiles together with count_loop in one Graph without name clashes", async () => {
		const graph = await compile(newCheckSource(true));
		expect(graph.contract.variables.map(v => v.name)).toEqual(expect.arrayContaining(["attempts_1", "nc_attempts_1"]));
		expect(graph.nodes.map(n => n.graph_node_id)).toEqual(expect.arrayContaining(["passed_1", "nc_passed_1"]));
	});

	it("counts a dispute apart from attempts, hands the author's answer to the doer and stops after the dispute budget", async () => {
		const graph = await compile(newCheckSource());
		const state = stateOf(graph);
		const failed = { text: "028 failed: expected <p>", data: { exit_code: 1 } };
		expect(await run(graph, "nc_passed_1", state, failed)).toBe("retry");
		expect(state.nc_attempts_1).toBe(0);
		expect(await run(graph, "nc_attempt_1", state, failed)).toContain("Attempt 1 of 3.");
		expect(await run(graph, "nc_tally_1", state, { text: "Implemented", data: { changed: true, dispute: "" } })).toBe("Implemented");
		expect(await run(graph, "nc_route_1", state, "Implemented")).toBe("check");
		expect(state.nc_attempts_1).toBe(1);
		expect(await run(graph, "nc_passed_1", state, failed)).toBe("retry");
		expect(await run(graph, "nc_attempt_1", state, failed)).toContain("Attempt 2 of 3.");
		const dispute = await run(graph, "nc_tally_1", state, { text: "No change", data: { changed: false, dispute: "028 is a list in the spec, example 301" } });
		expect(dispute).toContain("Dispute 1 of 2");
		expect(dispute).toContain("example 301");
		expect(await run(graph, "nc_route_1", state, dispute)).toBe("dispute");
		expect(state.nc_attempts_1).toBe(1);
		expect(state.nc_disputes_1).toBe(1);
		await run(graph, "nc_answer_1", state, { text: "Case 028 was wrong; corrected." });
		expect(await run(graph, "nc_passed_1", state, failed)).toBe("retry");
		const next = await run(graph, "nc_attempt_1", state, failed);
		expect(next).toContain("Attempt 2 of 3.");
		expect(next).toContain("Case 028 was wrong; corrected.");
		expect(state.nc_reply_1).toBe("");
		await run(graph, "nc_tally_1", state, { text: "again", data: { changed: false, dispute: "x" } });
		expect(await run(graph, "nc_route_1", state, "")).toBe("dispute");
		expect(await run(graph, "nc_tally_1", state, { text: "again", data: { changed: false, dispute: "x" } })).toContain("the user must settle the check");
		expect(await run(graph, "nc_route_1", state, "")).toBe("stop");
		expect(state.nc_attempts_1).toBe(1);
	});

	it("counts a visit that both changed the work and disputed as an attempt and a dispute", async () => {
		const graph = await compile(newCheckSource());
		const state = stateOf(graph);
		const message = await run(graph, "nc_tally_1", state, { text: "Fixed 4 of 5", data: { changed: true, dispute: "case 7 expects a paragraph; the spec says list" } });
		expect(message).toContain("it also changed the work on this visit");
		expect(await run(graph, "nc_route_1", state, message)).toBe("dispute");
		expect(state.nc_attempts_1).toBe(1);
		expect(state.nc_disputes_1).toBe(1);
	});

	it("counts a visit without data, or without a dispute, as an attempt and stops after the attempt budget", async () => {
		const graph = await compile(newCheckSource());
		const state = stateOf(graph);
		const failed = { text: "Test failed", data: { exit_code: 1 } };
		for (let attempt = 1; attempt <= 3; attempt++) {
			await run(graph, "nc_tally_1", state, attempt === 2 ? { text: "Nothing to change", data: { changed: false, dispute: "  " } } : { text: "Changed" });
			expect(await run(graph, "nc_route_1", state, "")).toBe("check");
			expect(await run(graph, "nc_passed_1", state, failed)).toBe(attempt === 3 ? "stop" : "retry");
		}
		expect(state.nc_attempts_1).toBe(3);
		expect(await run(graph, "nc_passed_1", state, { text: "ok", data: { exit_code: 0 } })).toBe("pass");
	});
});
