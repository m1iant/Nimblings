import { buildModelVisibleAbilities } from "../../../../../abilityPolicy";
import { createGraphTemplateCatalog, resolveGraphTemplateReferences } from "../../../../../graphTemplates";
import { introspectionModelInputSchema } from "../../../../../introspection/contract";
import { NIMBLINGS_BASE_PROMPT, NIMBLINGS_BASE_PROMPT_MANIFEST, CAPTAIN_ROLE_OVERLAY, CAPTAIN_GRAPH_AUTHORING_EXAMPLES_PROMPT, CAPTAIN_GRAPH_AUTHORING_PROMPT } from "../../../../../prompts";
import { createIntrospectionToolHandlers } from "../../../../../tools/builtins/introspectionTools";
import { GraphSourceCreateArgsJsonSchema, GraphSourceUpdateArgsJsonSchema, parseGraphSource } from "../../../../../graph/source";
import { createHash } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildCaptainToolRequestSet, createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { invokeCaptainModelToolCall } from "../../../../../server/captain/captainToolBatch";
import { createCaptainGraphToolRuntime } from "../../../../../server/captain/captainGraphToolRegistration";
import {
	buildCaptainModelRequest,
	parseNimblingsPromptIdentityRef,
	CAPTAIN_GRAPH_CREATE_TOOL_ID,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
	CAPTAIN_GRAPH_RESTORE_TOOL_ID,
	CAPTAIN_GRAPH_UPDATE_TOOL_ID,
	validateNimblingsBasePromptIdentityRef,
} from "../../../../../turnLoop";
import { buildContextCompactionRequestFrom } from "../../../../../turnLoop/contextCompaction";
import {
	sortedJson,
	type JsonValue,
	validateJsonSchemaLite,
} from "../../../../../core";
import {
	AuthoredGraphRevisionSchema,
	GraphRestoreArgsJsonSchema,
	GraphRestoreArgsSchema,
} from "../../../../../graph";
import {
	markToolResultBatch,
	getModelInputRecordingNormalizationAuthority,
	prepareModelRequestForDispatch,
	renderToolResultFollowups,
	type ToolResultFollowupSnapshot,
} from "../../../../../modelContext";
import type { ModelToolSpec, ModelRequest } from "../../../../../model";
import { anthropicToolPayloads } from "../../../../../model/providers/anthropic/messagesRequestBody";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiToolPayloads } from "../../../../../model/providers/openai/responsesRequestBody";
import {
	type AnyToolHandler,
	createAgentSpawnToolHandlers,
	createRestartResolveToolHandlers,
	createTeammateToolHandlers,
	createFileSystemToolHandlers,
	createMcpToolHandlers,
	createSkillLoadToolHandlers,
	createSkillResourceReadToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	INTROSPECTION_QUERY_TOOL_ID,
	normalizeToolInputSchema,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { parseDraftGraphStrict as parsePromptExampleDraft } from "../../../../../graph/definition/schema";
import { validateGraphBehavior as validatePromptExampleBehavior } from "../../../../../graph/validation/validate";
import { AuthoredGraphRevisionSchema as PromptExampleRevisionSchema } from "../../../../../graph/definition/schema";
import { outputGuardConfigSchema as promptExampleGuardSchema } from "../../../../../core";
import { compileGraph as compilePromptExample } from "../../../../../graph/compile";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

describe("Captain Agent model request", () => {
	it("preserves arbitrary Graph JSON values through registered Captain requests, provider payloads and dispatch", async () => {
		const graph = createCaptainGraphToolRuntime();
		const persistence = createInMemoryToolInvocationPersistence();
		const service = createToolInvocationService({
			registry: createToolRegistry(graph.capability.handlers ?? []),
			persistence,
		});
		const effectivePolicy = createCaptainEffectivePolicy();
		const toolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy,
			fileSystem: { defaultCwd: "/project" },
		});
		const request = requestFor({
			messageText: "Create the requested Graph.",
			turnId: "turn_json_schema",
			tools: toolSet.modelTools,
		});
		const mappings = createProviderToolMappings(request.tools);
		const index = mappings.entries.findIndex(
			(entry) => entry.tool.id === CAPTAIN_GRAPH_CREATE_TOOL_ID,
		);
		expect(index).toBeGreaterThanOrEqual(0);
		const openai = openAiToolPayloads(mappings)?.[index] as Record<
			string,
			JsonValue
		>;
		const anthropic = anthropicToolPayloads(mappings)?.[index] as Record<
			string,
			JsonValue
		>;
		// The model and the actual dispatch boundary accept the same source-only protocol.
		const offered = [
			service.getSpec(CAPTAIN_GRAPH_CREATE_TOOL_ID)?.input_schema,
			request.tools?.find((tool) => tool.id === CAPTAIN_GRAPH_CREATE_TOOL_ID)
				?.input_schema,
			openai.parameters,
			anthropic.input_schema,
		];
		const values: JsonValue[] = [
			null,
			true,
			2.5,
			"literal",
			[],
			{},
			{ nested: [null, false, 3, 'quoted "text"', [], { values: [1, "two"] }] },
		];
		const dispatched: JsonValue[] = [];
		for (const [ordinal, value] of values.entries()) {
			const revision = graphRevisionWith(
				[
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "work",
						kind: "ToolNode",
						config: { tool_name: "mcp:fixture.any_json", input: value },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				[
					{ edge_id: "start_work", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "work" } },
					{ edge_id: "work_end", kind: "execution", from: { graph_node_id: "work" }, to: { graph_node_id: "end" } },
				],
				[{ name: "data", type: "json", initial: value }],
			);
			// The same values written in a source text reach the revision unchanged.
			const source = `name: JSON values\nexecution_profile: {rerun: safe, recovery: restart, reason: fixture}\nvariables:\n  data: {type: json, initial: ${JSON.stringify(value)}}\nnodes:\n  start_1: {kind: StartNode}\n  work_1: {kind: ToolNode, tool_name: "mcp:fixture.any_json", input: ${JSON.stringify(value)}}\n  end_1: {kind: EndNode}\nedges:\n  start_1 > work_1:\n  work_1 > end_1:\n`;
			for (const schema of offered) {
				expect(schema).toBeDefined();
				expect(validateJsonSchemaLite({ source } as JsonValue, schema ?? false)).toBeNull();
			}
			const fromSource = parseGraphSource(source);
			expect(fromSource.ok && fromSource.revision.draft_graph.contract.variables[0]?.initial).toEqual(value);
			expect(fromSource.ok && (fromSource.revision.draft_graph.nodes[1]?.config as { input?: JsonValue }).input).toEqual(value);
			expect(AuthoredGraphRevisionSchema.safeParse(revision).success).toBe(true);
			const result = await invokeCaptainModelToolCall({
				service,
				toolSet,
				effectivePolicy,
				toolCall: {
					tool_call_id: `json_call_${ordinal}`,
					tool_id: CAPTAIN_GRAPH_CREATE_TOOL_ID,
					arguments_json: { source },
				},
				sessionId: "session_json_schema",
				actorId: "actor_captain",
				conversationId: "conversation_captain",
				turnId: "turn_json_schema",
				modelCallId: `json_model_${ordinal}`,
				graphRuntime: graph.runtime,
				graphExecute: (rawInput) => {
					dispatched.push(rawInput);
					return {
						ok: true,
						summary: "Graph arguments reached execution unchanged.",
					};
				},
				fileSystem: { defaultCwd: "/project" },
			});
			expect(result.result.ok).toBe(true);
			expect(dispatched.at(-1)).toEqual({ source });
		}
		expect(dispatched).toHaveLength(values.length);
		// This exercises the actual Captain dispatch boundary with in-memory persistence;
		// it does not start a Flow or pretend the fixture MCP tool ran.
	});

	it("warns only on five distinct decisions reading an unchanged Graph selection", () => {
		const read = (i: number, args: Record<string, JsonValue> = {}, revision = "p1") => markToolResultBatch({
			toolId: "tool:introspection.graph", ok: true, toolCallId: `call_${i}`,
			toolArguments: { graph_id: "g", view: "structure", ...args },
			structured: { kind: "introspection.result", domain: "graph", view: "structure", snapshot_event_seq: i,
				data: { graph_id: "g", graph_preview_id: revision, nodes: [] } },
		}, `model_${i}`);
		const repeated = Array.from({ length: 5 }, (_, i) => read(i));
		const request = (results: readonly ToolResultFollowupSnapshot[]) => requestFor({ messageText: "Update its prompt", turnId: "turn_repeat", tools: CAPTAIN_GRAPH_MODEL_TOOL_SPECS, toolResultFollowups: results });
		const hint = (results: readonly ToolResultFollowupSnapshot[]) => request(results).input.find(item => item.title === "Runtime read progress warning");
		expect(hint(repeated)?.text).toContain("at least 5");
		expect(hint(repeated)?.role_hint).toBe("user");
		// The reminder is the last input item, after history and tool results, so it never breaks the cached prefix.
		expect(request(repeated).input.at(-1)?.title).toBe("Runtime read progress warning");
		expect(request(repeated).tool_choice).toBeUndefined();
		expect(hint(repeated.slice(0, 4))).toBeUndefined();
		const guided = buildCaptainModelRequest({ model: { provider_id: "fake", model_id: "captain" } }, {
			sessionId: "session_captain", projectRoot: "/project", messageText: "Original task", tools: [],
			requestedBy: { actorId: "captain", conversationId: "c", turnId: "t" },
			continuationHistory: [...repeated.map(toolResult => ({ role: "tool" as const, kind: "tool_result" as const, text: "result", toolResult })), { role: "user", text: "New guidance" }],
		});
		expect(guided.input.some(item => item.title === "Runtime read progress warning")).toBe(false);
		expect(hint([...repeated, read(5, { node_ids: ["new_node"] })])).toBeUndefined();
		expect(hint([...repeated, read(5, {}, "p2")])).toBeUndefined();
		expect(hint([...repeated, markToolResultBatch({ toolId: "tool:graph.update", ok: true, toolArguments: { graph_id: "g" } }, "write"), read(6)])).toBeUndefined();
	});

	it("validates the versioned base prompt bytes and reference provenance", () => {
		expect(sha256(NIMBLINGS_BASE_PROMPT)).toBe(
			NIMBLINGS_BASE_PROMPT_MANIFEST.content_hash,
		);
		expect(NIMBLINGS_BASE_PROMPT_MANIFEST).toEqual({
			prompt_id: "nimblings.base.instructions",
			prompt_version: 35,
			content_hash:
				"f6417ecc2dc0c8e5829494e82cf9a2da705fcef979b513e1a227986f0549e431",
			reference: {
				commit: "7093e8c480715667a5a75b602fd8c9ca2cad1780",
				path: "codex-rs/protocol/src/prompts/base_instructions/default.md",
			},
		});
		expect(() =>
			validateNimblingsBasePromptIdentityRef(
				"prompt:nimblings.base.instructions@10#sha256:0000000000000000000000000000000000000000000000000000000000000000",
			),
		).toThrow("Nimblings base prompt identity reference is invalid.");
		for (const concept of [
			"Workspace: the project directory",
			"Session: one database holding this project's conversations and their history",
			"Turn: one input handled through model calls and tool calls",
			"@scratch/",
			"@run/out/",
			"@run/in/",
			"Use what is already in your context (history, summaries, tool results, delegated agent results) before reading or running anything again",
			"Read or re-check only when something is missing, truncated, contradictory or may have changed, or the user asks for a fresh check",
			"Do not repeat a read that returned the same information",
			"When something fails, read the actual error and fix its cause",
			"Current project files: file.read, search.glob",
			"Do not re-query facts your own tool results already show",
			"A successful write result already confirms the write",
		]) {
			expect(NIMBLINGS_BASE_PROMPT).toContain(concept);
		}
		// The Graph vocabulary is Captain's own: agents that run AINodes never see it.
		for (const captainOnly of ["FlowRun: one execution of a fixed Graph revision; graph.run starts it", "A Session has one active FlowRun at a time and keeps every earlier run", "DecisionNode (chooses a branch)"]) {
			expect(NIMBLINGS_BASE_PROMPT).not.toContain(captainOnly);
			expect(CAPTAIN_ROLE_OVERLAY).toContain(captainOnly);
		}
	});

	it("keeps Introspection usage in its visible tool definition without a repeated context instruction", () => {
		const graphOnly = requestFor({
			messageText: "Create a Graph.",
			turnId: "turn_graph_only_prompt",
			tools: CAPTAIN_GRAPH_MODEL_TOOL_SPECS.slice(0, 1),
		});
		const introspectionVisible = requestFor({
			messageText: "Recall the latest FlowRun.",
			turnId: "turn_introspection_prompt",
			tools: [
				{
					id: "tool:introspection.query",
					display_name: "Introspection",
					description: "Read recorded runtime evidence.",
					input_schema: { type: "object" },
					kind: "builtin",
				},
			],
		});

		expect(graphOnly.input.map((item) => item.title)).not.toContain(
			"Introspection rule",
		);
		expect(introspectionVisible.input.map((item) => item.title)).not.toContain(
			"Introspection rule",
		);
		expect(introspectionVisible.tools?.[0]?.description).toContain("One run's execution: introspection.flow");
		expect(introspectionVisible.input.some((item) => item.text.includes("Flow-scoped lists need filter.flow_run_id"))).toBe(false);
	});

	it("uses the shared structured tool-result renderer across Captain dispatch", () => {
		const followup: ToolResultFollowupSnapshot = {
			toolCallId: "call_captain_graph_create",
			toolId: CAPTAIN_GRAPH_CREATE_TOOL_ID,
			ok: true,
			summary: "Created the requested Graph preview.",
			modelText: "The Graph preview is ready.",
			structured: {
				kind: "graph.create",
				graph_id: "graph_actual",
				graph_preview_id: "graph_preview_actual",
				preview_hash: "preview_hash_actual",
			},
			contentRefs: ["content_graph_preview"],
			toolArguments: {
				revision: graphRevision({ kind: "execution", edge_id: "edge-start-end", from: { graph_node_id: "start" }, to: { graph_node_id: "end" } }),
			},
			providerMetadata: {
				provider_tool_name: "graph_create",
				provider_call_id: "provider_call_captain_graph_create",
			},
		};
		const request = requestFor({
			messageText: "Create the Graph.",
			turnId: "turn_captain_graph_followup",
			tools: [],
			toolResultFollowups: [followup],
		});
		const expected = renderToolResultFollowups([followup])[0]!;
		const item = request.input.find(
			(candidate) => candidate.kind === "tool_result",
		);

		expect(item).toEqual(expected);
		expect(item?.tool_result).toBe(followup);
		expect(item).toMatchObject({
			kind: "tool_result",
			role_hint: "tool",
			layer: "owning_actor_history",
			title: `Tool result followup: ${CAPTAIN_GRAPH_CREATE_TOOL_ID}`,
			text: [
				`Tool: ${CAPTAIN_GRAPH_CREATE_TOOL_ID}`,
				"Tool call id: call_captain_graph_create",
				"ok: true",
				"Summary: Created the requested Graph preview.",
				`Structured: ${JSON.stringify(followup.structured)}`,
				"Content refs: content_graph_preview",
				"Model text:\nThe Graph preview is ready.",
			].join("\n"),
			provenance: { component: "llm-context" },
			priority: 5,
		});
		const authority = getModelInputRecordingNormalizationAuthority(item!);
		expect(authority).toMatchObject({ source: "llm_context_builder" });
		expect(
			authority?.text_spans.map((span) =>
				item!.text.slice(span.start, span.end),
			),
		).toEqual(["call_captain_graph_create", "content_graph_preview"]);

		const dispatched = prepareModelRequestForDispatch(request);
		const dispatchedItem = dispatched.input.find(
			(candidate) => candidate.kind === "tool_result",
		)!;
		expect(dispatchedItem).toEqual(item);
		expect(dispatchedItem.tool_result).toEqual(followup);
		expect(
			getModelInputRecordingNormalizationAuthority(dispatchedItem),
		).toEqual(authority);

		const malformedRequests = [
			(request: ModelRequest) => {
				request.input.find(
					(candidate) => candidate.kind === "tool_result",
				)!.text = followup.modelText!;
			},
			(request: ModelRequest) => {
				const result = request.input.find(
					(candidate) => candidate.kind === "tool_result",
				)!;
				result.text = result.text.replace(
					"Structured: ",
					"Structured result: ",
				);
			},
			(request: ModelRequest) => {
				const index = request.input.findIndex(
					(candidate) => candidate.kind === "tool_result",
				);
				request.input[index] = { ...request.input[index]! };
			},
			(request: ModelRequest) => {
				request.input.find((candidate) => candidate.kind === "tool_result")!
					.tool_result!.structured = {
					kind: "graph.create",
					graph_id: "drift",
				};
			},
		];
		for (const mutate of malformedRequests) {
			const malformed = requestFor({
				messageText: "Create the Graph.",
				turnId: "turn_captain_graph_followup",
				tools: [],
				toolResultFollowups: [followup],
			});
			mutate(malformed);
			expect(() => prepareModelRequestForDispatch(malformed)).toThrow(
				/normalization authorization is invalid/u,
			);
		}
	});

	it("keeps histories beyond sixteen messages and builds the checkpoint request from the normal request", () => {
		const history = Array.from({ length: 20 }, (_, index) => ({
			role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
			text: `Earlier message ${index + 1}`,
			itemId: `conversation_item_${index + 1}`,
		}));
		const requestedBy = {
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_current",
		};
		const request = buildCaptainModelRequest(
			{ model: { provider_id: "fake", model_id: "captain" } },
			{
				sessionId: "session_test",
				projectRoot: "/workspace",
				messageText: "Current request",
				messageItemId: "conversation_item_current",
				history,
				tools: [],
				requestedBy,
			},
		);
		const owningHistory = request.input.filter(
			(item) => item.layer === "owning_actor_history",
		);
		expect(owningHistory).toHaveLength(21);
		expect(owningHistory[0]?.text).toBe("Earlier message 1");
		expect(owningHistory.at(-2)?.text).toBe("Earlier message 20");

		// The normal request unchanged, its tools kept in view but not callable, then the checkpoint ask.
		const compaction = buildContextCompactionRequestFrom(request);
		expect(compaction.tool_choice).toBe("none");
		expect(compaction.input.slice(0, -1)).toEqual(request.input);
		expect(compaction.input.at(-1)).toMatchObject({ role_hint: "user", title: "Context checkpoint request" });
		expect(compaction.input.at(-1)?.text).toContain("Later statements override conflicting earlier ones");
	});

	it("keeps every text of a Captain request within the 64 KiB a Scenario request text may hold", () => {
		const request = requestFor({ messageText: "Build a Graph.", turnId: "turn_captain_size", tools: [] });
		const sizes = request.input.map((item) => ({ title: item.title, bytes: Buffer.byteLength(item.text ?? "", "utf8") }));
		expect(sizes.filter((item) => item.bytes > 64 * 1024)).toEqual([]);
		expect(sizes.map((item) => item.title)).toEqual(expect.arrayContaining(["Graph authoring rules", "Graph authoring examples and protocol"]));
	});

	it("snapshots the exact full-policy serialized request and registered tool schemas", () => {
		const service = captainToolFixtureService();
		const toolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: createCaptainEffectivePolicy(),
			fileSystem: { defaultCwd: "/project" },
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_captain_full",
		});
		const request = requestFor({
			messageText: "Read the project note and fix it directly.",
			turnId: "turn_captain_full",
			tools: toolSet.modelTools,
		});
		assertRegisteredVisibleDispatchableParity(service, toolSet, request);
		assertExactProductionSchemas(service, request);

		expect(requestSnapshot(request)).toMatchInlineSnapshot(`
			{
			  "base_count": 1,
			  "instruction_order": [
			    "Nimblings base instructions",
			    "Captain role overlay",
			    "Runtime notices",
			    "Graph authoring rules",
			    "Graph authoring examples and protocol",
			    "Session and project context",
			    "Current user message",
			  ],
			  "overlay_count": 1,
			  "prompt_identity": {
			    "content_hash": "f6417ecc2dc0c8e5829494e82cf9a2da705fcef979b513e1a227986f0549e431",
			    "prompt_id": "nimblings.base.instructions",
			    "prompt_version": 35,
			  },
			  "prompt_identity_ref": "prompt:nimblings.base.instructions@35#sha256:f6417ecc2dc0c8e5829494e82cf9a2da705fcef979b513e1a227986f0549e431",
			  "request_keys": [
			    "input",
			    "limits",
			    "model",
			    "output_contract",
			    "provenance",
			    "recording",
			    "tools",
			  ],
			  "tools": [
			    {
			      "description": "Echo one fixture value through MCP.",
			      "id": "mcp:fixture.echo",
			      "schema_sha256": "12ed9447fbbb261381b19f521a226cefef9dd3f6250b42a14873a051886c18e7",
			    },
			    {
			      "description": "Delegate an independent, end-to-end scoped task (child does not see your history: pass governing requirements, exclusive write scope—reserving shared index/router files for integration—concise path:line anchors, and required checks; send delta-only when continuing a Teammate; never paste whole files). Parallel execution: a response calling agent.spawn must contain ONLY agent.spawn calls (one or several; put other tools in a separate response) and the batch is atomic (if any call is invalid, none starts). Foreground (default) blocks until every foreground spawn in that response finishes. Whenever 2+ independent owners are ready outside a Graph (with no FlowRun active), ALWAYS pass mode "background" on the first N-1 agent.spawn calls (each returns immediately so the next starts right away instead of serializing) and pass mode "foreground" on the final independent owner (or mode "background" on all if you also have disjoint local work or owe an early reply, then proceed without polling or touching their files). Never block on a solo foreground spawn while another ready independent owner is unlaunched. Target selection: omit target (or target.kind: new) with a 2-6 word single-line title for a new Nimbling—reserved for independent multi-step deliverables, high-noise log/search funnels, or background sidecars (never microtasks or tightly coupled shared-state edits); use target.kind: teammate (ID from the Project Teammate catalog directly) for a substantial matching task decided before deep-reading target files, unless asked to do it directly or you already read the files with only a small fix left; use target.kind: agent to continue an Agent you already started. New ordinary Agents are not available. For a new Teammate role, first read teammate.list {view: icons}, choose the meaning that fits the role, and pass it as ui.icon_meaning to teammate.create before spawning target.kind: teammate; the program picks an avatar that no other Teammate uses. Reuse the saved icon for existing Teammates; change it intentionally with teammate.update. Nimbling images are assigned automatically by the program: never supply an icon or try to use a reserved Nimbling image for a Teammate. Omit requested_ability_policy by default (the child inherits the allowed parent and Teammate abilities); supply it only to narrow scope, never to widen it, and then also say the limits in the prompt: they are checked when a call is made, and a Teammate is still shown its usual tools. If supplied, id is required; file allow accepts "*" or an array such as ["README.md","docs/**","*.md"], file deny accepts an array such as ["secrets/**"]; a bare "**" is invalid. Background is available only to Captain and to a named Teammate in its own chat with no FlowRun running; either may start a new Nimbling, give a task to a Teammate, or continue an Agent it started (the same target rules as in the foreground). Everywhere else (inside a graph node, a Nimbling, a Teammate while a FlowRun is running) a background call is refused when it is made and nothing starts: use mode "foreground" (or omit it) and emit all independent tasks in the same response to run them concurrently. During an AINode task a Teammate cannot delegate to another Teammate with agent.spawn, even in the foreground. Do the work yourself or omit target to start a foreground Nimbling. A Teammate keeps one Conversation for the whole Session and works on one task at a time: a task for a busy Teammate waits behind its current work. A Teammate cannot take a task from itself, or from work it is itself waiting on (that would wait forever); do that part yourself.",
			      "id": "tool:agent.spawn",
			      "schema_sha256": "398f7f479950a3bb150bf37f88196a915c694e66736704acb135d6f97f408f67",
			    },
			    {
			      "description": "Copy verified original bytes from a Session artifact_id to a project path, @scratch/ for shell.exec, or @run/out/ in a node. Creates directories by default. Set overwrite=true only when replacement is intended.",
			      "id": "tool:attachment.export",
			      "schema_sha256": "c318f9917532266396c14b780739743d2e6142dada19f439b3cf31e20456f2e8",
			    },
			    {
			      "description": "Find available or missing Session attachments by filename substring, MIME prefix, source or conversation. Newest first. Use source=generated to include image.read snapshots.",
			      "id": "tool:attachment.list",
			      "schema_sha256": "887b575fdd79cf14bdfa3acc67c940b770790973986301bdb968b68a22bc3710",
			    },
			    {
			      "description": "Provide artifact_id or path (with optional cwd). Read UTF-8 text, capped at 64 KiB and 2000 lines per read even if larger limits are requested. Accepts project paths, @scratch/, @run/in/, @run/out/, and any temporary read-only output_spill_path returned by shell.exec. start_line is 1-based. For missing bytes, pass the returned continuation start_byte and expected_sha256 together, without start_line; changed sources reject stale cursors.",
			      "id": "tool:file.read",
			      "schema_sha256": "d7c995379a1f6efcbf57dd7aea3e1b20d50b322cab872853f7caf1596e771274",
			    },
			    {
			      "description": "Apply literal replacements to an existing UTF-8 file in the project or under @scratch/ or @run/out/ (@run/in/ and .nimblings/ cannot be written) in array order. Each old_text must match exactly one place in the current file unless replace_all is true (then every occurrence changes); include enough surrounding text to make it unique.",
			      "id": "tool:file.update",
			      "schema_sha256": "1f05adce1e20ec3fddcab846db01d4a3fb0a21250a1f32f71b1da3df55f9f224",
			    },
			    {
			      "description": "Create or fully replace a UTF-8 file in the project or under @scratch/ or @run/out/ (@run/in/ and .nimblings/ cannot be written). overwrite defaults to true and create_dirs to false. Use update for targeted changes; expected_sha256 can require a known current hash.",
			      "id": "tool:file.write",
			      "schema_sha256": "e9fda63c80bb6bc73283ff399afa32a5e9cce2714790fa0038609060049c6b2c",
			    },
			    {
			      "description": "Create a new Graph from its whole source in the Graph source format (YAML), following the Graph authoring rules. An edge is an execution handoff; use an empty value or {input: name}, with a condition on DecisionNode outcomes. A rejected source saves nothing and returns the line of each problem and a rejected_invocation_id: fix it with graph.update {base: <that ID>, replacements} instead of resending the source. Saving does not run the Graph.",
			      "id": "tool:graph.create",
			      "schema_sha256": "1de9d4eb2c94a5c42c20ca3e2b10444de28286290fdea72c63cd5395a99e2946",
			    },
			    {
			      "description": "Copy an exact earlier revision of this Graph into a new latest Preview, using the current and source Preview IDs and hashes. Does not run the Graph.",
			      "id": "tool:graph.restore",
			      "schema_sha256": "9fb6a9c952d9c3e16836e852dec6674f487935b9025329faed8628d277505d29",
			    },
			    {
			      "description": "Run a Graph of this Session. By default (mode "foreground") the call waits for that FlowRun; with mode "background" it starts the FlowRun and returns at once with its flow_run_id, does not wait, and the FlowRun's result reaches you as a runtime notice when it ends (not a new instruction): do not poll it, and you may end your Turn. Use background for a run expected to take long. A foreground call returns with the terminal result (succeeded, failed, cancelled or interrupted). A node failure, a question to the user or a slow check in the middle of the FlowRun does not end the call: read them on the FlowRun page or with introspection. It returns early, with execution_phase "execution" and wake_reason "runtime_notice", only when a runtime notice needs you (an Agent you started in the background finished, or a background command you started ended): the FlowRun still runs and its end will be reported to you as a notice, so you do not need to wait for it again. With delivery_target turn the notice reaches you before your next model request; with captain_queue it is queued for Captain and starts its own Turn after this one, so you may end this Turn to handle it first. To report progress to the user while you wait, set a reminder first with captain.reminder_set: when it arrives, this call returns early (wake_reason runtime_notice) and you report. The call stays pending while the FlowRun is paused or waiting for input with nothing new to report. To run the revision just created or repaired, pass graph_id with its returned graph_preview_id and preview_hash. To run a saved revision pass graph_id with graph_version_id, or graph_id alone for the selected revision; do not mix the two forms. Optional continue_from_node_run_id continues an ended Run of this Graph from that attempt instead of starting over: earlier successful attempts are kept and variables start at the values they held there. Optional initial_variables overrides declared Graph Variables for this Run only; unnamed variables keep their declared initial value (or, when continuing, the earlier value). If another FlowRun is active, a Teammate the Graph binds is busy, or the Session cannot start a Run now (it is paused, a Kill is under way, or the FlowRun queue is held or already has a Run waiting), the call is refused with the reason: nothing starts and nothing is queued for later, so report it, or set a reminder and call again once it has cleared. Earlier runs are preserved. The user may move a foreground call to the background from its row on the page: it then returns at once with moved_to_background true and mode "background" (not a failure); the FlowRun keeps running, its end reaches you as a runtime notice, and what to do next, and whether to end your Turn, is up to you. A cancelled or interrupted result is something to report, not a reason to repair or restart.",
			      "id": "tool:graph.run",
			      "schema_sha256": "5321e198926ffd75d99a50f2c708b11e91f92a96606f0371001e9dc3531e00e2",
			    },
			    {
			      "description": "Delete an existing project Graph template by id when requested. Built-in templates are read-only. Saved Graph snapshots retain their frozen templates.",
			      "id": "tool:graph.template.delete",
			      "schema_sha256": "1b214a9930c123b09a0e917260c1e43a3f7c647167b78af1daa522c08a9a732f",
			    },
			    {
			      "description": "Read a template's guide and parameters by id or id@version. include_source adds fragment YAML. Use templates: {alias: {from: id}} with uses to instantiate it; the server expands and freezes it. Guidance-only entries cannot be instantiated.",
			      "id": "tool:graph.template.get",
			      "schema_sha256": "8210c85ee72ccd456e6ebcee8d550cfbf06dab3ce192e65780718c4c3a37398d",
			    },
			    {
			      "description": "Find optional reusable Graph fragments. query matches id/title/tags, then summary/use_when; omit to list. Returns brief metadata and content versions, no bodies.",
			      "id": "tool:graph.template.list",
			      "schema_sha256": "61f875dba9c04b835ff0788a1fdf91449dad5266c1b4613eb7fd152a0b41690f",
			    },
			    {
			      "description": "Save a reusable fragment to this project's .nimblings/graphTemplates. Supply parameterized variables/nodes/edges, declared params and applicability metadata; no StartNode/EndNode. Existing ids are never overwritten. origin records provenance only; it does not extract or parameterize nodes.",
			      "id": "tool:graph.template.save",
			      "schema_sha256": "43dc7f646095d970d947b2fdac9d2e0ac06c2d40c054c4cc9435a5c68a938833",
			    },
			    {
			      "description": "Replace an existing project Graph template by id. Supply the complete parameterized fragment and metadata as for graph.template.save. Built-in templates are read-only.",
			      "id": "tool:graph.template.update",
			      "schema_sha256": "43dc7f646095d970d947b2fdac9d2e0ac06c2d40c054c4cc9435a5c68a938833",
			    },
			    {
			      "description": "Change a Graph's source: base is the Graph's latest graph_preview_id, or the rejected_invocation_id of a rejected candidate to fix. replacements change the base's source text in order, all or nothing, each old_text copied exactly and occurring once (adding, deleting or rewiring nodes is editing their lines and edge lines); source replaces the whole text instead. The result is parsed and compiled like a new source and saved as the next revision (a fixed candidate as the create or update it was). A base that is no longer the latest is rejected. Saving does not run the Graph.",
			      "id": "tool:graph.update",
			      "schema_sha256": "e6b094d9fa40936ef83fd810d8c61948ccd0b832e07c558cf1acd4d3e95f275d",
			    },
			    {
			      "description": "Provide artifact_id or path (with optional cwd). Look at a PNG, JPEG or WebP image file in the workspace or managed paths (@scratch/, @run/in/, @run/out/), such as a photo, chart or screenshot you saved: the real pixels are attached to this tool result for you to inspect. One image per call; call again for each further image. Relative paths resolve against cwd (default: the project root). Limits: 20 MiB, 8192 pixels per side, 32 million pixels; the image is not resized. To check a web page, save a screenshot first, then read it. Reading succeeds only when the current model accepts images.",
			      "id": "tool:image.read",
			      "schema_sha256": "310b175b9d5b2fa5b464c827b08c5cf135cc5855a8ad42cc45caaacc9cb0fe16",
			    },
			    {
			      "description": "Inspect one recorded FlowRun. Views: summary (status and recovery), nodes, results, guards, policies, typescript, variables, inputs, outputs (what was actually published), events. Pass flow_run_id; Captain has no current selector. Lists return compact summaries with exact IDs; pass an ID plus field to read recorded content. Use it for run facts that are not already in your context, such as a run you did not start, a run finished in an earlier Turn, or the published output body of a run whose graph.run result gave you only status and IDs. grep matches the lines a read shows, not raw JSON: line reads and grep show a non-string value as YAML (a whole value is returned as indented JSON), so string lines carry YAML indentation, a "key: " prefix or quotes. Do not rely on ^ or $ for where an original line starts or ends, and treat a hit's leading spaces as layout. For a string's exact lines, select it with read.json_pointer; there ^ and $ work. Parameters by view (* required, a|b* requires at least one; grep and max_output_tokens everywhere): summary(flow_run_id); nodes(flow_run_id, filter); results(flow_run_id, filter, result_id, field=value, read); guards(flow_run_id, filter, check_id, phase, field=result|definition, read); policies(flow_run_id, filter, decision_id, field=detail, read); typescript(flow_run_id, filter, execution_id, field=input|result|diagnostics|code, read); variables(flow_run_id, names, field=value, read); inputs(flow_run_id, filter, request_id, field=question|answer, read); outputs(flow_run_id, filter, output_id, field=value, read); events(flow_run_id, filter).",
			      "id": "tool:introspection.flow",
			      "schema_sha256": "76045c42f42b5b7d070f5ecdf005a100dda31142574ac9b2f4012d2a75b05353",
			    },
			    {
			      "description": "Read Graph definitions recorded in the Session database. Views: list (names, IDs, revision counts), summary (one revision), structure (nodes and edges with their exact node ids), nodes (selected node_ids with fields such as prompt, code, guards, config), variables (names, types, initial values), program (the saved definition JSON of an exact revision; select a part with read.json_pointer such as /contract or /nodes/0, list entries with sizes with read.depth 1, or page with read.start_char and max_chars), source (the Graph source text that graph.update replacements edit; read lines with read.start_line and max_lines or search it with grep, and copy old_text from it). Order: structure or variables first and copy the exact ids and names from that result, then nodes or program for bodies; a body read larger than max_output_tokens fails and says how to split it. Read-only. Use it when a definition you need is not already in your context. Run history belongs to introspection.flow; conversations and tool calls to introspection.query. grep matches the lines a read shows, not raw JSON: line reads and grep show a non-string value as YAML (a whole value is returned as indented JSON), so string lines carry YAML indentation, a "key: " prefix or quotes. Do not rely on ^ or $ for where an original line starts or ends, and treat a hit's leading spaces as layout. For a string's exact lines, select it with read.json_pointer; there ^ and $ work. Parameters by view (* required, a|b* requires at least one; grep and max_output_tokens everywhere): list(name); summary(graph_id*, graph_preview_id, graph_version_id, include_hashes); structure(graph_id*, graph_preview_id, graph_version_id, include_hashes, node_ids, node_type, name); nodes(graph_id*, graph_preview_id, graph_version_id, include_hashes, node_ids*, fields, read); variables(graph_id*, graph_preview_id, graph_version_id, include_hashes, names, field=definition|initial_value, read); program(graph_id*, graph_preview_id, graph_version_id, include_hashes, read); source(graph_id*, graph_preview_id, graph_version_id, include_hashes, read).",
			      "id": "tool:introspection.graph",
			      "schema_sha256": "90d37d06ef857e5ae2605a4a8b91161a1ac1999e5e2474266bf76e2a5190665a",
			    },
			    {
			      "description": "Compact orientation only. Sections: workspace (project root), session (identity and counts), self (your Actor, Conversation, Turn and FlowRun IDs), activity (active and recent FlowRuns and operations, not totals). Use it to find a missing ID, the workspace location or Session counts, then query precisely with introspection.graph, flow or query. Not a routine first step.",
			      "id": "tool:introspection.overview",
			      "schema_sha256": "accbdde7575efe68fb463ce1e5254b3feed03b9008fdf04289df62b49753a2f2",
			    },
			    {
			      "description": "Inspect recorded runtime history: conversations, turns, messages, tools (all tools invoked in this Session), models, context, agents, spawns, operations, events. Filter by known IDs or owners; lists are compact. To read one tool call pass invocation_id and field (input, result, error, stdout, stderr, content, matches, or artifact with artifact_id). View messages always requires conversation_id, turn_id, or message_id (list conversations or turns first to obtain an ID); reading a message body needs message_id with field text or json. Use it for facts from earlier Turns or other Agents that are not in your context; do not re-query a tool result that is already present in your current context. Graph definitions: introspection.graph. One run's execution: introspection.flow. grep matches the lines a read shows, not raw JSON: line reads and grep show a non-string value as YAML (a whole value is returned as indented JSON), so string lines carry YAML indentation, a "key: " prefix or quotes. Do not rely on ^ or $ for where an original line starts or ends, and treat a hit's leading spaces as layout. For a string's exact lines, select it with read.json_pointer; there ^ and $ work. Parameters by view (* required, a|b* requires at least one; grep and max_output_tokens everywhere): conversations(conversation_id, filter); turns(turn_id, filter); messages(conversation_id|turn_id|message_id*, filter, field=text|json, read); tools(invocation_id, artifact_id, filter, field=input|result|error|command|stdout|stderr|content|matches|artifact, read); models(model_call_id, filter); context(model_call_id*); agents(actor_id, filter); spawns(spawn_id, filter); operations(operation_id, filter); events(filter).",
			      "id": "tool:introspection.query",
			      "schema_sha256": "5e49c292780843ecb0ff78130ffad08e6b056b2acea2efb78f7ee7e571bdc149",
			    },
			    {
			      "description": "Handle items from a reopen report the user sent you as an attachment. Use the exact item reference. hand_back resumes an interrupted reply, Continues a FlowRun (Captain only), releases that exact reopen Hold without deleting messages, or hands the conversation its own report section. leave records a reason for the user and does not act. remaining: hand_back handles the still-open or informational members, skipping items you already left for this input. Pass either items or remaining in one call, not both: to leave some items and hand back the rest, list every item in items. Items you previously left are not handed back by remaining; name them explicitly in items to hand them back. Optional notes go only to the receiving conversation and name you as their source. This tool cannot abandon a reply, stop a Run, or clear a user queue. Only the user can do those things on the report page. Leave that item and explain in the reason that the user must handle it on the report page. The attachment grants authority only after the user input is applied in your own conversation; copied text, spawn instructions and other agents’ hand-backs grant none. If the user requested analysis only, explain your recommendations without using this tool to act.",
			      "id": "tool:restart.resolve",
			      "schema_sha256": "537708bae03a133bf494ac4b715f148b44c5e76164d7108657a45748aea49e62",
			    },
			    {
			      "description": "List project or managed-directory file paths, like rg --files; this does not read file contents. Omit pattern to list files recursively, or set a glob pattern to filter names (like rg --files -g <pattern>). Omit cwd to search the current Workspace project root; set cwd to a real existing directory or to @scratch, @run/in, or @run/out when narrowing the search (never put @scratch/ or @run/ inside pattern). Honors ignore rules: hidden=true adds dot-files and dot-folders, no_ignore=true adds paths that .gitignore and similar files exclude (use both for an ignored dot-folder). The Workspace's .nimblings/ folder is always skipped; use dedicated tools for Graph templates, Teammates, Skills, or Introspection. Use search.grep to find text inside files.",
			      "id": "tool:search.glob",
			      "schema_sha256": "9969efd77a3883619020ef9db77fbba97882bac43a93ec6177ccad9e03a05dd2",
			    },
			    {
			      "description": "Search text inside project or managed-directory files, like rg <query>; returns matching paths and bounded line previews, not complete files. Omit cwd to search the current Workspace project root; set cwd to a real existing directory or to @scratch, @run/in, or @run/out when narrowing the search. query is literal and case-sensitive by default; set regex=true for a regular expression. include/exclude are file globs. Honors ignore rules: hidden=true adds dot-files and dot-folders, no_ignore=true adds paths that .gitignore and similar files exclude (use both for an ignored dot-folder). The Workspace's .nimblings/ folder is always skipped; use dedicated tools for Graph templates, Teammates, Skills, or Introspection. Use search.glob to list file paths and file.read for the ranges needed by the task.",
			      "id": "tool:search.grep",
			      "schema_sha256": "931d6724e4b4abb2a639ded7bb34649888b2f6cded610419fea1c1452d406ceb",
			    },
			    {
			      "description": "Run a deterministic v1 shell fixture. Foreground mode returns bounded stdout/stderr previews; background mode returns a managed process_ref fixture. This phase does not start OS processes.",
			      "id": "tool:shell.exec",
			      "schema_sha256": "3a2f8d8b7043a196a1be9befd24d4f9c4056aeb27cbff9cbe7e07cc3d76fb6b4",
			    },
			    {
			      "description": "Load full instructions for one visible Skill by catalog name. Reuse current loaded instructions. Resources are not auto-loaded and scripts are not executed.",
			      "id": "tool:skill.load",
			      "schema_sha256": "2417e41da57fde0f759613148d396a5b01872f0f0c4f9bfca6b38670a1b06ac2",
			    },
			    {
			      "description": "Read one Skill resource by name and path relative to that Skill, without executing scripts. expected_content_hash checks the resource hash, not the Skill instructions hash.",
			      "id": "tool:skill.resource.read",
			      "schema_sha256": "abb7fc47ad00ff6d94403de968d16648fb987d35c0b8cdcf35fe7b468c5428fa",
			    },
			    {
			      "description": "Create a reusable file-backed Teammate definition. Read teammate.list {view: icons}, choose the meaning that fits the role and pass its id as ui.icon_meaning; the program picks an avatar of that meaning that no other Teammate shows and saves it. This does not start an Agent; use agent.spawn for execution.",
			      "id": "tool:teammate.create",
			      "schema_sha256": "b310d1e1245dac2b36356228454679177e24883802667e63bc0fee0853bc965c",
			    },
			    {
			      "description": "Delete the file-backed Teammate definition identified by id. This removes a definition, not a running Agent.",
			      "id": "tool:teammate.delete",
			      "schema_sha256": "0906eeab5f093ab88f3a84df8085c1e8d61fdf034f23478ad2b437e6d0290fec",
			    },
			    {
			      "description": "List file-backed project Teammate definitions with ID, name, description, tags and saved ui icons. Set view: icons to read the built-in avatar meanings (src/teammateIcons/teammate-icons.json): each meaning with its avatars and the Teammate IDs already showing each one (used_by), plus reserved Nimbling images.",
			      "id": "tool:teammate.list",
			      "schema_sha256": "0c4a2cf45ef02a5c9ff907ab467c13dce5279560f0e7150d37e0a6717ec848c3",
			    },
			    {
			      "description": "Reload Teammate Registry definitions and diagnostics after external file edits. mode defaults to read_only_diagnostics.",
			      "id": "tool:teammate.refresh",
			      "schema_sha256": "2c56ece824eff86aa90a026ebe79d9b027271907e549699b4ca0e1b46bf0bded",
			    },
			    {
			      "description": "Update the file-backed Teammate identified by id; put only intended changes inside patch. patch.ui.icon_meaning keeps the current avatar if it has that meaning and no other Teammate shows it, otherwise the program picks a new one; patch.ui.color changes only the color.",
			      "id": "tool:teammate.update",
			      "schema_sha256": "47dd4193f83ee46aa17a386ab6286ebba229f0d3aeb5f7fe296d1b0ebf0053ea",
			    },
			  ],
			}
		`);
	});

	it("snapshots the exact restricted-policy serialized request and removes denied tools", () => {
		const service = captainToolFixtureService();
		const toolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: createCaptainEffectivePolicy({
				id: "policy_captain_restricted",
				profile: "custom",
				source: { kind: "session", ref: "restricted-test" },
				tools: {
					toolIds: {
						allow: [
							"tool:file.read",
							CAPTAIN_GRAPH_CREATE_TOOL_ID,
							"tool:introspection.query",
						],
					},
					toolTags: { allow: "*" },
					mutating: "allow",
				},
			}),
			fileSystem: { defaultCwd: "/project" },
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_captain_restricted",
		});
		const request = requestFor({
			messageText: "Inspect the note without changing it.",
			turnId: "turn_captain_restricted",
			tools: toolSet.modelTools,
		});
		assertRegisteredVisibleDispatchableParity(service, toolSet, request, [
			"tool:file.read",
			CAPTAIN_GRAPH_CREATE_TOOL_ID,
			"tool:introspection.query",
		]);
		assertExactProductionSchemas(service, request);

		expect([...toolSet.visibleToolIds]).toEqual([
			"tool:file.read",
			CAPTAIN_GRAPH_CREATE_TOOL_ID,
			"tool:introspection.query",
		]);
		expect(requestSnapshot(request)).toMatchInlineSnapshot(`
			{
			  "base_count": 1,
			  "instruction_order": [
			    "Nimblings base instructions",
			    "Captain role overlay",
			    "Runtime notices",
			    "Graph authoring rules",
			    "Graph authoring examples and protocol",
			    "Session and project context",
			    "Current user message",
			  ],
			  "overlay_count": 1,
			  "prompt_identity": {
			    "content_hash": "f6417ecc2dc0c8e5829494e82cf9a2da705fcef979b513e1a227986f0549e431",
			    "prompt_id": "nimblings.base.instructions",
			    "prompt_version": 35,
			  },
			  "prompt_identity_ref": "prompt:nimblings.base.instructions@35#sha256:f6417ecc2dc0c8e5829494e82cf9a2da705fcef979b513e1a227986f0549e431",
			  "request_keys": [
			    "input",
			    "limits",
			    "model",
			    "output_contract",
			    "provenance",
			    "recording",
			    "tools",
			  ],
			  "tools": [
			    {
			      "description": "Provide artifact_id or path (with optional cwd). Read UTF-8 text, capped at 64 KiB and 2000 lines per read even if larger limits are requested. Accepts project paths, @scratch/, @run/in/, @run/out/, and any temporary read-only output_spill_path returned by shell.exec. start_line is 1-based. For missing bytes, pass the returned continuation start_byte and expected_sha256 together, without start_line; changed sources reject stale cursors.",
			      "id": "tool:file.read",
			      "schema_sha256": "d7c995379a1f6efcbf57dd7aea3e1b20d50b322cab872853f7caf1596e771274",
			    },
			    {
			      "description": "Create a new Graph from its whole source in the Graph source format (YAML), following the Graph authoring rules. An edge is an execution handoff; use an empty value or {input: name}, with a condition on DecisionNode outcomes. A rejected source saves nothing and returns the line of each problem and a rejected_invocation_id: fix it with graph.update {base: <that ID>, replacements} instead of resending the source. Saving does not run the Graph.",
			      "id": "tool:graph.create",
			      "schema_sha256": "1de9d4eb2c94a5c42c20ca3e2b10444de28286290fdea72c63cd5395a99e2946",
			    },
			    {
			      "description": "Inspect recorded runtime history: conversations, turns, messages, tools (all tools invoked in this Session), models, context, agents, spawns, operations, events. Filter by known IDs or owners; lists are compact. To read one tool call pass invocation_id and field (input, result, error, stdout, stderr, content, matches, or artifact with artifact_id). View messages always requires conversation_id, turn_id, or message_id (list conversations or turns first to obtain an ID); reading a message body needs message_id with field text or json. Use it for facts from earlier Turns or other Agents that are not in your context; do not re-query a tool result that is already present in your current context. Graph definitions: introspection.graph. One run's execution: introspection.flow. grep matches the lines a read shows, not raw JSON: line reads and grep show a non-string value as YAML (a whole value is returned as indented JSON), so string lines carry YAML indentation, a "key: " prefix or quotes. Do not rely on ^ or $ for where an original line starts or ends, and treat a hit's leading spaces as layout. For a string's exact lines, select it with read.json_pointer; there ^ and $ work. Parameters by view (* required, a|b* requires at least one; grep and max_output_tokens everywhere): conversations(conversation_id, filter); turns(turn_id, filter); messages(conversation_id|turn_id|message_id*, filter, field=text|json, read); tools(invocation_id, artifact_id, filter, field=input|result|error|command|stdout|stderr|content|matches|artifact, read); models(model_call_id, filter); context(model_call_id*); agents(actor_id, filter); spawns(spawn_id, filter); operations(operation_id, filter); events(filter).",
			      "id": "tool:introspection.query",
			      "schema_sha256": "5e49c292780843ecb0ff78130ffad08e6b056b2acea2efb78f7ee7e571bdc149",
			    },
			  ],
			}
		`);
	});

	it("keeps each serialized production tool durably dispatchable and every hidden tool denied", async () => {
		const service = captainToolFixtureService();
		const effectivePolicy = createCaptainEffectivePolicy();
		const toolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy,
			fileSystem: { defaultCwd: "/project" },
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_captain_dispatch_parity",
		});
		for (const [index, tool] of toolSet.modelTools.entries()) {
			const execution = await invokeCaptainModelToolCall({
				service,
				toolSet,
				effectivePolicy,
				toolCall: {
					tool_call_id: `call_dispatch_${index}`,
					tool_id: tool.id,
					arguments_json: {},
				},
				sessionId: "session_captain",
				actorId: "actor_captain",
				conversationId: "conversation_captain",
				turnId: "turn_captain_dispatch_parity",
				modelCallId: "model_captain_dispatch_parity",
				fileSystem: { defaultCwd: "/project" },
			});
			expect(execution.result.error?.code).not.toBe("tool_not_visible");
			expect(execution.result.error?.code).not.toBe("tool_not_found");
		}

		const restrictedPolicy = createCaptainEffectivePolicy({
			id: "policy_captain_dispatch_restricted",
			profile: "custom",
			source: { kind: "session", ref: "dispatch-restricted" },
			tools: {
				toolIds: { allow: ["tool:introspection.query"] },
				toolTags: { allow: "*" },
				mutating: "allow",
			},
		});
		const restrictedSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: restrictedPolicy,
			fileSystem: { defaultCwd: "/project" },
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_captain_dispatch_restricted",
		});
		expect(restrictedSet.modelTools.map((tool) => tool.id)).toEqual([
			"tool:introspection.query",
		]);
		const hidden = await invokeCaptainModelToolCall({
			service,
			toolSet: restrictedSet,
			effectivePolicy: restrictedPolicy,
			toolCall: {
				tool_call_id: "call_hidden_file_read",
				tool_id: "tool:file.read",
				arguments_json: { path: "secret.txt" },
			},
			sessionId: "session_captain",
			actorId: "actor_captain",
			conversationId: "conversation_captain",
			turnId: "turn_captain_dispatch_restricted",
			modelCallId: "model_captain_dispatch_restricted",
			fileSystem: { defaultCwd: "/project" },
		});
		expect(hidden.result.error?.code).toBe("tool_not_visible");
	});

	it.each(["*", "/**"])(
		"keeps attachment-capable reads when %s denies every absolute target",
		(denyPattern) => {
			const service = captainToolFixtureService();
			const toolSet = buildCaptainToolRequestSet({
				service,
				effectivePolicy: createCaptainEffectivePolicy({
					id: "policy_captain_files_deny_all",
					profile: "custom",
					source: { kind: "session", ref: "files-deny-all" },
					tools: {
						toolIds: { allow: "*" },
						toolTags: { allow: "*" },
						mutating: "allow",
					},
					files: {
						read: { allow: "*", deny: [denyPattern] },
						write: { allow: "*", deny: [denyPattern] },
						delete: { allow: "*", deny: [denyPattern] },
					},
				}),
				fileSystem: { defaultCwd: "/project" },
				actorId: "actor_captain",
				conversationId: "conversation_captain",
				turnId: "turn_captain_files_deny_all",
			});
			expect(
				toolSet.modelTools
					.map((tool) => tool.id)
					.filter((toolId) => toolId.startsWith("tool:file.") || toolId === "tool:image.read"),
			).toEqual(["tool:file.read", "tool:image.read"]);
				expect([...toolSet.visibleToolIds].filter(toolId => toolId.startsWith("tool:file.") || toolId === "tool:image.read")).toEqual(["tool:file.read", "tool:image.read"]);
		},
	);

	it("keeps attachment-capable reads when each corresponding action has an empty allow set", () => {
		const service = captainToolFixtureService();
		const toolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: createCaptainEffectivePolicy({
				id: "policy_captain_files_empty_allow",
				profile: "custom",
				source: { kind: "session", ref: "files-empty-allow" },
				tools: {
					toolIds: { allow: "*" },
					toolTags: { allow: "*" },
					mutating: "allow",
				},
				files: {
					read: { allow: [] },
					write: { allow: [] },
					delete: { allow: [] },
				},
			}),
			fileSystem: { defaultCwd: "/project" },
		});
		expect(
			toolSet.modelTools
				.map((tool) => tool.id)
				.filter((toolId) => toolId.startsWith("tool:file.")),
		).toEqual(["tool:file.read"]);
	});

	it("hides template tools from ordinary AINodes, Teammates and Nimblings", () => {
		const specs = captainToolFixtureService().listSpecs().map(({ tool_id: toolId, ...spec }) => ({ id: toolId, ...spec }));
		for (const actorKind of ["ordinary_agent", "teammate", "nimbling_agent"] as const) {
			const visible = buildModelVisibleAbilities({
				effectivePolicy: createCaptainEffectivePolicy(), nodeKind: "AINode", actorKind, graphNodeId: "worker_1", toolCatalog: { specs },
			});
			expect(visible.toolIds.filter(id => id.startsWith("tool:graph.template."))).toEqual([]);
		}
	});

	it("keeps all multi-Graph schemas available while retaining server-side state rules", () => {
		const request = requestFor({
			messageText: "Please answer a normal question.",
			turnId: "turn_captain_graph_schema",
			tools: CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
		});
		expect(request.tools?.map((tool) => tool.id)).toEqual([
			CAPTAIN_GRAPH_CREATE_TOOL_ID,
			CAPTAIN_GRAPH_RESTORE_TOOL_ID,
			"tool:graph.run",
			"tool:graph.template.delete",
			"tool:graph.template.get",
			"tool:graph.template.list",
			"tool:graph.template.save",
			"tool:graph.template.update",
			CAPTAIN_GRAPH_UPDATE_TOOL_ID,
		]);
		const schemas = new Map(
			(request.tools ?? []).map((tool) => [
				tool.id,
				normalizeToolInputSchema(tool.input_schema),
			]),
		);
		const declaredSchemas = new Map(
			CAPTAIN_GRAPH_MODEL_TOOL_SPECS.map((tool) => [tool.id, tool.input_schema]),
		);
		expect(declaredSchemas.get(CAPTAIN_GRAPH_CREATE_TOOL_ID)).toBe(
			GraphSourceCreateArgsJsonSchema,
		);
		expect(declaredSchemas.get(CAPTAIN_GRAPH_UPDATE_TOOL_ID)).toBe(
			GraphSourceUpdateArgsJsonSchema,
		);
		expect(declaredSchemas.get(CAPTAIN_GRAPH_RESTORE_TOOL_ID)).toBe(
			GraphRestoreArgsJsonSchema,
		);
		const graphInstructions = request.input.find(
			(item) => item.title === "Graph authoring rules",
		)?.text;
		expect(graphInstructions).toContain(
			"A Graph is a small typed program",
		);
		expect(graphInstructions).toContain(
			"ToolNode: tool_name is the full registered ID such as tool:file.read",
		);
		expect(graphInstructions).toContain(
			"optional ability_request, which must keep tool:ai_node.complete allowed",
		);
		expect(graphInstructions).toContain(
			"every successful path returns a string",
		);
		expect(graphInstructions).toContain(
			"ctx.variables.get(name) returns the declared type or undefined",
		);
		expect(request.input.find(
			(item) => item.title === "Graph authoring examples and protocol",
		)?.text).toMatch(/^## Graph source format\n[\s\S]*## Example \(compiles as written\)/);
		const expectRevisionAccepted = (revision: JsonValue, accepted: boolean, label: string) => {
			expect(AuthoredGraphRevisionSchema.safeParse(revision).success, `${label}: internal authoritative schema`).toBe(accepted);
		};

		// Revision shape accepts JSON initials; graph.test.ts checks declared-type agreement at behavioral admission.
		for (const variableCase of [
			{
				label: "number variable with numeric initial",
				variable: { name: "count", type: "number", initial: 0 },
				accepted: true,
			},
			{
				label: "number variable with encoded string initial",
				variable: { name: "count", type: "number", initial: "0" },
				accepted: true,
			},
			{
				label: "boolean variable with boolean initial",
				variable: { name: "ready", type: "boolean", initial: false },
				accepted: true,
			},
			{
				label: "string variable with numeric initial",
				variable: { name: "label", type: "string", initial: 1 },
				accepted: true,
			},
		] as const) {
			const revision = graphRevisionWith(
				[
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				[graphEdge("execution")],
				[variableCase.variable],
			);
			expectRevisionAccepted(revision, variableCase.accepted, variableCase.label);
		}

		const edgeCases: readonly {
			name: string;
			edge: JsonValue;
			accepted: boolean;
		}[] = [
			{ name: "control", edge: graphEdge("execution"), accepted: true },
			{
				name: "decision case",
				edge: graphEdge("execution", {
					condition: { kind: "decision_case", value: "repair" },
				}),
				accepted: true,
			},
			{
				name: "boolean",
				edge: graphEdge("execution", {
					condition: { kind: "boolean", expected: true },
				}),
				accepted: true,
			},
			{
				name: "default",
				edge: graphEdge("execution", { condition: { kind: "default" } }),
				accepted: true,
			},
            { name: "named result", edge: graphEdge("execution", { input_name: "source_value" }), accepted: true },
            { name: "condition and result", edge: graphEdge("execution", { input_name: "source_value", condition: { kind: "default" } }), accepted: true },
            { name: "retired control kind", edge: graphEdge("control"), accepted: false },
            { name: "retired dependency kind", edge: graphEdge("dependency", { data: { mode: "node_result" } }), accepted: false },
			{
				name: "legacy equals condition",
				edge: graphEdge("execution", { condition: { equals: "repair" } }),
				accepted: false,
			},
			{
				name: "legacy target data",
				edge: graphEdge("dependency", { data: { target: "source_value" } }),
				accepted: false,
			},
			{
				name: "condition without discriminator",
				edge: graphEdge("execution", { condition: { value: "repair" } }),
				accepted: false,
			},
			{
				name: "data without discriminator",
				edge: graphEdge("dependency", { data: { required: true } }),
				accepted: false,
			},
			{
				name: "missing dependency data",
				edge: graphEdge("dependency"),
				accepted: false,
			},
			{
				name: "control data",
				edge: graphEdge("execution", { data: { mode: "none" } }),
				accepted: false,
			},
			{
				name: "dependency condition",
				edge: graphEdge("dependency", {
					condition: { kind: "default" },
					data: { mode: "none" },
				}),
				accepted: false,
			},
			{
				name: "condition cross-branch field",
				edge: graphEdge("execution", {
					condition: { kind: "default", value: "repair" },
				}),
				accepted: false,
			},
			{
				name: "data cross-branch field",
				edge: graphEdge("dependency", {
					data: { mode: "none", required: true },
				}),
				accepted: false,
			},
		];

		for (const edgeCase of edgeCases) {
			expectRevisionAccepted(
				graphRevision(edgeCase.edge),
				edgeCase.accepted,
				edgeCase.name,
			);
		}

		const nodesWithoutPins: readonly JsonValue[] = [
			{ graph_node_id: "node", kind: "StartNode", config: {} },
			{ graph_node_id: "node", kind: "EndNode", config: {} },
			{ graph_node_id: "node", kind: "InputNode", config: {} },
			{ graph_node_id: "node", kind: "OutputNode", config: {} },
			{
				graph_node_id: "node",
				kind: "DecisionNode",
				config: { code: "return true;" },
			},
			{
				graph_node_id: "node",
				kind: "AINode",
				config: { initial_prompt: "Work.", context_mode: "fresh" },
			},
			{ graph_node_id: "node", kind: "TypeScriptNode", config: {} },
			{ graph_node_id: "node", kind: "ShellNode", config: {} },
			{ graph_node_id: "node", kind: "ToolNode", config: {tool_name: "tool:file.read"} },
		];
		for (const node of nodesWithoutPins) {
			expectRevisionAccepted(
				graphRevisionWith([node]),
				true,
				`${(node as { kind: string }).kind} without pins`,
			);
		}
		expectRevisionAccepted(graphRevisionWith([{ graph_node_id: "node", kind: "StartNode", config: {}, pins: [] }]), false, "retired empty pins rejected");
		for (const kind of [
			"StartNode",
			"EndNode",
			"InputNode",
			"OutputNode",
			"TypeScriptNode",
			"ShellNode",
		] as const) {
			expectRevisionAccepted(
				graphRevisionWith([{ graph_node_id: "node", kind }]),
				true,
				`${kind} without config`,
			);
		}
		for (const kind of ["DecisionNode", "AINode", "ToolNode"] as const) {
			expectRevisionAccepted(
				graphRevisionWith([{ graph_node_id: "node", kind }]),
				false,
				`${kind} without config`,
			);
		}
		expectRevisionAccepted(
			graphRevisionWith([{graph_node_id: "node", kind: "ToolNode", config: {}}]),
			false,
			"ToolNode config without tool_name",
		);

		const restoreCases: readonly { input: JsonValue; accepted: boolean }[] = [
			{
				input: {
					graph_id: "graph_1",
					base_preview_id: "preview_2",
					base_preview_hash: "hash_2",
					source_preview_id: "preview_1",
					source_preview_hash: "hash_1",
				},
				accepted: true,
			},
			{
				input: {
					graph_id: "graph_1",
					base_preview_id: "preview_2",
					base_preview_hash: "hash_2",
					source_preview_id: "preview_1",
				},
				accepted: false,
			},
			{
				input: {
					graph_id: "graph_1",
					base_preview_id: "preview_2",
					base_preview_hash: "hash_2",
					source_preview_id: "preview_1",
					source_preview_hash: "hash_1",
					revision: graphRevision(graphEdge("execution")),
				},
				accepted: false,
			},
		];
		for (const restoreCase of restoreCases) {
			expect(
				validateJsonSchemaLite(
					restoreCase.input,
					schemas.get(CAPTAIN_GRAPH_RESTORE_TOOL_ID) ?? false,
				) === null,
			).toBe(restoreCase.accepted);
			expect(GraphRestoreArgsSchema.safeParse(restoreCase.input).success).toBe(
				restoreCase.accepted,
			);
		}
	});
});

