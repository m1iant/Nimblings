import { describe, expect, it } from "vitest";

import { compileGraph } from "../../../../../graph";
import {
	assertJavaHttpServerScenarioGraphCoverage,
	buildJavaHttpServerScenarioDraftGraph,
	buildOutputDraftGraph,
	createGraphFixtureBuilder,
	JAVA_HTTP_SERVER_SCENARIO_NODE_IDS,
} from "../../../../support";
import {
	buildGraphLayoutCacheKey,
	buildGraphCanvasDTO,
	buildGraphCanvasDTOWithLayout,
	createDotLayoutEngine,
	type GraphLayoutCache,
	type GraphLayoutDTO,
	type GraphLayoutInput,
	measureGraphNode,
} from "../../../../../graphCanvas/index";
import {
	edgeFocusState,
	type GraphFocusSelectionInput,
	nodeFocusState,
	resolveGraphFocus,
} from "../../../../../graphCanvas/focus";
import { decisionExitPorts, dotSource } from "../../../../../graphCanvas/dotLayout";
import { graphRegions } from "../../../../../graphCanvas/regions";

/** The highlight the canvas draws for a selection: one state per node and per edge. */
function highlightStates(
	graph: Parameters<typeof resolveGraphFocus>[0],
	selection: GraphFocusSelectionInput | undefined,
) {
	const focus = resolveGraphFocus(graph, selection);
	return {
		nodes: graph.nodes.map((node) => ({ id: node.graph_node_id, state: nodeFocusState(focus, node.graph_node_id) })),
		edges: graph.edges.map((edge) => ({ id: edge.edge_id, state: edgeFocusState(focus, edge.edge_id) })),
	};
}

