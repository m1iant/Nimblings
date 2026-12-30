import { graphRepairBindingFixture } from "../../../support/replay/engine/graphRepairBinding.support";
import { triggerSourceInputDigest, validateTriggerSourcePolicy } from "../../../tooling/replay/engine/triggerSourceCompat";
import { graphSourceArgs } from "../../../support/builders/graphSource";
import "./scenarioInputExecution.cases";

import { describe, expect, it } from "vitest";
import {
	AUTHORING_WAITING_RESPONSE_CODE,
	AUTHORING_WAITING_RESPONSE_EXIT_CODE,
	isAuthenticAuthoringWaitingResponse,
	createAuthoringWaitingResponse,
	DEFAULT_SCENARIO_INPUT_POLICY,
	loadScenarioInput,
	parseScenarioInputDocuments,
} from "../../../tooling/replay/engine/scenarioInput";
import {
	actualModelRequest,
	authoringCaller,
	authoringScenario,
	baseScenario,
	conversationMessageAction,
	draftGraphForNodes,
	expectDiagnostic,
	expectRecursivelyFrozen,
	expectExportedToolProjection,
	graphBinding,
	graphChannel,
	graphResponse,
	handBuiltModelRequest,
	type JsonRecord,
	parse,
	realStaticAINodeRequest,
	captainEnvelopeForNodes,
	captainMessage,
	captainPromptAction,
	captainResponse,
	captainResponseForNodes,
	sessionCreateAction,
	strictScenario,
	writeScenarioDirectory,
} from "../../../support/replay/engine/scenarioInputHarness.support";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	buildCaptainModelRequest,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
} from "../../../../turnLoop";
import {
	markModelRequestForRecordingNormalization,
	prepareModelRequestForDispatch,
} from "../../../../modelContext/recordingNormalization";
import type { ModelRequest, ModelToolSpec } from "../../../../model";
import { type AuthoredGraphRevision, exportGraphSource } from "../../../../graph";

function graphUpdateSource(overrides: JsonRecord = {}): JsonRecord {
	return {
		kind: "captain_graph_update_tool_call",
		captain_channel_id: "captain",
		turn_ordinal: 1,
		call_ordinal: 2,
		tool_call_id: "update-graph-01",
		...overrides,
	};
}

function graphUpdateArguments(
	nodes: readonly string[],
	overrides: JsonRecord = {},
): JsonRecord {
	return {
		base: "graph_preview_runtime_primary",
		...graphSourceArgs({
			name: "Synthetic Graph revision 2",
			execution_profile: {
				rerun: "safe",
				recovery: "restart",
				reason: "Synthetic later-revision Scenario contract.",
			},
			draft_graph: draftGraphForNodes(nodes),
		}),
		...overrides,
	};
}

function captainUpdateResponse(
	nodes: readonly string[],
	overrides: JsonRecord = {},
): JsonRecord {
	return captainResponse({
		entry_id: "resp-captain-update-01",
		call_ordinal: 2,
		tool_calls: [
			{
				tool_call_id: "update-graph-01",
				tool_id: "tool:graph.update",
				arguments_json: graphUpdateArguments(nodes),
			},
		],
		...overrides,
	});
}

