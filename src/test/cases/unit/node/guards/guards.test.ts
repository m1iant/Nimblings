import { describe, expect, it } from "vitest";

import {
	guardCheckResultSchema,
	inputGuardConfigSchema,
	requestedAbilityPolicySchema,
	type RequestedAbilityPolicy,
} from "../../../../../core";
import {
	AGENT_SPAWN_TOOL_SPEC,
	createFrameworkToolHandlers,
	createToolRegistry,
	type ToolSpec,
} from "../../../../../tools";
import { createTypeScriptExecutionService } from "../../../../../typescriptExecution/index";
import { buildPolicyFilteredAbilityLayer } from "../../../../../modelContext";
import {
	createGuardRunner,
} from "../../../../../guards/index";
import {
	checkFileAllowed,
	checkShellAllowed,
	checkAINodeShellInvocationAllowed,
	checkMcpToolAllowed,
	checkSkillLoadAllowed,
	checkAgentSpawnAllowed,
	checkVariableAccessAllowed,
	resolveNodeAbilityPolicy,
	buildModelVisibleAbilities,
} from "../../../../../abilityPolicy";

describe("guards deterministic runtime", () => {
	it("rejects mismatched content with a reason, but throws on missing inputs and invalid check configuration", async () => {
		const runner = createGuardRunner();
		const checker = {
			kind: "regex" as const,
			input: { kind: "control_handoff" as const },
			pattern: "^ship$",
		};
		await expect(
			runner.evaluateExpressionAsync({
				expression: { kind: "check", checker },
				context: { controlHandoffText: "draft", dataInputs: [] },
			}),
		).resolves.toMatchObject({ ok: false, reason: "Expected input to match the pattern ^ship$." });
		await expect(
			runner.evaluateExpressionAsync({
				expression: { kind: "not", item: { kind: "check", checker } },
				context: { dataInputs: [] },
			}),
		).rejects.toThrow("no Handoff Text");
		await expect(
			runner.evaluateExpressionAsync({
				expression: { kind: "check", checker: { ...checker, pattern: "[" } },
				context: { controlHandoffText: "draft", dataInputs: [] },
			}),
		).rejects.toThrow(SyntaxError);
		expect(() =>
			runner.evaluateIncomingContract({
				contract: { kind: "json" },
				context: { dataInputs: [] },
			}),
		).toThrow("no data input");
	});

	it.each(["check", "all", "any", "not"] as const)(
		"propagates a TypeScript exception through %s instead of treating it as rejected",
		async (kind) => {
			const runner = createGuardRunner();
			const leaf = {
				kind: "check" as const,
				checker: { kind: "typescript_guard" as const, code: "return true;" },
			};
			const expression =
				kind === "check"
					? leaf
					: kind === "not"
						? { kind, item: leaf }
						: { kind, items: [leaf] };
			const error = new Error("service could not read checker input");
			await expect(
				runner.evaluateExpressionAsync({
					expression,
					context: { dataInputs: [] },
					executeTypeScriptGuard: async () => {
						throw error;
					},
				}),
			).rejects.toBe(error);
			await expect(
				runner.evaluateExpressionAsync({
					expression,
					context: { dataInputs: [] },
				}),
			).rejects.toThrow("needs a TypeScript execution boundary");
		},
	);

	it("gives a nested Guard that rejected without a reason a fixed reason", async () => {
		const result = await createGuardRunner().evaluateExpressionAsync({
			expression: {
				kind: "any",
				items: [
					{
						kind: "check",
						checker: { kind: "typescript_guard", code: "return false;" },
					},
				],
			},
			context: { dataInputs: [] },
			executeTypeScriptGuard: async () => ({ ok: false }),
		});
		expect(result.ok).toBe(false);
		expect(result.reason).toBe(
			"A nested Guard rejected the input without a reason.",
		);
	});

	it("rejects v0-shaped guard expressions at the schema boundary", () => {
		expect(
			inputGuardConfigSchema.safeParse({
				expression: {
					kind: "and",
					items: [],
				},
			}).success,
		).toBe(false);

		expect(
			inputGuardConfigSchema.safeParse({
				expression: {
					kind: "check",
					checker: {
						kind: "file.exists",
						path: "README.md",
					},
				},
			}).success,
		).toBe(false);
	});

	it("evaluates fixed checkers and exposes normalized typed views", async () => {
		const runner = createGuardRunner();
		const result = await runner.evaluateExpressionAsync({
			expression: {
				kind: "all",
				items: [
					{
						kind: "check",
						checker: {
							kind: "enum",
							input: { kind: "data_input", input_name: "verdict" },
							values: ["ship", "fix"],
							expose_as: "verdict",
						},
					},
					{
						kind: "check",
						checker: {
							kind: "regex",
							input: { kind: "data_input", input_name: "ticket" },
							pattern: "^ISSUE-(\\d+)$",
							expose_as: "ticket",
						},
					},
				],
			},
			context: {
				dataInputs: [
					{
						inputName: "verdict",
						text: " SHIP ",
						sourceNodeId: "classifier",
						edgeId: "d_classifier_decide",
					},
					{
						inputName: "ticket",
						text: "ISSUE-42",
						sourceNodeId: "ticketer",
						edgeId: "d_ticket_decide",
					},
				],
			},
		});

		expect(result).toMatchObject({
			ok: true,
			typed_views: [
				{ name: "verdict", value_kind: "enum", value: "ship" },
				{
					name: "ticket",
					value_kind: "regex_match",
					value: { full_match: "ISSUE-42", groups: ["42"] },
				},
			],
		});
	});

	it("validates incoming JSON contract and rejects malformed handoff text", () => {
		const runner = createGuardRunner();
		const passed = runner.evaluateIncomingContract({
			contract: {
				kind: "json",
				schema: {
					type: "object",
					required: ["verdict"],
					properties: {
						verdict: { type: "string", enum: ["ship", "fix"] },
					},
					additionalProperties: false,
				},
			},
			context: {
				dataInputs: [
					{
						inputName: "analysis",
						text: '{"verdict":"ship"}',
						sourceNodeId: "analysis",
						edgeId: "d_analysis",
					},
				],
			},
		});
		const failed = runner.evaluateIncomingContract({
			contract: { kind: "json" },
			context: {
				dataInputs: [
					{
						inputName: "analysis",
						text: "{not json",
						sourceNodeId: "analysis",
						edgeId: "d_analysis",
					},
				],
			},
		});

		expect(passed).toMatchObject({
			ok: true,
			typed_views: [
				{ name: "analysis", value_kind: "json", value: { verdict: "ship" } },
			],
		});
		expect(failed).toMatchObject({
			ok: false,
			reason: expect.any(String),
			failing_input: {
				input_name: "analysis",
				source_node_id: "analysis",
				edge_id: "d_analysis",
			},
		});
	});
});

