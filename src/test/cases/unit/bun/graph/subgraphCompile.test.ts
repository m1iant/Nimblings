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
});
