import { describe, expect, it } from "vitest";
import { compileGraph, graphFlowShape, parallelStructure } from "../../../../../graph";
import {
	applyGraphSourceReplacements,
	edgeIdFor,
	exportGraphSource,
	parseGraphSource,
} from "../../../../../graph/source";
import { redesignFixture } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { testTime } from "../../../../support/common/testTime";

const actor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };

const countLoop = `name: Fix the failing tests
execution_profile: {rerun: safe, recovery: restart, reason: The fixer edits project files; a rerun continues from the files as they are.}
variables:
  attempts: {type: number, initial: 0}
  budget: {type: number, initial: 4}
nodes:
  start_1: {kind: StartNode, label: Begin fixing the failing tests}
  tests_1:
    kind: ShellNode
    label: Run the test suite and print the failing tests
    loop_label: Fix failing tests
    nonzero_exit: result
    command: |
      mkdir -p "$NIMBLINGS_RUN_DIR/out/fix-tests"; f="$(mktemp "$NIMBLINGS_RUN_DIR/out/fix-tests/test-XXXXXX")"; npm test > "$f" 2>&1; s=$?; echo "Full log at @run/in/fix-tests/$(basename "$f")"; grep -E 'FAIL' "$f" | head -n 30; exit $s
  passed_1:
    kind: DecisionNode
    label: Go on when the tests pass, retry within the budget, or stop
    code: |
      const r = ctx.handoff as any;
      if (r && r.data && r.data.exit_code === 0) return "pass";
      return (ctx.variables.get("attempts") ?? 0) < (ctx.variables.get("budget") ?? 4) ? "retry" : "stop";
  attempt_1:
    kind: TypeScriptNode
    label: Count this attempt and write the fixer's message from the failing tests
    reads_variables: [attempts]
    writes_variables: [attempts]
    code: |
      const n = (ctx.variables.get("attempts") ?? 0) + 1;
      ctx.variables.set("attempts", n);
      const r = ctx.handoff as any;
      return \`Attempt \${n}. Failing tests:\\n\${r && r.text ? r.text : "(none printed)"}\`;
  fix_1:
    kind: AINode
    label: Fix the code so the failing tests pass
    initial_prompt: |
      You fix this project's code so its tests pass. The message lists the failing tests and the path of the full test log. Change the code under src/, not the tests. Complete with text: what you changed and why.
  stop_note_1:
    kind: TypeScriptNode
    label: Write which step stopped and why for the question to the user
    reads_variables: [attempts]
    code: |
      const r = ctx.handoff as any;
      return "The tests still fail after " + (ctx.variables.get("attempts") ?? 0) + " attempts. Failing tests:\\n" + (r && r.text ? r.text : "");
  ask_1:
    kind: AINode
    label: Ask the user how to go on and record the decision
    initial_prompt: |
      Ask the user about the problem in the incoming message: write to them in plain text and end your reply without completing, so the task waits for their answer. Complete with text recording the user's decision.
  report_1:
    kind: TypeScriptNode
    label: Report how many attempts the fix took
    reads_variables: [attempts]
    code: |
      return "All tests pass after " + (ctx.variables.get("attempts") ?? 0) + " attempt(s).";
  publish_1: {kind: OutputNode, label: Show the result, format: plain_text, title: Test fix}
  done_1: {kind: EndNode, label: Done}
  stopped_1: {kind: EndNode, label: Stopped with the user's decision}
edges:
  start_1 > tests_1:
  tests_1 > passed_1:
  passed_1 > attempt_1: {case: retry}
  attempt_1 > fix_1:
  fix_1 > tests_1: {label: again}
  passed_1 > report_1: {case: pass}
  passed_1 > stop_note_1: {case: stop}
  stop_note_1 > ask_1:
  ask_1 > stopped_1:
  report_1 > publish_1:
  publish_1 > done_1:
`;

