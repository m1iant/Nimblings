import { describe, expect, it } from "vitest";

import { resolveNodeAbilityPolicy } from "../../../../../abilityPolicy";
import {
	recordingRequestValue,
	hashModelRequest,
} from "../../../../../model";
import {
	FIXED_AI_NODE_CONTEXT_LAYER_ORDER,
	OUTPUT_CONTRACT_LAYER_INDEX,
	POLICY_FILTERED_ABILITIES_LAYER_INDEX,
	buildOutputContractLayer,
	buildPolicyFilteredAbilityLayer,
	buildStaticAINodeModelRequest,
	selectLoadedSkillFragments,
} from "../../../../../modelContext/index";
import { prepareModelRequestForDispatch } from "../../../../../modelContext/recordingNormalization";
import { renderToolResultFollowups } from "../../../../../modelContext/builder";
import { openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiToolPayloads } from "../../../../../model/providers/openai/responsesRequestBody";
import { validateJsonSchemaLite } from "../../../../../core";
import { createIntrospectionToolHandlers, createToolRegistry } from "../../../../../tools";

describe("provider-visible tool status", () => {
	it.each(["ordinary_agent", "teammate", "nimbling_agent", "captain_agent"] as const)("keeps introspection's required fields while projecting its schema (%s)", (actorKind) => {
		const policy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "reader", now: () => "2026-11-02T00:00:00.000Z" }).effectivePolicy;
		const specs = createToolRegistry(createIntrospectionToolHandlers(() => ({ ok: true, summary: "unused" }))).listSpecs();
		const before = JSON.stringify(specs);
		const { tools } = buildPolicyFilteredAbilityLayer({ nodeKind: "AINode", actorKind, effectivePolicy: policy,
			toolCatalog: { specs: specs.map(({ tool_id: id, ...spec }) => ({ id, ...spec })) } });
		for (const original of specs) {
			const projected = tools.find(tool => tool.id === original.tool_id)!;
			expect(projected).toBeDefined();
			if (actorKind === "captain_agent" || original.tool_id === "tool:introspection.overview") {
				expect(projected.input_schema).toEqual(original.input_schema);
				continue;
			}
			const originalSchema = original.input_schema as { required: string[]; properties: { view: unknown } };
			expect(projected.input_schema).toEqual({ type: "object", required: originalSchema.required, properties: { view: originalSchema.properties.view }, additionalProperties: true });
			expect(validateJsonSchemaLite({}, projected.input_schema)).toContain("view");
			expect(validateJsonSchemaLite({ view: "not_a_view" }, projected.input_schema)).toBeTruthy();
		}
		expect(JSON.stringify(specs)).toBe(before);
	});

	it("keeps phased AINode history as separate OpenAI assistant messages", () => {
		const policy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "agent",
			now: () => "2026-09-30T00:00:00.000Z" }).effectivePolicy;
		const request = buildStaticAINodeModelRequest({
			model: { provider_id: "openai", model_id: "phase-fixture" },
			requestProvenance: { session_id: "session_phase", conversation_id: "conversation_phase", turn_id: "turn_phase" },
			baseInstructions: "Base.", actorDefinition: { actorKind: "captain_agent", text: "Agent." },
			nodeTasks: { title: "Node tasks", text: "Continue." },
			owningActorHistory: [
				{ turnId: "turn_before", role: "assistant", message_phase: "commentary", text: "Checking." },
				{ turnId: "turn_before", role: "assistant", message_phase: "final_answer", text: "Done." },
			],
			abilities: { effectivePolicy: policy, nodeKind: "AINode", toolCatalog: { specs: [] } },
			output: {},
		}).request;
		expect(request.input.filter((item) => item.message_phase).map((item) => item.message_phase))
			.toEqual(["commentary", "final_answer"]);
		expect(openAiInputPayloads(request.input)).toEqual(expect.arrayContaining([
			expect.objectContaining({ role: "assistant", phase: "commentary", content: "Checking." }),
			expect.objectContaining({ role: "assistant", phase: "final_answer", content: "Done." }),
		]));
	});
	it("sends a non-zero shell exit as the tool's own result text, once", () => {
		const items = renderToolResultFollowups([
			{
				toolId: "tool:shell.exec",
				toolCallId: "shell_call",
				toolArguments: { command: "node check.cjs" },
				providerMetadata: { provider_tool_name: "shell_exec" },
				ok: true,
				summary: "Exit code 3.",
				modelText: "Exit code: 3\nWall time: 0.1 seconds\nOutput:\nCHECK FINISHED",
				structured: { exit_code: 3, timed_out: false, output_truncated: false },
			},
		]);
		const payload = openAiInputPayloads(items).find(
			(item) =>
				typeof item === "object" &&
				item !== null &&
				!Array.isArray(item) &&
				item.type === "function_call_output",
		) as { output: string };
		expect(payload.output).toContain("Exit code: 3");
		expect(payload.output).not.toContain('"exit_code"');
		expect(payload.output.match(/CHECK FINISHED/gu)).toHaveLength(1);
		expect(items[0]?.text).toContain(`Model text:\n${items[0]?.tool_result?.modelText}`);
	});

	it("leaves shell and file text alone and keeps search truncation visible", () => {
		const items = renderToolResultFollowups([
			{
				toolId: "tool:shell.exec",
				ok: true,
				modelText: "Exit code: 0\nWall time: 0.0 seconds\nTotal output: 90000 bytes; the middle is omitted.\nOutput:\npartial",
				structured: { exit_code: 0, output_truncated: true },
			},
			{ toolId: "tool:file.read", ok: true, modelText: "file content" },
			{
				toolId: "tool:search.grep",
				ok: true,
				modelText: "one match",
				structured: { truncated: true },
			},
		]);
		expect(items[0]?.tool_result?.modelText).toBe("Exit code: 0\nWall time: 0.0 seconds\nTotal output: 90000 bytes; the middle is omitted.\nOutput:\npartial");
		expect(items[1]?.tool_result?.modelText).toBe("file content");
		expect(items[2]?.tool_result?.modelText).toContain('"truncated":true');
		for (const item of items) {
			expect(item.text).toContain(`Model text:\n${item.tool_result?.modelText}`);
		}
	});

	it("shows web truncation flags in the actual provider payload", () => {
		const items = renderToolResultFollowups([{
			toolId: "tool:web.fetch", toolCallId: "fetch_call", ok: true,
			modelText: "FIRST PART ONLY", structured: { text_truncated: true, model_text_truncated: true },
			providerMetadata: { provider_tool_name: "web_fetch" },
		}]);
		const payload = openAiInputPayloads(items).find((item) => typeof item === "object" && item !== null && !Array.isArray(item) && item.type === "function_call_output") as { output: string };
		expect(payload.output).toContain('"text_truncated":true');
		expect(payload.output).toContain('"model_text_truncated":true');
		expect(payload.output).toContain("FIRST PART ONLY");
	});
});