describe("REPLAY-002 two-file Scenario input", () => {
	it("keeps the browser runtime opt-in closed and leaves the default shape unchanged", () => {
		const withoutBrowser = parse(baseScenario(), [captainMessage()]);
		expect(withoutBrowser.scenario.resource_policy).toEqual({
			require_replay_resource_scope: true,
			external_network: "deny",
			requested_loopback_ports: 0,
			cleanup_required: true,
			protected_worktree_unchanged: true,
		});
		expect(withoutBrowser.scenario.resource_policy).not.toHaveProperty(
			"browser_runtime",
		);

		const withBrowser = parse(
			baseScenario({
				resource_policy: {
					require_replay_resource_scope: true,
					external_network: "deny",
					requested_loopback_ports: 0,
					cleanup_required: true,
					protected_worktree_unchanged: true,
					browser_runtime: "project_playwright",
				},
			}),
			[captainMessage()],
		);
		expect(withBrowser.scenario.resource_policy.browser_runtime).toBe(
			"project_playwright",
		);

		for (const browserRuntime of ["playwright", "", null, true]) {
			expectDiagnostic(
				() =>
					parse(
						baseScenario({
							resource_policy: {
								require_replay_resource_scope: true,
								external_network: "deny",
								requested_loopback_ports: 0,
								cleanup_required: true,
								protected_worktree_unchanged: true,
								browser_runtime: browserRuntime,
							},
						}),
						[captainMessage()],
					),
				"RESOURCE_POLICY",
				{ file: "scenario.json" },
			);
		}
	});

	it("accepts one immutable design seed and injects its Captain user text exactly once", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);

		expect(loaded.scenario.input_state).toBe("design_seed");
		expect(loaded.scenario.graph_bindings).toEqual([]);
		expect(loaded.conversation).toHaveLength(1);
		expect(loaded.model_responses).toEqual([]);
		expect(loaded.actions).toHaveLength(2);
		expect(loaded.actions[1]).toMatchObject({
			action_id: "captain-turn-01",
			kind: "captain.prompt.submit",
			payload: {
				text: "Build a real Floyd-Warshall CLI and do not invent test results.",
			},
		});
		expect(loaded.scenario.actions[1]).not.toHaveProperty("payload.text");
		expect(Object.isFrozen(loaded)).toBe(true);
		expect(Object.isFrozen(loaded.scenario)).toBe(true);
		expect(Object.isFrozen(loaded.scenario.graph_bindings)).toBe(true);
		expect(Object.isFrozen(loaded.scenario.acceptance.required_story)).toBe(
			true,
		);
		expect(Object.isFrozen(loaded.actions[1]?.payload)).toBe(true);
	});

	it("accepts an exact Captain graph.create tool call with one strict authored revision", () => {
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expect(loaded.scenario.input_state).toBe("authoring");
		expect(loaded.scenario.channels).toHaveLength(2);
		expect(loaded.model_responses).toHaveLength(1);
		expect(loaded.model_responses[0]?.response).toEqual({
			status: "completed",
			tool_calls: [
				{
					tool_call_id: "create-graph-01",
					tool_id: "tool:graph.create",
					arguments_json: captainEnvelopeForNodes(["implement_cli_1"]),
				},
			],
			stop_reason: "tool_calls",
		});
	});

	it("accepts an immutable explicit zero-revision list in authoring input", () => {
		const loaded = parse(
			authoringScenario({
				graph_bindings: [
					graphBinding("graph-primary", { later_revision_sources: [] }),
				],
			}),
			[captainMessage(), captainResponse()],
		);

		expect(loaded.scenario.graph_bindings[0]?.later_revision_sources).toEqual(
			[],
		);
		expect(
			Object.isFrozen(
				loaded.scenario.graph_bindings[0]?.later_revision_sources,
			),
		).toBe(true);
	});

	it("rejects the removed Captain response_contract channel field", () => {
		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						channels: [
							{
								channel_id: "captain",
								kind: "captain",
								actor_key: "captain",
								response_contract: "message_and_draft_graph",
							},
							graphChannel(),
						],
					}),
					[captainMessage(), captainResponse()],
				),
			"CHANNEL_SHAPE",
			{ file: "scenario.json" },
		);
	});

	it("rejects unbound nodes and malformed Captain graph.create arguments", () => {
		const parentScenario = authoringScenario({
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.parent", "parent_node"),
			],
		});
		expectDiagnostic(
			() => parse(parentScenario, [captainMessage(), captainResponse()]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.parent" },
		);

		const validRevision = captainEnvelopeForNodes(["implement_cli_1"]);
		const malformedArguments = [
			{
				revision: null,
			},
			{
				...validRevision,
				unexpected: true,
			},
			{
				revision: {
					...(validRevision.revision as JsonRecord),
					draft_graph: {
						...draftGraphForNodes(["implement_cli_1"]),
						nodes: [{ graph_node_id: "implement_cli_1" }],
					},
				},
			},
		];
		for (const argumentsJson of malformedArguments) {
			expectDiagnostic(
				() =>
					parse(authoringScenario(), [
						captainMessage(),
						captainResponse({
							tool_calls: [
								{
									tool_call_id: "create-graph-01",
									tool_id: "tool:graph.create",
									arguments_json: argumentsJson,
								},
							],
						}),
					]),
				"CAPTAIN_RESPONSE_SHAPE",
				{ file: "conversation.jsonl", line: 2, channel_id: "captain" },
			);
		}
	});

	it("admits only AINodes from one binding's exact declared Captain revisions", () => {
		const loaded = parse(
			authoringScenario({
				graph_bindings: [
					graphBinding("graph-primary", {
						later_revision_sources: [graphUpdateSource()],
					}),
				],
				channels: [
					{ channel_id: "captain", kind: "captain", actor_key: "captain" },
					graphChannel(),
					graphChannel("flow-1.update-one", "update_one_1"),
					graphChannel("flow-1.update-two", "update_two_1"),
				],
			}),
			[
				captainMessage(),
				captainResponseForNodes(["implement_cli_1"]),
				captainUpdateResponse(["update_one_1", "update_two_1"]),
			],
		);

		expect(loaded.scenario.graph_bindings[0]).toEqual({
			binding_id: "graph-primary",
			source: {
				kind: "captain_graph_create_tool_result",
				captain_channel_id: "captain",
				turn_ordinal: 1,
				call_ordinal: 1,
				tool_call_id: "create-graph-01",
			},
			later_revision_sources: [graphUpdateSource()],
		});
		expect(
			loaded.scenario.channels.map((channel) => channel.channel_id),
		).toEqual([
			"captain",
			"flow-1.implement-cli",
			"flow-1.update-one",
			"flow-1.update-two",
		]);
		expect(
			loaded.model_responses[1]?.response.tool_calls?.[0]?.arguments_json,
		).toMatchObject({ base: "graph_preview_runtime_primary" });
	});

	it("reads complete-source and replacement updates of the exact authored source", () => {
		// Updates preserve existing node identity and may add current source IDs.
		const source = captainEnvelopeForNodes(["implement_cli_1"]).source as string;
		const review = "  review_1:\n    kind: AINode\n    initial_prompt: |\n      Review the CLI.\nedges:\n";
		const updates: JsonRecord[] = [
			{ base: "graph_preview_runtime_primary", source: source.replace("edges:\n", review) },
			{ base: "graph_preview_runtime_primary", replacements: [{ old_text: "edges:\n", new_text: review }] },
		];
		for (const update of updates) {
			const loaded = parse(
				authoringScenario({
					graph_bindings: [graphBinding("graph-primary", { later_revision_sources: [graphUpdateSource()] })],
					channels: [
						{ channel_id: "captain", kind: "captain", actor_key: "captain" },
						graphChannel(),
						graphChannel("flow-1.review", "review_1"),
					],
				}),
				[captainMessage(), captainResponseForNodes(["implement_cli_1"]), captainUpdateResponse([], { tool_calls: [{ tool_call_id: "update-graph-01", tool_id: "tool:graph.update", arguments_json: update }] })],
			);
			expect(loaded.scenario.channels.map((channel) => channel.channel_id)).toEqual(["captain", "flow-1.implement-cli", "flow-1.review"]);
		}
	});

	it("isolates declared later revisions across Graph bindings", () => {
		const createSource = (callOrdinal: number, toolCallId: string) => ({
			kind: "captain_graph_create_tool_result",
			captain_channel_id: "captain",
			turn_ordinal: 1,
			call_ordinal: callOrdinal,
			tool_call_id: toolCallId,
		});
		const updateSource = (callOrdinal: number, toolCallId: string) =>
			graphUpdateSource({
				call_ordinal: callOrdinal,
				tool_call_id: toolCallId,
			});
		const bindings = [
			graphBinding("graph-a", {
				source: createSource(1, "create-a"),
				later_revision_sources: [updateSource(3, "update-a")],
			}),
			graphBinding("graph-b", {
				source: createSource(2, "create-b"),
				later_revision_sources: [updateSource(4, "update-b")],
			}),
		];
		const channels = [
			{ channel_id: "captain", kind: "captain", actor_key: "captain" },
			graphChannel("flow-a.create", "create_a_1", "graph-a"),
			graphChannel("flow-a.update", "update_a_1", "graph-a"),
			graphChannel("flow-b.create", "create_b_1", "graph-b"),
			graphChannel("flow-b.update", "update_b_1", "graph-b"),
		];
		const entries = [
			captainMessage(),
			captainResponse({
				tool_calls: [
					{
						tool_call_id: "create-a",
						tool_id: "tool:graph.create",
						arguments_json: captainEnvelopeForNodes(["create_a_1"]),
					},
				],
			}),
			captainResponse({
				entry_id: "resp-captain-create-02",
				call_ordinal: 2,
				tool_calls: [
					{
						tool_call_id: "create-b",
						tool_id: "tool:graph.create",
						arguments_json: captainEnvelopeForNodes(["create_b_1"]),
					},
				],
			}),
			captainUpdateResponse(["update_a_1"], {
				call_ordinal: 3,
				tool_calls: [
					{
						tool_call_id: "update-a",
						tool_id: "tool:graph.update",
						arguments_json: graphUpdateArguments(["update_a_1"], {
							base: "graph_preview_runtime_a",
						}),
					},
				],
			}),
			captainUpdateResponse(["update_b_1"], {
				entry_id: "resp-captain-update-02",
				call_ordinal: 4,
				tool_calls: [
					{
						tool_call_id: "update-b",
						tool_id: "tool:graph.update",
						arguments_json: graphUpdateArguments(["update_b_1"], {
							base: "graph_preview_runtime_b",
						}),
					},
				],
			}),
		];

		expect(
			parse(authoringScenario({ graph_bindings: bindings, channels }), entries)
				.scenario.channels,
		).toHaveLength(5);
		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						graph_bindings: bindings,
						channels: channels.map((channel) =>
							channel.channel_id === "flow-a.update"
								? graphChannel("flow-a.update", "update_b_1", "graph-a")
								: channel,
						),
					}),
					entries,
				),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-a.update" },
		);
	});

	it.each([
		["non-array", "invalid"],
		[
			"missing key",
			[
				{
					kind: "captain_graph_update_tool_call",
					captain_channel_id: "captain",
					turn_ordinal: 1,
					call_ordinal: 2,
				},
			],
		],
		["extra key", [{ ...graphUpdateSource(), extra: true }]],
		["wrong kind", [graphUpdateSource({ kind: "captain_graph_update_result" })]],
		["non-Captain source", [graphUpdateSource({ captain_channel_id: "other" })]],
		["before create", [graphUpdateSource({ call_ordinal: 1 })]],
		[
			"out of order",
			[
				graphUpdateSource({ call_ordinal: 3, tool_call_id: "update-3" }),
				graphUpdateSource({ call_ordinal: 2, tool_call_id: "update-2" }),
			],
		],
		["duplicate", [graphUpdateSource(), graphUpdateSource()]],
	])("rejects malformed later revision sources: %s", (ignoredLabel, sources) => {
		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						graph_bindings: [
							graphBinding("graph-primary", {
								later_revision_sources: sources,
							}),
						],
					}),
					[captainMessage(), captainResponse()],
				),
			"SCENARIO_SHAPE",
			{ file: "scenario.json" },
		);
	});

	it("rejects later revision source reuse across Graph bindings", () => {
		const reused = graphUpdateSource();
		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						graph_bindings: [
							graphBinding("graph-a", {
								later_revision_sources: [reused],
							}),
							graphBinding("graph-b", {
								source: {
									kind: "captain_graph_create_tool_result",
									captain_channel_id: "captain",
									turn_ordinal: 1,
									call_ordinal: 1,
									tool_call_id: "create-graph-02",
								},
								later_revision_sources: [reused],
							}),
						],
						channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }],
					}),
					[captainMessage(), captainResponse()],
				),
			"SCENARIO_SHAPE",
			{ file: "scenario.json" },
		);
	});

	it.each([
		[
			"missing response coordinate",
			graphUpdateSource({ call_ordinal: 3 }),
			captainUpdateResponse(["update_one_1"]),
		],
		[
			"wrong tool-call id",
			graphUpdateSource({ tool_call_id: "missing-update" }),
			captainUpdateResponse(["update_one_1"]),
		],
		[
			"non-update tool",
			graphUpdateSource(),
			captainUpdateResponse(["update_one_1"], {
				tool_calls: [
					{
						tool_call_id: "update-graph-01",
						tool_id: "tool:graph.list",
						arguments_json: {},
					},
				],
			}),
		],
		[
			"malformed update arguments",
			graphUpdateSource(),
			captainUpdateResponse(["update_one_1"], {
				tool_calls: [
					{
						tool_call_id: "update-graph-01",
						tool_id: "tool:graph.update",
						arguments_json: {},
					},
				],
			}),
		],
	])(
		"rejects unauthenticated later revision calls: %s",
		(ignoredLabel, source, update) => {
			expectDiagnostic(
				() =>
					parse(
						authoringScenario({
							graph_bindings: [
								graphBinding("graph-primary", {
									later_revision_sources: [source],
								}),
							],
							channels: [
								{ channel_id: "captain", kind: "captain", actor_key: "captain" },
								graphChannel(),
								graphChannel("flow-1.update", "update_one_1"),
							],
						}),
						[captainMessage(), captainResponse(), update],
					),
				"CHANNEL_REFERENCE",
				{ file: "scenario.json" },
			);
		},
	);

	it("rejects undeclared and non-AI later-revision node channels", () => {
		const scenario = (laterRevisionSources: JsonRecord[] | undefined) =>
			authoringScenario({
				graph_bindings: [
					graphBinding("graph-primary", {
						...(laterRevisionSources === undefined
							? {}
							: { later_revision_sources: laterRevisionSources }),
					}),
				],
				channels: [
					{ channel_id: "captain", kind: "captain", actor_key: "captain" },
					graphChannel(),
					graphChannel("flow-1.update", "update_one_1"),
				],
			});
		expectDiagnostic(
			() =>
				parse(scenario(undefined), [
					captainMessage(),
					captainResponse(),
					captainUpdateResponse(["update_one_1"]),
				]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.update" },
		);

		const nonAiDraft = {
			contract: { variables: [], teammate_refs: [] },
			nodes: [
				{ graph_node_id: "start_1", kind: "StartNode", config: {} },
				{
					graph_node_id: "update_one_1",
					kind: "TypeScriptNode",
					config: { code: "return 'not an AINode'" },
				},
				{ graph_node_id: "end_1", kind: "EndNode", config: {} },
			],
			edges: [
				{ edge_id: "edge_1", kind: "execution", from: { graph_node_id: "start_1" }, to: { graph_node_id: "update_one_1" } },
				{ edge_id: "edge_2", kind: "execution", from: { graph_node_id: "update_one_1" }, to: { graph_node_id: "end_1" } },
			],
		};
		expectDiagnostic(
			() =>
				parse(scenario([graphUpdateSource()]), [
					captainMessage(),
					captainResponse(),
					captainUpdateResponse([], {
						tool_calls: [
							{
								tool_call_id: "update-graph-01",
								tool_id: "tool:graph.update",
								arguments_json: graphUpdateArguments([], {
									...graphSourceArgs({
										name: "Non-AI revision",
										execution_profile: {
											rerun: "safe",
											recovery: "restart",
											reason: "Exercise AINode-only admission.",
										},
										draft_graph: nonAiDraft,
									}),
								}),
							},
						],
					}),
				]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.update" },
		);
	});

	it("defers future channel source proof in authoring but requires it in strict input", () => {
		expect(parse(authoringScenario(), [captainMessage()]).scenario.input_state).toBe("authoring");
		expectDiagnostic(() => parse({ ...authoringScenario(), input_state: "strict_ready" }, [captainMessage(), captainResponse({ content: "No graph was created.", tool_calls: [] })]), "CHANNEL_REFERENCE");
	});

	it("accepts strict-ready Captain text and tool-call responses with exact mechanical ModelResponse mapping", () => {
		const captainContent = "I will create the requested Graph.";
		const toolArguments = {
			path: "floyd_cli.py",
			content: "print('real tool call')\n",
		};
		const loaded = parse(strictScenario(), [
			captainMessage(),
			captainResponse({ content: captainContent }),
			graphResponse({
				content: "I will write the implementation.",
				tool_calls: [
					{
						tool_call_id: "write-cli-01",
						tool_id: "tool:file.write",
						arguments_json: toolArguments,
					},
				],
			}),
		]);

		expect(loaded.model_responses).toEqual([
			{
				entry_id: "resp-captain-01",
				channel_id: "captain",
				turn_ordinal: 1,
				call_ordinal: 1,
				response: {
					status: "completed",
					assistant_text: captainContent,
					tool_calls: [
						{
							tool_call_id: "create-graph-01",
							tool_id: "tool:graph.create",
							arguments_json: captainEnvelopeForNodes(["implement_cli_1"]),
						},
					],
					stop_reason: "tool_calls",
				},
			},
			{
				entry_id: "resp-implement-01",
				channel_id: "flow-1.implement-cli",
				turn_ordinal: 1,
				call_ordinal: 1,
				response: {
					status: "completed",
					assistant_text: "I will write the implementation.",
					tool_calls: [
						{
							tool_call_id: "write-cli-01",
							tool_id: "tool:file.write",
							arguments_json: toolArguments,
						},
					],
					stop_reason: "tool_calls",
				},
			},
		]);
		expect(
			Object.isFrozen(
				loaded.model_responses[1]?.response.tool_calls?.[0]?.arguments_json,
			),
		).toBe(true);
	});

	it("maps accepted whitespace assistant content exactly when tool calls make the response nonempty", () => {
		const whitespace = " \t \n ";
		const loaded = parse(strictScenario(), [
			captainMessage(),
			captainResponse(),
			graphResponse({ content: whitespace }),
		]);

		expect(loaded.model_responses[1]?.response).toHaveProperty(
			"assistant_text",
			whitespace,
		);
	});

	it("preserves JSONL order across independent channels instead of imposing global response order", () => {
		const scenario = strictScenario({
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.first", "first_1"),
				graphChannel("flow-1.second", "second_1"),
			],
		});
		const loaded = parse(scenario, [
			captainMessage(),
			captainResponseForNodes(["first_1", "second_1"]),
			graphResponse({
				entry_id: "resp-second",
				channel_id: "flow-1.second",
				tool_calls: [
					{
						tool_call_id: "second-call",
						tool_id: "tool:file.write",
						arguments_json: { path: "second.txt", content: "second_1" },
					},
				],
			}),
			graphResponse({
				entry_id: "resp-first",
				channel_id: "flow-1.first",
				tool_calls: [
					{
						tool_call_id: "first-call",
						tool_id: "tool:file.write",
						arguments_json: { path: "first.txt", content: "first_1" },
					},
				],
			}),
		]);

		expect(loaded.model_responses.map((entry) => entry.channel_id)).toEqual([
			"captain",
			"flow-1.second",
			"flow-1.first",
		]);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("accepts an explicit stable Actor-kind expectation without a Teammate identity", () => {
		const loaded = parse(
			authoringScenario({
				channels: [
					{ channel_id: "captain", kind: "captain", actor_key: "captain" },
					{
						...graphChannel(),
						expected_actor_kind: "captain",
					},
				],
			}),
			[captainMessage(), captainResponse()],
		);

		expect(loaded.scenario.channels[1]).toMatchObject({
			kind: "graph_ai_node",
			expected_actor_kind: "captain",
		});
	});

	it("accepts closed spawned and same-Actor reuse declarations backed by real parent spawn calls", () => {
		const scenario = strictScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{
					actor_key: "visual-reviewer",
					expected_kind: "teammate",
					teammate_id: "visual_effects",
				},
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.architect", "architect_1"),
				{
					channel_id: "flow-1.visual-child",
					kind: "spawned_agent",
					actor_key: "visual-reviewer",
					parent_channel_id: "flow-1.architect",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-visual",
					expected_actor_kind: "teammate",
					expected_teammate_id: "visual_effects",
				},
				{
					channel_id: "flow-1.visual-followup",
					kind: "spawned_agent",
					actor_key: "visual-reviewer",
					parent_channel_id: "flow-1.architect",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "reuse-visual",
					same_actor_as_channel_id: "flow-1.visual-child",
					expected_actor_kind: "teammate",
					expected_teammate_id: "visual_effects",
				},
			],
		});
		const parentResponse = graphResponse({
			entry_id: "resp-architect",
			channel_id: "flow-1.architect",
			tool_calls: [
				{
					tool_call_id: "spawn-visual",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: { teammate_id: "visual_effects" } },
				},
				{
					tool_call_id: "reuse-visual",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: { actor_key: "visual-reviewer" } },
				},
			],
		});

		const loaded = parse(scenario, [
			captainMessage(),
			captainResponseForNodes(["architect_1"]),
			parentResponse,
			graphResponse({
				entry_id: "resp-child",
				channel_id: "flow-1.visual-child",
				content: "Child handoff",
				tool_calls: [],
			}),
			graphResponse({
				entry_id: "resp-followup",
				channel_id: "flow-1.visual-followup",
				content: "Follow-up handoff",
				tool_calls: [],
			}),
		]);

		expect(loaded.scenario.channels).toHaveLength(4);
	});

	it("requires prior exact spawned ancestry while accepting a compatible multi-level chain", () => {
		const captainChannel = {
			channel_id: "captain",
			kind: "captain",
			actor_key: "captain",
		};
		const actors = [
			{ actor_key: "captain", expected_kind: "captain" },
			{ actor_key: "worker-a", expected_kind: "ordinary" },
		];
		const parentChannel = graphChannel("flow-1.parent", "parent_1");
		const childChannel = {
			channel_id: "flow-1.child-a",
			kind: "spawned_agent",
			actor_key: "worker-a",
			parent_channel_id: "flow-1.parent",
			parent_turn_ordinal: 1,
			parent_call_ordinal: 1,
			spawn_tool_call_id: "spawn-a",
		};
		const parentResponse = graphResponse({
			entry_id: "resp-parent",
			channel_id: "flow-1.parent",
			tool_calls: [
				{
					tool_call_id: "spawn-a",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: { kind: "ordinary" } },
				},
			],
		});

		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actors,
						channels: [captainChannel, childChannel, parentChannel],
					}),
					[captainMessage(), captainResponseForNodes(["parent_1"]), parentResponse],
				),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.child-a" },
		);

		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actors,
						channels: [
							captainChannel,
							{ ...childChannel, parent_channel_id: "captain" },
						],
					}),
					[captainMessage(), captainResponseForNodes(["parent_1"])],
				),
			"SPAWN_CALL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.child-a" },
		);

		const compatibleScenario = authoringScenario({
			actors: [...actors, { actor_key: "worker-b", expected_kind: "ordinary" }],
			channels: [
				captainChannel,
				parentChannel,
				childChannel,
				{
					channel_id: "flow-1.child-b",
					kind: "spawned_agent",
					actor_key: "worker-b",
					parent_channel_id: "flow-1.child-a",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-b",
				},
			],
		});
		const childResponse = graphResponse({
			entry_id: "resp-child-a",
			channel_id: "flow-1.child-a",
			tool_calls: [
				{
					tool_call_id: "spawn-b",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: { kind: "ordinary" } },
				},
			],
		});
		expect(
			parse(compatibleScenario, [
				captainMessage(),
				captainResponseForNodes(["parent_1"]),
				parentResponse,
				childResponse,
			]).scenario.channels,
		).toHaveLength(4);
	});

	it("accepts explicit same-Actor reuse across later stable graph channels", () => {
		const parentA = graphChannel("flow-1.parent-a", "parent_a_1");
		const parentB = graphChannel("flow-2.parent-b", "parent_b_1");
		const scenario = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				parentA,
				{
					channel_id: "flow-1.worker-origin",
					kind: "spawned_agent",
					actor_key: "worker",
					parent_channel_id: "flow-1.parent-a",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-origin",
				},
				parentB,
				{
					channel_id: "flow-2.worker-reuse",
					kind: "spawned_agent",
					actor_key: "worker",
					parent_channel_id: "flow-2.parent-b",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-reuse",
					same_actor_as_channel_id: "flow-1.worker-origin",
				},
			],
		});
		const spawnResponse = (
			entryId: string,
			channelId: string,
			toolCallId: string,
		) =>
			graphResponse({
				entry_id: entryId,
				channel_id: channelId,
				tool_calls: [
					{
						tool_call_id: toolCallId,
						tool_id: "tool:agent.spawn",
						arguments_json: { target: { actor_key: "worker" } },
					},
				],
			});

		expect(
			parse(scenario, [
				captainMessage(),
				captainResponseForNodes(["parent_a_1", "parent_b_1"]),
				spawnResponse("resp-parent-a", "flow-1.parent-a", "spawn-origin"),
				spawnResponse("resp-parent-b", "flow-2.parent-b", "spawn-reuse"),
			]).scenario.channels,
		).toHaveLength(5);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("rejects duplicate Graph selectors and Graph channels absent from every accepted Captain DraftGraph", () => {
		const duplicateSelector = authoringScenario({
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.first-name", "same_node_1"),
				graphChannel("flow-1.second-name", "same_node_1"),
			],
		});
		expectDiagnostic(
			() =>
				parse(duplicateSelector, [
					captainMessage(),
					captainResponseForNodes(["same_node_1"]),
				]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.second-name" },
		);

		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponseForNodes(["different_node_1"]),
				]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.implement-cli" },
		);
	});

	it("rejects same-node Graph channels with different Actor expectations", () => {
		const scenario = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.captain-worker", "same_node_1"),
				{
					...graphChannel("flow-1.ordinary-worker", "same_node_1"),
					actor_key: "worker",
					expected_actor_kind: "ordinary",
				},
			],
		});

		expectDiagnostic(
			() =>
				parse(scenario, [captainMessage(), captainResponseForNodes(["same_node_1"])]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.ordinary-worker" },
		);
	});

	it("rejects same-node Graph channels with different Teammate expectations", () => {
		const scenario = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{
					actor_key: "reviewer-a",
					expected_kind: "teammate",
					teammate_id: "reviewer_a",
				},
				{
					actor_key: "reviewer-b",
					expected_kind: "teammate",
					teammate_id: "reviewer_b",
				},
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				{
					...graphChannel("flow-1.reviewer-a", "same_node_1"),
					actor_key: "reviewer-a",
					expected_actor_kind: "teammate",
					expected_teammate_id: "reviewer_a",
				},
				{
					...graphChannel("flow-1.reviewer-b", "same_node_1"),
					actor_key: "reviewer-b",
					expected_actor_kind: "teammate",
					expected_teammate_id: "reviewer_b",
				},
			],
		});

		expectDiagnostic(
			() =>
				parse(scenario, [captainMessage(), captainResponseForNodes(["same_node_1"])]),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.reviewer-b" },
		);
	});

	it("requires exact parent response coordinates and rejects duplicate complete spawn selectors", () => {
		const baseChannels = [
			{ channel_id: "captain", kind: "captain", actor_key: "captain" },
			graphChannel("flow-1.parent", "parent_1"),
		];
		const baseActors = [
			{ actor_key: "captain", expected_kind: "captain" },
			{ actor_key: "worker-a", expected_kind: "ordinary" },
		];
		const spawnCall = {
			tool_call_id: "spawn-worker",
			tool_id: "tool:agent.spawn",
			arguments_json: { target: { kind: "ordinary" } },
		};
		const parentResponse = graphResponse({
			entry_id: "resp-parent-01",
			channel_id: "flow-1.parent",
			tool_calls: [spawnCall],
		});

		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actors: baseActors,
						channels: [
							...baseChannels,
							{
								channel_id: "flow-1.child",
								kind: "spawned_agent",
								actor_key: "worker-a",
								parent_channel_id: "flow-1.parent",
								spawn_tool_call_id: "spawn-worker",
							},
						],
					}),
					[captainMessage(), captainResponseForNodes(["parent_1"]), parentResponse],
				),
			"CHANNEL_SHAPE",
			{ file: "scenario.json", channel_id: "flow-1.child" },
		);

		const wrongCoordinateScenario = authoringScenario({
			actors: baseActors,
			channels: [
				...baseChannels,
				{
					channel_id: "flow-1.child",
					kind: "spawned_agent",
					actor_key: "worker-a",
					parent_channel_id: "flow-1.parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 2,
					spawn_tool_call_id: "spawn-worker",
				},
			],
		});
		expectDiagnostic(
			() =>
				parse(wrongCoordinateScenario, [
					captainMessage(),
					captainResponseForNodes(["parent_1"]),
					parentResponse,
					graphResponse({
						entry_id: "resp-parent-02",
						channel_id: "flow-1.parent",
						call_ordinal: 2,
						tool_calls: [
							{
								tool_call_id: "write-parent",
								tool_id: "tool:file.write",
								arguments_json: { path: "parent.txt", content: "parent_1" },
							},
						],
					}),
				]),
			"SPAWN_CALL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.child" },
		);

		const duplicateSelectorScenario = authoringScenario({
			actors: [
				...baseActors,
				{ actor_key: "worker-b", expected_kind: "ordinary" },
			],
			channels: [
				...baseChannels,
				...[
					["flow-1.child-a", "worker-a"],
					["flow-1.child-b", "worker-b"],
				].map(([channelId, actorKey]) => ({
					channel_id: channelId,
					kind: "spawned_agent",
					actor_key: actorKey,
					parent_channel_id: "flow-1.parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-worker",
				})),
			],
		});
		expectDiagnostic(
			() =>
				parse(duplicateSelectorScenario, [
					captainMessage(),
					captainResponseForNodes(["parent_1"]),
					parentResponse,
				]),
			"SPAWN_CALL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.child-b" },
		);
	});

	it("rejects duplicate Teammate identities, implicit Actor reuse, and mixed parent/reuse cycles", () => {
		const parentChannel = graphChannel("flow-1.parent", "parent_1");
		const parentResponse = graphResponse({
			entry_id: "resp-parent",
			channel_id: "flow-1.parent",
			tool_calls: [
				{
					tool_call_id: "spawn-a",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: "a" },
				},
				{
					tool_call_id: "spawn-b",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: "b" },
				},
			],
		});
		const origin = (
			channelId: string,
			actorKey: string,
			spawnToolCallId: string,
		) => ({
			channel_id: channelId,
			kind: "spawned_agent",
			actor_key: actorKey,
			parent_channel_id: "flow-1.parent",
			parent_turn_ordinal: 1,
			parent_call_ordinal: 1,
			spawn_tool_call_id: spawnToolCallId,
		});

		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actors: [
							{ actor_key: "captain", expected_kind: "captain" },
							{
								actor_key: "visual-a",
								expected_kind: "teammate",
								teammate_id: "visual_effects",
							},
							{
								actor_key: "visual-b",
								expected_kind: "teammate",
								teammate_id: "visual_effects",
							},
						],
						channels: [
							{ channel_id: "captain", kind: "captain", actor_key: "captain" },
							parentChannel,
							{
								...origin("flow-1.visual-a", "visual-a", "spawn-a"),
								expected_actor_kind: "teammate",
								expected_teammate_id: "visual_effects",
							},
							{
								...origin("flow-1.visual-b", "visual-b", "spawn-b"),
								expected_actor_kind: "teammate",
								expected_teammate_id: "visual_effects",
							},
						],
					}),
					[captainMessage(), captainResponseForNodes(["parent_1"]), parentResponse],
				),
			"ACTOR_SHAPE",
			{ file: "scenario.json" },
		);

		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actors: [
							{ actor_key: "captain", expected_kind: "captain" },
							{ actor_key: "worker", expected_kind: "ordinary" },
						],
						channels: [
							{ channel_id: "captain", kind: "captain", actor_key: "captain" },
							parentChannel,
							origin("flow-1.worker-a", "worker", "spawn-a"),
							origin("flow-1.worker-b", "worker", "spawn-b"),
						],
					}),
					[captainMessage(), captainResponseForNodes(["parent_1"]), parentResponse],
				),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json", channel_id: "flow-1.worker-b" },
		);

		const mixedCycle = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				parentChannel,
				{
					...origin("flow-1.worker-a", "worker", "spawn-from-b"),
					parent_channel_id: "flow-1.worker-b",
				},
				{
					...origin("flow-1.worker-b", "worker", "spawn-b"),
					same_actor_as_channel_id: "flow-1.worker-a",
				},
			],
		});
		expectDiagnostic(
			() =>
				parse(mixedCycle, [
					captainMessage(),
					captainResponseForNodes(["parent_1"]),
					parentResponse,
					graphResponse({
						entry_id: "resp-worker-b",
						channel_id: "flow-1.worker-b",
						tool_calls: [
							{
								tool_call_id: "spawn-from-b",
								tool_id: "tool:agent.spawn",
								arguments_json: { target: "a" },
							},
						],
					}),
				]),
			"CHANNEL_CYCLE",
			{ file: "scenario.json" },
		);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("loads exactly the two normalized regular files from one directory", () => {
		const directory = writeScenarioDirectory(
			JSON.stringify(baseScenario()),
			JSON.stringify(captainMessage()),
		);

		expect(loadScenarioInput(directory).scenario.scenario_id).toBe(
			"example-3-parallel-audit",
		);

		writeFileSync(join(directory, "metadata.json"), "{}");
		expectDiagnostic(() => loadScenarioInput(directory), "DIRECTORY_FILE_SET", {
			file: "metadata.json",
		});

		[join(directory, "metadata.json"), join(directory, "conversation.jsonl")].forEach(path => { rmSync(path, { recursive: true, force: true }); });
		expectDiagnostic(() => loadScenarioInput(directory), "DIRECTORY_FILE_SET", {
			file: "conversation.jsonl",
		});
	});

	it("loads a bound current Graph source with TypeScript code and rejects the retired source field", () => {
		const source = [
			"name: Synthetic current source binding",
			'execution_profile: { rerun: safe, recovery: restart, reason: "Offline input rule only." }',
			"nodes:",
			"  start_1: { kind: StartNode }",
			"  compute_1:",
			"    kind: TypeScriptNode",
			"    code: |-",
			'      return "current format";',
			"  implement_cli_1:",
			"    kind: AINode",
			'    initial_prompt: "Complete the synthetic task."',
			"  end_1: { kind: EndNode }",
			"edges:",
			"  start_1 > compute_1: {}",
			"  compute_1 > implement_cli_1: {}",
			"  implement_cli_1 > end_1: {}",
		].join("\n");
		const entries = (text: string) => [captainMessage(), captainResponse({ tool_calls: [{
			tool_call_id: "create-graph-01", tool_id: "tool:graph.create", arguments_json: { source: text },
		}] })];
		const loaded = parse(authoringScenario(), entries(source));
		expect(loaded.scenario.graph_bindings).toEqual([graphBinding()]);
		expect(loaded.scenario.channels).toContainEqual(expect.objectContaining({
			channel_id: "flow-1.implement-cli", graph_binding_id: "graph-primary", graph_node_id: "implement_cli_1",
		}));
		const rejected = expectDiagnostic(
			() => parse(authoringScenario(), entries(source.replace("    code: |-", "    source: |-"))),
			"CHANNEL_REFERENCE", { file: "scenario.json" },
		);
		expect(rejected.diagnostics).toContainEqual({
			code: "CHANNEL_REFERENCE", file: "scenario.json", path: "graph_bindings",
			message: "The bound Captain graph.create call must carry one strict authored revision.",
		});
	});

	it("rejects malformed JSON and duplicate decoded object keys with exact filenames and JSONL lines", () => {
		expectDiagnostic(
			() => parseScenarioInputDocuments("{", JSON.stringify(captainMessage())),
			"INVALID_JSON",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					'{"classification":"first","classification":"second"}',
					JSON.stringify(captainMessage()),
				),
			"DUPLICATE_JSON_KEY",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(baseScenario()),
					`${JSON.stringify(captainMessage())}\nnot-json`,
				),
			"INVALID_JSON",
			{ file: "conversation.jsonl", line: 2 },
		);
		const duplicateNestedKey =
			'{"entry_id":"msg-captain-user-01","channel_id":"captain","turn_ordinal":1,"kind":"message","role":"user","content":"one","nested":{"x":1,"\\u0078":2}}';
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(baseScenario()),
					duplicateNestedKey,
				),
			"DUPLICATE_JSON_KEY",
			{ file: "conversation.jsonl", line: 1 },
		);
	});

	it.each([
		["scenario_id", "example-5-unknown", "SCENARIO_ID"],
		["classification", "focused_test", "CLASSIFICATION"],
		["input_state", "complete", "INPUT_STATE"],
	] as const)("rejects invalid normalized %s", (field, value, code) => {
		expectDiagnostic(
			() => parse(baseScenario({ [field]: value }), [captainMessage()]),
			code,
			{ file: "scenario.json" },
		);
	});

	it.each([
		"provider",
		"model",
		"api_key",
		"config_path",
		"recording_hash",
		"actor_id",
		"expected_state",
		"tool_results",
		"global_response_order",
	] as const)("rejects forbidden or unknown top-level field %s", (field) => {
		expectDiagnostic(
			() => parse(baseScenario({ [field]: "forbidden" }), [captainMessage()]),
			"SCENARIO_SHAPE",
			{ file: "scenario.json" },
		);
	});

	it("rejects unknown actor/channel keys, dynamic IDs, undeclared channels, and unbacked spawn lineage", () => {
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						actors: [
							{
								actor_key: "captain",
								expected_kind: "captain",
								actor_id: "actor_dynamic",
							},
						],
					}),
					[captainMessage()],
				),
			"ACTOR_SHAPE",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						channels: [
							{ channel_id: "captain", kind: "captain", actor_key: "captain" },
							{ ...graphChannel(), model_call_id: "call_dynamic" },
						],
					}),
					[captainMessage(), captainResponse()],
				),
			"CHANNEL_SHAPE",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(baseScenario(), [
					captainMessage({ channel_id: "undeclared-channel" }),
				]),
			"UNDECLARED_CHANNEL",
			{ file: "conversation.jsonl", line: 1 },
		);
		const spawned = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.parent", "parent_1"),
				{
					channel_id: "flow-1.child",
					kind: "spawned_agent",
					actor_key: "worker",
					parent_channel_id: "flow-1.parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "missing-spawn-call",
				},
			],
		});
		expect(parse(spawned, [captainMessage(), captainResponseForNodes(["parent_1"])]).scenario.input_state).toBe("authoring");
		expectDiagnostic(() => parse({ ...spawned, input_state: "strict_ready" }, [captainMessage(), captainResponseForNodes(["parent_1"])]), "SPAWN_CALL_REFERENCE");

		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actors: [
							{ actor_key: "captain", expected_kind: "captain" },
							{ actor_key: "unused-worker", expected_kind: "ordinary" },
						],
					}),
					[captainMessage(), captainResponse()],
				),
			"CHANNEL_REFERENCE",
			{ file: "scenario.json" },
		);
	});

	it.each([
		"graph_version_ordinal",
		"flow_run_ordinal",
		"node_attempt",
		"attempt",
		"graph_version_id",
		"flow_run_id",
		"node_run_id",
		"actor_id",
		"conversation_id",
		"turn_id",
		"model_call_id",
		"operation_id",
	] as const)(
		"rejects retired or runtime Graph channel selector %s",
		(field) => {
			expectDiagnostic(
				() =>
					parse(
						authoringScenario({
							channels: [
								{ channel_id: "captain", kind: "captain", actor_key: "captain" },
								{ ...graphChannel(), [field]: "runtime-owned" },
							],
						}),
						[captainMessage(), captainResponse()],
					),
				"CHANNEL_SHAPE",
				{ file: "scenario.json", channel_id: "flow-1.implement-cli" },
			);
		},
	);

	it.each(["graph_version_ordinal", "flow_run_ordinal"] as const)(
		"rejects retired spawned-channel selector %s",
		(field) => {
			const parentResponse = graphResponse({
				entry_id: "resp-parent",
				channel_id: "flow-1.parent",
				tool_calls: [
					{
						tool_call_id: "spawn-child",
						tool_id: "tool:agent.spawn",
						arguments_json: { target: { kind: "ordinary" } },
					},
				],
			});
			expectDiagnostic(
				() =>
					parse(
						authoringScenario({
							actors: [
								{ actor_key: "captain", expected_kind: "captain" },
								{ actor_key: "worker", expected_kind: "ordinary" },
							],
							channels: [
								{ channel_id: "captain", kind: "captain", actor_key: "captain" },
								graphChannel("flow-1.parent", "parent_1"),
								{
									channel_id: "flow-1.child",
									kind: "spawned_agent",
									actor_key: "worker",
									parent_channel_id: "flow-1.parent",
									parent_turn_ordinal: 1,
									parent_call_ordinal: 1,
									spawn_tool_call_id: "spawn-child",
									[field]: 1,
								},
							],
						}),
						[captainMessage(), captainResponseForNodes(["parent_1"]), parentResponse],
					),
				"CHANNEL_SHAPE",
				{ file: "scenario.json", channel_id: "flow-1.child" },
			);
		},
	);
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("rejects missing, duplicate, model-response, and wrong-channel message references", () => {
		expectDiagnostic(
			() =>
				parse(baseScenario({ actions: [sessionCreateAction()] }), [
					captainMessage(),
				]),
			"UNREFERENCED_MESSAGE",
			{ file: "conversation.jsonl", line: 1 },
		);
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						actions: [
							sessionCreateAction(),
							captainPromptAction(),
							{ ...captainPromptAction(), action_id: "captain-turn-duplicate" },
						],
					}),
					[captainMessage()],
				),
			"DUPLICATE_MESSAGE_REFERENCE",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(
					authoringScenario({
						actions: [sessionCreateAction(), captainPromptAction("resp-captain-01")],
					}),
					[captainMessage(), captainResponse()],
				),
			"MESSAGE_REFERENCE_KIND",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage({ channel_id: "flow-1.implement-cli" }),
					captainResponse(),
				]),
			"MESSAGE_CHANNEL_MISMATCH",
			{ file: "scenario.json", channel_id: "flow-1.implement-cli" },
		);
	});

	it("preserves complete within-channel causal order in JSONL and action order", () => {
		const secondMessage = captainMessage({
			entry_id: "msg-captain-user-02",
			turn_ordinal: 2,
			content: "Apply the observed correction.",
		});
		const firstAction = captainPromptAction();
		const secondAction = {
			...captainPromptAction("msg-captain-user-02"),
			action_id: "captain-turn-02",
		};
		const twoTurnScenario = baseScenario({
			input_state: "authoring",
			actions: [sessionCreateAction(), firstAction, secondAction],
		});

		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						input_state: "authoring",
						actions: [sessionCreateAction(), secondAction, firstAction],
					}),
					[captainMessage(), captainResponse(), secondMessage],
				),
			"MESSAGE_ORDER",
			{ file: "scenario.json", channel_id: "captain" },
		);

		expectDiagnostic(
			() =>
				parse(baseScenario({ input_state: "authoring" }), [
					captainResponse(),
					captainMessage(),
				]),
			"MESSAGE_ORDER",
			{ file: "conversation.jsonl", line: 2, channel_id: "captain" },
		);

		expectDiagnostic(
			() =>
				parse(twoTurnScenario, [
					captainMessage(),
					captainResponse(),
					secondMessage,
					captainResponse({
						entry_id: "resp-captain-call-02",
						call_ordinal: 2,
					}),
				]),
			"RESPONSE_ORDER",
			{ file: "conversation.jsonl", line: 4, channel_id: "captain" },
		);
	});

	it("binds non-Captain messages to their Graph channel or spawned channel's ancestor Graph node", () => {
		const scenario = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel("flow-1.parent", "parent_1"),
				{
					channel_id: "flow-1.child",
					kind: "spawned_agent",
					actor_key: "worker",
					parent_channel_id: "flow-1.parent",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-child",
				},
			],
			actions: [
				sessionCreateAction(),
				captainPromptAction(),
				conversationMessageAction(
					"child-turn-01",
					"msg-child-user-01",
					"wrong_node",
				),
			],
		});
		const parentResponse = graphResponse({
			entry_id: "resp-parent",
			channel_id: "flow-1.parent",
			tool_calls: [
				{
					tool_call_id: "spawn-child",
					tool_id: "tool:agent.spawn",
					arguments_json: { target: { kind: "ordinary" } },
				},
			],
		});
		const childMessage = {
			entry_id: "msg-child-user-01",
			channel_id: "flow-1.child",
			turn_ordinal: 1,
			kind: "message",
			role: "user",
			content: "Use the real parent context and continue.",
		};

		expectDiagnostic(
			() =>
				parse(scenario, [
					captainMessage(),
					captainResponseForNodes(["parent_1"]),
					parentResponse,
					childMessage,
				]),
			"MESSAGE_CHANNEL_MISMATCH",
			{ file: "scenario.json", channel_id: "flow-1.child" },
		);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("requires the design-seed Captain prompt to target exactly the current Session", () => {
		const invalidTarget = {
			...captainPromptAction(),
			target: {
				ref: {
					type: "conversation",
					scope: "for_actor",
					actor: {
						type: "actor",
						scope: "for_node",
						node: {
							type: "graph_node",
							scope: "named",
							graph_binding_id: "graph-primary",
							name: "not_created_yet",
						},
					},
				},
			},
		};
		expectDiagnostic(
			() =>
				parse(
					baseScenario({ actions: [sessionCreateAction(), invalidTarget] }),
					[captainMessage()],
				),
			"DESIGN_SEED_ADMISSION",
			{ file: "scenario.json" },
		);
	});

	it("rejects duplicate entry IDs and coordinates while scoping tool-call IDs to one response", () => {
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponse({ entry_id: "msg-captain-user-01" }),
				]),
			"DUPLICATE_ENTRY_ID",
			{ file: "conversation.jsonl", line: 2 },
		);
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainMessage({ entry_id: "msg-captain-user-02" }),
				]),
			"DUPLICATE_MESSAGE_COORDINATE",
			{ file: "conversation.jsonl", line: 2 },
		);
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponse(),
					captainResponse({ entry_id: "resp-captain-duplicate" }),
				]),
			"DUPLICATE_RESPONSE_COORDINATE",
			{ file: "conversation.jsonl", line: 3 },
		);
		const duplicateTool = {
			tool_call_id: "same-call",
			tool_id: "tool:file.write",
			arguments_json: { path: "a", content: "a" },
		};
		const reusedAcrossResponses = parse(strictScenario(), [
			captainMessage(),
			captainResponse(),
			graphResponse({ tool_calls: [duplicateTool] }),
			graphResponse({
				entry_id: "resp-implement-02",
				call_ordinal: 2,
				tool_calls: [
					{
						...duplicateTool,
						arguments_json: { path: "b", content: "b" },
					},
				],
			}),
		]);
		expect(reusedAcrossResponses.model_responses).toHaveLength(3);
		expect(
			reusedAcrossResponses.model_responses
				.slice(1)
				.map((response) => response.response.tool_calls?.[0]?.tool_call_id),
		).toEqual(["same-call", "same-call"]);

		expectDiagnostic(
			() =>
				parse(strictScenario(), [
					captainMessage(),
					captainResponse(),
					graphResponse({
						tool_calls: [
							duplicateTool,
							{ ...duplicateTool, arguments_json: { path: "b", content: "b" } },
						],
					}),
				]),
			"DUPLICATE_TOOL_CALL_ID",
			{ file: "conversation.jsonl", line: 3 },
		);
	});

	it.each([
		["turn_ordinal", 0],
		["turn_ordinal", 1.5],
		["call_ordinal", 0],
		["call_ordinal", -1],
	] as const)("rejects invalid positive ordinal %s=%s", (field, value) => {
		const entry =
			field === "turn_ordinal"
				? captainMessage({ [field]: value })
				: captainResponse({ [field]: value });
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					...(field === "turn_ordinal" ? [entry] : [entry]),
				]),
			"INVALID_ORDINAL",
			{ file: "conversation.jsonl", line: 2 },
		);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("accepts ordinary Captain tools and rejects malformed, empty, mixed-Graph, or repair envelopes", () => {
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponse({ role: "user" }),
				]),
			"MODEL_RESPONSE_SHAPE",
			{ file: "conversation.jsonl", line: 2 },
		);
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponse({ content: null, tool_calls: [] }),
				]),
			"EMPTY_MODEL_RESPONSE",
			{ file: "conversation.jsonl", line: 2 },
		);
		expect(
			parse(baseScenario({ input_state: "authoring" }), [
				captainMessage(),
				captainResponse({
					content: null,
					tool_calls: [
						{
							tool_call_id: "captain-tool",
							tool_id: "tool:file.write",
							arguments_json: { path: "direct.txt", content: "direct" },
						},
					],
				}),
			]).model_responses[0]?.response.tool_calls,
		).toEqual([
			{
				tool_call_id: "captain-tool",
				tool_id: "tool:file.write",
				arguments_json: { path: "direct.txt", content: "direct" },
			},
		]);
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponse({
						tool_calls: [
							...(captainResponse().tool_calls as JsonRecord[]),
							{
								tool_call_id: "captain-tool",
								tool_id: "tool:file.write",
								arguments_json: { path: "wrong", content: "wrong" },
							},
						],
					}),
				]),
			"CAPTAIN_RESPONSE_SHAPE",
			{ file: "conversation.jsonl", line: 2, channel_id: "captain" },
		);
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(authoringScenario()),
					`${JSON.stringify(captainMessage())}\n${JSON.stringify({ ...captainResponse(), repair: true })}`,
				),
			"MODEL_RESPONSE_SHAPE",
			{ file: "conversation.jsonl", line: 2 },
		);
	});

	it("accepts Captain prose and rejects response metadata, fixed results, and per-channel reordering", () => {
		expect(
			parse(authoringScenario(), [
				captainMessage(),
				captainResponse({ content: "Creating the requested Graph." }),
			]).model_responses[0]?.response.assistant_text,
		).toBe("Creating the requested Graph.");
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(authoringScenario()),
					`${JSON.stringify(captainMessage())}\n${JSON.stringify({ ...captainResponse(), provider_id: "forbidden" })}`,
				),
			"MODEL_RESPONSE_SHAPE",
			{ file: "conversation.jsonl", line: 2 },
		);
		const fixedResultResponse = graphResponse({
			tool_calls: [
				{
					tool_call_id: "write-with-result",
					tool_id: "tool:file.write",
					arguments_json: { path: "real.txt", content: "real" },
					result: { outcome: "succeeded" },
				},
			],
		});
		expectDiagnostic(
			() =>
				parse(strictScenario(), [
					captainMessage(),
					captainResponse(),
					fixedResultResponse,
				]),
			"TOOL_CALL_SHAPE",
			{ file: "conversation.jsonl", line: 3 },
		);
		expectDiagnostic(
			() =>
				parse(authoringScenario(), [
					captainMessage(),
					captainResponse({ entry_id: "resp-captain-call-2", call_ordinal: 2 }),
					captainResponse({ entry_id: "resp-captain-call-1", call_ordinal: 1 }),
				]),
			"RESPONSE_ORDER",
			{ file: "conversation.jsonl", line: 3, channel_id: "captain" },
		);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("rejects config, credential, expected-runtime, and normalized-file seed paths", () => {
		for (const relativePath of [
			".nimblings/config.json",
			".nimblings/project.json",
			".nimblings/project.local.json",
			".env",
			"config/.env.local",
			"provider-config.json",
			"provider.json",
			"config/model-settings.yaml",
			"config/openai.yaml",
			"llm-config.toml",
			"credentials.json",
			"metadata.json",
			"expected-state.json",
			"expected-events.normalized.json",
			"tool-results.json",
			"scenario.json",
			"conversation.jsonl",
		]) {
			expectDiagnostic(
				() =>
					parse(
						baseScenario({
							workspace: {
								seed_files: [{ relative_path: relativePath, content: "forbidden" }],
							},
						}),
						[captainMessage()],
					),
				"WORKSPACE_SHAPE",
				{ file: "scenario.json" },
			);
		}
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						workspace: {
							seed_files: [
								{
									relative_path: "input.txt",
									content: "OPENAI_API_KEY=sk-forbidden-secret",
								},
							],
						},
					}),
					[captainMessage()],
				),
			"WORKSPACE_SHAPE",
			{ file: "scenario.json" },
		);
		for (const content of [
			"OPENAI_API_KEY=plaincredential",
			"CUSTOM_API_KEY: plaincredential",
			"SERVICE_TOKEN=plaincredential",
			"CLIENT_SECRET=plaincredential",
			"DATABASE_PASSWORD=plaincredential",
		]) {
			expectDiagnostic(
				() =>
					parse(
						baseScenario({
							workspace: {
								seed_files: [{ relative_path: "input.txt", content }],
							},
						}),
						[captainMessage()],
					),
				"WORKSPACE_SHAPE",
				{ file: "scenario.json" },
			);
		}
		expect(
			parse(
				baseScenario({
					workspace: {
						seed_files: [
							{
								relative_path: "src/product-model.ts",
								content: "export const productModel = { name: 'gallery' };\n",
							},
							{
								relative_path: "src/model.ts",
								content: "export type GalleryItem = { title: string };\n",
							},
						],
					},
				}),
				[captainMessage()],
			).scenario.workspace.seed_files.map((seed) => seed.relative_path),
		).toEqual(["src/product-model.ts", "src/model.ts"]);

		const ordinaryReadme =
			"# Domain example\n\nModel: a domain object used by this example.\n";
		expect(
			parse(
				baseScenario({
					workspace: {
						seed_files: [
							{
								relative_path: "README.md",
								content: ordinaryReadme,
							},
						],
					},
				}),
				[captainMessage()],
			).scenario.workspace.seed_files[0]?.content,
		).toBe(ordinaryReadme);
	});

	it.each([
		[
			"exact model assignment",
			"model: gpt-5 is the model used for production.",
		],
		[
			"exact provider assignment",
			"provider: openai is our production provider.",
		],
		[
			"prefixed padded assignment",
			"runtime_model: gpt-5 is the model selected for production use.",
		],
		["quoted compact JSON", '{"model":"gpt-5"}'],
		["padded YAML", "  provider : openai"],
		["environment assignment", "APP_MODEL=gpt-5"],
		["legacy provider environment form", "LLM_PROVIDER=openai"],
		["simple model YAML", "model: gpt-5"],
		["simple provider YAML", "provider: anthropic"],
		["padded provider equals form", "provider = openai"],
		["multiline model value", "model:\n  gpt-5"],
		["YAML list provider key", "- provider: openai"],
		["dotted model key", "runtime.model: gpt-5"],
		["provider arrow form", "provider -> openai"],
		[
			"natural mathematical model definition",
			"Model: a mathematical representation of a real-world system.",
		],
		[
			"natural external provider definition",
			"Provider: an external service abstraction used by the application.",
		],
		[
			"definition-shaped model prose",
			"model: a domain object used by production routing.",
		],
		[
			"definition-shaped provider prose",
			"provider: a service abstraction selected for production use.",
		],
	] as const)(
		"preserves inert model/provider seed prose: %s",
		(ignoredLabel, content) => {
			expect(
				parse(
					baseScenario({
						workspace: {
							seed_files: [{ relative_path: "README.md", content }],
						},
					}),
					[captainMessage()],
				).scenario.workspace.seed_files[0]?.content,
			).toBe(content);
		},
	);

	it("rejects structured top-level and nested model/provider fields through closed Scenario schemas", () => {
		expectDiagnostic(
			() => parse(baseScenario({ provider: "openai" }), [captainMessage()]),
			"SCENARIO_SHAPE",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						workspace: { seed_files: [], model: "gpt-5" },
					}),
					[captainMessage()],
				),
			"WORKSPACE_SHAPE",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						resource_policy: {
							require_replay_resource_scope: true,
							external_network: "deny",
							requested_loopback_ports: 0,
							cleanup_required: true,
							protected_worktree_unchanged: true,
							provider: "openai",
						},
					}),
					[captainMessage()],
				),
			"RESOURCE_POLICY",
			{ file: "scenario.json" },
		);
	});

	it("retains unsafe, duplicate, forbidden, and oversized seed-file rejection", () => {
		for (const relativePath of [
			"../escape.txt",
			"/absolute.txt",
			"dir\\windows.txt",
			"dir/../escape.txt",
			"dir//empty.txt",
		]) {
			expectDiagnostic(
				() =>
					parse(
						baseScenario({
							workspace: {
								seed_files: [{ relative_path: relativePath, content: "safe" }],
							},
						}),
						[captainMessage()],
					),
				"WORKSPACE_SHAPE",
				{ file: "scenario.json" },
			);
		}
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						workspace: {
							seed_files: [
								{ relative_path: "README.md", content: "one" },
								{ relative_path: "README.md", content: "two" },
							],
						},
					}),
					[captainMessage()],
				),
			"WORKSPACE_SHAPE",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						workspace: {
							seed_files: [
								{
									relative_path: "README.md",
									content: "x".repeat(
										DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes + 1,
									),
								},
							],
						},
					}),
					[captainMessage()],
				),
			"TEXT_TOO_LARGE",
			{ file: "scenario.json" },
		);
	});

	it.each([
		"Model: a domain object used by this example.",
		"Provider: a service abstraction used by this example.",
		"The model is a domain object; provider behavior is outside this example.",
	] as const)("preserves nearby ordinary seed prose: %s", (content) => {
		expect(
			parse(
				baseScenario({
					workspace: {
						seed_files: [{ relative_path: "README.md", content }],
					},
				}),
				[captainMessage()],
			).scenario.workspace.seed_files[0]?.content,
		).toBe(content);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("passes materialized actions through the normalized validator and rejects injected results/actions", () => {
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						actions: [
							sessionCreateAction(),
							captainPromptAction(),
							{
								action_id: "forbidden-direct-action",
								kind: "db.write",
								target: { ref: { type: "session", scope: "current" } },
								payload: {},
								wait_for: { kind: "none" },
								timeout_ms: 30_000,
							},
						],
					}),
					[captainMessage()],
				),
			"ACTION_SCHEMA",
			{ file: "scenario.json" },
		);
		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						actions: [
							sessionCreateAction(),
							{
								...captainPromptAction(),
								payload: { inject_tool_result: { outcome: "succeeded" } },
							},
						],
					}),
					[captainMessage()],
				),
			"ACTION_SOURCE_PAYLOAD",
			{ file: "scenario.json" },
		);
	});

	it("admits a bounded full-run action timeout and rejects values above it", () => {
		const boundedAction = {
			...captainPromptAction(),
			timeout_ms: 900_000,
		};
		expect(
			parse(
				baseScenario({
					actions: [sessionCreateAction(), boundedAction],
				}),
				[captainMessage()],
			).scenario.actions[1]?.timeout_ms,
		).toBe(900_000);

		expectDiagnostic(
			() =>
				parse(
					baseScenario({
						actions: [
							sessionCreateAction(),
							{ ...boundedAction, timeout_ms: 900_001 },
						],
					}),
					[captainMessage()],
				),
			"ACTION_SCHEMA",
			{ file: "scenario.json" },
		);
	});

	it("admits only the exact spawned-Agent pre-claim restart barrier", () => {
		const flowRun = {
			action_id: "graph-run-01",
			kind: "graph.run.start",
			target: {
				ref: {
					type: "preview",
					scope: "latest",
					graph_binding_id: "graph-primary",
				},
			},
			payload: {},
			wait_for: { kind: "none" },
			timeout_ms: 30_000,
		};
		const releaseAction = conversationMessageAction(
			"release-child-01",
			"msg-release-child-01",
			"implement_cli_1",
		);
		const lifecycle = {
			control_id: "restart-01",
			kind: "server.restart",
			after_action_id: "graph-run-01",
			interrupt_at: {
				kind: "spawned_agent.before_queue_claim",
				channel_id: "flow-1.child",
			},
			release_after_action_id: "release-child-01",
			timeout_ms: 30_000,
			wait_for: {
				kind: "flow.status",
				flow_run: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: "graph-primary",
				},
				status: "paused",
			},
		};
		const scenario = authoringScenario({
			actors: [
				{ actor_key: "captain", expected_kind: "captain" },
				{ actor_key: "worker", expected_kind: "ordinary" },
			],
			channels: [
				{ channel_id: "captain", kind: "captain", actor_key: "captain" },
				graphChannel(),
				{
					channel_id: "flow-1.child",
					kind: "spawned_agent",
					actor_key: "worker",
					parent_channel_id: "flow-1.implement-cli",
					parent_turn_ordinal: 1,
					parent_call_ordinal: 1,
					spawn_tool_call_id: "spawn-worker",
				},
			],
			actions: [
				sessionCreateAction(),
				captainPromptAction(),
				{
					action_id: "graph-confirm-01",
					kind: "graph.preview.confirm",
					target: {
						ref: {
							type: "preview",
							scope: "latest",
							graph_binding_id: "graph-primary",
						},
					},
					payload: {},
					wait_for: { kind: "none" },
					timeout_ms: 30_000,
				},
				flowRun,
				releaseAction,
			],
			lifecycle_controls: [lifecycle],
		});
		const entries = [
			captainMessage(),
			captainResponse(),
			graphResponse({
				tool_calls: [
					{
						tool_call_id: "spawn-worker",
						tool_id: "tool:agent.spawn",
						arguments_json: { target: { kind: "ordinary" } },
					},
				],
			}),
			{
				entry_id: "msg-release-child-01",
				channel_id: "flow-1.implement-cli",
				turn_ordinal: 2,
				kind: "message",
				role: "user",
				content: "Proceed with the queued repair.",
			},
		];
		expect(parse(scenario, entries).scenario.lifecycle_controls).toEqual([
			lifecycle,
		]);
		const retiredWait = { ...lifecycle, wait_for: { ...lifecycle.wait_for, status: "needs_recovery" } };
		const retiredError = expectDiagnostic(
			() => parse({ ...scenario, lifecycle_controls: [retiredWait] }, entries),
			"LIFECYCLE_CONTROL", { file: "scenario.json" },
		);
		expect(retiredError.diagnostics).toContainEqual({
			code: "LIFECYCLE_CONTROL", file: "scenario.json", path: "lifecycle_controls[0]",
			message: "Only one exact spawned-Agent pre-claim restart barrier with a later parent queue release is allowed.",
		});

		const legacyLifecycle = {
			control_id: "restart-legacy-01",
			kind: "server.restart",
			after_action_id: "captain-turn-01",
			timeout_ms: 30_000,
			wait_for: {
				kind: "business_ref.available",
				reference: {
					type: "preview",
					scope: "latest",
					graph_binding_id: "graph-primary",
				},
			},
		};
		expect(
			parse(
				authoringScenario({
					lifecycle_controls: [legacyLifecycle],
				}),
				[captainMessage(), captainResponse()],
			).scenario.lifecycle_controls,
		).toEqual([legacyLifecycle]);
		for (const controls of [
			[legacyLifecycle, lifecycle],
			[lifecycle, legacyLifecycle],
		]) {
			expect(
				parse({ ...scenario, lifecycle_controls: controls }, entries).scenario
					.lifecycle_controls,
			).toEqual(controls);
		}

		for (const waitFor of [
			{ kind: "none" },
			{
				kind: "flow.status",
				flow_run: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: "graph-primary",
				},
				status: "running",
			},
			{
				kind: "event_seq.at_least",
				flow_run: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: "graph-primary",
				},
				value: 1,
			},
			{
				kind: "read_model.changed",
				reference: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: "graph-primary",
				},
			},
			{
				kind: "business_ref.available",
				reference: {
					type: "flow_run",
					scope: "last_started",
					graph_binding_id: "graph-primary",
				},
			},
		]) {
			const actions = (scenario.actions as JsonRecord[]).map((action) =>
				action.action_id === "release-child-01"
					? { ...action, wait_for: waitFor }
					: action,
			);
			expectDiagnostic(
				() => parse({ ...scenario, actions }, entries),
				"LIFECYCLE_CONTROL",
				{ file: "scenario.json" },
			);
		}

		for (const kind of [
			"db.write",
			"event.append",
			"projection.seed",
			"scheduler.kick",
			"runtime.set_state",
			"fixture.load_success",
			"simulate_restart",
			"inject_tool_result",
			"inject_guard_result",
		]) {
			expectDiagnostic(
				() =>
					parse(
						{
							...scenario,
							lifecycle_controls: [{ ...lifecycle, kind }],
						},
						entries,
					),
				"LIFECYCLE_CONTROL",
				{ file: "scenario.json" },
			);
		}

		expectDiagnostic(
			() =>
				parse(
					{
						...scenario,
						lifecycle_controls: [
							{
								...lifecycle,
								release_after_action_id: "graph-confirm-01",
							},
						],
					},
					entries,
				),
			"LIFECYCLE_CONTROL",
			{ file: "scenario.json" },
		);
	});
});