function graphEdge(
	kind: "execution" | "control" | "dependency",
	extra: Record<string, JsonValue> = {},
): JsonValue {
	return {
		edge_id: "start_end",
		kind,
		from: { graph_node_id: "start" },
		to: { graph_node_id: "end" },
		...extra,
	};
}

function graphRevision(edge: JsonValue): JsonValue {
	return graphRevisionWith(
		[
			{
				graph_node_id: "start",
				kind: "StartNode",

				config: {},
			},
			{
				graph_node_id: "end",
				kind: "EndNode",

				config: {},
			},
		],
		[edge],
	);
}

function graphRevisionWith(
	nodes: readonly JsonValue[],
	edges: readonly JsonValue[] = [],
	variables: readonly JsonValue[] = [],
): JsonValue {
	return {
		name: "Fixture Graph",
		execution_profile: {
			rerun: "safe",
			recovery: "resume",
			reason: "The fixture is deterministic.",
		},
		draft_graph: {
			contract: { variables: [...variables], teammate_refs: [] },
			nodes: [...nodes],
			edges: [...edges],
		},
	};
}

function requestFor(input: {
	messageText: string;
	turnId: string;
	tools: readonly ModelToolSpec[];
	toolResultFollowups?: readonly ToolResultFollowupSnapshot[];
}): ModelRequest {
	return buildCaptainModelRequest(
		{ model: { provider_id: "fake", model_id: "captain" } },
		{
			sessionId: "session_captain",
			projectRoot: "/project",
			messageText: input.messageText,
			tools: input.tools,
			toolResultFollowups: input.toolResultFollowups,
			requestedBy: {
				actorId: "actor_captain",
				conversationId: "conversation_captain",
				turnId: input.turnId,
			},
		},
	);
}

