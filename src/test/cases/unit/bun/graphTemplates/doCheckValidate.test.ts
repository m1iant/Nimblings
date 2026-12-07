import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
import type { JsonValue } from "../../../../../core";
import { compileGraph, GRAPH_FORCE_HINT_CODES, parseGraphSource } from "../../../../../graph";
import { createGraphTemplateCatalog, resolveGraphTemplateReferences } from "../../../../../graphTemplates";
import type { ModelRequest, ModelToolCall } from "../../../../../model";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { readFlowVariables, readNodeResults, readNodeRunRows } from "../../../../support/harnesses/flowReaders";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

let workspace: string;
beforeAll(async () => { workspace = await mkdtemp(join(tmpdir(), "nimblings-do-check-validate-")); });
afterAll(async () => { await rm(workspace, { recursive: true, force: true }); });

const point = (owner = "doer") => ({ owner, requirement: "requirements/request.md:3", problem: `Repair the ${owner}'s unmet requirement` });
const pass = { verdict: "pass", points: [], report_path: ".nimblings/work/result/validation.md" };
const revise = { verdict: "revise", points: [point(), point("checker")], report_path: "review/requirements-gap.md" };
const validationSchema = {
	type: "object", required: ["verdict", "points"], additionalProperties: false,
	properties: {
		verdict: { type: "string", enum: ["pass", "revise"] },
		points: { type: "array", items: { type: "object", required: ["owner", "requirement", "problem"], additionalProperties: false,
			properties: { owner: { type: "string", enum: ["doer", "checker"] }, requirement: { type: "string" }, problem: { type: "string" } } } },
		report_path: { type: "string" },
	},
};

function roleMessage(n: number, role: string) {
	return {
		kind: "TypeScriptNode", ...(role === "doer" ? { loop_label: "Produce and validate" } : {}),
		reads_variables: [`dcv_item_${n}`, `dcv_findings_${n}`, `dcv_lastcheck_${n}`, `dcv_report_${n}`],
		code: `return "ROLE ${role}. Start from requirements/request.md. Item: " + ctx.variables.get("dcv_item_${n}") + "\\nValidation findings: " + JSON.stringify(ctx.variables.get("dcv_findings_${n}")) + "\\nValidation report: " + ctx.variables.get("dcv_report_${n}") + "\\nLast check: " + JSON.stringify(ctx.variables.get("dcv_lastcheck_${n}"));`,
	};
}