describe("REPLAY-002 two-file Scenario input", () => {
	it("enforces design-seed and strict-ready state admission without treating authoring as strict input", () => {
		expectDiagnostic(
			() => parse(baseScenario(), [captainMessage(), captainResponse()]),
			"DESIGN_SEED_ADMISSION",
			{ file: "scenario.json" },
		);
		// A design seed contains the whole future storyboard, never invented responses.
		for (const binding of [graphBinding(), graphBinding("graph-primary", { later_revision_sources: [graphUpdateSource({ tool_call_id: "update-missing" })] })]) {
			expect(parse(baseScenario({ graph_bindings: [binding] }), [captainMessage()]).scenario.input_state).toBe("design_seed");
		}

		expectDiagnostic(
			() => parse(strictScenario(), [captainMessage()]),
			"STRICT_READY_RESPONSE_REQUIRED",
			{ file: "scenario.json" },
		);
		expect(
			parse(strictScenario(), [captainMessage(), captainResponse()]).scenario
				.input_state,
		).toBe("strict_ready");
		expect(
			parse(authoringScenario(), [captainMessage(), captainResponse()]).scenario
				.input_state,
		).toBe("authoring");
	});

	it("bounds scenario bytes, JSONL bytes/lines/counts, text, and nesting", () => {
		const oversizedScenario = JSON.stringify(
			baseScenario({
				description: "x".repeat(
					DEFAULT_SCENARIO_INPUT_POLICY.max_scenario_bytes,
				),
			}),
		);
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					oversizedScenario,
					JSON.stringify(captainMessage()),
				),
			"FILE_TOO_LARGE",
			{ file: "scenario.json" },
		);

		const longText = "x".repeat(
			DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes + 1,
		);
		expectDiagnostic(
			() => parse(baseScenario(), [captainMessage({ content: longText })]),
			"TEXT_TOO_LARGE",
			{ file: "conversation.jsonl", line: 1 },
		);

		const overlongLine = JSON.stringify(
			captainMessage({
				content: "x".repeat(
					DEFAULT_SCENARIO_INPUT_POLICY.max_conversation_line_bytes,
				),
			}),
		);
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(baseScenario()),
					overlongLine,
				),
			"LINE_TOO_LARGE",
			{ file: "conversation.jsonl", line: 1 },
		);

		const tooManyEntries = Array.from(
			{ length: DEFAULT_SCENARIO_INPUT_POLICY.max_entries + 1 },
			(_, index) =>
				JSON.stringify(
					captainMessage({
						entry_id: `msg-${index + 1}`,
						turn_ordinal: index + 1,
					}),
				),
		).join("\n");
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(authoringScenario()),
					tooManyEntries,
				),
			"ENTRY_LIMIT",
			{ file: "conversation.jsonl" },
		);

		const deeplyNested = `${"[".repeat(
			DEFAULT_SCENARIO_INPUT_POLICY.max_json_depth + 1,
		)}0${"]".repeat(DEFAULT_SCENARIO_INPUT_POLICY.max_json_depth + 1)}`;
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					deeplyNested,
					JSON.stringify(captainMessage()),
				),
			"JSON_NESTING_LIMIT",
			{ file: "scenario.json" },
		);

		const oversizedConversation = " ".repeat(
			DEFAULT_SCENARIO_INPUT_POLICY.max_conversation_bytes + 1,
		);
		expectDiagnostic(
			() =>
				parseScenarioInputDocuments(
					JSON.stringify(baseScenario()),
					oversizedConversation,
				),
			"FILE_TOO_LARGE",
			{ file: "conversation.jsonl" },
		);
	});
});