function requestSnapshot(request: ModelRequest) {
	const baseItem = request.input.find(
		(item) => item.title === "Nimblings base instructions",
	);
	const promptIdentity = validateNimblingsBasePromptIdentityRef(
		baseItem?.provenance?.ref,
	);
	expect(parseNimblingsPromptIdentityRef(baseItem?.provenance?.ref)).toEqual(
		promptIdentity,
	);
	return {
		request_keys: Object.keys(request).sort(),
		prompt_identity: promptIdentity,
		prompt_identity_ref: baseItem?.provenance?.ref,
		instruction_order: request.input.map((item) => item.title),
		base_count: request.input.filter(
			(item) => item.title === "Nimblings base instructions",
		).length,
		overlay_count: request.input.filter(
			(item) => item.title === "Captain role overlay",
		).length,
		tools: request.tools?.map((tool) => ({
			id: tool.id,
			description: tool.description,
			schema_sha256: sha256(sortedJson(tool.input_schema)),
		})),
	};
}

function captainToolFixtureService() {
	const graphRuntime = createCaptainGraphToolRuntime();
	const handlers = [
		...productionCaptainHandlers(),
		...(graphRuntime.capability.handlers ?? []),
	];
	return createToolInvocationService({
		registry: createToolRegistry(handlers),
		persistence: createInMemoryToolInvocationPersistence(),
	});
}