type Options = { mode?: string; checks?: number; validations?: number; copies?: number; list?: boolean; shell?: boolean };
function source(options: Options = {}) {
	const { mode = "shared", checks = 3, validations = mode === "shared" ? 0 : 2, copies = 1, list = false, shell = false } = options;
	const uses = Array.from({ length: copies }, (_, i) => ({
		do_entry: `domsg_${i + 1}`, do_return: `work_${i + 1}`,
		check_entry: shell ? `check_${i + 1}` : `checkmsg_${i + 1}`, check_return: `check_${i + 1}`,
		validate_entry: `valmsg_${i + 1}`, validate_return: `validate_${i + 1}`,
		out: list ? "next_1" : `accepted_${i + 1}`, stop: list ? "rejected_1" : `stoprelay_${i + 1}`,
		budget_mode: mode, check_budget: checks, validation_budget: validations,
	}));
	const nodes: Record<string, unknown> = { start_1: { kind: "StartNode" }, done_1: { kind: "EndNode" } };
	const edges: Record<string, unknown> = {};
	for (let n = 1; n <= copies; n++) {
		nodes[`domsg_${n}`] = roleMessage(n, "doer");
		nodes[`work_${n}`] = { kind: "AINode", teammate: `doer${n}`, initial_prompt: "Produce only the requested result. You may self-test. Preserve the checker's files." };
		nodes[`valmsg_${n}`] = roleMessage(n, "validator");
		nodes[`validate_${n}`] = { kind: "AINode", teammate: `validator${n}`, initial_prompt: "Start from requirements/request.md; inspect the result and whether the checks establish that request. You did not produce the result or its checks.", data_schema: validationSchema };
		edges[`domsg_${n} > work_${n}`] = null;
		edges[`valmsg_${n} > validate_${n}`] = null;
		if (shell) nodes[`check_${n}`] = { kind: "ShellNode", command: "printf 'Mechanical check passed\\n'", nonzero_exit: "result" };
		else {
			nodes[`checkmsg_${n}`] = roleMessage(n, "checker");
			nodes[`check_${n}`] = { kind: "AINode", teammate: `checker${n}`, initial_prompt: "Check the stated criteria and report concrete failures. Do not repair the doer's result.", data_schema: { type: "object", required: ["verdict"], properties: { verdict: { type: "string", enum: ["pass", "revise"] } } } };
			edges[`checkmsg_${n} > check_${n}`] = null;
		}
		if (!list) {
			nodes[`accepted_${n}`] = { kind: "OutputNode", title: "Validated", format: "plain_text" };
			nodes[`stoprelay_${n}`] = { kind: "DecisionNode", code: 'return "stop";' };
			edges[`stoprelay_${n} > stopped_${n}`] = { case: "stop" };
			nodes[`stopped_${n}`] = { kind: "OutputNode", title: "Not accepted", format: "plain_text" };
			edges[`accepted_${n} > ${n < copies ? `dcv_init_${n + 1}` : "done_1"}`] = null;
			edges[`stopped_${n} > done_1`] = null;
		}
	}
	if (list) {
		nodes.seed_1 = { kind: "TypeScriptNode", writes_variables: ["list_items_1"], code: 'ctx.variables.set("list_items_1", ["first", "second"]); return "Items ready";' };
		nodes.rejected_1 = { kind: "DecisionNode", code: 'return "next";' };
		nodes.summary_1 = { kind: "OutputNode", format: "plain_text" };
		edges["start_1 > seed_1"] = null; edges["seed_1 > next_1"] = null;
		edges["rejected_1 > next_1"] = { case: "next" }; edges["summary_1 > done_1"] = null;
	} else edges["start_1 > dcv_init_1"] = null;
	return {
		name: "Produce, check and validate a deliverable",
		execution_profile: { rerun: "safe", recovery: "restart", reason: "Only task-owned fixture results are produced." },
		templates: { workflow: { from: "do_check_validate" }, ...(list ? { items: { from: "list_loop" } } : {}) },
		uses: { workflow: uses, ...(list ? { items: [{ each: "dcv_init_1", out: "summary_1", reset: "check_failures_1" }] } : {}) },
		nodes, edges,
	};
}

async function compile(value: ReturnType<typeof source>) {
	const resolved = await resolveGraphTemplateReferences(stringify(JSON.parse(JSON.stringify(value)), { defaultStringType: "QUOTE_DOUBLE" }), createGraphTemplateCatalog(workspace));
	expect(resolved.diagnostics).toEqual([]);
	const parsed = parseGraphSource(resolved.text, { templates: resolved.templates });
	expect(parsed.ok, JSON.stringify(!parsed.ok && parsed.diagnostics)).toBe(true);
	if (!parsed.ok) throw new Error("Workflow did not parse");
	const graph = parsed.revision.draft_graph;
	const result = await compileGraph({ draft: graph, projectRoot: workspace,
		actor: { actor_id: "actor_captain", actor_kind: "captain", captain_capability: true } }, {
		teammateResolver: { async resolveTeammateRef(ref) { return { ok: true as const, ref }; } } });
	expect(result.ok, JSON.stringify(result.diagnostics)).toBe(true);
	expect(result.diagnostics.filter(d => GRAPH_FORCE_HINT_CODES.has(d.code))).toEqual([]);
	return graph;
}