describe("guard ability policy", () => {
	it("AGENT-003 content atomicity runtime spec authority remediation projects visible agent.spawn and framework contracts from normalized runtime ToolSpecs", () => {
		const resolution = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-07-02T00:00:00.000Z",
		});
		const visible = buildPolicyFilteredAbilityLayer({
			effectivePolicy: resolution.effectivePolicy,
			nodeKind: "AINode",
			actorKind: "captain_agent",
			toolCatalog: { specs: [] },
			agentSpawnCatalog: {
				enabled: true,
				allowedAgentKinds: ["ordinary"],
			},
		}).visible;
		const visibleAgent = visible.toolSpecs.find(
			(spec) => spec.id === AGENT_SPAWN_TOOL_SPEC.tool_id,
		);
		if (!visibleAgent) throw new Error("Expected visible agent.spawn spec.");
		const expectedAgent = runtimeSpecProjection(AGENT_SPAWN_TOOL_SPEC);
		const expectedAgentSchema = structuredClone(
			expectedAgent.input_schema,
		) as Record<string, unknown>;
		const expectedAgentProperties = expectedAgentSchema.properties as Record<
			string,
			Record<string, unknown>
		>;
		// Only the "ordinary" Guard category: Teammate and existing-Agent targets, no new Nimbling.
		const fullTarget = expectedAgentProperties.target as { anyOf: unknown[] };
		expectedAgentSchema.required = ["prompt", "target"];
		expectedAgentProperties.target = {
			...fullTarget,
			anyOf: fullTarget.anyOf.filter((option) => !JSON.stringify(option).includes('"new"')),
		};

		// Captain retains the full normalized tool even when supplied through the capability catalog.
		expect(visibleAgent).toEqual({
			...expectedAgent,
			input_schema: expectedAgentSchema,
		});
		expect(
			(
				(visibleAgent.input_schema as Record<string, unknown>)
					.properties as Record<string, unknown>
			).requested_kind,
		).toBeUndefined();

		const runtimeFramework = createToolRegistry(
			createFrameworkToolHandlers(),
		).listSpecs();
		for (const runtimeSpec of runtimeFramework) {
			const visibleSpec = visible.toolSpecs.find(
				(spec) => spec.id === runtimeSpec.tool_id,
			);
			expect(visibleSpec).toEqual(runtimeSpecProjection(runtimeSpec));
			expect(visibleSpec?.annotations?.framework_control).toBe(true);
		}
	});

	it("resolves full_auto by default and allows configured v1 abilities without approval behavior", () => {
		const resolution = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeRunId: "node_run_agent",
			now: () => "2026-05-16T01:00:00.000Z",
		});
		const ctx = {
			effectivePolicy: resolution.effectivePolicy,
			surface: "model_tool_call" as const,
			graphNodeId: "agent",
			nodeRunId: "node_run_agent",
		};

		expect(resolution.effectivePolicy).toMatchObject({
			profile: "full_auto",
			files: { read: { allow: "*" }, write: { allow: "*" } },
			shell: { enabled: true, commands: { allow: "*" }, pty: "deny" },
			mcp: { servers: { allow: "*" }, tools: { allow: "*" } },
			skills: { skillNames: { allow: "*" }, load: "allow" },
			agents: { spawn: "allow" },
		});
		expect(
			checkFileAllowed(
				{ action: "write", path: "/tmp/outside-workspace.txt" },
				ctx,
			),
		).toMatchObject({
			allowed: true,
			reasonCode: "full_auto_allowed",
		});
		expect(
			checkShellAllowed(
				{ command: "git status", cwd: "/tmp/outside" },
				{ ...ctx, surface: "shell_node" },
			),
		).toMatchObject({
			allowed: true,
			reasonCode: "full_auto_allowed",
		});
		expect(
			checkShellAllowed(
				{ command: "git status" },
				{ ...ctx, surface: "shell_node" },
			),
		).toMatchObject({
			allowed: true,
			reasonCode: "full_auto_allowed",
		});
		expect(
			checkMcpToolAllowed(
				"github",
				"listIssues",
				{},
				{ ...ctx, surface: "mcp_internal" },
			),
		).toMatchObject({
			allowed: true,
			reasonCode: "full_auto_allowed",
		});
		expect(
			checkSkillLoadAllowed("tester", {
				...ctx,
				surface: "skill_load",
			}),
		).toMatchObject({
			allowed: true,
			reasonCode: "full_auto_allowed",
		});
		expect(
			checkAgentSpawnAllowed(
				{ agentKind: "ordinary", requestedDepth: 1 },
				{ ...ctx, surface: "agent_spawn" },
			),
		).toMatchObject({
			allowed: true,
			reasonCode: "full_auto_allowed",
		});
	});

	it("keeps custom deny behavior strict and applies node-kind variable write caps", () => {
		expect(
			requestedAbilityPolicySchema.safeParse({
				id: "policy_bad",
				profile: "custom",
				approval_prompt: true,
			}).success,
		).toBe(false);

		const resolution = resolveNodeAbilityPolicy({
			nodeKind: "DecisionNode",
			graphNodeId: "decide",
			nodeGuardPolicy: {
				id: "policy_node_custom",
				profile: "custom",
				files: { write: { deny: ["/secret*"] } },
				shell: { enabled: false },
				variables: { write: { allow: ["counter"] } },
			},
			now: () => "2026-05-16T01:00:01.000Z",
		});
		const ctx = {
			effectivePolicy: resolution.effectivePolicy,
			surface: "flow_variable" as const,
			graphNodeId: "decide",
		};

		expect(
			checkFileAllowed(
				{ action: "write", path: "/secret.txt" },
				{ ...ctx, surface: "tool_node" },
			),
		).toMatchObject({
			allowed: false,
			reasonCode: "file_write_denied",
		});
		expect(
			checkShellAllowed(
				{ command: "echo ok" },
				{ ...ctx, surface: "shell_node" },
			),
		).toMatchObject({
			allowed: false,
			reasonCode: "shell_disabled",
		});
		expect(
			checkVariableAccessAllowed(
				{ action: "write", variableName: "counter" },
				ctx,
			),
		).toMatchObject({
			allowed: false,
			reasonCode: "variable_access_denied",
		});
		expect(
			checkMcpToolAllowed(
				"github",
				"search",
				{},
				{
					...ctx,
					surface: "mcp_internal",
					effectivePolicy: resolveNodeAbilityPolicy({
						nodeKind: "AINode",
						graphNodeId: "agent",
						nodeGuardPolicy: {
							id: "policy_mcp_tool_deny",
							profile: "custom",
							mcp: { tools: { deny: ["mcp:github.search"] } },
						},
						now: () => "2026-05-16T01:00:01.500Z",
					}).effectivePolicy,
				},
			),
		).toMatchObject({
			allowed: false,
			reasonCode: "mcp_tool_denied",
		});
		expect(resolution.nodeKindCapsApplied).toContain(
			"variables.write:TypeScriptNode-only",
		);
	});

	it("applies recursive File path policy consistently to read, write, and delete", () => {
		const effectivePolicy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: {
				id: "policy_recursive_gallery_files",
				profile: "custom",
				files: {
					read: {
						allow: ["gallery/**"],
						deny: ["gallery/private/**"],
					},
					write: {
						allow: ["gallery/**"],
						deny: ["gallery/private/**"],
					},
					delete: {
						allow: ["gallery/**"],
						deny: ["gallery/private/**"],
					},
				},
			},
			now: () => "2026-07-28T00:00:00.000Z",
		}).effectivePolicy;
		const ctx = {
			effectivePolicy,
			surface: "model_tool_call" as const,
			graphNodeId: "agent",
		};

		for (const action of ["read", "write", "delete"] as const) {
			for (const path of [
				"gallery/package.json",
				"gallery/src/app.ts",
				"gallery/dist/index.html",
				"gallery/dist/assets/app.js",
			]) {
				expect(checkFileAllowed({ action, path }, ctx)).toMatchObject({
					allowed: true,
					reasonCode: "explicit_allow",
				});
			}
			for (const path of [
				"gallery2/app.ts",
				"other/gallery/app.ts",
				"/gallery/app.ts",
				"gallery/private/key",
			]) {
				expect(checkFileAllowed({ action, path }, ctx)).toMatchObject({
					allowed: false,
				});
			}
		}
	});

	it("preserves recursive compatibility for gallery/* and exact File matching", () => {
		const resolve = (allow: string[]) =>
			resolveNodeAbilityPolicy({
				nodeKind: "AINode",
				graphNodeId: "agent",
				nodeGuardPolicy: {
					id: `policy_${allow.join("_")}`,
					profile: "custom",
					files: { read: { allow } },
				},
				now: () => "2026-07-28T00:00:00.000Z",
			}).effectivePolicy;
		const ctx = {
			effectivePolicy: resolve(["gallery/*"]),
			surface: "model_tool_call" as const,
			graphNodeId: "agent",
		};
		expect(
			checkFileAllowed(
				{ action: "read", path: "gallery/src/app.ts" },
				ctx,
			),
		).toMatchObject({ allowed: true });

		const exactCtx = {
			...ctx,
			effectivePolicy: resolve(["gallery/app.js"]),
		};
		expect(
			checkFileAllowed(
				{ action: "read", path: "gallery/app.js" },
				exactCtx,
			),
		).toMatchObject({ allowed: true });
		expect(
			checkFileAllowed(
				{ action: "read", path: "gallery/src/app.js" },
				exactCtx,
			),
		).toMatchObject({ allowed: false });
	});

	it("rejects unsupported internal File globstars at the policy schema", () => {
		for (const pattern of ["gallery/**/secret.txt", "gallery/src/**/app.ts"]) {
			const parsed = requestedAbilityPolicySchema.safeParse({
				id: "policy_bad_file_globstar",
				files: { read: { allow: [pattern] } },
			});
			expect(parsed.success).toBe(false);
			if (!parsed.success) {
				expect(parsed.error.issues[0]?.message).toBe(
					`Unsupported file policy globstar pattern "${pattern}". Only a terminal directory/** form is supported.`,
				);
			}
		}
		expect(
			requestedAbilityPolicySchema.safeParse({
				id: "policy_supported_file_patterns",
				files: {
					read: {
						allow: [
							"*",
							"gallery/*",
							"gallery/**",
							"gallery/app.js",
							"*/app.ts",
						],
					},
				},
			}).success,
		).toBe(true);
	});

	it("builds model-visible ability snapshots for full_auto AINodes", () => {
		const resolution = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T01:00:02.000Z",
		});
		const visible = buildPolicyFilteredAbilityLayer({
			effectivePolicy: resolution.effectivePolicy,
			nodeKind: "AINode",
			actorKind: "captain_agent",
			toolCatalog: {
				specs: [
					toolSpec("tool:file.read", "file"),
					toolSpec("tool:shell.exec", "shell", { mutating: true }),
					toolSpec("tool:introspection.query", "introspection"),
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
					match_reason: "explicit",
				},
			],
			agentSpawnCatalog: {
				enabled: true,
				allowedAgentKinds: ["ordinary", "nimbling"],
			},
		}).visible;

		expect(visible.toolIds).toEqual([
			"mcp:github.search",
			"tool:agent.spawn",
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:file.read",
			"tool:introspection.query",
			"tool:shell.exec",
			"tool:skill.load",
			"tool:user.input_request",
		]);
		expect(visible.toolSpecs.filter((spec) => spec.kind === "mcp").map((spec) => spec.id)).toEqual(["mcp:github.search"]);
		expect(visible.toolSpecs.filter((spec) => spec.kind === "framework").map((spec) => spec.id)).toEqual([
			"tool:ai_node.complete",
			"tool:ai_node.fail",
			"tool:user.input_request",
		]);
		expect(visible.skillCandidates).toEqual([
			{
				name: "tester",
				summary: "Testing guidance",
				content_hash: "hash_tester",
				match_reason: "explicit",
			},
		]);
		expect(visible.toolIds).toContain("tool:user.input_request");
		expect(visible.toolIds).not.toContain("mcp.resource.read");
		expect(visible.filtered).toEqual([]);
		expect(visible.toolSpecs.find((spec) => spec.id === "tool:agent.spawn")?.input_schema)
			.toEqual(AGENT_SPAWN_TOOL_SPEC.input_schema);
	});

	it("exposes Shell for an exact nonempty command allowlist", () => {
		const visible = shellVisibilityFor({
			id: "policy_exact_shell_visibility",
			profile: "custom",
			tools: {
				toolIds: { allow: ["tool:shell.exec"] },
				toolTags: { allow: ["shell"] },
				mutating: "allow",
			},
			shell: {
				enabled: true,
				cwd: { allow: ["gallery"] },
				commands: { allow: ["bun run build"] },
			},
		});

		expect(visible.toolIds).toContain("tool:shell.exec");
		expect(
			visible.filtered.find((item) => item.abilityId === "tool:shell.exec"),
		).toBeUndefined();
	});

	it("keeps Shell visible when a dual-edge wildcard has a concrete admitted branch", () => {
		const policy = {
			id: "policy_dual_edge_shell_visibility",
			profile: "custom",
			shell: {
				enabled: true,
				cwd: { allow: "*" },
				commands: {
					allow: ["*foo*"],
					deny: ["*f*"],
				},
			},
		} satisfies RequestedAbilityPolicy;
		expect(requestedAbilityPolicySchema.safeParse(policy).success).toBe(true);

		const effectivePolicy = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: policy,
			now: () => "2026-07-25T00:00:00.000Z",
		}).effectivePolicy;
		expect(
			checkShellAllowed(
				{ command: "barfoo*", cwd: "gallery" },
				{
					effectivePolicy,
					surface: "model_tool_call",
					graphNodeId: "agent",
				},
			),
		).toMatchObject({ allowed: true, reasonCode: "explicit_allow" });

		expect(shellVisibilityFor(policy).toolIds).toContain("tool:shell.exec");
	});

	it.each([
		{
			label: "disabled Shell",
			policy: {
				id: "policy_shell_visibility_disabled",
				profile: "custom",
				shell: {
					enabled: false,
					commands: { allow: ["bun run build"] },
				},
			} satisfies RequestedAbilityPolicy,
			reasonCode: "shell_disabled",
		},
		{
			label: "empty command domain",
			policy: {
				id: "policy_shell_visibility_empty",
				profile: "custom",
				shell: { enabled: true, commands: { allow: [] } },
			} satisfies RequestedAbilityPolicy,
			reasonCode: "shell_command_denied",
		},
		{
			label: "fully denied command domain",
			policy: {
				id: "policy_shell_visibility_fully_denied",
				profile: "custom",
				shell: {
					enabled: true,
					commands: {
						allow: ["bun run build"],
						deny: ["bun run build"],
					},
				},
			} satisfies RequestedAbilityPolicy,
			reasonCode: "shell_command_denied",
		},
		{
			label: "empty cwd domain",
			policy: {
				id: "policy_shell_visibility_empty_cwd",
				profile: "custom",
				shell: {
					enabled: true,
					cwd: { allow: [] },
					commands: { allow: ["bun run build"] },
				},
			} satisfies RequestedAbilityPolicy,
			reasonCode: "shell_command_denied",
		},
		{
			label: "tool id denial",
			policy: {
				id: "policy_shell_visibility_tool_id_denied",
				profile: "custom",
				tools: { toolIds: { deny: ["tool:shell.exec"] } },
				shell: {
					enabled: true,
					commands: { allow: ["bun run build"] },
				},
			} satisfies RequestedAbilityPolicy,
			reasonCode: "tool_denied",
		},
		{
			label: "shell tag denial",
			policy: {
				id: "policy_shell_visibility_tag_denied",
				profile: "custom",
				tools: { toolTags: { deny: ["shell"] } },
				shell: {
					enabled: true,
					commands: { allow: ["bun run build"] },
				},
			} satisfies RequestedAbilityPolicy,
			reasonCode: "tool_denied",
		},
		{
			label: "mutating denial",
			policy: {
				id: "policy_shell_visibility_mutating_denied",
				profile: "custom",
				tools: { mutating: "deny" },
				shell: {
					enabled: true,
					commands: { allow: ["bun run build"] },
				},
			} satisfies RequestedAbilityPolicy,
			reasonCode: "tool_denied",
		},
	])("hides Shell for $label", ({ policy, reasonCode }) => {
		const visible = shellVisibilityFor(policy);

		expect(visible.toolIds).not.toContain("tool:shell.exec");
		expect(
			visible.filtered.find((item) => item.abilityId === "tool:shell.exec"),
		).toMatchObject({ reasonCode });
	});

	it("revalidates concrete Shell command, cwd, timeout, and output limits", () => {
		const ctx = shellInvocationContext(131_072);

		expect(
			checkShellAllowed(
				{ command: "bun run build", cwd: "gallery" },
				ctx,
			),
		).toMatchObject({ allowed: true });
		for (const request of [
			{ command: "bun test", cwd: "gallery" },
			{ command: "bun run build", cwd: "other" },
			{ command: "bun run build" },
		]) {
			expect(checkShellAllowed(request, ctx)).toMatchObject({
				allowed: false,
				reasonCode: "shell_command_denied",
			});
		}

		expect(
			checkAINodeShellInvocationAllowed(
				{
					command: "bun run build",
					cwd: "gallery",
					timeoutMs: 120_000,
					maxStdoutBytes: 131_072,
					maxStderrBytes: 131_072,
				},
				ctx,
			),
		).toMatchObject({
			allowed: true,
			evidence: { timeout_ms: 120_000 },
		});
		expect(
			checkAINodeShellInvocationAllowed(
				{
					command: "bun run build",
					cwd: "gallery",
					maxStdoutBytes: 131_072,
					maxStderrBytes: 131_072,
				},
				ctx,
			),
		).toMatchObject({
			allowed: true,
			evidence: {
				timeout_ms: 120_000,
				max_stdout_bytes: 131_072,
				max_stderr_bytes: 131_072,
			},
		});
		expect(
			checkAINodeShellInvocationAllowed(
				{ command: "bun run build", cwd: "gallery" },
				ctx,
			),
		).toMatchObject({
			allowed: true,
			evidence: {
				timeout_ms: 120_000,
				max_stdout_bytes: 65_536,
				max_stderr_bytes: 65_536,
			},
		});

		const capped = shellInvocationContext(32_768);
		for (const [request, expected] of [
			[
				{ command: "bun run build", cwd: "gallery" },
				{ max_stdout_bytes: 32_768, max_stderr_bytes: 32_768 },
			],
			[
				{
					command: "bun run build",
					cwd: "gallery",
					maxStdoutBytes: 12_000,
				},
				{ max_stdout_bytes: 12_000, max_stderr_bytes: 32_768 },
			],
			[
				{
					command: "bun run build",
					cwd: "gallery",
					maxStderrBytes: 14_000,
				},
				{ max_stdout_bytes: 32_768, max_stderr_bytes: 14_000 },
			],
			[
				{
					command: "bun run build",
					cwd: "gallery",
					maxStdoutBytes: 32_768,
					maxStderrBytes: 32_768,
				},
				{ max_stdout_bytes: 32_768, max_stderr_bytes: 32_768 },
			],
		] as const) {
			expect(
				checkAINodeShellInvocationAllowed(request, capped),
			).toMatchObject({ allowed: true, evidence: expected });
		}
		expect(
			checkAINodeShellInvocationAllowed(
				{ command: "bun run build", cwd: "gallery" },
				shellInvocationContext(),
			),
		).toMatchObject({
			allowed: true,
			evidence: {
				max_stdout_bytes: 65_536,
				max_stderr_bytes: 65_536,
			},
		});
		for (const request of [
			{
				command: "bun run build",
				cwd: "gallery",
				timeoutMs: 120_001,
				maxStdoutBytes: 131_072,
				maxStderrBytes: 131_072,
			},
			{
				command: "bun run build",
				cwd: "gallery",
				timeoutMs: 120_000,
				maxStdoutBytes: 131_073,
				maxStderrBytes: 131_072,
			},
			{
				command: "bun run build",
				cwd: "gallery",
				maxStdoutBytes: 131_072,
				maxStderrBytes: 131_073,
			},
		]) {
			expect(
				checkAINodeShellInvocationAllowed(request, ctx),
			).toMatchObject({
				allowed: false,
				reasonCode: "shell_command_denied",
			});
		}
	});

	it("filters model-visible abilities by policy, provider, node kind, and skill visibility", () => {
		const resolution = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			nodeGuardPolicy: {
				id: "policy_restrict_visibility",
				profile: "custom",
				tools: { toolIds: { deny: ["tool:shell.exec"] }, mutating: "deny" },
				shell: { enabled: false },
				mcp: { tools: { deny: ["mcp:github.search"] } },
				skills: { skillNames: { deny: ["tester"] } },
				agents: { spawn: "deny" },
			},
			now: () => "2026-05-16T01:00:03.000Z",
		});
		const visible = buildPolicyFilteredAbilityLayer({
			effectivePolicy: resolution.effectivePolicy,
			nodeKind: "AINode",
			actorKind: "nimbling_agent",
			providerCapabilities: { disabledToolIds: ["tool:file.read"] },
			toolCatalog: {
				specs: [
					toolSpec("tool:file.read", "file"),
					toolSpec("tool:file.write", "file", { mutating: true }),
					toolSpec("tool:shell.exec", "shell", { mutating: true }),
				],
			},
			mcpCatalog: {
				tools: [{ server_id: "github", tool_name: "search" }],
			},
			skillCandidates: [{ name: "tester", summary: "Testing guidance" }],
			agentSpawnCatalog: { enabled: true },
		}).visible;
		const nonAiVisible = buildPolicyFilteredAbilityLayer({
			effectivePolicy: resolution.effectivePolicy,
			nodeKind: "TypeScriptNode",
			toolCatalog: { specs: [toolSpec("tool:file.read", "file")] },
		}).visible;

		expect(visible.toolIds).toEqual([
			"tool:ai_node.complete",
			"tool:ai_node.fail",
		]);
		expect(visible.skillCandidates).toEqual([]);
		expect(visible.filtered).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					abilityId: "tool:file.read",
					reasonCode: "runtime_unavailable",
				}),
				expect.objectContaining({
					abilityId: "tool:file.write",
					reasonCode: "tool_denied",
				}),
				expect.objectContaining({
					abilityId: "tool:shell.exec",
					reasonCode: "shell_disabled",
				}),
				expect.objectContaining({
					abilityId: "mcp:github.search",
					reasonCode: "mcp_tool_denied",
				}),
				expect.objectContaining({
					abilityId: "skill:tester",
					reasonCode: "skill_denied",
				}),
				expect.objectContaining({
					abilityId: "tool:agent.spawn",
					reasonCode: "agent_spawn_denied",
				}),
				expect.objectContaining({
					abilityId: "tool:user.input_request",
					reasonCode: "tool_denied",
				}),
			]),
		);
		expect(nonAiVisible.filtered).toEqual([
			expect.objectContaining({
				abilityId: "tool:file.read",
				reasonCode: "runtime_unavailable",
			}),
		]);
	});

	it("applies provider tool count caps after deterministic ordering", () => {
		const resolution = resolveNodeAbilityPolicy({
			nodeKind: "AINode",
			graphNodeId: "agent",
			now: () => "2026-05-16T01:00:04.000Z",
		});
		const visible = buildPolicyFilteredAbilityLayer({
			effectivePolicy: resolution.effectivePolicy,
			nodeKind: "AINode",
			providerCapabilities: { maxToolCount: 2 },
			toolCatalog: {
				specs: [
					toolSpec("tool:z.last", "file"),
					toolSpec("tool:a.first", "file"),
				],
			},
		}).visible;

		expect(visible.toolIds).toEqual(["tool:a.first", "tool:ai_node.complete"]);
		expect(visible.filtered).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					abilityId: "tool:ai_node.fail",
					reasonCode: "provider_tool_limit",
				}),
				expect.objectContaining({
					abilityId: "tool:z.last",
					reasonCode: "provider_tool_limit",
				}),
			]),
		);
	});
});