function assertRegisteredVisibleDispatchableParity(
	service: ReturnType<typeof captainToolFixtureService>,
	toolSet: ReturnType<typeof buildCaptainToolRequestSet>,
	request: ModelRequest,
	expectedIds?: readonly string[],
): void {
	const registered = service
		.listSpecs()
		.map((spec) => spec.tool_id)
		.filter(id => !["tool:graph.inspect", "tool:graph.list"].includes(id))
		.sort();
	const visible = [...toolSet.visibleToolIds].filter(id => !["tool:graph.inspect", "tool:graph.list"].includes(id)).sort();
	const serialized = (request.tools ?? []).map((tool) => tool.id).sort();
	const dispatchable = serialized.filter((toolId) => service.getSpec(toolId));
	if (expectedIds) {
		expect(visible).toEqual([...expectedIds].sort());
	} else {
		expect(visible).toEqual(registered);
	}
	expect(serialized).toEqual(visible);
	expect(dispatchable).toEqual(visible);
}

function assertExactProductionSchemas(
	service: ReturnType<typeof captainToolFixtureService>,
	request: ModelRequest,
): void {
	for (const tool of request.tools ?? []) {
		const registered = service.getSpec(tool.id);
		expect(registered, `registered spec for ${tool.id}`).toBeDefined();
		if (tool.id === INTROSPECTION_QUERY_TOOL_ID) {
			expect(tool.description).toContain("all tools");
			expect(tool.description).toContain("introspection.flow");
			expect(sortedJson(tool.input_schema)).toBe(
				sortedJson(introspectionModelInputSchema("query", false)),
			);
			expect(sortedJson(tool.input_schema)).not.toContain('"current"');
			continue;
		}
		if (tool.id === "tool:introspection.flow") {
      expect(sortedJson(tool.input_schema)).toBe(sortedJson(introspectionModelInputSchema("flow", false)));
      expect(JSON.stringify(tool.input_schema)).not.toContain('"current"'); continue;
    }
		expect(tool.description).toBe(registered?.description);
		expect(sortedJson(tool.input_schema)).toBe(
			sortedJson(registered?.input_schema ?? null),
		);
	}
}

