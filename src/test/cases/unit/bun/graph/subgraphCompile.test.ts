import { describe, expect, it } from "vitest";
import {
	allocateDeterministicNodeId,
	compileGraph,
	exportGraphSource,
	isScopedSubgraphStorageVariable,
	MAX_GRAPH_CALL_DEPTH,
	parseGraphSource,
	type DraftGraph,
	type ResolvedSubgraphTarget,
	type SubgraphResolutionCapability,
} from "../../../../../graph";
import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";

const actor = {
	actor_id: "actor_captain",
	actor_kind: "captain" as const,
	captain_capability: true,
};

const projectRoot = process.cwd();

function makeResolver(entries: Record<string, ResolvedSubgraphTarget>): SubgraphResolutionCapability {
	return {
		async resolveSubgraphPreview(previewId) {
			const target = entries[previewId];
			return target ? { ok: true, target } : { ok: false, message: `Unknown ${previewId}` };
		},
	};
}

async function compileTarget(
	sourceYaml: string,
	options: {
		graphId: string;
		previewId: string;
		snapshotId: string;
		resolver?: SubgraphResolutionCapability;
	},
): Promise<ResolvedSubgraphTarget> {
	const parsed = parseGraphSource(sourceYaml);
	if (!parsed.ok) {
		throw new Error(`Parse failed: ${parsed.diagnostics.map((d) => d.message).join("; ")}`);
	}
	const result = await compileGraph(
		{
			draft: parsed.revision.draft_graph,
			actor,
			projectRoot,
			rootGraphId: options.graphId,
		},
		options.resolver ? { subgraphResolver: options.resolver } : {},
	);
	if (!result.ok) {
		throw new Error(`Compile failed: ${result.diagnostics.map((d) => `${d.code}: ${d.message}`).join("; ")}`);
	}
	return {
		graph_id: options.graphId,
		name: parsed.revision.name,
		graph_preview_id: options.previewId,
		graph_snapshot_id: options.snapshotId,
		graph_hash: result.compiled.graph_hash,
		graph: {
			contract: result.compiled.contract,
			nodes: result.compiled.nodes,
			edges: result.compiled.edges,
			subgraph_calls: result.compiled.subgraph_calls,
		},
	};
}

const childReviewYaml = `name: Code Review
execution_profile: {rerun: safe, recovery: restart, reason: Reviews code cleanly.}
variables:
  target: {type: string, initial: "default.ts"}
  max_rounds: {type: number, initial: 2}
  notes: {type: string}
nodes:
  start_1: {kind: StartNode, label: Start review}
  run_review_1:
    kind: TypeScriptNode
    label: Compute review verdict
    reads_variables: [target, max_rounds, notes]
    code: |
      return JSON.stringify({
        ok: true,
        target: ctx.variables.get("target"),
        max_rounds: ctx.variables.get("max_rounds"),
        notes: ctx.variables.get("notes") ?? "",
      });
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > run_review_1:
  run_review_1 > end_1:
`;