describe("llm-context ability layer", () => {
	it("sends ordinary tool descriptions once while preserving distinct manuals and hosted guidance", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode", graphNodeId: "agent",
			now: () => "2026-05-16T02:00:00.000Z",
		}).effectivePolicy;
		const layer = buildPolicyFilteredAbilityLayer({
			effectivePolicy: policy, nodeKind: "AINode",
			model: { provider_id: "openai", model_id: "gpt-6-astra" },
			toolCatalog: { specs: [
				{ ...toolSpec("tool:file.read", "file"), display_name: "Read File", description: "Read exact UTF-8 text.", manual: "Read File: Read exact UTF-8 text." },
				{ ...toolSpec("tool:file.write", "file"), description: "Replace UTF-8 text.", manual: "Replace UTF-8 text. Require the supplied expected hash." },
				{ id: "tool:web.search", kind: "web", description: "Use official sources for current facts.", manual: "Cite the returned source URLs.", input_schema: { type: "object" }, provider_execution: { kind: "provider_hosted", provider_id: "openai", tool_type: "web_search", external_web_access: true } },
			] },
		});
		const providerTools = openAiToolPayloads(createProviderToolMappings(layer.tools));
		const requestText = JSON.stringify({ input: layer.item.text, tools: providerTools });
		expect(requestText.match(/Read exact UTF-8 text\./gu)).toHaveLength(1);
		expect(layer.item.text).not.toContain("tool:file.read");
		expect(layer.item.text).not.toContain("Require the supplied expected hash.");
		expect(
			requestText.match(/Require the supplied expected hash\./gu),
		).toHaveLength(1);
		expect(layer.item.text).toContain("Use official sources for current facts.");
		expect(layer.item.text).toContain("Cite the returned source URLs.");
		expect(providerTools).toContainEqual(expect.objectContaining({ type: "function", description: "Registered tool ID: tool:file.read\nRead exact UTF-8 text.", parameters: expect.any(Object) }));
		expect(providerTools).toContainEqual(expect.objectContaining({ type: "web_search" }));
	});

	it("renders the fixed policy-filtered abilities layer", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T02:00:00.000Z",
		}).effectivePolicy;

		const layer = buildPolicyFilteredAbilityLayer({
			effectivePolicy: policy,
			nodeKind: "AINode",
			actorKind: "captain_agent",
			toolCatalog: {
				specs: [
					toolSpec("tool:shell.exec", "shell", { mutating: true }),
					{
						...toolSpec("tool:file.read", "file"),
						manual: "Use only for bounded text reads.",
						namespace: "file",
						spec_version: 1,
						phase: "phase1",
					},
				],
			},
			mcpCatalog: {
				tools: [
					{
						server_id: "github",
						tool_name: "search",
						description: "Search issues",
					},
				],
				resources: [{ uri: "repo://readme" }],
				resourceTemplates: [{ uri_template: "repo://{name}" }],
			},
			skillCandidates: [
				{
					name: "tester",
					summary: "Testing guidance",
					content_hash: "hash_tester",
					match_reason: "explicit request",
				},
			],
		});

		expect(
			FIXED_AI_NODE_CONTEXT_LAYER_ORDER[POLICY_FILTERED_ABILITIES_LAYER_INDEX],
		).toBe("policy_filtered_abilities");
		expect(POLICY_FILTERED_ABILITIES_LAYER_INDEX).toBe(6);
		expect(layer.item).toMatchObject({
			kind: "context",
			role_hint: "developer",
			layer: "policy_filtered_abilities",
			priority: 7,
		});
		expect(layer.tools.map((tool) => tool.id)).toEqual([
			"mcp:github.search",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:file.read",
			"tool:shell.exec",
			"tool:skill.load",
			"tool:user.input_request",
		]);
		expect(layer.item.text).not.toContain("mcp:github.search");
		expect(layer.item.text).not.toContain("tool:file.read");
		expect(
			JSON.stringify(openAiToolPayloads(createProviderToolMappings(layer.tools))),
		).toContain("Use only for bounded text reads.");
		expect(layer.item.text).toContain("tester: Testing guidance");
		expect(layer.item.text).not.toContain("repo://readme");
		expect(
			layer.tools.find((tool) => tool.id === "tool:skill.load")?.input_schema,
		).toMatchObject({
			properties: { name: { enum: ["tester"] } },
		});
	});

	it("includes exact-allowlist Shell in the actual ModelRequest ability layer", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: {
				id: "policy_exact_shell_model_request",
				profile: "custom",
				tools: {
					toolIds: {
						allow: [
							"tool:shell.exec",
							"tool:ai_node.complete",
							"tool:ai_node.fail",
						],
					},
					toolTags: { allow: ["shell"] },
					mutating: "allow",
				},
				shell: {
					enabled: true,
					cwd: { allow: ["gallery"] },
					commands: {
						allow: [
							"bun run typecheck",
							"bun run build",
							"bun scripts/check.mjs verify-only",
						],
					},
				},
			},
			now: () => "2026-07-25T00:00:00.000Z",
		}).effectivePolicy;

		const result = buildPolicyFilteredAbilityLayer({
			effectivePolicy: policy,
			nodeKind: "AINode",
			actorKind: "captain_agent",
			model: { provider_id: "fake", model_id: "deterministic" },
			toolCatalog: {
				specs: [toolSpec("tool:shell.exec", "shell", { mutating: true })],
			},
		});
		const requestText = result.item.text;

		expect(result.tools.map((tool) => tool.id)).toContain(
			"tool:shell.exec",
		);
		expect(requestText).not.toContain("tool:shell.exec");
		expect(
			result.visible.filtered.find(
				(item) => item.abilityId === "tool:shell.exec",
			),
		).toBeUndefined();
	});

	it("keeps hidden abilities out of ModelRequest tools and model-visible text", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: {
				id: "policy_restricted_model_context",
				profile: "custom",
				tools: { toolIds: { deny: ["tool:shell.exec"] }, mutating: "deny" },
				shell: { enabled: false },
				mcp: { tools: { deny: ["mcp:github.search"] } },
				skills: { skillNames: { deny: ["tester"] } },
				agents: { spawn: "deny" },
			},
			now: () => "2026-05-16T02:00:01.000Z",
		}).effectivePolicy;

		const result = buildPolicyFilteredAbilityLayer({
			effectivePolicy: policy,
			nodeKind: "AINode",
			actorKind: "nimbling_agent",
			model: { provider_id: "fake", model_id: "deterministic" },
			toolCatalog: {
				specs: [
					toolSpec("tool:file.read", "file"),
					toolSpec("tool:shell.exec", "shell", { mutating: true }),
				],
			},
			mcpCatalog: {
				tools: [{ server_id: "github", tool_name: "search" }],
				resources: [{ uri: "repo://secret" }],
			},
			skillCandidates: [
				{ name: "tester", summary: "Testing guidance" },
				{ name: "writer", summary: "Writing guidance" },
			],
			agentSpawnCatalog: { enabled: true },
		});

		const requestText = result.item.text;
		const toolIds = result.tools.map((tool) => tool.id);

		expect(toolIds).toEqual([
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:file.read",
			"tool:skill.load",
		]);
		expect(requestText).not.toContain("tool:file.read");
		expect(requestText).toContain("writer: Writing guidance");
		expect(requestText).not.toContain("tool:shell.exec");
		expect(requestText).not.toContain("mcp:github.search");
		expect(requestText).not.toContain("tester");
		expect(requestText).not.toContain("repo://secret");
		expect(result.visible.filtered).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ abilityId: "tool:shell.exec" }),
				expect.objectContaining({ abilityId: "mcp:github.search" }),
				expect.objectContaining({ abilityId: "skill:tester" }),
			]),
		);
	});

	it("propagates recording behavioral keys through the static request builder", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T02:00:02.500Z",
		}).effectivePolicy;
		const recording = {
			request_match_key: "captain.graph_generator.java_http.initial",
		};
		const commonInput = {
			effectivePolicy: policy,
			nodeKind: "AINode" as const,
			model: { provider_id: "recorded", model_id: "fixture" },
			requestProvenance: {
				session_id: "session_1",
				conversation_id: "conversation_captain",
				turn_id: "turn_captain_1",
				actor_id: "actor_captain",
			},
			recording,
			toolCatalog: { specs: [toolSpec("tool:file.read", "file")] },
		};

		expect(
			buildStaticAINodeModelRequest({
				model: commonInput.model,
				requestProvenance: commonInput.requestProvenance,
				recording,
				baseInstructions: "Base protocol.",
				actorDefinition: { actorKind: "captain_agent", text: "Captain." },
				nodeTasks: { title: "Node tasks", text: "Create graph." },
				abilities: {
					effectivePolicy: policy,
					nodeKind: "AINode",
					toolCatalog: { specs: [] },
				},
				output: {},
			}).request.recording,
		).toEqual(recording);
	});

	it("renders the fixed workflow output-contract layer", () => {
		const output = buildOutputContractLayer({
			availableToolIds: ["tool:ai_node.complete", "tool:ai_node.fail"],
		});

		expect(
			FIXED_AI_NODE_CONTEXT_LAYER_ORDER[OUTPUT_CONTRACT_LAYER_INDEX],
		).toBe("output_contract");
		expect(OUTPUT_CONTRACT_LAYER_INDEX).toBe(7);
		expect(output.item).toMatchObject({
			kind: "output_contract",
			role_hint: "developer",
			layer: "output_contract",
			priority: 8,
		});
		expect(output.contract).toMatchObject({
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete", "tool:ai_node.fail"],
		});
		expect(output.item.text).toContain("tool:ai_node.complete");
		expect(output.item.text).toContain("tool:ai_node.fail");
		expect(output.item.text).toContain(
			"A reply without a completion tool is not the task's result",
		);
	});

	it("keeps the output contract free of any node's schema and says data is required when the node task gives one", () => {
		const output = buildOutputContractLayer({ availableToolIds: ["tool:ai_node.complete", "tool:ai_node.fail"] });
		expect(output.item.text).toContain("data is required when the task gives a data schema and must satisfy it; a call without data, or with data that does not match, comes back to you to correct.");
		// "text is a short summary" is said once, in the result contract.
		expect(output.item.text.match(/short summary/g)).toHaveLength(1);
		expect(output.contract.result_contract_text).toContain("When the task gives a data schema, finish with data that satisfies it");
		expect(output.contract.result_contract_text).toContain("the result itself, then what changed and what remains open");
		expect(output.item.text).toContain("These tools apply only while you do an AINode task; in direct chat or a delegated task, reply in text.");
		expect(output.item.text).not.toContain("JSON schema:");
	});

	it("renders AINode repair context inside the FlowRun frame layer", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T02:00:02.000Z",
		}).effectivePolicy;

		const result = buildStaticAINodeModelRequest({
			model: { provider_id: "fake", model_id: "deterministic" },
			requestProvenance: {
				flow_run_id: "flow_run_1",
				node_run_id: "node_run_1",
				graph_node_id: "agent",
			},
			baseInstructions: "Base protocol.",
			actorDefinition: { actorKind: "captain_agent", text: "Captain." },
			sessionProjectContext: "Project.",
			visit: { graphNodeId: "agent" },
			repairContext: {
				repairAttempt: 1,
				guardKind: "output_guard",
				guardCheckId: "guard_check_1",
				failureReason: "OutputGuard rejected empty summary.",
				rejectedResultText: "ordinary-rejected-context-sentinel-366",
				expectedShape: "A non-empty JSON verdict with summary.",
				repairHint: "Return corrected text via tool:ai_node.complete.",
				diagnostics: [
					{
						code: "OUTPUT_GUARD_REJECTED",
						message: "Missing verdict.",
						path: "verdict",
					},
				],
			} as any,
			nodeTasks: { title: "Node tasks", text: "Summarize the input." },
			abilities: {
				effectivePolicy: policy,
				nodeKind: "AINode",
				toolCatalog: { specs: [] },
			},
			output: {},
		});

		expect(POLICY_FILTERED_ABILITIES_LAYER_INDEX).toBe(6);
		expect(OUTPUT_CONTRACT_LAYER_INDEX).toBe(7);

		const repairItem = result.request.input.find(
			(item) => item.kind === "repair",
		);
		expect(repairItem).toMatchObject({
			kind: "repair",
			role_hint: "user",
			layer: "graph_run_frame",
			priority: 6,
			title: "AINode repair context",
		});
		expect(repairItem?.text).toContain("Repair attempt: 1");
		expect(repairItem?.text).toContain("Guard: guard_check_1");
		expect(repairItem?.text).toContain("Guard position: output_guard");
		expect(repairItem?.text).not.toContain("OUTPUT_GUARD_REJECTED");
		expect(repairItem?.text).not.toContain(
			"ordinary-rejected-context-sentinel-366",
		);
		expect(repairItem?.text).not.toContain("Rejected result:");
		expect(repairItem?.text).toContain("Missing verdict.");
		expect(result.request.input.map((item) => item.layer)).toEqual([
			"base_instructions",
			"actor_definition",
			"session_project_context",
			"node_tasks",
			"graph_run_frame",
			"graph_run_frame",
			"policy_filtered_abilities",
			"output_contract",
		]);
	});

	it("renders interactive and structured-user-input output rules: a choice uses the questionnaire, an open question waits in plain text", () => {
		const output = buildOutputContractLayer({
			requiresStructuredUserInput: true,
			availableToolIds: ["tool:ai_node.complete", "tool:user.input_request"],
		});

		expect(output.contract).toMatchObject({
			result_text_required: true,
			input_request_tool: "tool:user.input_request",
			completion_tools: ["tool:ai_node.complete"],
		});
		expect(output.item.text).toContain(
			"A required choice between fixed options uses tool:user.input_request",
		);
		expect(output.item.text).toContain("an open question goes to the user in plain text and waits for their reply");
		expect(output.item.text).toContain("A reply without a completion tool is not the task's result: it is a message to the user, and the task waits for their answer");
		expect(output.item.text).not.toContain("tool:ai_node.fail");
	});

	it("does not instruct an AINode to call hidden input or completion tools", () => {
		const output = buildOutputContractLayer({
			availableToolIds: ["tool:ai_node.fail"],
		});
		expect(output.item.text).toContain("tool:ai_node.fail");
		expect(output.item.text).not.toContain("tool:ai_node.complete");
		expect(output.item.text).not.toContain("tool:user.input_request");
	});

	it("renders behavioral validator contracts as strict JSON Handoff Text", () => {
		const output = buildOutputContractLayer({
			behavioralValidator: { verdictValues: ["ship", "fix", "needs_user"] },
			structuredResultHint: {
				type: "object",
				required: ["verdict", "reason", "missing_requirements"],
				properties: {
					verdict: { type: "string", enum: ["ship", "fix", "needs_user"] },
					reason: { type: "string" },
					missing_requirements: {
						type: "array",
						items: { type: "string" },
					},
				},
				additionalProperties: false,
			},
		});

		expect(output.contract.result_contract_text).toContain(
			"strict JSON string",
		);
		expect(output.contract.structured_result_hint).toMatchObject({
			properties: {
				verdict: { enum: ["ship", "fix", "needs_user"] },
			},
		});
		expect(output.item.text).toContain("ship | fix | needs_user");
		// The agent is told the verdict format, not which node reads it.
		expect(output.item.text).not.toContain("DecisionNode");
	});

	it("injects explicitly loaded skill fragments into layer 8 and records effects", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T02:00:03.500Z",
		}).effectivePolicy;

		const result = buildStaticAINodeModelRequest({
			model: { provider_id: "fake", model_id: "deterministic" },
			requestProvenance: {
				actor_id: "actor_captain",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
				node_run_id: "node_run_1",
				graph_node_id: "agent",
			},
			loadedSkillFragments: [
				{
					name: "frontend-review",
					content_hash: "hash_frontend",
					title: "Skill: frontend-review",
					text: "# Frontend Review\n\nCheck layout.",
					skill_revision_id: "skill_revision_frontend",
					loaded_at: "2026-05-16T02:00:03.000Z",
					provenance: {
						actor_id: "actor_captain",
						conversation_id: "conversation_1",
						turn_id: "turn_1",
						node_run_id: "node_run_1",
						tool_invocation_id: "tool_invocation_skill_load",
					},
				},
			],
			abilities: {
				effectivePolicy: policy,
				nodeKind: "AINode",
				toolCatalog: { specs: [] },
				skillCandidates: [
					{
						name: "frontend-review",
						summary: "Review frontend work",
						content_hash: "hash_frontend",
					},
				],
			},
			output: {},
		});

		const skillItem = result.request.input.find(
			(item) => item.title === "Skill: frontend-review",
		);
		expect(skillItem).toMatchObject({
			kind: "context",
			role_hint: "developer",
			layer: "policy_filtered_abilities",
			provenance: {
				component: "skills",
				ref: "skill_revision_frontend",
			},
		});
		expect(skillItem?.text).toContain("# Frontend Review");
		expect(result.request.input.map((item) => item.layer)).toEqual([
			"base_instructions",
			"actor_definition",
			"session_project_context",
			"policy_filtered_abilities",
			"policy_filtered_abilities",
			"output_contract",
		]);
	});

	it("filters loaded skill fragments by current skill policy before injection", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: {
				id: "policy_loaded_skill_filter",
				skills: { skillNames: { deny: ["blocked-skill"] } },
			},
			now: () => "2026-05-16T02:00:03.750Z",
		}).effectivePolicy;

		const selected = selectLoadedSkillFragments({
			effectivePolicy: policy,
			loadedFragments: [
				{
					name: "allowed-skill",
					content_hash: "hash_allowed",
					skill_revision_id: "skill_revision_allowed",
					text: "Allowed instructions.",
				},
				{
					name: "blocked-skill",
					content_hash: "hash_blocked",
					skill_revision_id: "skill_revision_blocked",
					text: "Blocked instructions.",
				},
			],
		});

		expect(selected.fragments.map((fragment) => fragment.name)).toEqual([
			"allowed-skill",
		]);
	});

	it("composes a static provider-neutral AINode request in the fixed 10-layer order", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T02:00:04.000Z",
		}).effectivePolicy;

		const result = buildStaticAINodeModelRequest({
			model: { provider_id: "fake", model_id: "deterministic" },
			requestProvenance: {
				session_id: "session_1",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
				flow_run_id: "flow_run_1",
				node_run_id: "node_run_1",
				graph_node_id: "agent",
				actor_id: "actor_captain",
			},
			baseInstructions: "Base protocol.",
			actorDefinition: {
				actorKind: "captain_agent",
				displayName: "Captain Agent",
				text: "You own this graph node.",
			},
			sessionProjectContext: [
				"Project goal: ship the fixture.",
				"No global transcript.",
			],
			visit: { graphNodeId: "agent" },
			nodeTasks: { title: "Node tasks", text: "First fragment.\n\nSecond fragment." },
			toolResultFollowups: [{ toolCallId: "spawn_plan", toolId: "tool:agent.spawn", ok: true, modelText: "Use inert snapshots only." }],
			owningActorHistory: [
				{
					turnId: "turn_prior",
					role: "assistant",
					text: "Prior same-actor context.",
					flowRunId: "flow_run_1",
					nodeRunId: "node_run_prior",
				},
			],
			abilities: {
				effectivePolicy: policy,
				nodeKind: "AINode",
				toolCatalog: { specs: [toolSpec("tool:file.read", "file")] },
			},
			output: {},
		});

		expect([...new Set(result.request.input.map((item) => item.layer))]).toEqual([...FIXED_AI_NODE_CONTEXT_LAYER_ORDER]);
		const layer = (name: string) => result.request.input.find((item) => item.layer === name);
		expect(layer("node_tasks")?.text).toBe("First fragment.\n\nSecond fragment.");
		expect(layer("graph_run_frame")?.text).toBe("Task handed to you: agent.");
		expect(result.request.input.find((item) => item.tool_result?.toolCallId === "spawn_plan")?.text).toContain("Use inert snapshots only.");
		// An earlier Turn stays in the cached prefix, ahead of this visit's frame.
		expect(result.request.input[4]).toMatchObject({ layer: "owning_actor_history", role_hint: "assistant", text: "Prior same-actor context." });
		expect(result.request.tools?.map((tool) => tool.id)).toEqual([
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:file.read",
			"tool:user.input_request",
		]);
		expect(
			(result.request as Record<string, unknown>).messages,
		).toBeUndefined();
	});

	it("keeps structured tool-result correlation alongside the text fallback", () => {
		const policy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T02:00:05.000Z",
		}).effectivePolicy;

		const result = buildStaticAINodeModelRequest({
			model: { provider_id: "fake", model_id: "deterministic" },
			requestProvenance: {
				session_id: "session_1",
				conversation_id: "conversation_1",
				turn_id: "turn_1",
				graph_node_id: "agent",
				actor_id: "actor_captain",
			},
			baseInstructions: "Base protocol.",
			actorDefinition: { actorKind: "captain_agent", text: "Captain." },
			sessionProjectContext: "Project.",
			visit: { graphNodeId: "agent" },
			nodeTasks: { title: "Node tasks", text: "Continue." },
			toolResultFollowups: [
				{
					toolCallId: "call_previous",
					toolId: "tool:file.read",
					ok: true,
					modelText: "Tool result text.",
					toolArguments: { text: "Previous request." },
					providerMetadata: {
						provider_tool_name: "provider_tool",
						provider_call_id: "call_previous",
						provider_item_id: "item_previous",
					},
				},
			],
			abilities: {
				effectivePolicy: policy,
				nodeKind: "AINode",
				toolCatalog: { specs: [] },
			},
			output: {},
		});

		const toolResult = result.request.input.find(
			(item) => item.kind === "tool_result",
		);
		expect(toolResult?.text).toContain("Tool call id: call_previous");
		expect(toolResult?.text).toContain("Model text:\nTool result text.");
		expect(toolResult?.tool_result).toMatchObject({
			toolCallId: "call_previous",
			toolId: "tool:file.read",
			toolArguments: { text: "Previous request." },
			providerMetadata: {
				provider_tool_name: "provider_tool",
				provider_call_id: "call_previous",
				provider_item_id: "item_previous",
			},
		});
	});

	it("keeps framework-looking behavioral text byte-significant while normalizing only generated envelopes", () => {
		const literalA = "a".repeat(32);
		const literalB = "b".repeat(32);
		const locations = [
			"actor",
			"session_project",
			"node_label_goal",
			"repair_diagnostic",
			"handoff_result",
			"history",
			"tool_summary",
			"tool_model_text",
		] as const;

		for (const location of locations) {
			const left = buildNormalizationBoundaryRequest(location, literalA, "c");
			const right = buildNormalizationBoundaryRequest(location, literalB, "c");
			const normalized = recordingRequestValue(
				left,
			) as typeof left;
			const targetTitle = normalizationBoundaryItemTitle(location);
			// History is native: the entry has no display title, only its layer and kind.
			const normalizedItem = location === "history"
				? normalized.input.find((item) => item.layer === "owning_actor_history" && item.kind === "history")
				: normalized.input.find((item) => item.title === targetTitle);

			expect(normalizedItem?.text, `${location} literal text`).toContain(
				literalA,
			);
			expect(JSON.stringify(normalized)).not.toContain(
				"recording_normalization",
			);
			expect(hashModelRequest(left), `${location} request hash`).not.toBe(
				hashModelRequest(right),
			);
		}

		const structuralLeft = buildNormalizationBoundaryRequest(
			"history",
			literalA,
			"d",
		);
		const structuralRight = buildNormalizationBoundaryRequest(
			"history",
			literalA,
			"e",
		);
		expect(hashModelRequest(structuralLeft)).toBe(
			hashModelRequest(structuralRight),
		);
	});

	it("binds a static AINode builder authority to the complete request and transfers it only through safe dispatch preparation", () => {
		const request = buildNormalizationBoundaryRequest(
			"history",
			"a".repeat(32),
			"f",
		);
		const sourceBytes = JSON.stringify(request);
		const prepared = prepareModelRequestForDispatch(request);

		expect(prepared).not.toBe(request);
		expect(JSON.stringify(prepared)).toBe(sourceBytes);
		expect(JSON.stringify(request)).toBe(sourceBytes);
		expect(sourceBytes).not.toContain("normalization_authority");
		expect(sourceBytes).not.toContain("request_snapshot");

		const rewritten = buildNormalizationBoundaryRequest(
			"history",
			"a".repeat(32),
			"f",
		);
		rewritten.input.find(
			(item) => item.title === "Node tasks",
		)!.text = "Changed after builder completion.";
		expect(() => prepareModelRequestForDispatch(rewritten)).toThrow(
			/whole model request|request normalization authorization|request mutation/i,
		);

		const detached = buildNormalizationBoundaryRequest(
			"history",
			"a".repeat(32),
			"f",
		);
		const actorIndex = detached.input.findIndex(
			(item) => item.title === "Role",
		);
		detached.input[actorIndex] = JSON.parse(
			JSON.stringify(detached.input[actorIndex]),
		);
		expect(() => prepareModelRequestForDispatch(detached)).toThrow(
			/whole model request|request normalization authorization|detached/i,
		);
	});
});