describe("graph visualizer DTO projection", () => {
	it("keeps the owning node current across a tool wait until the attempt is terminal", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		for (const status of ["running", "waiting_tool", "running", "succeeded"]) {
			const terminal = status === "succeeded";
			const dto = buildGraphCanvasDTO({
				session_id: "session_graph_visualizer",
				graph: compiled.compiled,
				graph_hash: compiled.compiled.graph_hash,
				view: "flow_run",
				graph_version_id: "graph_version_tool_wait",
				flow_run_id: "flow_run_tool_wait",
				runtime: {
					flow_run_id: "flow_run_tool_wait",
					node_runs: [
						{
							node_run_id: "node_run_start",
							graph_node_id: "start",
							status: "succeeded",
						},
						{
							node_run_id: "node_run_owner",
							graph_node_id: "ai_complete",
							status,
						},
					],
					active_operations: terminal
						? []
						: [
								{
									operation_id: "operation_current_tool",
									operation_kind: "tool:shell.exec",
									operation_status: "running",
									node_run_id: "node_run_owner",
								},
							],
					input_requests: [],
					output_node_emissions: [],
				},
			});
			const owner = dto.nodes.find(
				(node) => node.graph_node_id === "ai_complete",
			);
			expect(owner?.runtime).toMatchObject({
				node_run_id: "node_run_owner",
				status,
				current: !terminal,
			});
			expect(
				dto.nodes
					.filter((node) => node.runtime?.current)
					.map((node) => node.graph_node_id),
			).toEqual(terminal ? [] : ["ai_complete"]);
			expect(
				(owner?.markers ?? []).filter((marker) => marker.kind === "current"),
			).toEqual(
				terminal
					? []
					: [expect.objectContaining({ kind: "current", label: status })],
			);
			expect(owner?.runtime?.active_operation_refs).toEqual(
				terminal
					? []
					: [
							{
								kind: "operation",
								session_id: "session_graph_visualizer",
								operation_id: "operation_current_tool",
							},
						],
			);
		}
	});
	it("projects Graph variables with authoritative reader and writer focus", async () => {
		const compiled = await compileGraph({
			draft: createGraphFixtureBuilder({
				contract: {
					variables: [
						{
							name: "joke_index",
							type: "number",
							initial: 0,
							description: "Index of the next generated joke.",
						},
					],
				},
			})
				.start("start")
				.typeScriptNode("write_index", {
					code: 'ctx.variables.set("joke_index", 1); return "1";',
					writes_variables: ["joke_index"],
				})
				.typeScriptNode("read_index", {
					code: 'return String(ctx.variables.get("joke_index") ?? 0);',
					reads_variables: ["joke_index"],
				})
				.end("end")
				.edge("e_start_write", "start", "write_index")
				.edge("e_write_read", "write_index", "read_index")
				.edge("e_read_end", "read_index", "end")
				.build(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) {
			throw new Error(JSON.stringify(compiled.diagnostics, null, 2));
		}

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_variables",
		});
		expect(dto.variables).toEqual([
			{
				name: "joke_index",
				type: "number",
				has_initial: true,
				initial: 0,
				description: "Index of the next generated joke.",
				reader_graph_node_ids: ["read_index"],
				writer_graph_node_ids: ["write_index"],
			},
		]);

		const highlight = highlightStates(dto, {
			related_graph_node_ids: ["read_index", "write_index"],
		});
		const focusByNode = Object.fromEntries(
			highlight.nodes.map((node) => [node.id, node.state]),
		);
		expect(focusByNode).toMatchObject({
			start: "dimmed",
			write_index: "related",
			read_index: "related",
			end: "dimmed",
		});
	});

	it("uses an OutputNode title when no author label is present", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");
		const graph = {
			...compiled.compiled,
			nodes: compiled.compiled.nodes.map((node) =>
				node.kind === "OutputNode"
					? {
							...node,
							label: undefined,
							config: { ...node.config, title: "Published acceptance" },
						}
					: node,
			),
		};
		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_visualizer",
		});

		expect(
			dto.nodes.find((node) => node.graph_node_id === "output")?.label,
		).toBe("Published acceptance");
	});

	it("projects draft graph previews with preview-scoped node refs", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "draft_graph_preview",
			preview_ref: {
				kind: "graph_preview",
				session_id: "session_graph_visualizer",
				graph_id: compiled.compiled.graph_hash,
				graph_preview_id: "graph_preview_visualizer",
			},
			preview_hash: compiled.compiled.graph_hash,
			include_focus_index: true,
		});

		expect(dto).toMatchObject({
			view: "draft_graph_preview",
			preview_hash: compiled.compiled.graph_hash,
			graph_version_id: undefined,
			flow_run_id: undefined,
			preview_ref: {
				kind: "graph_preview",
				session_id: "session_graph_visualizer",
				graph_id: compiled.compiled.graph_hash,
				graph_preview_id: "graph_preview_visualizer",
			},
		});
		expect(dto.nodes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "ai_complete",
					target_ref: {
						kind: "graph_preview_node",
						session_id: "session_graph_visualizer",
						graph_preview_id: "graph_preview_visualizer",
						graph_node_id: "ai_complete",
					},
				}),
			]),
		);
		expect(dto.focus_index?.node_ids_by_ref).toHaveProperty(
			JSON.stringify({
				kind: "graph_preview",
				session_id: "session_graph_visualizer",
				graph_id: compiled.compiled.graph_hash,
				graph_preview_id: "graph_preview_visualizer",
			}),
		);
	});

	it("projects graph structure, deterministic layout, and runtime overlays without render state", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "flow_run",
			graph_version_id: "graph_version_visualizer",
			flow_run_id: "flow_run_visualizer",
			include_focus_index: true,
			runtime: {
				flow_run_id: "flow_run_visualizer",
				node_runs: [
					{
						node_run_id: "node_run_ai_complete",
						graph_node_id: "ai_complete",
						status: "running",
						has_error: true,
					},
				],
				active_operations: [
					{
						operation_id: "operation_model",
						operation_kind: "model",
						operation_status: "running",
						node_run_id: "node_run_ai_complete",
					},
					{
						operation_id: "operation_flow",
						operation_kind: "flow",
						operation_status: "running",
						node_run_id: "node_run_ai_complete",
					},
				],
				input_requests: [],
				output_node_emissions: [
					{
						output_emission_id: "output_emission_result",
						graph_node_id: "output",
					},
				],
			},
		});

		expect(dto).toMatchObject({
			view: "flow_run",
			graph_version_id: "graph_version_visualizer",
			flow_run_id: "flow_run_visualizer",
			layout: {
				engine: "deterministic_layered",
				graph_hash: compiled.compiled.graph_hash,
			},
			edges: expect.arrayContaining([
				expect.objectContaining({ edge_id: "e_ai_complete_output", kind: "execution", style_role: "execution" }),
			]),
		});
		expect(dto.nodes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					graph_node_id: "start",
					shape: "rounded",
				}),
				expect.objectContaining({
					graph_node_id: "ai_complete",
					shape: "rectangle",
					runtime: expect.objectContaining({
						node_run_id: "node_run_ai_complete",
						status: "running",
						current: true,
						latest_error_ref: {
							kind: "node_run",
							session_id: "session_graph_visualizer",
							flow_run_id: "flow_run_visualizer",
							node_run_id: "node_run_ai_complete",
						},
						active_operation_refs: [
							{
								kind: "operation",
								session_id: "session_graph_visualizer",
								operation_id: "operation_model",
							},
							{
								kind: "operation",
								session_id: "session_graph_visualizer",
								operation_id: "operation_flow",
							},
						],
					}),
					badges: expect.arrayContaining([
						expect.objectContaining({ kind: "error", status: "running" }),
						expect.objectContaining({ kind: "model", status: "running" }),
					]),
				}),
				expect.objectContaining({
					graph_node_id: "output",
					shape: "output",
					markers: expect.arrayContaining([
						expect.objectContaining({ kind: "has_output" }),
					]),
				}),
			]),
		);
		expect(
			dto.nodes
				.flatMap((node) => node.badges ?? [])
				.some((badge) => badge.label === "flow"),
		).toBe(false);
		expect(dto.focus_index?.node_ids_by_ref).toHaveProperty(
			JSON.stringify({
				kind: "flow_run",
				session_id: "session_graph_visualizer",
				flow_run_id: "flow_run_visualizer",
			}),
		);
		expect(dto.nodes.find((node) => node.graph_node_id === "ai_complete")?.config_preview?.text).toBe(
			"Return the deterministic testing completion for output display.",
		);
		expect(JSON.stringify(dto)).not.toContain("error_ref_json");
	});

	it("projects a bounded authored AINode task in the immutable node definition", async () => {
		const prompt = `${"Inspect the source. ".repeat(300)}FULL_TASK_END`;
		const compiled = await compileGraph({
			draft: createGraphFixtureBuilder().start("start").aiNode("work", { context_mode: "fresh", initial_prompt: prompt }).end("end").edge("e_start_work", "start", "work").edge("e_work_end", "work", "end").build(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" }, projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");
		const dto = buildGraphCanvasDTO({ session_id: "session_graph_visualizer", graph: compiled.compiled, graph_hash: compiled.compiled.graph_hash, view: "graph_version", graph_version_id: "snapshot_task" });
		const node = dto.nodes.find((candidate) => candidate.graph_node_id === "work")!;
		expect(node.config_preview).toMatchObject({ label: "Initial task", language: "text", truncated: true });
		expect(node.config_preview!.text.length).toBeLessThanOrEqual(4000);
		expect(node.config_preview!.text).toContain("Inspect the source.");
		expect(node.config_preview!.text).not.toContain("FULL_TASK_END");
		expect(node.target_ref).toMatchObject({ graph_version_id: "snapshot_task" });
	});

	it("projects authored purpose, implementation, and only configured guard ports", async () => {
		const compiled = await compileGraph({
			draft: createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("validate", {
					label: "Validate response",
					code:
						'return ctx.inputs.response.text === "ok" ? "ok" : "invalid"',
					input_guard: {
						expression: {
							kind: "check",
							checker: {
								kind: "typescript_guard",
								code: "return ctx.inputs.response.text.length > 0",
							},
						},
						max_repair_attempts: 2,
					},
				})
				.end("end")
				.edge("e_start_validate", "start", "validate")
				.edge("e_validate_end", "validate", "end")
				.build(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_config",
		});

		expect(
			dto.nodes.find((node) => node.graph_node_id === "validate"),
		).toMatchObject({
			node_kind: "TypeScriptNode",
			label: "Validate response",
			purpose: "Runs TypeScript logic for this graph step.",
			config_preview: {
				label: "TypeScript",
				text: 'return ctx.inputs.response.text === "ok" ? "ok" : "invalid"',
				language: "typescript",
			},
			guards: [
				{
					port: "in",
					checker_kinds: ["typescript_guard"],
					max_repair_attempts: 2,
					code_preview: "return ctx.inputs.response.text.length > 0",
				},
			],
		});
		expect(
			dto.nodes.find((node) => node.graph_node_id === "start")?.guards,
		).toBeUndefined();
	});

	it("projects logical Teammate scope for Teammate-bound AINodes", async () => {
		const compiled = await compileGraph(
			{
				draft: createGraphFixtureBuilder({
					contract: { teammate_refs: [{ teammateId: "developer" }] },
				})
					.start("start")
					.aiNode("implementation", {
						context_mode: "fresh",
						label: "Implementation",
						initial_prompt: "Implement the requested feature.",
						teammate_ref: { teammateId: "developer" },
					})
					.end("end")
					.edge("e_start_implementation", "start", "implementation")
					.edge("e_implementation_end", "implementation", "end")
					.build(),
				actor: { actor_id: "actor_captain", actor_kind: "captain" },
				projectRoot: "/tmp/nimblings",
			},
			{
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return {
							ok: true,
							ref: {
								teammateId: ref.teammateId,
								displayName: "Developer",
							},
						};
					},
				},
			},
		);
		if (!compiled.ok) throw new Error("expected compiled graph");

		const teammateRef = {
			kind: "teammate" as const,
			session_id: "session_graph_visualizer",
			teammate_id: "developer",
		};
		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_teammate_visualizer",
			include_focus_index: true,
		});

		const nodeById = new Map(
			dto.nodes.map((node) => [node.graph_node_id, node]),
		);
		expect(nodeById.get("implementation")).toMatchObject({
			scope_refs: expect.arrayContaining([teammateRef]),
		});
		expect(
			dto.focus_index?.node_ids_by_ref[JSON.stringify(teammateRef)],
		).toEqual(expect.arrayContaining(["implementation"]));
		// The bound card is wider by the icon's room, never taller.
		expect(measureGraphNode(nodeById.get("implementation"))).toEqual({ width: 248, height: 64 });
		expect(measureGraphNode({ ...nodeById.get("implementation")!, scope_refs: [] })).toEqual({ width: 220, height: 64 });
	});

	it("projects Teammate target focus as related nodes without selecting unrelated work", async () => {
		const compiled = await compileGraph(
			{
				draft: createGraphFixtureBuilder({
					contract: {
						teammate_refs: [
							{ teammateId: "developer" },
							{ teammateId: "tester" },
						],
					},
				})
					.start("start")
					.aiNode("implementation", {
						context_mode: "fresh",
						label: "Implementation",
						initial_prompt: "Implement the requested feature.",
						teammate_ref: { teammateId: "developer" },
					})
					.aiNode("verification", {
						context_mode: "fresh",
						label: "Verification",
						initial_prompt: "Verify the requested feature.",
						teammate_ref: { teammateId: "tester" },
					})
					.end("end")
					.edge("e_start_implementation", "start", "implementation")
					.edge(
						"e_implementation_verification", "implementation", "verification",
					)
					.edge("e_verification_end", "verification", "end")
					.build(),
				actor: { actor_id: "actor_captain", actor_kind: "captain" },
				projectRoot: "/tmp/nimblings",
			},
			{
				teammateResolver: {
					async resolveTeammateRef(ref) {
						return {
							ok: true,
							ref: {
								teammateId: ref.teammateId,
								definitionHash: `hash_${ref.teammateId}`,
								displayName: ref.teammateId,
							},
						};
					},
				},
			},
		);
		if (!compiled.ok) throw new Error("expected compiled graph");

		const developerRef = {
			kind: "teammate" as const,
			session_id: "session_graph_visualizer",
			teammate_id: "developer",
		};
		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_teammate_focus",
			include_focus_index: true,
		});
		const highlight = highlightStates(dto, { target_ref: developerRef });
		const stateByNode = new Map(
			highlight.nodes.map((node) => [node.id, node.state]),
		);

		expect(stateByNode.get("implementation")).toBe("related");
		expect(stateByNode.get("verification")).toBe("dimmed");
		expect(stateByNode.get("start")).toBe("dimmed");
		expect(
			dto.focus_index?.node_ids_by_ref[JSON.stringify(developerRef)],
		).toEqual(expect.arrayContaining(["implementation"]));
	});

	it("projects runtime target focus through node scope refs", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const operationRef = {
			kind: "operation" as const,
			session_id: "session_graph_visualizer",
			operation_id: "operation_model_focus",
		};
		const actorRef = {
			kind: "actor" as const,
			session_id: "session_graph_visualizer",
			actor_id: "actor_developer",
		};
		const conversationRef = {
			kind: "conversation" as const,
			session_id: "session_graph_visualizer",
			conversation_id: "conversation_developer",
		};
		const turnRef = {
			kind: "conversation_turn" as const,
			session_id: "session_graph_visualizer",
			conversation_id: "conversation_developer",
			turn_id: "turn_developer",
		};
		const inputRequestRef = {
			kind: "input_request" as const,
			session_id: "session_graph_visualizer",
			input_request_id: "input_request_focus",
		};
		const outputEmissionRef = {
			kind: "output_node_emission" as const,
			session_id: "session_graph_visualizer",
			output_emission_id: "output_emission_focus",
		};
		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "flow_run",
			graph_version_id: "graph_version_runtime_focus",
			flow_run_id: "flow_run_runtime_focus",
			include_focus_index: true,
			runtime: {
				flow_run_id: "flow_run_runtime_focus",
				node_runs: [
					{
						node_run_id: "node_run_ai_complete",
						graph_node_id: "ai_complete",
						status: "waiting_input",
						actor_id: "actor_developer",
						conversation_id: "conversation_developer",
						turn_id: "turn_developer",
					},
				],
				active_operations: [
					{
						operation_id: "operation_model_focus",
						operation_kind: "model",
						operation_status: "running",
						node_run_id: "node_run_ai_complete",
					},
				],
				input_requests: [
					{
						input_request_id: "input_request_focus",
						graph_node_id: "ai_complete",
						status: "pending",
					},
				],
				output_node_emissions: [
					{
						output_emission_id: "output_emission_focus",
						graph_node_id: "output",
					},
				],
			},
		});

		const cases = [
			{
				targetRef: actorRef,
				relatedNodeId: "ai_complete",
				dimmedNodeId: "output",
			},
			{
				targetRef: conversationRef,
				relatedNodeId: "ai_complete",
				dimmedNodeId: "output",
			},
			{
				targetRef: turnRef,
				relatedNodeId: "ai_complete",
				dimmedNodeId: "output",
			},
			{
				targetRef: operationRef,
				relatedNodeId: "ai_complete",
				dimmedNodeId: "output",
			},
			{
				targetRef: inputRequestRef,
				relatedNodeId: "ai_complete",
				dimmedNodeId: "output",
			},
			{
				targetRef: outputEmissionRef,
				relatedNodeId: "output",
				dimmedNodeId: "ai_complete",
			},
		];
		for (const { targetRef, relatedNodeId, dimmedNodeId } of cases) {
			const highlight = highlightStates(dto, { target_ref: targetRef });
			const stateByNode = new Map(
				highlight.nodes.map((node) => [node.id, node.state]),
			);
			expect(stateByNode.get(relatedNodeId)).toBe("related");
			expect(stateByNode.get(dimmedNodeId)).toBe("dimmed");
			expect(
				dto.focus_index?.node_ids_by_ref[JSON.stringify(targetRef)],
			).toEqual(expect.arrayContaining([relatedNodeId]));
		}
	});

	it("projects GraphVersion and FlowRun target focus as whole-graph context", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const graphVersionRef = {
			kind: "graph_version" as const,
			session_id: "session_graph_visualizer",
			graph_version_id: "graph_version_whole_graph_focus",
		};
		const graphVersionDTO = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_whole_graph_focus",
			include_focus_index: true,
		});
		const graphVersionHighlight = highlightStates(graphVersionDTO, { target_ref: graphVersionRef });
		expect(
			graphVersionHighlight.nodes.map((node) => node.state),
		).toEqual(["related", "related", "related", "related"]);

		const flowRunRef = {
			kind: "flow_run" as const,
			session_id: "session_graph_visualizer",
			flow_run_id: "flow_run_whole_graph_focus",
		};
		const flowRunDTO = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "flow_run",
			graph_version_id: "graph_version_whole_graph_focus",
			flow_run_id: "flow_run_whole_graph_focus",
			include_focus_index: true,
			runtime: {
				flow_run_id: "flow_run_whole_graph_focus",
				node_runs: [],
				active_operations: [],
				input_requests: [],
				output_node_emissions: [],
			},
		});
		const flowRunHighlight = highlightStates(flowRunDTO, { target_ref: flowRunRef });
		expect(
			flowRunHighlight.nodes.map((node) => node.state),
		).toEqual(["related", "related", "related", "related"]);
		expect(
			flowRunHighlight.edges.map((edge) => edge.state),
		).toEqual(["related", "related", "related"]);
	});

	it("highlights a node selected by its own target ref and the work around it", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "flow_run",
			graph_version_id: "graph_version_visualizer",
			flow_run_id: "flow_run_visualizer",
			include_focus_index: true,
			runtime: {
				flow_run_id: "flow_run_visualizer",
				node_runs: [
					{
						node_run_id: "node_run_ai_complete",
						graph_node_id: "ai_complete",
						status: "running",
					},
				],
				active_operations: [],
				input_requests: [],
				output_node_emissions: [],
			},
		});
		const aiNode = dto.nodes.find(
			(node) => node.graph_node_id === "ai_complete",
		);
		if (!aiNode) throw new Error("expected ai_complete node");

		const highlight = highlightStates(dto, { target_ref: aiNode.target_ref });
		const stateByNode = new Map(highlight.nodes.map((node) => [node.id, node.state]));
		const stateByEdge = new Map(highlight.edges.map((edge) => [edge.id, edge.state]));

		expect(aiNode.shape).toBe("rectangle");
		expect(dto.layout.nodes.find((node) => node.graph_node_id === "ai_complete")).toMatchObject({
			x: 0,
			y: 150,
			width: 220,
			height: 64,
		});
		expect(stateByNode.get("ai_complete")).toBe("selected");
		expect(stateByNode.get("output")).toBe("related");
		expect(dto.edges.find((edge) => edge.edge_id === "e_ai_complete_output")).toMatchObject({
			from_node_id: "ai_complete",
			to_node_id: "output",
			style_role: "execution",
		});
		expect(stateByEdge.get("e_ai_complete_output")).toBe("related");
		expect(aiNode.config_preview?.text).toBe(
			"Return the deterministic testing completion for output display.",
		);
	});

	it("projects graph-node page refs into detail open actions when supplied", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const aiCompletePageRef = {
			element_id: "element_graph_node_ai_complete",
			page_kind: "generic" as const,
			target_ref: {
				kind: "graph_node" as const,
				session_id: "session_graph_visualizer",
				graph_version_id: "graph_version_visualizer",
				graph_node_id: "ai_complete",
			},
		};
		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_visualizer",
			include_focus_index: true,
			page_refs: {
				graph_nodes: {
					ai_complete: aiCompletePageRef,
				},
			},
		});

		const nodeById = new Map(
			dto.nodes.map((node) => [node.graph_node_id, node]),
		);
		expect(nodeById.get("ai_complete")).toMatchObject({
			page_ref: aiCompletePageRef,
			scope_refs: expect.arrayContaining([aiCompletePageRef.target_ref]),
		});
		expect(dto.focus_index?.node_open_actions_by_id).toMatchObject({
			ai_complete: {
				kind: "open_page",
				page_ref: aiCompletePageRef,
			},
			output: {
				kind: "focus_only",
			},
		});

		expect(dto.nodes.find((node) => node.graph_node_id === "ai_complete")?.page_ref).toEqual(aiCompletePageRef);
		expect(
			highlightStates(dto, { graph_node_id: "ai_complete" }).nodes.find((node) => node.id === "ai_complete")?.state,
		).toBe("selected");
	});

	it("computes the layout once per engine and Graph structure, then reads it from the cache", async () => {
		const compiled = await compileGraph({
			draft: buildOutputDraftGraph(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const cached = new Map<string, GraphLayoutDTO>();
		const cache: GraphLayoutCache = {
			get: async (cacheKey) => cached.get(cacheKey) ?? null,
			put: async (cacheKey, layout) => {
				cached.set(cacheKey, layout);
			},
		};
		const seen: GraphLayoutInput[] = [];
		const engine = {
			engine: "graphviz_dot" as const,
			layout: async (input: GraphLayoutInput) => {
				seen.push(input);
				return {
					nodes: input.nodes.map((node, index) => ({ graph_node_id: node.graph_node_id, x: index * 111, y: index * 22, width: 270, height: 170 })),
					edges: input.edges.map((edge) => ({ edge_id: edge.edge_id, spline: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }] })),
					regions: [],
				};
			},
		};
		const build = () => buildGraphCanvasDTOWithLayout({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_dot_visualizer",
			layout_cache: cache,
			layout_engine: engine,
		});
		const dto = await build();
		expect(seen).toHaveLength(1);
		expect(seen[0]?.nodes.map((node) => node.graph_node_id)).toEqual(compiled.compiled.nodes.map((node) => node.graph_node_id));
		expect(dto.layout).toMatchObject({
			engine: "graphviz_dot",
			direction: "down",
			graph_hash: compiled.compiled.graph_hash,
			cache_key: buildGraphLayoutCacheKey({ engine: "graphviz_dot", graph_hash: compiled.compiled.graph_hash }),
			nodes: expect.arrayContaining([expect.objectContaining({ graph_node_id: "ai_complete", x: 111, y: 22 })]),
		});
		expect((await build()).layout).toEqual(dto.layout);
		expect(seen).toHaveLength(1);
		expect(buildGraphLayoutCacheKey({ engine: "graphviz_dot", graph_hash: "different" })).not.toBe(dto.layout.cache_key);

		// A failing engine leaves the Graph readable with the built-in layout, and nothing is cached.
		const failing = await buildGraphCanvasDTOWithLayout({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: "different",
			view: "graph_version",
			graph_version_id: "graph_version_dot_visualizer",
			layout_cache: cache,
			layout_engine: { engine: "graphviz_dot", layout: async () => { throw new Error("wasm failed"); } },
		});
		expect(failing.layout).toMatchObject({ engine: "deterministic_layered", direction: "down" });
		expect(cached.size).toBe(1);
	});

	it("lays out with Graphviz dot from Start down to End, curves every edge and boxes nested loops and parallel branches", async () => {
		const ts = { code: `return "ok";` };
		const draft = createGraphFixtureBuilder()
			.start("start")
			.typeScriptNode("next_batch", ts).typeScriptNode("fork", ts)
			.typeScriptNode("message_a", ts).aiNode("write_a", { context_mode: "fresh", initial_prompt: "Write A." })
			.decisionNode("review_a", { code: `return "pass";` }).typeScriptNode("done_a", ts)
			.typeScriptNode("message_b", ts).aiNode("write_b", { context_mode: "fresh", initial_prompt: "Write B." })
			.typeScriptNode("join", ts).decisionNode("more", { code: `return "done";` })
			.end("end")
			.edge("s", "start", "next_batch").edge("nf", "next_batch", "fork")
			.edge("fa", "fork", "message_a").edge("ma", "message_a", "write_a", { input_name: "message" })
			.edge("wa", "write_a", "review_a")
			.edge("revise", "review_a", "message_a", { condition: { kind: "decision_case", value: "revise" }, label: "revise" })
			.edge("pass", "review_a", "done_a", { condition: { kind: "decision_case", value: "pass" }, label: "pass" })
			.edge("fb", "fork", "message_b").edge("mb", "message_b", "write_b", { input_name: "message" })
			.edge("ja", "done_a", "join", { input_name: "a" })
			.edge("jb", "write_b", "join", { input_name: "b" })
			.edge("jm", "join", "more")
			.edge("again", "more", "next_batch", { condition: { kind: "decision_case", value: "again" }, label: "again" })
			.edge("done", "more", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
			.build();
		const batches = draft.nodes.find((node) => node.graph_node_id === "next_batch");
		if (batches) batches.loop_label = "Each batch";
		const compiled = await compileGraph({ draft, actor: { actor_id: "actor_captain", actor_kind: "captain" }, projectRoot: "/tmp/nimblings" });
		if (!compiled.ok) throw new Error(`expected compiled graph: ${JSON.stringify(compiled.diagnostics)}`);

		const dto = await buildGraphCanvasDTOWithLayout({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_dot_regions",
			layout_engine: createDotLayoutEngine(),
		});
		expect(dto.regions?.map((region) => [region.region_id, region.kind, region.title, region.parent_region_id ?? null, region.depth])).toEqual([
			["loop:next_batch", "loop", "Each batch", null, 0],
			["parallel:fork", "parallel", "Parallel · 2 branches", "loop:next_batch", 1],
			["branch:fork:a", "branch", "a", "parallel:fork", 2],
			["loop:message_a", "loop", "TypeScript", "branch:fork:a", 3],
			["branch:fork:b", "branch", "b", "parallel:fork", 2],
		]);
		// A loop without loop_label is titled by the node each round starts at, and says so.
		expect(dto.regions?.filter((region) => region.unnamed).map((region) => region.region_id)).toEqual(["loop:message_a"]);
		const node = new Map(dto.layout.nodes.map((item) => [item.graph_node_id, item]));
		const box = new Map((dto.layout.regions ?? []).map((item) => [item.region_id, item]));
		expect(dto.layout).toMatchObject({ engine: "graphviz_dot", direction: "down" });
		// Ranks go down the page: every forward step starts lower than the step before it.
		expect(node.get("start")!.y).toBeLessThan(node.get("fork")!.y);
		expect(node.get("fork")!.y).toBeLessThan(node.get("write_a")!.y);
		expect(node.get("join")!.y).toBeLessThan(node.get("end")!.y);
		for (const edge of dto.layout.edges ?? []) {
			expect(edge.spline?.length, edge.edge_id).toBeGreaterThanOrEqual(4);
			expect(((edge.spline?.length ?? 0) - 1) % 3, edge.edge_id).toBe(0);
			expect(edge.arrow_tip, edge.edge_id).toBeDefined();
		}
		expect(dto.layout.edges?.find((edge) => edge.edge_id === "revise")?.label_point).toBeDefined();
		const inside = (inner: { x: number; y: number; width: number; height: number }, outer: { x: number; y: number; width: number; height: number }) =>
			inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
		for (const region of dto.regions ?? []) {
			const regionBox = box.get(region.region_id);
			expect(regionBox, region.region_id).toBeDefined();
			for (const nodeId of region.node_ids) expect(inside(node.get(nodeId)!, regionBox!), `${nodeId} in ${region.region_id}`).toBe(true);
			if (region.parent_region_id) expect(inside(regionBox!, box.get(region.parent_region_id)!), region.region_id).toBe(true);
		}
		for (const outside of ["start", "end"]) expect(inside(node.get(outside)!, box.get("loop:next_batch")!)).toBe(false);
		// Nodes reached only by data edges still rank below their sources.
		expect(node.get("message_a")!.y).toBeLessThan(node.get("write_a")!.y);
		expect(node.get("write_b")!.y).toBeLessThan(node.get("join")!.y);
		expect(node.get("done_a")!.y).toBeLessThan(node.get("join")!.y);
	});

	it("titles an unnamed loop by its first node, and a loop entered at several nodes by its earliest node and entry count", () => {
		const node = (graphNodeId: string, kind: string, label: string) => ({ graph_node_id: graphNodeId, kind, label });
		const edge = (edgeId: string, from: string, to: string) => ({ edge_id: edgeId, kind: "execution", from: { graph_node_id: from }, to: { graph_node_id: to } });
		const regions = graphRegions({
			nodes: [node("s", "StartNode", "Start"), node("d", "DecisionNode", "Pick a way in"), node("a", "TypeScriptNode", "Ask for the next batch"), node("b", "TypeScriptNode", "Check the batch"), node("e", "EndNode", "End")],
			edges: [edge("sd", "s", "d"), edge("da", "d", "a"), edge("db", "d", "b"), edge("ab", "a", "b"), edge("ba", "b", "a"), edge("be", "b", "e")],
		} as unknown as Parameters<typeof graphRegions>[0]);
		expect(regions.map((region) => [region.region_id, region.title, region.unnamed])).toEqual([["loop-entries:a", "Ask for the… (2 entries)", true]]);
	});

	it("lets all forward execution edges constrain ranks", () => {
		const node = (graphNodeId: string) => ({ graph_node_id: graphNodeId, shape: "rectangle" }) as unknown as GraphLayoutInput["nodes"][number];
		const edge = (edgeId: string, kind: GraphLayoutInput["edges"][number]["kind"], fromNodeId: string, toNodeId: string) =>
			({ edge_id: edgeId, kind, from_node_id: fromNodeId, to_node_id: toNodeId }) as unknown as GraphLayoutInput["edges"][number];
		const source = dotSource({
			nodes: ["a", "b", "c", "d"].map(node),
			edges: [edge("ab", "execution", "a", "b"), edge("bc", "execution", "b", "c"), edge("ac", "execution", "a", "c"), edge("cd", "execution", "c", "d")],
			regions: [],
			back_edge_ids: new Set(),
		});
		expect(source).toContain(`"a" -> "c" [id="ac"];`);
		expect(source).toContain(`"c" -> "d" [id="cd"];`);
		expect(source).toContain(`"b" -> "c" [id="bc"];`);
	});

	it("sends a Decision's branches out of the corner facing their targets", () => {
		const node = (graphNodeId: string, shape = "rectangle") => ({ graph_node_id: graphNodeId, shape }) as unknown as GraphLayoutInput["nodes"][number];
		const edge = (edgeId: string, fromNodeId: string, toNodeId: string) =>
			({ edge_id: edgeId, kind: "execution", from_node_id: fromNodeId, to_node_id: toNodeId }) as unknown as GraphLayoutInput["edges"][number];
		const box = (graphNodeId: string, x: number) => ({ graph_node_id: graphNodeId, x, y: 0, width: 220, height: 64 });
		const input: GraphLayoutInput = {
			nodes: [node("d", "diamond"), node("left"), node("below"), node("right"), node("loop_head")],
			edges: [edge("dl", "d", "left"), edge("db", "d", "below"), edge("dr", "d", "right"), edge("back", "d", "loop_head")],
			regions: [],
			back_edge_ids: new Set(["back"]),
		};
		const ports = decisionExitPorts(input, {
			nodes: [box("d", 300), box("left", 0), box("below", 310), box("right", 600), box("loop_head", 900)],
			edges: [],
			regions: [],
		});
		// The return edge keeps dot's own route; only forward branches get a corner.
		expect([...ports]).toEqual([["dl", "w"], ["db", "s"], ["dr", "e"]]);
		const source = dotSource(input, ports);
		expect(source).toContain(`"d" -> "left" [id="dl" tailport=w];`);
		expect(source).toContain(`"d" -> "loop_head" [id="back" constraint=false];`);
		expect(source).toContain("newrank=true");
	});

	it("lays out the Java HTTP server repair-loop scenario through the Graphviz dot engine", async () => {
		const draft = buildJavaHttpServerScenarioDraftGraph();
		assertJavaHttpServerScenarioGraphCoverage(draft);
		const compiled = await compileGraph({
			draft,
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = await buildGraphCanvasDTOWithLayout({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "graph_version",
			graph_version_id: "graph_version_java_http_dot_visualizer",
			include_focus_index: true,
			layout_engine: createDotLayoutEngine(),
		});
		const nodeIds = ["start", "research", "implementation", "test", "test_message", "evaluation", "decision", "end"];
		const nodeById = new Map(
			dto.nodes.map((node) => [node.graph_node_id, node]),
		);
		const edgeById = new Map(dto.edges.map((edge) => [edge.edge_id, edge]));
		const layoutNodeById = new Map(
			dto.layout.nodes.map((node) => [node.graph_node_id, node]),
		);
		const highlight = highlightStates(dto, { graph_node_id: JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision });

		expect(dto.layout).toMatchObject({
			engine: "graphviz_dot",
			direction: "down",
			graph_hash: compiled.compiled.graph_hash,
			cache_key: expect.stringContaining("graphLayout:graphviz_dot:"),
		});
		expect(dto.nodes.map((node) => node.graph_node_id)).toEqual(nodeIds);
		expect(dto.layout.nodes).toHaveLength(nodeIds.length);
		expect(dto.layout.edges).toHaveLength(dto.edges.length);
		for (const nodeId of nodeIds) {
			const layoutNode = layoutNodeById.get(nodeId);
			expect(layoutNode, `missing layout for ${nodeId}`).toBeDefined();
			expect(Number.isFinite(layoutNode?.x)).toBe(true);
			expect(Number.isFinite(layoutNode?.y)).toBe(true);
			expect(layoutNode?.width).toBeGreaterThan(0);
			expect(layoutNode?.height).toBeGreaterThan(0);
		}
		expect(
			nodeById.get(JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision),
		).toMatchObject({
			shape: "diamond",
		});
		expect(edgeById.get("e_decision_repair")).toMatchObject({
			from_node_id: JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision,
			to_node_id: JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.implementation,
			style_role: "execution",
			condition: { kind: "decision_case", value: "fail" },
		});
		expect(edgeById.get("e_decision_end")).toMatchObject({
			from_node_id: JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision,
			to_node_id: JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.end,
			condition: { kind: "decision_case", value: "pass" },
		});
		expect(
			highlight.nodes.find((node) => node.id === JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.decision)?.state,
		).toBe("selected");
		expect(dto.nodes.find((node) => node.graph_node_id === JAVA_HTTP_SERVER_SCENARIO_NODE_IDS.implementation)?.config_preview?.text).toContain(
			"Create or update SimpleHttpServer.java",
		);
	});

	it("projects DecisionNode shape and static unselected branches without runtime overlay", async () => {
		const compiled = await compileGraph({
			draft: createGraphFixtureBuilder()
				.start("start")
				.aiNode("classifier", {
					context_mode: "fresh",
					label: "Classify",
					initial_prompt: "Return ship or fix.",
				})
				.decisionNode("decide", {
					label: "Choose branch",
					code: "return ctx.inputs.classifier.text.trim()",
				})
				.aiNode("ship_branch", {
					context_mode: "fresh",
					label: "Ship",
					initial_prompt: "Ship the result.",
				})
				.aiNode("fix_branch", {
					context_mode: "fresh",
					label: "Fix",
					initial_prompt: "Fix the result.",
				})
				.end("end")
				.edge("e_start_classifier", "start", "classifier")
				.edge("e_classifier_decide", "classifier", "decide")
				.edge("e_decide_ship", "decide", "ship_branch", { condition: {
					kind: "decision_case",
					value: "ship",
				} })
				.edge("e_decide_fix", "decide", "fix_branch", { condition: {
					kind: "decision_case",
					value: "fix",
				} })
				.edge("e_ship_end", "ship_branch", "end")
				.edge("e_fix_end", "fix_branch", "end")
				.build(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "flow_run",
			graph_version_id: "graph_version_decision_visualizer",
			flow_run_id: "flow_run_decision_visualizer",
			include_focus_index: true,
			runtime: {
				flow_run_id: "flow_run_decision_visualizer",
				node_runs: [
					{
						node_run_id: "node_run_classifier",
						graph_node_id: "classifier",
						status: "succeeded",
					},
					{
						node_run_id: "node_run_decide",
						graph_node_id: "decide",
						status: "succeeded",
						selected_edge_id: "e_decide_ship",
					},
					{
						node_run_id: "node_run_ship",
						graph_node_id: "ship_branch",
						status: "succeeded",
					},
				],
				active_operations: [],
				input_requests: [],
				output_node_emissions: [],
			},
		});

		const nodeById = new Map(
			dto.nodes.map((node) => [node.graph_node_id, node]),
		);
		expect(nodeById.get("decide")).toMatchObject({
			shape: "diamond",
			runtime: {
				node_run_id: "node_run_decide",
				status: "succeeded",
			},
		});
		expect(nodeById.get("ship_branch")?.runtime).toMatchObject({
			status: "succeeded",
		});
		expect(nodeById.get("fix_branch")).toMatchObject({
			shape: "rectangle",
			runtime: {
				execution_state: "not_run",
			},
		});
		expect(dto.edges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					edge_id: "e_decide_ship",
					style_role: "execution",
					condition: { kind: "decision_case", value: "ship" },
					// No author label: the branch still shows its case.
					label: "ship",
				}),
				expect.objectContaining({
					edge_id: "e_classifier_decide",
					style_role: "execution",
				}),
			]),
		);
		expect(dto.focus_index?.node_ids_by_ref).toHaveProperty(
			JSON.stringify({
				kind: "flow_run",
				session_id: "session_graph_visualizer",
				flow_run_id: "flow_run_decision_visualizer",
			}),
		);
		expect(dto.nodes.find((node) => node.graph_node_id === "classifier")?.config_preview?.text).toBe("Return ship or fix.");
	});

	it("projects join markers and operation-specific visual badges", async () => {
		const compiled = await compileGraph({
			draft: createGraphFixtureBuilder()
				.start("start")
				.typeScriptNode("fork", { label: "Fork", code: "return JSON.stringify({ analysis: 'analyze', tests: 'run' })" })
				.aiNode("analysis", { context_mode: "fresh", label: "Analysis", initial_prompt: "Analyze." })
				.shellNode("tests", { label: "Tests", command: "echo tests" })
				.typeScriptNode("join", { label: "Join", code: "return 'joined'" })
				.toolNode("publish", {
					label: "Publish",
					tool_name: "fixture.publish",
				})
				.end("end")
				.edge("e_start_fork", "start", "fork")
				.edge("e_fork_analysis", "fork", "analysis")
				.edge("e_fork_tests", "fork", "tests")
				.edge("d_analysis_join", "analysis", "join", { input_name: "analysis" })
				.edge("d_tests_join", "tests", "join", { input_name: "tests" })
				.edge("d_join_publish_wait", "join", "publish")
				.edge("e_publish_end", "publish", "end")
				.build(),
			actor: { actor_id: "actor_captain", actor_kind: "captain" },
			projectRoot: "/tmp/nimblings",
		});
		if (!compiled.ok) throw new Error("expected compiled graph");

		const dto = buildGraphCanvasDTO({
			session_id: "session_graph_visualizer",
			graph: compiled.compiled,
			graph_hash: compiled.compiled.graph_hash,
			view: "flow_run",
			graph_version_id: "graph_version_join_visualizer",
			flow_run_id: "flow_run_join_visualizer",
			include_focus_index: true,
			runtime: {
				flow_run_id: "flow_run_join_visualizer",
				node_runs: [
					{
						node_run_id: "node_run_tests",
						graph_node_id: "tests",
						status: "running",
					},
					{
						node_run_id: "node_run_join",
						graph_node_id: "join",
						status: "ready",
					},
				],
				active_operations: [
					{
						operation_id: "operation_shell",
						operation_kind: "tool:shell.exec",
						operation_status: "running",
						node_run_id: "node_run_tests",
					},
					{
						operation_id: "operation_repair",
						operation_kind: "guard_repair",
						operation_status: "running",
						node_run_id: "node_run_join",
					},
					{
						operation_id: "operation_mailbox",
						operation_kind: "mailbox:deliver",
						operation_status: "queued",
						graph_node_id: "publish",
					},
				],
				input_requests: [],
				output_node_emissions: [],
			},
		});

		const nodeById = new Map(
			dto.nodes.map((node) => [node.graph_node_id, node]),
		);
		expect(nodeById.get("join")?.markers).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "join", label: "2" }),
				expect.objectContaining({ kind: "current", label: "ready" }),
			]),
		);
		expect(nodeById.get("tests")?.badges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "shell", status: "running" }),
			]),
		);
		expect(nodeById.get("join")?.badges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "repair", status: "running" }),
			]),
		);
		expect(nodeById.get("publish")?.badges).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ kind: "mailbox", status: "queued" }),
			]),
		);

		const highlight = highlightStates(dto, { graph_node_id: "join" });
		expect(dto.edges.find((edge) => edge.edge_id === "d_join_publish_wait")?.style_role).toBe("execution");
		expect(highlight.edges.find((edge) => edge.id === "d_join_publish_wait")?.state).toBe("related");
		expect(nodeById.get("tests")?.config_preview).toEqual({
			label: "Command",
			text: "echo tests",
			language: "shell",
			truncated: undefined,
		});
		expect(nodeById.get("join")?.config_preview).toMatchObject({
			label: "TypeScript",
			text: "return 'joined'",
		});
	});
});