const taskBoard = `name: Summarize this run's files, two at a time
execution_profile: {rerun: safe, recovery: restart, reason: Each summary is written to its own file; rerunning rewrites them.}
variables:
  files: {type: json, initial: []}
  board: {type: json, initial: {todo: [], taken: {}, done: {}}}
templates:
  lane:
    nodes:
      claim_<%_n_%>:
        kind: TypeScriptNode
        label: Lane <%_n_%> takes the next file from the task board
        loop_label: Take the next file
        reads_variables: [board]
        writes_variables: [board]
        code: |
          const b = ctx.variables.get("board") as any;
          const file = (b.todo as string[])[0];
          if (file === undefined) return "none";
          ctx.variables.set("board", { todo: (b.todo as string[]).slice(1), taken: { ...b.taken, [file]: "lane_<%_n_%>" }, done: b.done });
          return file;
      has_<%_n_%>:
        kind: DecisionNode
        label: Lane <%_n_%> works on its file or stops when none is left
        code: |
          return ctx.handoffText === "none" ? "none" : "work";
      message_<%_n_%>:
        kind: TypeScriptNode
        label: Write the task for the file lane <%_n_%> took
        code: |
          const file = ctx.handoffText ?? "";
          return \`Summarize \${file} in five sentences into @run/out/summaries/\${file.replace(/\\//g, "_")}.md.\`;
      summarize_<%_n_%>:
        kind: AINode
        label: Summarize the file named in the message
        initial_prompt: |
          Summarize the file the message names and write the summary where it says. Complete with text: the summary path.
      record_<%_n_%>:
        kind: TypeScriptNode
        label: Mark the file of lane <%_n_%> done on the task board
        reads_variables: [board]
        writes_variables: [board]
        code: |
          const b = ctx.variables.get("board") as any;
          const file = Object.keys(b.taken).find((k: string) => b.taken[k] === "lane_<%_n_%>") ?? "";
          const taken = { ...b.taken };
          delete taken[file];
          ctx.variables.set("board", { todo: b.todo, taken, done: { ...b.done, [file]: ctx.handoffText ?? "" } });
          return file;
      finished_<%_n_%>:
        kind: TypeScriptNode
        label: Report what lane <%_n_%> finished when no file was left
        reads_variables: [board]
        code: |
          const b = ctx.variables.get("board") as any;
          return "Lane <%_n_%> found no file left; done so far: " + Object.keys(b.done).join(", ");
    edges:
      fork_1 > claim_<%_n_%>:
      claim_<%_n_%> > has_<%_n_%>:
      has_<%_n_%> > message_<%_n_%>: {case: work}
      has_<%_n_%> > finished_<%_n_%>: {case: none}
      message_<%_n_%> > summarize_<%_n_%>:
      summarize_<%_n_%> > record_<%_n_%>:
      record_<%_n_%> > claim_<%_n_%>: {label: next}
      finished_<%_n_%> > join_1: {input: lane_<%_n_%>}
uses:
  lane: [{}, {}]
nodes:
  start_1: {kind: StartNode, label: Begin summarizing this run's files}
  fork_1:
    kind: TypeScriptNode
    label: Put this run's files on the task board and start up to two lanes
    reads_variables: [files]
    writes_variables: [board]
    code: |
      const files = (ctx.variables.get("files") ?? []) as string[];
      ctx.variables.set("board", { todo: files, taken: {}, done: {} });
      return JSON.stringify({ lane_1: files.length > 0 ? "lane 1" : null, lane_2: files.length > 1 ? "lane 2" : null });
  join_1:
    kind: TypeScriptNode
    label: Collect both lanes and list the files summarized, left over or lost to a failed lane
    reads_variables: [board]
    code: |
      const board = ctx.variables.get("board") as any;
      const failed = Object.entries(ctx.inputs).filter(([, input]) => (input as any).status === "failed").map(([lane]) => lane);
      const left = [...(board.todo as string[]), ...Object.keys(board.taken)];
      return "Summarized: " + Object.keys(board.done).join(", ") + (left.length ? "\\nNot summarized: " + left.join(", ") : "") + (failed.length ? "\\nFailed lanes: " + failed.join(", ") : "");
  publish_1: {kind: OutputNode, label: Show which files were summarized, format: plain_text, title: Summaries}
  done_1: {kind: EndNode, label: Done}
edges:
  start_1 > fork_1:
  join_1 > publish_1:
  publish_1 > done_1:
`;

async function compiles(text: string) {
	const parsed = parseGraphSource(text);
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
	const result = await compileGraph({ draft: parsed.revision.draft_graph, actor, projectRoot: process.cwd() });
	return { parsed, result };
}