async function exercise(options: Options = {}, checks: boolean[] = [true], validations: JsonValue[] = [pass]) {
	const graph = await compile(source(options));
	const order: string[] = [];
	let checked = 0, validated = 0;
	const f = await redesignFixture(graph, (request, ordinal): string | ModelToolCall => {
		const id = String(request.provenance.graph_node_id);
		order.push(id);
		if (id.startsWith("work_")) return "Produced result; focused self-tests ran within this visit.";
		if (id.startsWith("check_")) expect(checks[checked], `No authored check response for ${id}`).toBeDefined();
		const data = id.startsWith("check_") ? { verdict: checks[checked++] ? "pass" : "revise" } : validations[validated++];
		expect(data, `No authored response for ${id}`).toBeDefined();
		return { tool_call_id: `complete_${ordinal}`, tool_id: "tool:ai_node.complete", arguments_json: { text: id.startsWith("check_") ? "Concrete check result" : "Independent validation result", data: data! } };
	}, { extraHandlers: options.shell ? createFakeShellToolHandlers() : [], teammateRegistry: teammateRegistryFor(...([
		teammateDefinition("doer1", "You produce the result."), teammateDefinition("checker1", "You check concrete criteria."), teammateDefinition("validator1", "You validate independently from the user's request."),
		...(options.copies === 2 ? [teammateDefinition("doer2", "You produce another result."), teammateDefinition("checker2", "You check another result."), teammateDefinition("validator2", "You validate another result.")] : []),
	] as [ReturnType<typeof teammateDefinition>, ...ReturnType<typeof teammateDefinition>[]])) });
	try {
		// The template comparison uses real runtime commits and inspects their facts.
		// Its temporary database does not need a physical flush at each commit.
		f.db.sqlite.exec("PRAGMA synchronous = NORMAL");
		const flowRun = await f.run();
		return {
			graph, order, requests: f.adapter.requests,
			visits: readNodeRunRows(f.db, flowRun), results: readNodeResults(f.db, flowRun),
			state: Object.fromEntries(readFlowVariables(f.db, flowRun).map(v => [v.variable_name, v.value_json])),
		};
	} finally { await f.services.agentRuntime.stop(); }
}

const taken = (result: Awaited<ReturnType<typeof exercise>>, id: string) => result.visits.filter(v => v.graph_node_id === id && v.status === "succeeded");
const currentText = (request: ModelRequest) => requestText(request);