describe("authoring_waiting_response public handoff", () => {
	it("derives one frozen non-PASS handoff from the actual request and redacts compound sensitive keys", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		const { request } = realStaticAINodeRequest({
			ordinaryPrompt:
				"Preserve this authoring prompt and Authorization: Bearer private-token",
			structured: { status: "safe" },
			providerMetadata: {
				client_secret: "client-secret-value",
				OPENAI_API_KEY: "openai-key-value",
				parent_model_call_id: "parent-call-value",
				source_session_id: "source-session-value",
			},
		});
		const caller = authoringCaller(request);
		const result = createAuthoringWaitingResponse(loaded, caller);
		const serialized = JSON.stringify(result);

		expect(result).toMatchObject({
			schema_version: 1,
			status: "authoring_waiting_response",
			code: AUTHORING_WAITING_RESPONSE_CODE,
			exit_code: AUTHORING_WAITING_RESPONSE_EXIT_CODE,
			scenario_id: "example-3-parallel-audit",
			coordinate: {
				channel_id: "captain",
				turn_ordinal: 1,
				call_ordinal: 1,
			},
		});
		expect(result.message).toContain("not a Replay PASS");
		expect(result).not.toHaveProperty("pass");
		expect(result).not.toHaveProperty("suggested_channel");
		expect(result.visible_tools).toEqual(result.actual_request.tools);
		expect(result.output_contract).toEqual(
			result.actual_request.output_contract,
		);
		expect(
			result.visible_tools.find((tool) => tool.id === "tool:teammate.create"),
		).toMatchObject({
			id: "tool:teammate.create",
			kind: "teammate",
			input_schema: expect.objectContaining({ type: "object" }),
		});
		expect(result.actual_request.input).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					text: expect.stringContaining("Preserve this authoring prompt"),
				}),
			]),
		);
		for (const secret of [
			"private-provider",
			"private-model",
			"private-token",
			`session_${"1".repeat(32)}`,
			`conversation_${"b".repeat(32)}`,
			`turn_${"c".repeat(32)}`,
			"client-secret-value",
			"openai-key-value",
			"parent-call-value",
			"source-session-value",
		]) {
			expect(serialized).not.toContain(secret);
		}
		expect(serialized).toContain("[REDACTED]");
		const originalToolResult = request.input.find(
			(item) => item.kind === "tool_result",
		)?.tool_result;
		expect(originalToolResult?.providerMetadata).toMatchObject({
			client_secret: "client-secret-value",
		});
		expect(Object.isFrozen(result)).toBe(true);
		expect(Object.isFrozen(result.actual_request)).toBe(true);
		expect(Object.isFrozen(result.visible_tools[0]?.input_schema)).toBe(true);
	});

	it("publishes one closed v2 Captain handoff with no prior runtime facts", () => {
		const result = createAuthoringWaitingResponse(
			parse(baseScenario(), [captainMessage()]),
			authoringCaller(actualModelRequest()),
		);
		expect(Object.keys(result).sort()).toEqual([
			"actual_request",
			"channel_kind",
			"code",
			"coordinate",
			"exit_code",
			"message",
			"output_contract",
			"scenario_id",
			"schema_version",
			"status",
			"verified_prior_runtime_facts",
			"visible_tools",
		]);
		expect(result).toMatchObject({
			schema_version: 1,
			channel_kind: "captain",
			verified_prior_runtime_facts: "none",
		});
		expect(result.visible_tools).toEqual(result.actual_request.tools);
		expect(result.output_contract).toEqual(result.actual_request.output_contract);
		expect(
			result.visible_tools.find((tool) => tool.id === "tool:graph.run"),
		).toMatchObject({
			input_schema: {
				properties: {
					initial_variables: { type: "object", additionalProperties: true },
				},
			},
		});
		expect(result.actual_request.input).toEqual(expect.arrayContaining([
			expect.objectContaining({
				text: expect.stringContaining("What an AINode may receive: at most one non-empty string per visit"),
			}),
		]));
		// Assert the authoring contract above, rather than hashing unrelated prompt wording.
		// The separate mutation cases authenticate the complete original request.
		expectRecursivelyFrozen(result);
	});

	it("projects only redacted runtime-owned request items in original order", () => {
		const { request, generatedIds } = realStaticAINodeRequest({
			ordinaryPrompt:
				"Keep this ordinary node instruction out of runtime facts.",
			structured: { safe: "keep", actor_id: `actor_${"9".repeat(32)}` },
			includeHistoryAndHandoff: true,
			repairContext: {
				repairAttempt: 1,
				failureReason: "Use the verified Guard diagnostic.",
			},
		});
		const result = createAuthoringWaitingResponse(
			parse(authoringScenario(), [captainMessage(), captainResponse()]),
			authoringCaller(request, {
				channel_id: "flow-1.implement-cli",
				channel_kind: "graph_ai_node",
			}),
		);
		const input = result.actual_request.input as readonly JsonRecord[];
		const expected = input.filter(
			(item) =>
				item.kind === "tool_result" ||
				item.kind === "handoff" ||
				item.kind === "repair" ||
				item.layer === "graph_run_frame",
		);
		expect(result.verified_prior_runtime_facts).toEqual(expected);
		expect(expected.map((item) => item.kind)).toEqual([
			"context",
			"repair",
			"tool_result",
			"tool_result",
		]);
		expect(
			expected.some(
				(item) =>
					item.kind === "instruction" ||
					item.kind === "history" ||
					item.layer === "selected_captain_context" ||
					item.layer === "policy_filtered_abilities",
			),
		).toBe(false);
		const serialized = JSON.stringify(result.verified_prior_runtime_facts);
		for (const generatedId of Object.values(generatedIds)) {
			expect(serialized).not.toContain(generatedId);
		}
		expect(serialized).toContain("[REDACTED]");
		expectRecursivelyFrozen(result.verified_prior_runtime_facts);
	});

	it("rejects missing, unknown, mismatched, or extra router channel-kind input", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		const caller = authoringCaller(actualModelRequest());
		const { channel_kind: ignoredChannelKind, ...missingKind } = caller;
		for (const candidate of [
			missingKind,
			{ ...caller, channel_kind: "future_channel" },
			{ ...caller, legacy_channel_kind: "captain" },
		]) {
			expectDiagnostic(
				() => createAuthoringWaitingResponse(loaded, candidate),
				"AUTHORING_CALLER_SHAPE",
			);
		}
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(loaded, {
					...caller,
					channel_kind: "graph_ai_node",
				}),
			"AUTHORING_CALLER_CHANNEL",
		);
	});

	it.each([
		["File read", "tool:file.read"],
		["legacy Graph inspect", "tool:graph.inspect"],
		["legacy Introspection", "tool:introspection.query"],
		["Agent result", "tool:agent.spawn"],
	] as const)("exports the actual bounded %s projection without restoring omitted payload", (ignoredLabel, toolId) => {
		const body = "retained business evidence\n".repeat(3_000);
		const { request } = realStaticAINodeRequest({
			structured: { evidence: body, preview: body },
			toolResult: { toolId, modelText: body },
		});
		const before = JSON.stringify(request);
		const source = request.input.find((item) => item.kind === "tool_result")!;
		expect(Buffer.byteLength(source.text)).toBeLessThanOrEqual(DEFAULT_SCENARIO_INPUT_POLICY.max_text_bytes);
		expect(source.tool_result?.structured).toMatchObject({ model_projection: { omitted: true } });
		expect(source.tool_result?.modelText).toContain("retained business evidence");
		const result = createAuthoringWaitingResponse(
			parse(authoringScenario(), [captainMessage(), captainResponse()]),
			authoringCaller(request, { channel_id: "flow-1.implement-cli" }),
		);
		expectExportedToolProjection(request, result);
		expect(JSON.stringify(result.actual_request)).not.toContain(body);
		expect(JSON.stringify(request)).toBe(before);
		expect(isAuthenticAuthoringWaitingResponse(result)).toBe(true);
		expectRecursivelyFrozen(result);
	});

	it("exports behavioral Introspection's single readable copy with its typed payload intact", () => {
		const structured = {kind:"introspection.result",domain:"graph",view:"list",data:{items:[{graph_id:"graph-stable",name:"Invoice audit"}]}};
		const {request} = realStaticAINodeRequest({structured,toolResult:{toolId:"tool:introspection.graph",modelText:"Graph · List\n  Invoice audit"}});
		const original = JSON.stringify(request);
		const result = createAuthoringWaitingResponse(
			parse(authoringScenario(),[captainMessage(),captainResponse()]),
			authoringCaller(request,{channel_id:"flow-1.implement-cli"}),
		);
		const item = (result.actual_request.input as readonly JsonRecord[]).find((candidate)=>candidate.kind === "tool_result")!;
		expect(item.text).not.toContain("Structured:");
		expect(item.text).toContain("Invoice audit");
		expect((item.tool_result as JsonRecord).structured).toEqual(structured);
		expect(JSON.stringify(request)).toBe(original);
	});

	it("keeps a small structured tool result exact and rejects changed dispatched text", () => {
		const structured = { matched_paths: [], truncated: false };
		const { request } = realStaticAINodeRequest({ structured, toolResult: { toolId: "tool:search.glob", modelText: "No matching paths." } });
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		const result = createAuthoringWaitingResponse(loaded, authoringCaller(request, { channel_id: "flow-1.implement-cli" }));
		expectExportedToolProjection(request, result);
		expect((result.actual_request.input as readonly JsonRecord[]).find((item) => item.kind === "tool_result")?.text).toContain(JSON.stringify(structured));
		request.input.find((item) => item.kind === "tool_result")!.text += "\nNot present in the dispatched request.";
		expectDiagnostic(() => createAuthoringWaitingResponse(loaded, authoringCaller(request, { channel_id: "flow-1.implement-cli" })), "AUTHORING_CALLER_SHAPE");
	});

});