type NormalizationBoundaryLocation =
	| "actor"
	| "session_project"
	| "node_label_goal"
	| "repair_diagnostic"
	| "handoff_result"
	| "history"
	| "tool_summary"
	| "tool_model_text";

function buildNormalizationBoundaryRequest(
	location: NormalizationBoundaryLocation,
	literalId: string,
	structuralId: string,
) {
	const generated = (prefix: string) => `${prefix}_${structuralId.repeat(32)}`;
	const literalTurn = `turn_${literalId}`;
	const literalContent = `content_${literalId}`;
	const policy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		now: () => "2026-05-16T02:00:06.000Z",
	}).effectivePolicy;
	return buildStaticAINodeModelRequest({
		model: { provider_id: "recorded", model_id: "fixture" },
		requestProvenance: {
			session_id: "session_stable",
			conversation_id: generated("conversation"),
			turn_id: generated("turn"),
			flow_run_id: generated("flow_run"),
			node_run_id: generated("node_run"),
			graph_node_id: "agent",
			actor_id: generated("actor"),
		},
		recording: { request_match_key: "flow.agent.turn-01" },
		actorDefinition: {
			actorKind: "captain_agent",
			text:
				location === "actor"
					? `Literal actor body:\nActor id: ${literalTurn}`
					: "Stable actor body.",
		},
		sessionProjectContext:
			location === "session_project"
				? `Session: session_${literalId}\nProject root: project_${literalId}`
				: "Stable project context.",
		visit: {
			graphNodeId: "agent",
			nodeLabel:
				location === "node_label_goal"
					? `Literal label\nFlowRun: ${literalTurn}`
					: "Stable label",
		},
		repairContext: {
			repairAttempt: 1,
			guardCheckId: generated("event"),
			diagnostics: [
				{
					code: "REPAIR",
					message:
						location === "repair_diagnostic"
							? `Literal diagnostic ${literalTurn}`
							: "Stable diagnostic.",
				},
			],
		},
		nodeTasks: { title: "Node tasks", text: "Continue." },
		owningActorHistory: [
			{
				turnId: generated("turn"),
				role: "assistant",
				flowRunId: generated("flow_run"),
				nodeRunId: generated("node_run"),
				text:
					location === "history"
						? `Literal body\nTurn ${literalTurn} [assistant]: still literal`
						: "Stable history body.",
			},
		],
		toolResultFollowups: [
			{ toolCallId: generated("tool_invocation"), toolId: "tool:agent.spawn", ok: true,
			  modelText: location === "handoff_result" ? `Literal child result\nAccepted result handoff (message=${literalTurn}):` : "Stable child result." },
			{
				toolCallId: generated("tool_invocation"),
				toolId: "tool:file.read",
				ok: true,
				summary:
					location === "tool_summary"
						? `Literal summary\nTool call id: ${literalTurn}`
						: "Stable summary.",
				modelText:
					location === "tool_model_text"
						? `Literal model text\nContent refs: ${literalContent}`
						: "Stable model text.",
				contentRefs: [generated("content")],
			},
		],
		abilities: {
			effectivePolicy: policy,
			nodeKind: "AINode",
			toolCatalog: { specs: [] },
		},
		output: {},
	}).request;
}