function productionCaptainHandlers(): AnyToolHandler[] {
	const teammateResult = { ok: true as const, summary: "Teammate fixture." };
	return [
		...createRestartResolveToolHandlers(() => ({ok:false,summary:"Only a real user report grants authority.",error:{code:"restart_report_required",message:"Only a real user report grants authority.",retryable:false}})),
		...createFileSystemToolHandlers({ defaultCwd: "/project" }),
		...createFakeShellToolHandlers({ defaultCwd: "/project" }),
		...createAgentSpawnToolHandlers({
			assertAgentSpawnAuthority: () => ({ allowed: true }),
			spawnAgent: () => ({ ok: true, summary: "Agent fixture." }),
		}),
		...createTeammateToolHandlers({
			assertCaptainActor: () => ({ allowed: true }),
			list: () => teammateResult,
			create: () => teammateResult,
			update: () => teammateResult,
			delete: () => teammateResult,
			refresh: () => teammateResult,
		}),
		...createSkillLoadToolHandlers({
			loadSkill: () => ({
				ok: true,
				name: "fixture",
				description: "Fixture skill.",
				content_hash: "fixture-hash",
				instructions: "Fixture instructions.",
			}),
		}),
		...createSkillResourceReadToolHandlers({
			readSkillResource: () => ({
				ok: true,
				skill_name: "fixture",
				relative_path: "README.md",
				content_hash: "fixture-hash",
				size_bytes: 8,
				mime: "text/plain",
				content: "Fixture.",
			}),
		}),
		...createMcpToolHandlers({
			catalog: {
				generated_at: "1970-01-01T00:00:00.000Z",
				tools: [
					{
						server_id: "fixture",
						tool_name: "echo",
						description: "Echo one fixture value through MCP.",
						input_schema: {
							type: "object",
							required: ["value"],
							properties: { value: { type: "string" } },
							additionalProperties: false,
						},
						read_only: true,
					},
				],
			},
			executeTool: () => ({ ok: true, summary: "MCP fixture." }),
		}),
		...createIntrospectionToolHandlers(() => ({
				ok: true,
				summary: "Introspection fixture.",
				structured: { items: [] },
			})),
	];
}