describe("do/check/validate template through real Flow execution", () => {
	it("accepts only after three independent roles, without counting first work or self-tests as failures", async () => {
		const r = await exercise();
		expect(r.order).toEqual(["work_1", "check_1", "validate_1"]);
		expect(r.state).toMatchObject({ check_failures_1: 0, validation_rejections_1: 0 });
		expect(taken(r, "accepted_1")).toHaveLength(1); expect(taken(r, "stopped_1")).toHaveLength(0);
		expect(new Set(r.requests.map(q => q.provenance.conversation_id)).size).toBe(3);
		const validator = r.results.find(v => v.graph_node_id === "validate_1")!;
		expect(r.results.find(v => v.graph_node_id === "dcv_validated_1")!.value).toMatchObject({ handoff_result_id: validator.node_result_id });
		expect(currentText(r.requests[2]!)).toContain("Start from requirements/request.md");
	});
	it("returns a failed check to the doer before checking and validating", async () => {
		const r = await exercise({}, [false, true]);
		expect(r.order).toEqual(["work_1", "check_1", "work_1", "check_1", "validate_1"]);
		expect(r.state).toMatchObject({ check_failures_1: 1, validation_rejections_1: 0 });
	});
	it("retests after validation and retains both owners' findings across a later check failure", async () => {
		const r = await exercise({ checks: 4 }, [true, false, true], [revise, pass]);
		expect(r.order).toEqual(["work_1", "check_1", "validate_1", "work_1", "check_1", "work_1", "check_1", "validate_1"]);
		expect(r.state).toMatchObject({ check_failures_1: 1, validation_rejections_1: 1, dcv_findings_1: revise.points });
		for (const q of r.requests.slice(3)) {
			expect(currentText(q)).toContain("Repair the checker's unmet requirement");
			expect(currentText(q)).toContain(revise.report_path);
		}
		expect(taken(r, "dcv_init_1")).toHaveLength(1);
	});
	it("stops exactly on the shared Nth failure across checks and validation", async () => {
		const r = await exercise({ checks: 2 }, [false, true], [revise]);
		expect(r.order).toEqual(["work_1", "check_1", "work_1", "check_1", "validate_1"]);
		expect(r.state).toMatchObject({ check_failures_1: 1, validation_rejections_1: 1 });
		expect(taken(r, "stopped_1")).toHaveLength(1); expect(taken(r, "accepted_1")).toHaveLength(0);
	});
	it.each([1, 2])("stops on check failure %i with separate budgets", async (budget) => {
		const r = await exercise({ mode: "separate", checks: budget, validations: 3 }, Array(budget).fill(false));
		expect(r.order.filter(id => id === "work_1")).toHaveLength(budget);
		expect(r.order.filter(id => id === "validate_1")).toHaveLength(0);
		expect(r.state.check_failures_1).toBe(budget);
		expect(taken(r, "stopped_1")).toHaveLength(1);
	});
	it.each([1, 2])("stops on validation rejection %i without resetting the check counter", async (budget) => {
		const r = await exercise({ mode: "separate", checks: 3, validations: budget }, [false, ...Array(budget).fill(true)], Array(budget).fill(revise));
		expect(r.order.filter(id => id === "work_1")).toHaveLength(budget + 1);
		expect(r.state).toMatchObject({ check_failures_1: 1, validation_rejections_1: budget });
		expect(taken(r, "dcv_init_1")).toHaveLength(1); expect(taken(r, "accepted_1")).toHaveLength(0);
	});
	it("runs a fixed mechanical checker without inventing a checker Agent", async () => {
		const r = await exercise({ shell: true });
		expect(r.order).toEqual(["work_1", "validate_1"]);
		expect(taken(r, "check_1")).toHaveLength(1); expect(taken(r, "accepted_1")).toHaveLength(1);
	});
	it("keeps repeated instances' counters and Teammate conversations separate", async () => {
		const r = await exercise({ copies: 2 }, [false, true, true], [pass, pass]);
		expect(r.state).toMatchObject({ check_failures_1: 1, check_failures_2: 0, validation_rejections_1: 0, validation_rejections_2: 0 });
		expect(new Set(r.graph.nodes.map(n => n.graph_node_id)).size).toBe(r.graph.nodes.length);
		expect(new Set(r.requests.map(q => q.provenance.conversation_id)).size).toBe(6);
		expect(taken(r, "accepted_1")).toHaveLength(1); expect(taken(r, "accepted_2")).toHaveLength(1);
	});
	it("records a rejected item as failed and resets both counters and findings only for the next item", async () => {
		const r = await exercise({ list: true, checks: 3 }, [false, true, true, true], [revise, revise, pass]);
		expect(r.state).toMatchObject({ list_results_1: { first: "failed", second: "passed" }, check_failures_1: 0, validation_rejections_1: 0, dcv_findings_1: [], dcv_report_1: "", dcv_item_1: "second" });
		expect(taken(r, "dcv_init_1")).toHaveLength(2);
		expect(r.order).toEqual(["work_1", "check_1", "work_1", "check_1", "validate_1", "work_1", "check_1", "validate_1", "work_1", "check_1", "validate_1"]);
	});
	it("records contradictory pass data as a failed item instead of leaking it into list acceptance", async () => {
		const r = await exercise({ list: true }, [true, true], [{ verdict: "pass", points: [point()] }, pass]);
		expect(r.state.list_results_1).toEqual({ first: "failed", second: "passed" });
		expect(taken(r, "dcv_invalid_1")).toHaveLength(1);
	});
	it.each([{ mode: "shared", checks: 0 }, { mode: "separate", validations: 0 }, { mode: "unknown" }])("stops invalid budget configuration before calling any role (%j)", async (options) => {
		const r = await exercise(options);
		expect(r.order).toEqual([]); expect(taken(r, "stopped_1")).toHaveLength(1);
	});
	it("does not publish pass when a validator returns contradictory points", async () => {
		const r = await exercise({}, [true], [{ verdict: "pass", points: [point()] }]);
		expect(taken(r, "accepted_1")).toHaveLength(0); expect(taken(r, "stopped_1")).toHaveLength(1);
		expect(r.state).toMatchObject({ check_failures_1: 0, validation_rejections_1: 0 });
	});
});