function diagnostics(text: string) {
	const parsed = parseGraphSource(text);
	expect(parsed.ok).toBe(false);
	return parsed.ok ? [] : parsed.diagnostics;
}

const LOOP_HEAD = "return Number(ctx.handoff ?? 0) < 3 ? \"more\" : \"done\";";
/** A count loop whose head is entered by two data edges (from init_1 and back from step_1); not a join. */
const loopSource = (headCode: string) => `name: Loop data
execution_profile: {rerun: safe, recovery: restart, reason: fixture}
nodes:
  start_1: {kind: StartNode}
  init_1:
    kind: TypeScriptNode
    code: |
      return "0";
  head_1:
    kind: DecisionNode
    code: |
${headCode.split("\n").map((line) => "      " + line).join("\n")}
  step_1:
    kind: TypeScriptNode
    code: |
      return String(Number(ctx.handoff ?? 0) + 1);
  end_1: {kind: EndNode}
edges:
  start_1 > init_1:
  init_1 > head_1:
  head_1 > step_1: {case: more}
  head_1 > end_1: {default: true}
  step_1 > head_1:
`;

describe("Graph source (YAML)", () => {
	it("turns a count loop into the existing revision, with its back edge and its code unchanged", async () => {
		const { parsed, result } = await compiles(countLoop);
		expect(result.ok).toBe(true);
		const draft = parsed.revision.draft_graph;
		expect(draft.nodes.map((node) => node.graph_node_id)).toEqual(["start_1", "tests_1", "passed_1", "attempt_1", "fix_1", "stop_note_1", "ask_1", "report_1", "publish_1", "done_1", "stopped_1"]);
		expect(draft.edges.find((edge) => edge.edge_id === "attempt_1-fix_1")).toEqual({ edge_id: "attempt_1-fix_1", kind: "execution", from: { graph_node_id: "attempt_1" }, to: { graph_node_id: "fix_1" } });
		expect(draft.edges.find((edge) => edge.edge_id === "passed_1-attempt_1")).toMatchObject({ kind: "execution", condition: { kind: "decision_case", value: "retry" } });
		expect(graphFlowShape(draft).loopBackEdgeIds.has("fix_1-tests_1")).toBe(true);
		const fix = draft.nodes.find((node) => node.graph_node_id === "fix_1")!;
		expect(fix.config).toMatchObject({ context_mode: "fresh" });
		const attempt = draft.nodes.find((node) => node.graph_node_id === "attempt_1")!;
		expect((attempt.config as { code: string }).code).toContain("return `Attempt ${n}. Failing tests:\\n${r && r.text");
		expect(parsed.sourceMap.nodes.get("attempt_1")?.line).toBe(22);
	});

	it("expands a template once per use into parallel lanes with their own loops", async () => {
		const { parsed, result } = await compiles(taskBoard);
		expect(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics.slice(0, 3))).toBe(true);
		const draft = parsed.revision.draft_graph;
		const ids = draft.nodes.map((node) => node.graph_node_id);
		expect(ids.slice(0, 3)).toEqual(["start_1", "fork_1", "claim_1"]);
		expect(ids).toContain("finished_2");
		expect(ids.indexOf("join_1")).toBeGreaterThan(ids.indexOf("finished_2"));
		const claim2 = draft.nodes.find((node) => node.graph_node_id === "claim_2")!;
		expect(claim2.label).toBe("Lane 2 takes the next file from the task board");
		expect((claim2.config as { code: string }).code).toContain('[file]: "lane_2"');
		const message2 = draft.nodes.find((node) => node.graph_node_id === "message_2")!;
		expect((message2.config as { code: string }).code).toContain("`Summarize ${file} in five sentences");
		expect(draft.edges.find((edge) => edge.edge_id === "finished_2-join_1")).toMatchObject({ kind: "execution", input_name: "lane_2" });
		const shape = graphFlowShape(draft);
		expect(shape.loopBackEdgeIds.has("record_1-claim_1") && shape.loopBackEdgeIds.has("record_2-claim_2")).toBe(true);
		const sections = parallelStructure(draft).sections;
		expect(sections).toHaveLength(1);
		expect(sections[0]!.branches.map((branch) => branch.name).sort()).toEqual(["lane_1", "lane_2"]);
		expect(parsed.sourceMap.nodes.get("claim_2")).toMatchObject({ template: "lane", instance: 2, line: 9 });
	});

	it("keeps ${x}, {{var.x}} and an escaped <%%_n_%> as written inside a template", () => {
		const text = taskBoard.replace(
			"return ctx.handoffText === \"none\" ? \"none\" : \"work\";",
			() => "const t = `${ctx.handoffText}`; void '{{var.board}} <%%_n_%> <%_n_%> ${{n}}';\n          return t === \"none\" ? \"none\" : \"work\";",
		);
		const parsed = parseGraphSource(text);
		expect(parsed.ok).toBe(true);
		const has2 = parsed.ok ? parsed.revision.draft_graph.nodes.find((node) => node.graph_node_id === "has_2")! : undefined;
		expect((has2?.config as { code: string } | undefined)?.code).toContain("const t = `${ctx.handoffText}`; void '{{var.board}} <%_n_%> 2 ${{n}}';");
	});

	it("exports a revision and reads it back to the same Graph", () => {
		for (const text of [countLoop, taskBoard]) {
			const parsed = parseGraphSource(text);
			if (!parsed.ok) throw new Error("fixture");
			const exported = exportGraphSource(parsed.revision);
			if (!exported.ok) throw new Error(exported.reason);
			const again = parseGraphSource(exported.text);
			expect(again.ok && again.revision).toEqual(parsed.revision);
			expect(exported.text).not.toContain("<%_");
		}
	});

	it("names the line of each mistake", () => {
		const cases: [string, string, string][] = [
			["bad node id", countLoop.replace("fix_1:", "Fix-step:").replaceAll("> fix_1", "> Fix-step").replace("fix_1 >", "Fix-step >"), "graph_source_node_id"],
			["chain", countLoop.replace("  start_1 > tests_1:", "  start_1 > tests_1 > passed_1:"), "graph_source_edge_key"],
			["unknown field", countLoop.replace("    nonzero_exit: result", "    nonzero_exit: result\n    retries: 3"), "graph_source_unknown_field"],
			["plain code", countLoop.replace("    command: |\n      mkdir", "    command: mkdir").replace("exit $s\n  passed_1", "exit $s # done\n  passed_1"), "graph_source_code_style"],
			["duplicate edge", countLoop.replace("  tests_1 > passed_1:", "  tests_1 > passed_1:\n  tests_1 > passed_1: {case: x}"), "graph_source_duplicate_edge"],
			["missing endpoint", countLoop.replace("  ask_1 > stopped_1:", "  ask_1 > stoped_1:"), "graph_source_edge_endpoint"],
			["retired data field", countLoop.replace("{case: retry}", "{case: retry, data: message}"), "graph_source_unknown_field"],
			["number case", countLoop.replace("{case: retry}", "{case: 3}"), "graph_source_edge_value"],
			["unknown placeholder", taskBoard.replace("Lane <%_n_%> works", "Lane <%_lane_%> works"), "graph_source_placeholder"],
			["alias", countLoop.replace("budget: {type: number, initial: 4}", "budget: &b {type: number, initial: 4}\n  limit: *b"), "graph_source_alias"],
			["unused template", taskBoard.replace("uses:\n  lane: [{}, {}]\n", ""), "graph_source_template"],
			["unknown use param", taskBoard.replace("lane: [{}, {}]", "lane: [{dir: a}, {}]"), "graph_source_uses"],
			["expanded clash", taskBoard.replace("  done_1: {kind: EndNode, label: Done}", "  done_1: {kind: EndNode, label: Done}\n  claim_2: {kind: EndNode, label: Spare}"), "graph_source_duplicate_node"],
		];
		for (const [name, text, code] of cases) {
			const found = diagnostics(text);
			expect(found.map((item) => item.code), name).toContain(code);
			expect(found.find((item) => item.code === code)?.line ?? 0, `${name}: ${JSON.stringify(found)}`).toBeGreaterThan(0);
		}
		const clash = diagnostics(cases.at(-1)![1]).find((item) => item.code === "graph_source_duplicate_node")!;
		expect(clash.message).toContain("template lane, use 2");
	});

	it("keeps text, keys and positions exactly (review #1 reproductions)", () => {
		// A code line ending in ": " survives export.
		const trailing = countLoop.replace("      return \"All tests pass after \"", "      const s = `a: \n      b`;\n      return \"All tests pass after \"");
		const first = parseGraphSource(trailing);
		if (!first.ok) throw new Error(JSON.stringify(first.diagnostics));
		const exported = exportGraphSource(first.revision);
		const again = exported.ok ? parseGraphSource(exported.text) : undefined;
		expect(again?.ok && again.revision).toEqual(first.revision);
		// Text that looks like the internal marks, and a param value that looks like a placeholder, stay as written.
		const marks = taskBoard
			.replace("Lane <%_n_%> works on its file", "Lane <% n %> ${{n}} <%_n_%> works on its file")
			.replace("templates:\n  lane:\n    nodes:", "templates:\n  lane:\n    params: [tag]\n    nodes:")
			.replace("lane: [{}, {}]", "lane: [{tag: '<%_foreign_%>'}, {tag: b}]")
			.replace("Lane <%_n_%> takes the next file", "Lane <%_tag_%> takes the next file");
		const parsed = parseGraphSource(marks);
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
		const node = (id: string) => parsed.revision.draft_graph.nodes.find((item) => item.graph_node_id === id)!;
		expect(node("has_1").label).toBe("Lane <% n %> ${{n}} 1 works on its file or stops when none is left");
		expect(node("claim_1").label).toBe("Lane <%_foreign_%> takes the next file from the task board");
		// Keys are text and appear once, also after placeholders are filled in.
		expect(diagnostics(countLoop.replace("  budget: {type: number, initial: 4}", "  budget: {type: number, initial: 4}\n  true: {type: string, initial: a}")).map((item) => item.code)).toContain("graph_source_key");
		expect(diagnostics(taskBoard.replace("        reads_variables: [board]\n        writes_variables: [board]\n        code: |\n          const b = ctx.variables.get(\"board\") as any;\n          const file = (b.todo",
			"        reads_variables: [board]\n        writes_variables: [board]\n        input_x: {'<%_n_%>': a, '1': b}\n        code: |\n          const b = ctx.variables.get(\"board\") as any;\n          const file = (b.todo")).map((item) => item.code)).toContain("graph_source_key");
		// Anchors, tags and malformed templates are refused.
		expect(diagnostics(countLoop.replace("name: Fix the failing tests", "name: &n Fix the failing tests")).map((item) => item.code)).toContain("graph_source_alias");
		expect(diagnostics(countLoop.replace("name: Fix the failing tests", "name: !thing Fix the failing tests")).map((item) => item.code)).toEqual(expect.arrayContaining([expect.stringMatching(/graph_source_(tag|yaml)/)]));
		expect(diagnostics(taskBoard.replace("templates:\n  lane:\n    nodes:", "templates:\n  lane:\n    edges_x: 1\n    nodes:")).map((item) => item.code)).toContain("graph_source_unknown_field");
		// The column of a mistake after a placeholder is the column as written.
		const column = diagnostics(taskBoard.replace("      has_<%_n_%> > finished_<%_n_%>: {case: none}", "      has_<%_n_%> > finished_<%_n_%>: {case: none, bogus: 1}"));
		expect(column.find((item) => item.code === "graph_source_unknown_field")).toMatchObject({ column: 7 });
	});

	it("refuses a __proto__ key instead of losing it, refuses escaped mark teammates, and locates variable errors (review #2)", () => {
		const proto = countLoop.replace("  budget: {type: number, initial: 4}", "  budget: {type: number, initial: 4}\n  payload: {type: json, initial: {\"__proto__\": {x: 1}, value: 2}}");
		expect(diagnostics(proto).map((item) => item.code)).toContain("graph_source_key");
		const wrongType = diagnostics(countLoop.replace("  budget: {type: number, initial: 4}", "  budget: {type: counter, initial: 4}"));
		expect(wrongType.find((item) => item.code === "graph_source_field")?.line).toBe(5);
	});

	it("replaces only declared names once, keeps escapes and EJS-like text, and checks names (placeholder review)", () => {
		const text = taskBoard
			.replace("templates:\n  lane:\n    nodes:", "templates:\n  lane:\n    params: [lane_dir]\n    nodes:")
			.replace("lane: [{}, {}]", "lane: [{lane_dir: '<%_n_%>'}, {lane_dir: b}]")
			.replace("Lane <%_n_%> works on its file", "Lane <%_lane_dir_%> <%%_other_%> <%_ if (x) { _%> works on its file");
		const parsed = parseGraphSource(text);
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
		const has = (id: string) => parsed.revision.draft_graph.nodes.find((node) => node.graph_node_id === id)!.label;
		// A value that looks like a placeholder is inserted as is; an escaped unknown name and EJS text stay literal.
		expect(has("has_1")).toBe("Lane <%_n_%> <%_other_%> <%_ if (x) { _%> works on its file or stops when none is left");
		expect(has("has_2")).toBe("Lane b <%_other_%> <%_ if (x) { _%> works on its file or stops when none is left");
		for (const name of ["constructor", "foo_", "missing"])
			expect(diagnostics(taskBoard.replace("Lane <%_n_%> works", `Lane <%_${name}_%> works`)).map((item) => item.code), name).toContain("graph_source_placeholder");
		expect(diagnostics(taskBoard.replace("templates:\n  lane:\n    nodes:", "templates:\n  lane:\n    params: [n]\n    nodes:")).map((item) => item.code)).toContain("graph_source_template");
	});

	it("makes results available without requiring every receiver to consume them", () => {
		const graph = (receiver: string, extraEdges = "") => `name: Data use
execution_profile: {rerun: safe, recovery: restart, reason: fixture}
nodes:
  start_1: {kind: StartNode}
  make_1:
    kind: TypeScriptNode
    code: |
      return "made";
${receiver}
  end_1: {kind: EndNode}
edges:
  start_1 > make_1:
  make_1 > use_1: {input: made}
  use_1 > end_1:
${extraEdges}`;
		const ts = (code: string) => `  use_1:\n    kind: TypeScriptNode\n    code: |\n${code.split("\n").map((line) => "      " + line).join("\n")}`;
		const codes = (text: string) => { const parsed = parseGraphSource(text); return parsed.ok ? [] : parsed.diagnostics.map((item) => item.code); };
		for (const receiver of [
			ts('return "independent";'),
			'  use_1:\n    kind: ShellNode\n    command: |\n      echo ready',
			'  use_1:\n    kind: ToolNode\n    tool_name: tool:file.read\n    input: {path: a.txt}',
		]) expect(codes(graph(receiver))).toEqual([]);
		expect(codes(graph(ts('return ctx.inputs.made.text;')))).toEqual([]);
		expect(codes(loopSource('return "done";'))).toEqual([]);
	});

	it("runs a loop head entered by two data edges: from the second visit ctx.handoff is the back edge's result (review #4b)", async () => {
		const parsed = parseGraphSource(loopSource(LOOP_HEAD));
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
		const f = await redesignFixture(parsed.revision.draft_graph);
		try {
			const flowRunId = await f.run();
			const visits = (node: string) => (f.db.sqlite.prepare("SELECT r.text_body AS text FROM node_runs n JOIN node_results r ON r.node_run_id=n.node_run_id WHERE n.flow_run_id=? AND n.graph_node_id=? ORDER BY n.started_at, n.node_run_id").all(flowRunId, node) as { text: string }[]).map((row) => row.text);
			// Were the head to read init_1's "0" again, the loop would never reach 3.
			expect(visits("step_1")).toEqual(["1", "2", "3"]);
			expect(visits("head_1")).toHaveLength(4);
		} finally {
			await f.services.agentRuntime.stop();
		}
	}, testTime(30_000));

	it("keeps TypeScriptNode source and entrypoint, and refs no node binds", () => {
		const parsed = parseGraphSource(countLoop.replace(/  report_1:\n[\s\S]*?attempt\(s\)\.";\n/, "  report_1:\n    kind: TypeScriptNode\n    entrypoint: main\n    code: |\n      export function main() { return \"ok\"; }\n"));
		if (!parsed.ok) throw new Error(JSON.stringify(parsed.diagnostics));
		const revision = { ...parsed.revision, draft_graph: { ...parsed.revision.draft_graph, contract: { ...parsed.revision.draft_graph.contract, teammate_refs: [{ teammateId: "reviewer" }] } } };
		const exported = exportGraphSource(revision);
		if (!exported.ok) throw new Error(exported.reason);
		expect(exported.text).toContain("teammates:");
		const again = parseGraphSource(exported.text);
		expect(again.ok && again.revision).toEqual(revision);
	});

	it("refuses source on a TypeScriptNode: the program is written once, under code", () => {
		const parsed = parseGraphSource(countLoop.replace(/  report_1:\n[\s\S]*?attempt\(s\)\.";\n/, "  report_1:\n    kind: TypeScriptNode\n    source: |\n      return \"ok\";\n"));
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.diagnostics.map((item) => item.code)).toContain("graph_source_unknown_field");
	});

	it("puts each template's nodes after its own fork, with two template sections and loops", async () => {
		const second = taskBoard
			.replace("templates:\n  lane:", "templates:\n  check:\n    nodes:\n      verify_<%_n_%>:\n        kind: ShellNode\n        nonzero_exit: result\n        command: |\n          echo <%_n_%>\n      collect_<%_n_%>:\n        kind: TypeScriptNode\n        code: |\n          return ctx.handoffText ?? '';\n    edges:\n      split_1 > verify_<%_n_%>:\n      verify_<%_n_%> > collect_<%_n_%>:\n      collect_<%_n_%> > gather_1: {input: part_<%_n_%>}\n  lane:")
			.replace("uses:\n  lane: [{}, {}]", "uses:\n  lane: [{}, {}]\n  check: [{}, {}]")
			.replace("  publish_1: {kind: OutputNode", "  split_1:\n    kind: TypeScriptNode\n    code: |\n      return JSON.stringify({ part_1: 'a', part_2: 'b' });\n  gather_1:\n    kind: TypeScriptNode\n    code: |\n      return Object.keys(ctx.inputs).join(',');\n  publish_1: {kind: OutputNode")
			.replace("  join_1 > publish_1:", "  join_1 > split_1:\n  gather_1 > publish_1:");
		const { parsed, result } = await compiles(second);
		expect(result.ok, JSON.stringify(result.ok ? [] : result.diagnostics.slice(0, 3))).toBe(true);
		const ids = parsed.revision.draft_graph.nodes.map((node) => node.graph_node_id);
		expect(ids.indexOf("claim_1")).toBe(ids.indexOf("fork_1") + 1);
		expect(ids.indexOf("verify_1")).toBe(ids.indexOf("split_1") + 1);
		expect(parallelStructure(parsed.revision.draft_graph).sections).toHaveLength(2);
	});

	it("gives edges of older hyphenated IDs distinct internal IDs", () => {
		expect(new Set([edgeIdFor("a-b", "c"), edgeIdFor("a", "b-c"), edgeIdFor("a", "b")]).size).toBe(3);
		expect(edgeIdFor("fix_1", "check_1")).toBe("fix_1-check_1");
	});

	it("applies replacements all or nothing", () => {
		const deleted = applyGraphSourceReplacements(countLoop, [
			{ old_text: "  report_1:\n    kind: TypeScriptNode\n    label: Report how many attempts the fix took\n    reads_variables: [attempts]\n    code: |\n      return \"All tests pass after \" + (ctx.variables.get(\"attempts\") ?? 0) + \" attempt(s).\";\n", new_text: "" },
			{ old_text: "  passed_1 > report_1: {case: pass}", new_text: "  passed_1 > publish_1: {case: pass}" },
			{ old_text: "  report_1 > publish_1:\n", new_text: "" },
		]);
		expect(deleted.ok).toBe(true);
		const parsed = deleted.ok ? parseGraphSource(deleted.text) : undefined;
		expect(parsed?.ok && parsed.revision.draft_graph.nodes.some((node) => node.graph_node_id === "report_1")).toBe(false);
		expect(applyGraphSourceReplacements(countLoop, [{ old_text: "kind: AINode", new_text: "kind: AINode" }])).toMatchObject({ ok: false, code: "graph_source_text_not_unique" });
		expect(applyGraphSourceReplacements(countLoop, [{ old_text: "no such text", new_text: "" }])).toMatchObject({ ok: false, code: "graph_source_text_not_found" });
	});
});