function sha256(value: string | JsonValue): string {
	const text = typeof value === "string" ? value : sortedJson(value);
	return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("Graph authoring prompt examples", () => {
	let templateWorkspace: string;
	beforeAll(async () => { templateWorkspace = await mkdtemp(join(tmpdir(), "nimblings-prompt-templates-")); });
	afterAll(async () => { await rm(templateWorkspace, { recursive: true, force: true }); });
	const promptExampleActor = { actor_id: "actor_captain", actor_kind: "captain" as const, captain_capability: true };

	async function promptExampleRevision() {
		const text = CAPTAIN_GRAPH_AUTHORING_EXAMPLES_PROMPT().text;
		const start = text.indexOf("\nname: ") + 1;
		const end = text.indexOf("\n\n## Authoring protocol");
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		const resolved = await resolveGraphTemplateReferences(text.slice(start, end), createGraphTemplateCatalog(templateWorkspace));
		expect(resolved.diagnostics).toEqual([]);
		const parsed = parseGraphSource(resolved.text, { templates: resolved.templates });
		expect(parsed.ok, JSON.stringify(parsed.ok ? [] : parsed.diagnostics)).toBe(true);
		return (parsed.ok ? parsed.revision : {}) as unknown as { draft_graph: Record<string, unknown> };
	}

	function promptExampleGuard() {
		const text = CAPTAIN_GRAPH_AUTHORING_PROMPT().text;
		const start = text.indexOf("Example: ") + "Example: ".length;
		const end = text.indexOf("}.\n", start) + 1;
		return JSON.parse(text.slice(start, end)) as Record<string, unknown>;
	}

	it("embeds a Graph revision example that compiles exactly as written", async () => {
		const revision = await promptExampleRevision();
		expect(PromptExampleRevisionSchema.safeParse(revision).success).toBe(true);
		const parsed = parsePromptExampleDraft(revision.draft_graph);
		expect(parsed.ok).toBe(true);
		if (parsed.ok) {
			const behavior = validatePromptExampleBehavior(parsed.value);
			expect(behavior.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
		}
		const compiled = await compilePromptExample({
			draft: revision.draft_graph as never,
			actor: promptExampleActor,
			projectRoot: process.cwd(),
		});
		expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
	});

	it("validates every bundled template, including optional guidance-only entries", async () => {
		const catalog = createGraphTemplateCatalog(templateWorkspace);
		const result = await catalog.list();
		expect(result.diagnostics ?? []).toEqual([]);
		expect(result.items.length).toBeGreaterThan(0);
		for (const item of result.items) expect((await catalog.get(item.id)).template.id).toBe(item.id);
	});

	it("embeds a Guard example that satisfies the real guard schema and compiles on a node", async () => {
		const guard = promptExampleGuard();
		expect(promptExampleGuardSchema.safeParse(guard).success).toBe(true);
		const draft = {
			contract: { variables: [], teammate_refs: [] },
			nodes: [
				{ graph_node_id: "start", kind: "StartNode" },
				{ graph_node_id: "writer", kind: "AINode", config: { initial_prompt: "Reply with JSON", context_mode: "fresh" }, output_guard: guard },
				{ graph_node_id: "publish", kind: "OutputNode" },
				{ graph_node_id: "end", kind: "EndNode" },
			],
			edges: [
				{ edge_id: "e1", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "writer" } },
				{ edge_id: "e2", kind: "execution", from: { graph_node_id: "writer" }, to: { graph_node_id: "publish" } },
				{ edge_id: "e3", kind: "execution", from: { graph_node_id: "publish" }, to: { graph_node_id: "end" } },
			],
		};
		const compiled = await compilePromptExample({
			draft: draft as never,
			actor: promptExampleActor,
			projectRoot: process.cwd(),
		});
		expect(compiled.ok, JSON.stringify(compiled.diagnostics)).toBe(true);
	});
});