function normalizationBoundaryItemTitle(
	location: NormalizationBoundaryLocation,
): string {
	if (location === "actor") return "Role";
	if (location === "session_project") return "Session and project context";
	if (location === "node_label_goal") return "";
	if (location === "repair_diagnostic") {
		return "AINode repair context";
	}
	if (location === "handoff_result") return "Tool result followup: tool:agent.spawn";
	if (location === "history") return "Owning Actor history";
	return "Tool result followup: tool:file.read";
}

function toolSpec(
	id: string,
	kind: "file" | "shell",
	annotations: { mutating?: boolean } = {},
) {
	return {
		id,
		description: `${id} description`,
		input_schema: { type: "object", additionalProperties: true },
		kind,
		mutating: annotations.mutating,
		annotations,
		source: { component: "tools" as const, ref: id },
	};
}

describe("reasoning items in owning-actor history", () => {
	const reasoning = { item_id: "rs_1", summary: ["Plan the fix"], encrypted_content: "enc_1", provider_id: "openai", model_id: "gpt-5.6" };
	const build = (model: { provider_id: string; model_id: string }) => {
		const policy = resolveNodeAbilityPolicy({ nodeKind: "AINode", graphNodeId: "agent",
			now: () => "2026-10-02T00:00:00.000Z" }).effectivePolicy;
		return buildStaticAINodeModelRequest({
			model,
			requestProvenance: { session_id: "session_rs", conversation_id: "conversation_rs", turn_id: "turn_rs" },
			baseInstructions: "Base.", actorDefinition: { actorKind: "captain_agent", text: "Agent." },
			nodeTasks: { title: "Node tasks", text: "Continue." },
			owningActorHistory: [
				{ turnId: "turn_before", role: "user", text: "Fix it." },
				{ turnId: "turn_before", role: "assistant", text: "", reasoning, itemId: "item_rs" },
				{ turnId: "turn_before", role: "assistant", text: "Done." },
			],
			abilities: { effectivePolicy: policy, nodeKind: "AINode", toolCatalog: { specs: [] } },
			output: {},
		}).request;
	};

	it("replays a reasoning item right before its message for the model that produced it", () => {
		const request = build({ provider_id: "openai", model_id: "gpt-5.6" });
		const history = request.input.filter((item) => item.layer === "owning_actor_history");
		expect(history.map((item) => item.kind)).toEqual(["history", "reasoning", "history"]);
		expect(history[1]).toMatchObject({ role_hint: "assistant", text: "", reasoning, provenance: { component: "messages", ref: "item_rs" } });
		const payloads = openAiInputPayloads(request.input) as Array<Record<string, unknown>>;
		const reasoningIndex = payloads.findIndex((item) => item.type === "reasoning");
		expect(payloads[reasoningIndex]).toEqual({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan the fix" }], encrypted_content: "enc_1" });
		expect(payloads.findIndex((item) => item.content === "Done.")).toBe(reasoningIndex + 1);
	});

	it("keeps another model's reasoning item in the request and drops it at the provider boundary", () => {
		// The final model is only known at dispatch (conversation overrides), so the builder keeps every reasoning item.
		const request = build({ provider_id: "openai", model_id: "gpt-5.6-sol" });
		const history = request.input.filter((item) => item.layer === "owning_actor_history");
		expect(history.map((item) => item.kind)).toEqual(["history", "reasoning", "history"]);
		const payloads = openAiInputPayloads(request.input, { model: request.model }) as Array<Record<string, unknown>>;
		expect(payloads.some((item) => item.type === "reasoning")).toBe(false);
		expect(JSON.stringify(payloads)).not.toContain("enc_1");
	});
});