function runtimeSpecProjection(spec: ToolSpec) {
	return {
		id: spec.tool_id,
		...(spec.display_name === undefined
			? {}
			: { display_name: spec.display_name }),
		description: spec.description,
		...(spec.manual === undefined ? {} : { manual: spec.manual }),
		...(spec.spec_version === undefined
			? {}
			: { spec_version: spec.spec_version }),
		...(spec.namespace === undefined ? {} : { namespace: spec.namespace }),
		...(spec.phase === undefined ? {} : { phase: spec.phase }),
		input_schema: spec.input_schema,
		kind: spec.kind,
		...(spec.mutating === undefined ? {} : { mutating: spec.mutating }),
		...(spec.source === undefined ? {} : { source: spec.source }),
		...(spec.annotations === undefined
			? {}
			: { annotations: spec.annotations }),
	};
}

function toolSpec(
	id: string,
	kind: "file" | "shell" | "introspection",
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

function shellVisibilityFor(nodeGuardPolicy: RequestedAbilityPolicy) {
	const effectivePolicy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		nodeGuardPolicy,
		now: () => "2026-07-25T00:00:00.000Z",
	}).effectivePolicy;
	return buildModelVisibleAbilities({
		effectivePolicy,
		nodeKind: "AINode",
		actorKind: "captain_agent",
		toolCatalog: {
			specs: [toolSpec("tool:shell.exec", "shell", { mutating: true })],
		},
	});
}