describe("authoring_waiting_response public handoff", () => {
	it("rejects a complete public waiting handoff above the unchanged 2 MiB limit", () => {
		const boundedSchemaText = "d".repeat(60_000);
		const properties = Object.fromEntries(
			Array.from({ length: 18 }, (_, index) => [
				`field_${index}`,
				{ type: "string", description: boundedSchemaText },
			]),
		);
		const toolSpecs: ModelToolSpec[] = [
			{
				id: "tool:file.synthetic-large-schema",
				description: "Exercise the complete public handoff byte ceiling.",
				input_schema: {
					type: "object",
					properties,
				},
				kind: "file",
			},
		];
		const { request } = realStaticAINodeRequest({ toolSpecs });
		const caller = authoringCaller(request, {
			channel_id: "flow-1.implement-cli",
		});
		expect(Buffer.byteLength(JSON.stringify(caller), "utf8")).toBeLessThan(
			DEFAULT_SCENARIO_INPUT_POLICY.max_handoff_bytes,
		);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		const error = expectDiagnostic(
			() => createAuthoringWaitingResponse(loaded, caller),
			"AUTHORING_CALLER_SHAPE",
		);
		expect(error.diagnostics[0]?.message).toContain(
			"normalized public authoring handoff exceeds its byte limit",
		);
	});


});