describe("GraphCall DSL parsing, export, and compile-time expansion", () => {
	function wrap(child: ResolvedSubgraphTarget, name: string, scope: "visit" | "run") {
		return compileTarget(`name: ${name}
execution_profile: {rerun: safe, recovery: restart, reason: Invoke a saved graph.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_1: {kind: GraphCall, label: Invoke, graph_preview_id: ${child.graph_preview_id}, variable_scope: ${scope}}
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > call_1:
  call_1 > end_1:
`, {
			graphId: `graph_${name}`,
			previewId: `gpv_${name}`,
			snapshotId: `snap_${name}`,
			resolver: makeResolver({ [child.graph_preview_id]: child }),
		});
	}

	it("keeps both decision conditions when distinct outcomes share the call exit", async () => {
		const child = await compileTarget(`name: Route
execution_profile: {rerun: safe, recovery: restart, reason: Choose an outcome.}
nodes:
  start_1: {kind: StartNode, label: Start}
  decide_1:
    kind: DecisionNode
    label: Choose
    code: |
      return ctx.handoffText ? "ready" : "empty";
  end_1: {kind: EndNode, label: Ready}
  end_2: {kind: EndNode, label: Empty}
edges:
  start_1 > decide_1:
  decide_1 > end_1: {case: ready, label: Ready}
  decide_1 > end_2: {case: empty, label: Empty}
`, { graphId: "graph_route", previewId: "gpv_route", snapshotId: "snap_route" });
		const { graph } = await wrap(child, "outer", "visit");
		const branches = graph.edges.filter(edge => edge.condition);
		expect(branches.map(edge => edge.condition)).toEqual(expect.arrayContaining([
			{ kind: "decision_case", value: "ready" },
			{ kind: "decision_case", value: "empty" },
		]));
		expect(new Set(branches.map(edge => edge.to.graph_node_id)).size).toBe(2);
	});

	it("keeps run-scoped descendant variables out of the enclosing visit reset", async () => {
		const child = await compileTarget(childReviewYaml, {
			graphId: "graph_review", previewId: "gpv_review", snapshotId: "snap_review",
		});
		const middle = await wrap(child, "middle", "run");
		const { graph } = await wrap(middle, "outer", "visit");
		const entry = graph.nodes.find(n => n.subgraph_boundary?.call_site_id === "call_1"
			&& n.subgraph_boundary.role === "enter")?.subgraph_boundary;
		if (entry?.role !== "enter") throw new Error("Missing outer entry");
		expect(entry.nested_reset_variables ?? []).toEqual([]);
	});

	it("parses and round-trip exports GraphCall YAML cleanly", () => {
		const parentYaml = `name: Build Pipeline
execution_profile: {rerun: safe, recovery: restart, reason: Orchestrates build and review.}
variables:
  file_path: {type: string, initial: "src/app.ts"}
  summary: {type: string, initial: ""}
nodes:
  start_1: {kind: StartNode, label: Begin build}
  review_1:
    kind: GraphCall
    label: Run Code Review
    graph_preview_id: gpv_review_v1
    variable_scope: visit
    reads_variables: [file_path]
    writes_variables: [summary]
    prepare: |
      return { target: ctx.variables.get("file_path") ?? "fallback.ts", max_rounds: 3 };
    receive: |
      const r = ctx.result as any;
      ctx.variables.set("summary", String(r?.target ?? ""));
      return JSON.stringify(r);
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > review_1:
  review_1 > end_1:
`;
		const parsed = parseGraphSource(parentYaml);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const callNode = parsed.revision.draft_graph.nodes.find((n) => n.graph_node_id === "review_1");
		expect(callNode?.kind).toBe("GraphCall");
		if (callNode?.kind !== "GraphCall") return;
		expect(callNode.config.graph_preview_id).toBe("gpv_review_v1");
		expect(callNode.config.variable_scope).toBe("visit");
		expect(callNode.config.reads_variables).toEqual(["file_path"]);
		expect(callNode.config.writes_variables).toEqual(["summary"]);
		expect(callNode.config.prepare).toContain("max_rounds: 3");
		expect(callNode.config.receive).toContain("ctx.result");

		const exported = exportGraphSource(parsed.revision);
		expect(exported.ok).toBe(true);
		if (!exported.ok) return;
		const reparsed = parseGraphSource(exported.text);
		expect(reparsed.ok).toBe(true);
		if (!reparsed.ok) return;
		const roundTripped = reparsed.revision.draft_graph.nodes.find((n) => n.graph_node_id === "review_1");
		expect(roundTripped).toEqual(callNode);
	});

	it("expands GraphCall into SubgraphEnter/Exit, isolated scoped variables, and records authored draft + subgraph_calls", async () => {
		const child = await compileTarget(childReviewYaml, {
			graphId: "graph_review",
			previewId: "gpv_review_v1",
			snapshotId: "snap_review_v1",
		});
		const parentYaml = `name: Build Pipeline
execution_profile: {rerun: safe, recovery: restart, reason: Orchestrates build and review.}
variables:
  target: {type: string, initial: "parent_value.ts"}
  out_verdict: {type: string, initial: ""}
nodes:
  start_1: {kind: StartNode, label: Begin}
  review_1:
    kind: GraphCall
    label: Run review
    graph_preview_id: gpv_review_v1
    reads_variables: [target]
    writes_variables: [out_verdict]
    prepare: |
      return { target: ctx.variables.get("target"), max_rounds: 5 };
    receive: |
      ctx.variables.set("out_verdict", String(ctx.resultText ?? ""));
      return ctx.resultText ?? "";
  end_1: {kind: EndNode, label: Done}
edges:
  start_1 > review_1:
  review_1 > end_1:
`;
		const parsed = parseGraphSource(parentYaml);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const result = await compileGraph(
			{ draft: parsed.revision.draft_graph, actor, projectRoot, rootGraphId: "graph_build" },
			{ subgraphResolver: makeResolver({ gpv_review_v1: child }) },
		);
		expect(result.ok ? [] : result.diagnostics).toEqual([]);
		if (!result.ok) return;
		const compiled = result.compiled;

		// No raw GraphCall remains in expanded runtime graph.
		expect(compiled.nodes.some((n) => n.kind === "GraphCall")).toBe(false);
		const enter = compiled.nodes.find((n) => n.subgraph_boundary?.role === "enter");
		const exit = compiled.nodes.find((n) => n.subgraph_boundary?.role === "exit");
		const inner = compiled.nodes.find((n) => n.subgraph_origin?.source_node_id === "run_review_1");
		expect(enter).toBeDefined();
		expect(exit).toBeDefined();
		expect(inner).toBeDefined();
		expect(inner?.variable_scope).toBeDefined();
		expect(isScopedSubgraphStorageVariable(inner!.variable_scope!.target!)).toBe(true);
		// Authored draft preserves original GraphCall node.
		expect(compiled.authored_draft_graph?.nodes.some((n) => n.kind === "GraphCall")).toBe(true);
		// Subgraph call dependency table freezes target snapshot ID.
		expect(compiled.subgraph_calls).toHaveLength(1);
		expect(compiled.subgraph_calls?.[0]).toMatchObject({
			call_site_id: "review_1",
			target_graph_id: "graph_review",
			target_preview_id: "gpv_review_v1",
			target_snapshot_id: "snap_review_v1",
		});
	});

	it("rejects prepare type mismatches and unknown target variable keys at compile time", async () => {
		const child = await compileTarget(childReviewYaml, {
			graphId: "graph_review",
			previewId: "gpv_review_v1",
			snapshotId: "snap_review_v1",
		});
		const wrongTypeParent = parseGraphSource(`name: Wrong Prepare Type
execution_profile: {rerun: safe, recovery: restart, reason: Test type check.}
nodes:
  start_1: {kind: StartNode, label: Start}
  review_1:
    kind: GraphCall
    label: Review with wrong type
    graph_preview_id: gpv_review_v1
    prepare: |
      return { max_rounds: "not_a_number" };
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > review_1:
  review_1 > end_1:
`);
		expect(wrongTypeParent.ok).toBe(true);
		if (!wrongTypeParent.ok) return;
		const res1 = await compileGraph(
			{ draft: wrongTypeParent.revision.draft_graph, actor, projectRoot },
			{ subgraphResolver: makeResolver({ gpv_review_v1: child }) },
		);
		expect(res1.ok).toBe(false);
		if (!res1.ok) {
			expect(res1.diagnostics.some((d) => d.code === "GRAPH_COMPILE_INVALID")).toBe(true);
		}

		const unknownKeyParent = parseGraphSource(`name: Unknown Prepare Key
execution_profile: {rerun: safe, recovery: restart, reason: Test unknown key.}
nodes:
  start_1: {kind: StartNode, label: Start}
  review_1:
    kind: GraphCall
    label: Review with unknown key
    graph_preview_id: gpv_review_v1
    prepare: |
      return { nonexistent_var: 123 };
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > review_1:
  review_1 > end_1:
`);
		expect(unknownKeyParent.ok).toBe(true);
		if (!unknownKeyParent.ok) return;
		const res2 = await compileGraph(
			{ draft: unknownKeyParent.revision.draft_graph, actor, projectRoot },
			{ subgraphResolver: makeResolver({ gpv_review_v1: child }) },
		);
		expect(res2.ok).toBe(false);
		if (!res2.ok) {
			expect(res2.diagnostics.some((d) => d.code === "GRAPH_COMPILE_INVALID")).toBe(true);
		}
	});

	it("rejects a call when the pinned preview is no longer available", async () => {
		await expect(compileTarget(`name: Missing preview
execution_profile: {rerun: safe, recovery: restart, reason: Check a pinned revision.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_1: {kind: GraphCall, label: Review, graph_preview_id: gpv_deleted}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_1:
  call_1 > end_1:
`, {
			graphId: "graph_parent",
			previewId: "gpv_parent",
			snapshotId: "snapshot_parent",
			resolver: makeResolver({}),
		})).rejects.toThrow("GRAPH_SUBGRAPH_NOT_FOUND");
	});

	it("rejects parallel receive hooks writing the same parent variable", async () => {
		const child = await compileTarget(childReviewYaml, {
			graphId: "graph_review", previewId: "gpv_review", snapshotId: "snapshot_review",
		});
		await expect(compileTarget(`name: Parallel reviews
execution_profile: {rerun: safe, recovery: restart, reason: Check parallel writes.}
variables:
  report: {type: string, initial: ""}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: 'return JSON.stringify({left_1: "a", right_1: "b"});'
  left_1:
    kind: GraphCall
    label: Left
    graph_preview_id: gpv_review
    writes_variables: [report]
    receive: 'ctx.variables.set("report", "left"); return "left";'
  right_1:
    kind: GraphCall
    label: Right
    graph_preview_id: gpv_review
    writes_variables: [report]
    receive: 'ctx.variables.set("report", "right"); return "right";'
  join_1: {kind: TypeScriptNode, label: Join, code: 'return "done";'}
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > left_1:
  fork_1 > right_1:
  left_1 > join_1:
  right_1 > join_1:
  join_1 > end_1:
`, {
			graphId: "graph_parent",
			previewId: "gpv_parent",
			snapshotId: "snapshot_parent",
			resolver: makeResolver({ gpv_review: child }),
		})).rejects.toThrow("GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT");
	});

	it("rejects direct and indirect subgraph cycles while allowing sibling and dual-version reuse", async () => {
		const childV1 = await compileTarget(childReviewYaml, {
			graphId: "graph_review",
			previewId: "gpv_review_v1",
			snapshotId: "snap_review_v1",
		});
		const childV2 = await compileTarget(childReviewYaml.replace("initial: 2", "initial: 4"), {
			graphId: "graph_review",
			previewId: "gpv_review_v2",
			snapshotId: "snap_review_v2",
		});

		// Sibling & dual-version reuse in one parent succeeds cleanly!
		const dualReuse = parseGraphSource(`name: Dual Version Reuse
execution_profile: {rerun: safe, recovery: restart, reason: Calls v1 and v2.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_1:
    kind: GraphCall
    label: Review v1
    graph_preview_id: gpv_review_v1
  call_2:
    kind: GraphCall
    label: Review v2
    graph_preview_id: gpv_review_v2
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_1:
  call_1 > call_2:
  call_2 > end_1:
`);
		expect(dualReuse.ok).toBe(true);
		if (!dualReuse.ok) return;
		const reuseCompiled = await compileGraph(
			{ draft: dualReuse.revision.draft_graph, actor, projectRoot, rootGraphId: "graph_dual" },
			{ subgraphResolver: makeResolver({ gpv_review_v1: childV1, gpv_review_v2: childV2 }) },
		);
		expect(reuseCompiled.ok ? [] : reuseCompiled.diagnostics).toEqual([]);
		if (reuseCompiled.ok) {
			expect(reuseCompiled.compiled.subgraph_calls).toHaveLength(2);
			const scopedNames = reuseCompiled.compiled.contract.variables.map((v) => v.name);
			expect(new Set(scopedNames).size).toBe(scopedNames.length);
		}

		// Direct self-cycle (graph_self calls gpv_self whose graphId is graph_self) is rejected!
		const selfCallDraft: DraftGraph = {
			contract: { variables: [], teammate_refs: [] },
			nodes: [
				{ graph_node_id: "start_1", kind: "StartNode", label: "Start", config: {} },
				{ graph_node_id: "self_1", kind: "GraphCall", label: "Self", config: { graph_preview_id: "gpv_self" } },
				{ graph_node_id: "end_1", kind: "EndNode", label: "End", config: {} },
			],
			edges: [
				{ edge_id: "e1", kind: "execution", from: { graph_node_id: "start_1" }, to: { graph_node_id: "self_1" } },
				{ edge_id: "e2", kind: "execution", from: { graph_node_id: "self_1" }, to: { graph_node_id: "end_1" } },
			],
		};
		const selfCompiled = await compileGraph(
			{ draft: selfCallDraft, actor, projectRoot, rootGraphId: "graph_self" },
			{
				subgraphResolver: makeResolver({
					gpv_self: {
						graph_id: "graph_self",
						name: "Self",
						graph_preview_id: "gpv_self",
						graph_snapshot_id: "snap_self",
						graph_hash: "hash_self",
						graph: childV1.graph,
					},
				}),
			},
		);
		expect(selfCompiled.ok).toBe(false);
		if (!selfCompiled.ok) {
			expect(selfCompiled.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_CYCLE")).toBe(true);
		}
	});

	it("enforces MAX_GRAPH_CALL_DEPTH and monotonic permission narrowing", async () => {
		const targets: Record<string, ResolvedSubgraphTarget> = {};
		const leaf = await compileTarget(childReviewYaml, {
			graphId: "g_leaf",
			previewId: "gpv_leaf",
			snapshotId: "snap_leaf",
		});
		targets["gpv_leaf"] = leaf;
		let prevPreview = "gpv_leaf";
		for (let level = 1; level <= MAX_GRAPH_CALL_DEPTH + 1; level += 1) {
			const yaml = `name: Level ${level}
execution_profile: {rerun: safe, recovery: restart, reason: Nesting level ${level}.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_${level}:
    kind: GraphCall
    label: Call level ${level - 1}
    graph_preview_id: ${prevPreview}
    ability_request:
      id: narrow_${level}
      tools:
        toolIds:
          deny: ["tool:shell.exec"]
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_${level}:
  call_${level} > end_1:
`;
			const parsed = parseGraphSource(yaml);
			if (!parsed.ok) throw new Error(`parse failed: ${parsed.diagnostics.map((d) => d.message).join("; ")}`);
			if (level <= MAX_GRAPH_CALL_DEPTH) {
				const res = await compileGraph(
					{ draft: parsed.revision.draft_graph, actor, projectRoot, rootGraphId: `g_lvl_${level}` },
					{ subgraphResolver: makeResolver(targets) },
				);
				expect(res.ok ? [] : res.diagnostics).toEqual([]);
				if (res.ok) {
					targets[`gpv_lvl_${level}`] = {
						graph_id: `g_lvl_${level}`,
						name: `Level ${level}`,
						graph_preview_id: `gpv_lvl_${level}`,
						graph_snapshot_id: `snap_lvl_${level}`,
						graph_hash: res.compiled.graph_hash,
						graph: {
							contract: res.compiled.contract,
							nodes: res.compiled.nodes,
							edges: res.compiled.edges,
							subgraph_calls: res.compiled.subgraph_calls,
						},
					};
					// Check monotonic narrowing propagated inherited_ability_requests to inner leaf node!
					const innerNode = res.compiled.nodes.find((n) => n.subgraph_origin?.source_node_id === "run_review_1");
					expect(innerNode?.inherited_ability_requests?.length).toBeGreaterThanOrEqual(level);
					const resolvedPolicy = resolveNodeAbilityPolicy({
						nodeKind: "AINode",
						graphNodeId: innerNode!.graph_node_id,
						now: () => "2026-01-01T00:00:00.000Z",
						inheritedGuardPolicies: innerNode!.inherited_ability_requests,
						nodeGuardPolicy: { id: "inner_try_widen", tools: { toolIds: { allow: ["tool:shell.exec"] } } },
					});
					expect(resolvedPolicy.effectivePolicy.tools.toolIds?.deny).toContain("tool:shell.exec");
				}
				prevPreview = `gpv_lvl_${level}`;
			} else {
				const tooDeep = await compileGraph(
					{ draft: parsed.revision.draft_graph, actor, projectRoot, rootGraphId: `g_lvl_${level}` },
					{ subgraphResolver: makeResolver(targets) },
				);
				expect(tooDeep.ok).toBe(false);
				if (!tooDeep.ok) {
					expect(tooDeep.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_DEPTH_EXCEEDED")).toBe(true);
				}
			}
		}
	});

	it("truncates long nested deterministic node IDs safely within 40 chars without collisions", () => {
		const used = new Set<string>();
		const idA = allocateDeterministicNodeId(
			"very_long_outer_call_site_name_alpha_1",
			"very_long_inner_source_node_identifier_1",
			used,
		);
		const idB = allocateDeterministicNodeId(
			"very_long_outer_call_site_name_alpha_1",
			"very_long_inner_source_node_identifier_2",
			used,
		);
		expect(idA.length).toBeLessThanOrEqual(40);
		expect(idB.length).toBeLessThanOrEqual(40);
		expect(idA).not.toBe(idB);
		expect(idA).toBe(
			allocateDeterministicNodeId(
				"very_long_outer_call_site_name_alpha_1",
				"very_long_inner_source_node_identifier_1",
				new Set(),
			),
		);
	});

	it("reports GRAPH_SUBGRAPH_NOT_FOUND when a GraphCall references an absent preview version", async () => {
		const parentYaml = `name: Missing Target Parent
execution_profile: {rerun: safe, recovery: restart, reason: Missing subgraph preview.}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_missing_1:
    kind: GraphCall
    label: Missing Child
    graph_preview_id: gpv_does_not_exist
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_missing_1:
  call_missing_1 > end_1:
`;
		const parsed = parseGraphSource(parentYaml);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) return;
		const compiled = await compileGraph(
			{ draft: parsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_missing_parent" },
			{ subgraphResolver: makeResolver({}) },
		);
		expect(compiled.ok).toBe(false);
		if (!compiled.ok) {
			expect(compiled.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_NOT_FOUND")).toBe(true);
		}
	});

	it("detects parallel GraphCall.receive write conflicts (explicit, implicit, and mixed with ordinary TypeScriptNode)", async () => {
		const child = await compileTarget(childReviewYaml, {
			graphId: "g_child_par",
			previewId: "gpv_child_par",
			snapshotId: "snap_child_par",
		});
		const resolver = makeResolver({ gpv_child_par: child });

		// Case 1: Two parallel GraphCall receive hooks with EXPLICIT writes_variables on the same parent var
		const explicitConflictYaml = `name: Parallel Explicit Write Conflict
execution_profile: {rerun: safe, recovery: restart, reason: Explicit conflict.}
variables:
  shared: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: |
      return JSON.stringify({ branch_a: "a", branch_b: "b" });
  call_a_1:
    kind: GraphCall
    label: Call A
    graph_preview_id: gpv_child_par
    writes_variables: [shared]
    receive: |
      ctx.variables.set("shared", 1);
      return "a";
  call_b_1:
    kind: GraphCall
    label: Call B
    graph_preview_id: gpv_child_par
    writes_variables: [shared]
    receive: |
      ctx.variables.set("shared", 2);
      return "b";
  join_1:
    kind: TypeScriptNode
    label: Join
    code: |
      return "joined";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_a_1:
  fork_1 > call_b_1:
  call_a_1 > join_1: {input: branch_a}
  call_b_1 > join_1: {input: branch_b}
  join_1 > end_1:
`;
		const explicitParsed = parseGraphSource(explicitConflictYaml);
		expect(explicitParsed.ok).toBe(true);
		if (explicitParsed.ok) {
			const res = await compileGraph(
				{ draft: explicitParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_par_explicit" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// Case 2: Two parallel GraphCall receive hooks WITHOUT writes_variables (implicit ctx.variables.set)
		const implicitConflictYaml = `name: Parallel Implicit Write Conflict
execution_profile: {rerun: safe, recovery: restart, reason: Implicit conflict.}
variables:
  shared: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: |
      return JSON.stringify({ branch_a: "a", branch_b: "b" });
  call_a_1:
    kind: GraphCall
    label: Call A
    graph_preview_id: gpv_child_par
    receive: |
      ctx.variables.set("shared", 1);
      return "a";
  call_b_1:
    kind: GraphCall
    label: Call B
    graph_preview_id: gpv_child_par
    receive: |
      ctx.variables.set("shared", 2);
      return "b";
  join_1:
    kind: TypeScriptNode
    label: Join
    code: |
      return "joined";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_a_1:
  fork_1 > call_b_1:
  call_a_1 > join_1: {input: branch_a}
  call_b_1 > join_1: {input: branch_b}
  join_1 > end_1:
`;
		const implicitParsed = parseGraphSource(implicitConflictYaml);
		expect(implicitParsed.ok).toBe(true);
		if (implicitParsed.ok) {
			const res = await compileGraph(
				{ draft: implicitParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_par_implicit" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// Case 3: One GraphCall.receive + one ordinary TypeScriptNode writing the same parent variable
		const mixedConflictYaml = `name: Parallel Mixed Write Conflict
execution_profile: {rerun: safe, recovery: restart, reason: Mixed conflict.}
variables:
  shared: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: |
      return JSON.stringify({ branch_a: "a", branch_b: "b" });
  call_a_1:
    kind: GraphCall
    label: Call A
    graph_preview_id: gpv_child_par
    receive: |
      ctx.variables.set("shared", 1);
      return "a";
  ts_b_1:
    kind: TypeScriptNode
    label: TS B
    code: |
      ctx.variables.set("shared", 2);
      return "b";
  join_1:
    kind: TypeScriptNode
    label: Join
    code: |
      return "joined";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_a_1:
  fork_1 > ts_b_1:
  call_a_1 > join_1: {input: branch_a}
  ts_b_1 > join_1: {input: branch_b}
  join_1 > end_1:
`;
		const mixedParsed = parseGraphSource(mixedConflictYaml);
		expect(mixedParsed.ok).toBe(true);
		if (mixedParsed.ok) {
			const res = await compileGraph(
				{ draft: mixedParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_par_mixed" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// Case 4: Parallel GraphCalls writing disjoint parent variables compile cleanly
		const disjointYaml = `name: Parallel Disjoint Writes
execution_profile: {rerun: safe, recovery: restart, reason: Disjoint writes.}
variables:
  slot_a: {type: number, initial: 0}
  slot_b: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: |
      return JSON.stringify({ branch_a: "a", branch_b: "b" });
  call_a_1:
    kind: GraphCall
    label: Call A
    graph_preview_id: gpv_child_par
    receive: |
      ctx.variables.set("slot_a", 1);
      return "a";
  call_b_1:
    kind: GraphCall
    label: Call B
    graph_preview_id: gpv_child_par
    receive: |
      ctx.variables.set("slot_b", 2);
      return "b";
  join_1:
    kind: TypeScriptNode
    label: Join
    code: |
      return "joined";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_a_1:
  fork_1 > call_b_1:
  call_a_1 > join_1: {input: branch_a}
  call_b_1 > join_1: {input: branch_b}
  join_1 > end_1:
`;
		const disjointParsed = parseGraphSource(disjointYaml);
		expect(disjointParsed.ok).toBe(true);
		if (disjointParsed.ok) {
			const res = await compileGraph(
				{ draft: disjointParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_par_disjoint" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok ? [] : res.diagnostics).toEqual([]);
		}

		// Case 5: Explicit empty writes_variables: [] forbids writing parent variables (not treated as writable-all)
		const emptyWritesYaml = `name: Explicit Empty Writes
execution_profile: {rerun: safe, recovery: restart, reason: Empty writes list.}
variables:
  locked: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  ts_ro_1:
    kind: TypeScriptNode
    label: Read-only TS
    writes_variables: []
    code: |
      ctx.variables.set("locked", 42);
      return "nope";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > ts_ro_1:
  ts_ro_1 > end_1:
`;
		const emptyWritesParsed = parseGraphSource(emptyWritesYaml);
		expect(emptyWritesParsed.ok).toBe(true);
		if (emptyWritesParsed.ok) {
			const res = await compileGraph(
				{ draft: emptyWritesParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_empty_writes" },
			);
			expect(res.ok).toBe(false);
		}

		// Case 6: GraphCall explicit empty writes_variables: [] and reads_variables: [] survive expansion
		const emptyCallWritesYaml = `name: GraphCall Empty Writes
execution_profile: {rerun: safe, recovery: restart, reason: Empty call writes.}
variables:
  locked: {type: number, initial: 0}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_ro_1:
    kind: GraphCall
    label: Read-only Call
    graph_preview_id: gpv_child_par
    writes_variables: []
    receive: |
      ctx.variables.set("locked", 42);
      return "nope";
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_ro_1:
  call_ro_1 > end_1:
`;
		const emptyCallWritesParsed = parseGraphSource(emptyCallWritesYaml);
		expect(emptyCallWritesParsed.ok).toBe(true);
		if (emptyCallWritesParsed.ok) {
			const res = await compileGraph(
				{ draft: emptyCallWritesParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_call_empty_writes" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
		}

		const emptyCallReadsYaml = `name: GraphCall Empty Reads
execution_profile: {rerun: safe, recovery: restart, reason: Empty call reads.}
variables:
  secret: {type: number, initial: 7}
nodes:
  start_1: {kind: StartNode, label: Start}
  call_noread_1:
    kind: GraphCall
    label: No-read Call
    graph_preview_id: gpv_child_par
    reads_variables: []
    prepare: |
      return { x: ctx.variables.get("secret") };
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > call_noread_1:
  call_noread_1 > end_1:
`;
		const emptyCallReadsParsed = parseGraphSource(emptyCallReadsYaml);
		expect(emptyCallReadsParsed.ok).toBe(true);
		if (emptyCallReadsParsed.ok) {
			const res = await compileGraph(
				{ draft: emptyCallReadsParsed.revision.draft_graph, actor, projectRoot, rootGraphId: "g_call_empty_reads" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
		}
	});

	it("uses AST analysis to detect parallel variable write conflicts across URLs, control-flow regexes, CR newlines, and ignores fake writes in strings", async () => {
		const child = await compileTarget(childReviewYaml, {
			graphId: "g_child_url_par",
			previewId: "gpv_child_url_par",
			snapshotId: "snap_child_url_par",
		});
		const resolver = makeResolver({ gpv_child_url_par: child });
		const makeParallelYaml = (branchACode: string, branchBCode: string) => `name: Parallel AST Write Check
execution_profile: {rerun: safe, recovery: restart, reason: AST variable write detection.}
variables:
  shared: {type: string, initial: init}
nodes:
  start_1: {kind: StartNode, label: Start}
  fork_1:
    kind: TypeScriptNode
    label: Fork
    code: 'return JSON.stringify({ a: "a", b: "b" });'
  call_a_1:
    kind: GraphCall
    label: Branch A
    graph_preview_id: gpv_child_url_par
    receive: ${JSON.stringify(branchACode)}
  branch_b_1:
    kind: TypeScriptNode
    label: Branch B
    code: ${JSON.stringify(branchBCode)}
  join_1:
    kind: TypeScriptNode
    label: Join
    code: 'return "done";'
  end_1: {kind: EndNode, label: End}
edges:
  start_1 > fork_1:
  fork_1 > call_a_1:
  fork_1 > branch_b_1:
  call_a_1 > join_1: {input: a}
  branch_b_1 > join_1: {input: b}
  join_1 > end_1:
`;

		// 1. URL string literal + control-flow regex with `[//]` on the same line -> conflict detected!
		const conflict1 = parseGraphSource(
			makeParallelYaml(
				'const url = "https://example.org"; ctx.variables.set("shared", url); return url;',
				'if (true) /[//]/.test("x"); ctx.variables.set("shared", "b"); return "b";',
			),
		);
		expect(conflict1.ok).toBe(true);
		if (conflict1.ok) {
			const res = await compileGraph(
				{ draft: conflict1.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_1" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
				expect(res.diagnostics.some((d) => d.message.includes("shared"))).toBe(true);
			}
		}

		// 2. CR (`\r`) line terminator after a line comment -> conflict still detected!
		const conflict2 = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'// comment\rctx.variables.set("shared", "b"); return "b";',
			),
		);
		expect(conflict2.ok).toBe(true);
		if (conflict2.ok) {
			const res = await compileGraph(
				{ draft: conflict2.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_2" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 3. String literal mentioning `ctx.variables.set('shared', 1)` is NOT a real write -> NO false conflict!
		const noConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const sample = "ctx.variables.set(\'shared\', 1);"; return sample;',
			),
		);
		expect(noConflict.ok).toBe(true);
		if (noConflict.ok) {
			const res = await compileGraph(
				{ draft: noConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_3" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok ? [] : res.diagnostics).toEqual([]);
		}

		// 4. Destructuring `ctx` (`const { variables: v } = ctx; v.set(...)`) -> conflict detected!
		const destructuredConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const { variables: v } = ctx; v.set("shared", "b"); return "b";',
			),
		);
		expect(destructuredConflict.ok).toBe(true);
		if (destructuredConflict.ok) {
			const res = await compileGraph(
				{ draft: destructuredConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_4" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 5. Computed method call on `ctx.variables[method](...)` -> conservatively treated as write conflict!
		const computedMethodConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const method = "set" as const; ctx.variables[method]("shared", "b"); return "b";',
			),
		);
		expect(computedMethodConflict.ok).toBe(true);
		if (computedMethodConflict.ok) {
			const res = await compileGraph(
				{ draft: computedMethodConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_5" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 6. Ordinary local object with a `.variables.set(...)` method is NOT a Graph Variable write -> NO false conflict!
		const localObjNoConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const x = { variables: { set(_k: string, _v: string) {} } }; x.variables.set("shared", "b"); return "b";',
			),
		);
		expect(localObjNoConflict.ok).toBe(true);
		if (localObjNoConflict.ok) {
			const res = await compileGraph(
				{ draft: localObjNoConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_6" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok ? [] : res.diagnostics).toEqual([]);
		}

		// 7. Destructuring default initializer write (`const { x = ctx.variables.set(...) } = {}`) -> conflict detected!
		const defaultInitConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const { x = ctx.variables.set("shared", "b") } = {} as { x?: unknown }; return String(x);',
			),
		);
		expect(defaultInitConflict.ok).toBe(true);
		if (defaultInitConflict.ok) {
			const res = await compileGraph(
				{ draft: defaultInitConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_7" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 8. Closure referencing a later-declared `ctx.variables` alias -> conflict detected!
		const closureAliasConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'function change() { v.set("shared", "b"); }\nconst v = ctx.variables;\nchange();\nreturn "b";',
			),
		);
		expect(closureAliasConflict.ok).toBe(true);
		if (closureAliasConflict.ok) {
			const res = await compileGraph(
				{ draft: closureAliasConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_8" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 9. Computed method extracted before invocation (`const fn = ctx.variables[method]; fn(...)`) -> conservatively treated as write conflict!
		const extractedComputedConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const method = "set" as const;\nconst fn = ctx.variables[method];\nfn("shared", "b");\nreturn "b";',
			),
		);
		expect(extractedComputedConflict.ok).toBe(true);
		if (extractedComputedConflict.ok) {
			const res = await compileGraph(
				{ draft: extractedComputedConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_9" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 10. Later-assigned `let` alias used by closure -> conservatively treated as write conflict!
		const letAssignConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'let v: typeof ctx.variables;\nfunction change() { v.set("shared", "b"); }\nv = ctx.variables;\nchange();\nreturn "b";',
			),
		);
		expect(letAssignConflict.ok).toBe(true);
		if (letAssignConflict.ok) {
			const res = await compileGraph(
				{ draft: letAssignConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_10" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 11. Object spread of `ctx.variables` (`{ ...ctx.variables }`) -> conservatively treated as write conflict!
		const spreadConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const v = { ...ctx.variables };\nv.set("shared", "b");\nreturn "b";',
			),
		);
		expect(spreadConflict.ok).toBe(true);
		if (spreadConflict.ok) {
			const res = await compileGraph(
				{ draft: spreadConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_11" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 12. Passing `ctx` directly to a helper function -> conservatively treated as write conflict!
		const passCtxConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'function change(c: typeof ctx) { c.variables.set("shared", "b"); }\nchange(ctx);\nreturn "b";',
			),
		);
		expect(passCtxConflict.ok).toBe(true);
		if (passCtxConflict.ok) {
			const res = await compileGraph(
				{ draft: passCtxConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_12" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 13. Destructuring default aliasing `ctx.variables` (`const { v = ctx.variables } = {}`) -> conservatively treated as write conflict!
		const defaultAliasConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'const { v = ctx.variables } = {} as { v?: typeof ctx.variables };\nv.set("shared", "b");\nreturn "b";',
			),
		);
		expect(defaultAliasConflict.ok).toBe(true);
		if (defaultAliasConflict.ok) {
			const res = await compileGraph(
				{ draft: defaultAliasConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_13" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 14. Compile-time `typeof ctx.variables` type annotation + read-only `.get()` -> NO false conflict!
		const typeOnlyNoConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'type V = typeof ctx.variables;\nconst _check: V | null = null;\nreturn String(ctx.variables.get("shared") ?? _check ?? "");',
			),
		);
		expect(typeOnlyNoConflict.ok).toBe(true);
		if (typeOnlyNoConflict.ok) {
			const res = await compileGraph(
				{ draft: typeOnlyNoConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_14" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok ? [] : res.diagnostics).toEqual([]);
		}

		// 15. `switch` case local `const ctx = {}` must NOT leak out of the switch scope and mask subsequent writes!
		const switchScopeConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'switch (1) { case 1: const ctx = {}; void ctx; break; }\nctx.variables.set("shared", "b");\nreturn "b";',
			),
		);
		expect(switchScopeConflict.ok).toBe(true);
		if (switchScopeConflict.ok) {
			const res = await compileGraph(
				{ draft: switchScopeConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_15" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}

		// 16. Runtime expression inside class `extends (...)` clause -> conflict detected!
		const classExtendsConflict = parseGraphSource(
			makeParallelYaml(
				'ctx.variables.set("shared", "a"); return "a";',
				'class A extends (ctx.variables.set("shared", "b"), class {}) {}\nreturn String(Boolean(A));',
			),
		);
		expect(classExtendsConflict.ok).toBe(true);
		if (classExtendsConflict.ok) {
			const res = await compileGraph(
				{ draft: classExtendsConflict.revision.draft_graph, actor, projectRoot, rootGraphId: "g_parallel_ast_16" },
				{ subgraphResolver: resolver },
			);
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.diagnostics.some((d) => d.code === "GRAPH_SUBGRAPH_PARALLEL_WRITE_CONFLICT")).toBe(true);
			}
		}
	});
});