function shellInvocationContext(outputMaxBytes?: number) {
	const effectivePolicy = resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: "agent",
		nodeGuardPolicy: {
			id: "policy_concrete_shell_limits",
			profile: "custom",
			shell: {
				enabled: true,
				cwd: { allow: ["gallery"] },
				commands: { allow: ["bun run build"] },
				timeout_ms: { max: 120_000 },
				...(outputMaxBytes === undefined
					? {}
					: { output: { max_bytes: outputMaxBytes } }),
			},
		},
		now: () => "2026-07-25T00:00:00.000Z",
	}).effectivePolicy;
	return {
		effectivePolicy,
		surface: "model_tool_call" as const,
		graphNodeId: "agent",
	};
}

describe("the GuardCheckResult a TypeScript Guard may return (strict: no `code` field)", () => {
	it("the schema takes the current shape and refuses a `code`", () => {
		expect(guardCheckResultSchema.safeParse({ ok: true }).success).toBe(true);
		expect(guardCheckResultSchema.safeParse({ ok: false, reason: "no", expected: "a", actual: "b", repair_hint: "fix" }).success).toBe(true);
		expect(guardCheckResultSchema.safeParse({ ok: false, code: "OLD", reason: "no" }).success).toBe(false);
		expect(guardCheckResultSchema.safeParse({ ok: true, other: 1 }).success).toBe(false);
	});

	it("the TypeScript service keeps a boolean and a current object, and refuses an object that carries `code`", async () => {
		const returning = (result: unknown) => createTypeScriptExecutionService({
			runner: { async execute() { return { status: "completed" as const, result: result as never, logs: [], diagnostics: [] }; } },
		});
		const run = (service: ReturnType<typeof returning>, tag: string) => service.runTypeScriptGuard({
			code: "return true", operationRef: { typescriptExecutionId: `typescript_execution_${tag}`, operationId: `operation_${tag}` },
			inputs: {}, variableSnapshot: {}, timeoutMs: 1000,
		});
		expect(await run(returning(true), "bool_true")).toMatchObject({ kind: "succeeded", result: { ok: true } });
		expect(await run(returning(false), "bool_false")).toMatchObject({ kind: "succeeded", result: { ok: false } });
		expect(await run(returning({ ok: false, reason: "custom failure" }), "object")).toMatchObject({ kind: "succeeded", result: { ok: false, reason: "custom failure" } });
		const withCode = await run(returning({ ok: false, code: "OLD", reason: "custom failure" }), "with_code");
		expect(withCode.kind).toBe("failed");
		if (withCode.kind === "failed") expect(withCode.diagnostics.map((diagnostic) => diagnostic.code)).toContain("TYPESCRIPT_GUARD_RETURN_INVALID");
	});
});