describe("authoring_waiting_response public handoff", () => {
	it("accepts the real Captain request builder including enumerable undefined optional fields", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		const sessionId = "session-captain-remediation-sensitive";
		const projectRoot = "/temporary/root-remediation-sensitive";
		const ordinaryPrompt = "Build the real Floyd-Warshall Graph.";
		const request = buildCaptainModelRequest(
			{ model: { provider_id: "captain-provider", model_id: "captain-model" } },
			{
				sessionId,
				projectRoot,
				messageText: ordinaryPrompt,
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				requestedBy: {
					actorId: "captain-actor-remediation-sensitive",
					conversationId: "captain-conversation-remediation-sensitive",
					turnId: "captain-turn-remediation-sensitive",
				},
			},
		);
		expect(Object.hasOwn(request, "recording")).toBe(true);
		expect(request.recording).toBeUndefined();

		const result = createAuthoringWaitingResponse(
			loaded,
			authoringCaller(request),
		);

		expect(result.visible_tools.map((tool) => tool.id)).toEqual(
			(request.tools ?? [])
				.map((tool) => tool.id)
				.sort(),
		);
		expect(result.output_contract).toEqual(
			result.actual_request.output_contract,
		);
		expect(result.actual_request).not.toHaveProperty("recording");
		const serialized = JSON.stringify(result);
		expect(serialized).toContain(ordinaryPrompt);
		expect(serialized).not.toContain(sessionId);
		expect(serialized).not.toContain(projectRoot);
	});

	it("rejects a detached plain JSON clone of a real Captain builder request", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);
		const request = buildCaptainModelRequest(
			{ model: { provider_id: "captain-provider", model_id: "captain-model" } },
			{
				sessionId: `session_${"a".repeat(32)}`,
				projectRoot: "/temporary/detached-root-project",
				messageText: "Build the real Floyd-Warshall Graph.",
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				projectContext: {
					title: "Requirements",
					text: "Keep this ordinary project requirement intact.",
				},
				requestedBy: {
					actorId: `actor_${"b".repeat(32)}`,
					conversationId: `conversation_${"c".repeat(32)}`,
					turnId: `turn_${"d".repeat(32)}`,
				},
			},
		);
		const detached = JSON.parse(JSON.stringify(request)) as JsonRecord;

		expectDiagnostic(
			() => createAuthoringWaitingResponse(loaded, authoringCaller(detached)),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("rejects a detached plain JSON clone of a real static AINode builder request", () => {
		const contentRef = `content_${"4".repeat(32)}`;
		const { request } = realStaticAINodeRequest({
			structured: {
				actorId: `actor_${"5".repeat(32)}`,
				safe: "keep",
			},
			includeHistoryAndHandoff: true,
			loadedSkill: {
				contentRef,
				text: "Use the loaded Skill without exposing its reference header.",
			},
		});
		const detached = JSON.parse(JSON.stringify(request)) as JsonRecord;
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(detached, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("rejects an unmarked hand-built request even when its public shape is valid", () => {
		const loaded = parse(baseScenario(), [captainMessage()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(handBuiltModelRequest()),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("brands only in-process waits created from the intact unredacted runtime request", () => {
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);
		const { request } = realStaticAINodeRequest({
			structured: { status: "safe" },
			includeHistoryAndHandoff: true,
		});
		const originalBytes = JSON.stringify(request);
		const prepared = prepareModelRequestForDispatch(request);
		const waitingResponses = [];

		for (const actualRequest of [request, prepared]) {
			const result = createAuthoringWaitingResponse(
				loaded,
				authoringCaller(actualRequest, {
					channel_id: "flow-1.implement-cli",
				}),
			);
			expect(result.status).toBe("authoring_waiting_response");
			waitingResponses.push(result);
		}
		expect(JSON.stringify(request)).toBe(originalBytes);
		expect(JSON.stringify(prepared)).toBe(originalBytes);
		expect(JSON.stringify(prepared)).not.toContain("normalization_authority");

		expect(isAuthenticAuthoringWaitingResponse(waitingResponses[1]!)).toBe(true);
		expect(JSON.stringify(waitingResponses[1]!.actual_request)).toContain(
			"[REDACTED]",
		);
		const detachedWaiting = JSON.parse(
			JSON.stringify(waitingResponses[1]),
		) as (typeof waitingResponses)[number];
		expect(isAuthenticAuthoringWaitingResponse(detachedWaiting)).toBe(false);

		prepared.input.find(
			(item) => item.layer === "node_tasks",
		)!.text = "Changed after dispatch preparation.";
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(prepared, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it.each([
		["deleting one item", (request) => request.input.splice(0, 1)],
		["reordering items", (request) => request.input.reverse()],
		[
			"retitling one item",
			(request) => {
				request.input.find(
					(item) => item.layer === "node_tasks",
				)!.title = "Retitled prompt";
			},
		],
		[
			"rewriting one item",
			(request) => {
				request.input.find(
					(item) => item.layer === "node_tasks",
				)!.text = "Rewritten prompt";
			},
		],
		[
			"detaching one byte-identical item",
			(request) => {
				const index = request.input.findIndex(
					(item) => item.layer === "actor_definition",
				);
				request.input[index] = JSON.parse(JSON.stringify(request.input[index]));
			},
		],
		[
			"changing request provenance",
			(request) => {
				request.provenance = {
					...request.provenance,
					actor_id: `actor_${"9".repeat(32)}`,
				};
			},
		],
		[
			"changing tools",
			(request) => {
				request.tools!.splice(0, 1);
			},
		],
		[
			"changing the output contract",
			(request) => {
				(
					request.output_contract as unknown as JsonRecord
				).result_contract_text = "Changed output contract.";
			},
		],
		[
			"changing inference",
			(request) => {
				(request.inference as unknown as JsonRecord).temperature = 0.9;
			},
		],
		[
			"changing recording metadata",
			(request) => {
				(request.recording as unknown as JsonRecord).request_match_key = "changed";
			},
		],
		[
			"adding a fake public field",
			(request) => {
				(request as unknown as JsonRecord).normalization_authority = "fake";
			},
		],
	] satisfies ReadonlyArray<
		readonly [
			string,
			(
				request: ReturnType<typeof realStaticAINodeRequest>["request"],
			) => unknown,
		]
	>)("rejects whole-request mutation by %s", (ignoredLabel, mutate) => {
		const { request } = realStaticAINodeRequest({
			structured: { status: "safe" },
			includeHistoryAndHandoff: true,
		});
		mutate(request);
		const loaded = parse(authoringScenario(), [captainMessage(), captainResponse()]);

		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					loaded,
					authoringCaller(request, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});

	it("rejects detached Captain and AINode requests after every old shape anchor is removed", () => {
		const captainModelRequest = buildCaptainModelRequest(
			{ model: { provider_id: "captain-provider", model_id: "captain-model" } },
			{
				sessionId: `session_${"1".repeat(32)}`,
				projectRoot: "/temporary/root-anchor-removal",
				messageText: "Build a graph.",
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				requestedBy: { actorId: `actor_${"2".repeat(32)}` },
			},
		);
		const detachedCaptain = JSON.parse(JSON.stringify(captainModelRequest)) as JsonRecord;
		detachedCaptain.input = (detachedCaptain.input as JsonRecord[]).filter(
			(item) => item.title !== "Session and project context",
		);

		const { request: aiNode } = realStaticAINodeRequest({
			structured: { status: "safe" },
			includeHistoryAndHandoff: true,
		});
		const detachedAINode = JSON.parse(JSON.stringify(aiNode)) as JsonRecord;
		detachedAINode.input = (detachedAINode.input as JsonRecord[]).filter(
			(item) =>
				item.layer !== "graph_run_frame" &&
				item.title !== "Owning Actor history" &&
				!String(item.title).startsWith("Tool result followup:"),
		);

		const designSeed = parse(baseScenario(), [captainMessage()]);
		const authoring = parse(authoringScenario(), [
			captainMessage(),
			captainResponse(),
		]);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					designSeed,
					authoringCaller(detachedCaptain),
				),
			"AUTHORING_CALLER_SHAPE",
		);
		expectDiagnostic(
			() =>
				createAuthoringWaitingResponse(
					authoring,
					authoringCaller(detachedAINode, {
						channel_id: "flow-1.implement-cli",
					}),
				),
			"AUTHORING_CALLER_SHAPE",
		);
	});
});

describe("authoring_waiting_response public handoff", () => {
	it("keeps current Captain message text intact while redacting Session and project coordinates", () => {
		const ordinaryMessage = `Keep ordinary Graph revision guidance ${"a".repeat(32)}.`;
		const sessionId = `session_${"c".repeat(32)}`;
		const projectRoot = "/temporary/root-current-request";
		const request = buildCaptainModelRequest(
			{ model: { provider_id: "captain-provider", model_id: "captain-model" } },
			{
				sessionId,
				projectRoot,
				messageText: ordinaryMessage,
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				requestedBy: { actorId: `actor_${"d".repeat(32)}` },
			},
		);
		const result = createAuthoringWaitingResponse(
			parse(baseScenario(), [captainMessage()]),
			authoringCaller(request),
		);
		const serialized = JSON.stringify(result.actual_request);
		expect(serialized).toContain(ordinaryMessage);
		expect(serialized).not.toContain(sessionId);
		expect(serialized).not.toContain(projectRoot);
	});

	it("keeps original Captain and static AINode builder requests immutable while publishing frozen redacted handoffs", () => {
		const captainRequest = buildCaptainModelRequest(
			{ model: { provider_id: "captain-provider", model_id: "captain-model" } },
			{
				sessionId: `session_${"6".repeat(32)}`,
				projectRoot: "/temporary/original-root-project",
				messageText: "Preserve this Captain prompt.",
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				requestedBy: {
					actorId: `actor_${"7".repeat(32)}`,
					conversationId: `conversation_${"8".repeat(32)}`,
					turnId: `turn_${"9".repeat(32)}`,
				},
			},
		);
		const { request: aiNodeRequest, generatedIds } = realStaticAINodeRequest({
			structured: { actorId: `actor_${"a".repeat(32)}`, safe: "keep" },
			includeHistoryAndHandoff: true,
			loadedSkill: {
				contentRef: `content_${"b".repeat(32)}`,
				text: "Preserve this ordinary Skill body.",
			},
		});
		const captainSnapshot = JSON.stringify(captainRequest);
		const aiNodeSnapshot = JSON.stringify(aiNodeRequest);
		const designSeed = parse(baseScenario(), [captainMessage()]);
		const authoring = parse(authoringScenario(), [
			captainMessage(),
			captainResponse(),
		]);

		const captainResult = createAuthoringWaitingResponse(
			designSeed,
			authoringCaller(captainRequest),
		);
		const aiNodeResult = createAuthoringWaitingResponse(
			authoring,
			authoringCaller(aiNodeRequest, {
				channel_id: "flow-1.implement-cli",
			}),
		);

		expect(JSON.stringify(captainRequest)).toBe(captainSnapshot);
		expect(JSON.stringify(aiNodeRequest)).toBe(aiNodeSnapshot);
		expect(JSON.stringify(captainResult)).not.toContain(
			"/temporary/original-root-project",
		);
		for (const generatedId of Object.values(generatedIds)) {
			expect(JSON.stringify(aiNodeResult)).not.toContain(generatedId);
		}
		expect(Object.isFrozen(captainResult.actual_request)).toBe(true);
		expect(Object.isFrozen(aiNodeResult.actual_request)).toBe(true);
		expect(
			Object.isFrozen(
				(aiNodeResult.actual_request.input as readonly JsonRecord[])[0],
			),
		).toBe(true);
	});
});

describe("explicit Captain trigger policy admission", () => {
	it("binds exact input and rejects stale, duplicate, unknown and colliding trigger declarations", () => {
		const input = parse(strictScenario(), [captainMessage(), captainResponse()]);
		const policy = {
			schema_version: 1, input_sha256: triggerSourceInputDigest(input),
			captain_user_turns: [{ source_action_id: "captain-turn-01", message_entry_id: "msg-captain-user-01", conversation_channel: "captain", turn_kind: "user" }],
			inserted_turns: [{ source: "flow_terminal", graph_binding_id: input.scenario.graph_bindings[0]!.binding_id, run_ordinal: 1, conversation_channel: "captain", turn_kind: "notification", handling: "requires_real_response", turn_ordinal: 2 }],
		};
		expect(validateTriggerSourcePolicy(input, policy)).toEqual(policy);
		expect(() => validateTriggerSourcePolicy(input, { ...policy, input_sha256: "0".repeat(64) })).toThrow("exact input");
		expect(() => validateTriggerSourcePolicy(input, { ...policy, captain_user_turns: [...policy.captain_user_turns, ...policy.captain_user_turns] })).toThrow("duplicate");
		expect(() => validateTriggerSourcePolicy(input, { ...policy, captain_user_turns: [] })).toThrow("every Captain user trigger");
		expect(() => validateTriggerSourcePolicy(input, { ...policy, inserted_turns: [...policy.inserted_turns, ...policy.inserted_turns] })).toThrow("duplicate");
		expect(() => validateTriggerSourcePolicy(input, { ...policy, inserted_turns: [{ ...policy.inserted_turns[0], source: "unknown_runtime_notice" }] })).toThrow();
		expect(() => validateTriggerSourcePolicy(input, { ...policy, inserted_turns: [{ ...policy.inserted_turns[0], handling: "end_without_response" }] })).toThrow();
		expect(() => validateTriggerSourcePolicy(input, { ...policy, inserted_turns: [{ ...policy.inserted_turns[0], graph_binding_id: "unknown-graph" }] })).toThrow("undeclared");
		expect(() => validateTriggerSourcePolicy(input, { ...policy, inserted_turns: [{ ...policy.inserted_turns[0], turn_ordinal: 1 }] })).toThrow("collides");
	});
});


describe("rejected Graph create followed by its adjacent captured repair", () => {
 it.each(["authoring", "strict_ready"])("accepts the captured same-turn pair in %s", state => {
  const f=graphRepairBindingFixture();f.definition.input_state=state;
  expect(parse(f.definition,f.entries).scenario.graph_bindings[0]!.source).toEqual(f.source);
 });
 it.each(["not adjacent","different turn","wrong predecessor","uncaptured create","uncaptured update","invalid repaired source"])("rejects %s", fault => {
  const f=graphRepairBindingFixture();
  if(fault==='not adjacent')f.source.call_ordinal=3;
  if(fault==='different turn')f.source.turn_ordinal=2;
  if(fault==='wrong predecessor')f.calls[0]!.tool_id='tool:graph.update';
  if(fault==='uncaptured create')delete f.entries[1]!.captured_response;
  if(fault==='uncaptured update')delete f.entries[2]!.captured_response;
  if(fault==='invalid repaired source')f.calls[1]!.arguments_json.replacements=[{old_text:'not present',new_text:'name:'}];
  expect(()=>parse(f.definition,f.entries)).toThrow();
 });
});
