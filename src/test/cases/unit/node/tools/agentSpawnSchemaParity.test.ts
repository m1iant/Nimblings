import Ajv, { type AnySchema, type ErrorObject } from "ajv";
import { describe, expect, it } from "vitest";

import {
	isSupportedFilePathPattern,
	type JsonValue,
	toolPatternIssueMessage,
} from "../../../../../core";
import { providerJsonSchemaPayload } from "../../../../../model/providers/http/jsonSchemaPayload";
import {
	AGENT_SPAWN_TOOL_SPEC,
	agentSpawnGuardKind,
	createAgentSpawnToolHandlers,
	validateAgentSpawnToolInput,
	validateNewAgentSpawnToolInput,
} from "../../../../../tools/builtins/agentSpawn";
import { normalizedToolSpecHash } from "../../../../../tools/specMetadata";

const EXPECTED_SPEC_HASH =
	"9d53ce45aca01633bdace978bdaa1fa4042e663a907e78e4f4946e4517cf2a9a";
const providerSchema = providerJsonSchemaPayload(
	AGENT_SPAWN_TOOL_SPEC.input_schema,
);
const providerInputValidator = new Ajv({
	allErrors: true,
	strict: true,
}).compile(providerSchema as AnySchema);

type ProviderFailureExpectation = {
	instancePath: string;
	keyword: string;
	params?: Record<string, unknown>;
};

type PolicyParityVector = {
	label: string;
	expectedValid: boolean;
	policy: JsonValue;
	expectedProviderFailure?: ProviderFailureExpectation;
};

const policyParityVectors: PolicyParityVector[] = [
	accepted("required identity only", { id: "policy_identity_only" }),
	accepted("profile and source provenance", {
		id: "policy_provenance",
		profile: "custom",
		source: {
			kind: "agent_target_context",
			ref: "target_context:reviewer",
		},
	}),
	accepted("Tool, File, and Shell bounds", {
		id: "policy_local_tools",
		tools: {
			toolIds: {
				allow: ["tool:file.read", "tool:search.text"],
				deny: ["tool:shell.exec"],
			},
			toolTags: { allow: ["file", "search"], deny: ["shell"] },
			mutating: "deny",
		},
		files: {
			read: { allow: ["gallery/**"], deny: ["gallery/cache/**"] },
			write: { allow: "*", deny: [] },
			delete: {},
		},
		shell: {
			enabled: true,
			cwd: { allow: ["workspace*"] },
			commands: { allow: ["bun *"], deny: ["rm *"] },
			timeout_ms: { max: 5_000 },
			output: { max_bytes: 4_096 },
			pty: "deny",
		},
	}),
	accepted("Web, MCP and Skill bounds", {
		id: "policy_connected_tools",
		profile: "full_auto",
		web: {
			search: "allow",
			fetch: "deny",
			domains: { allow: ["example.com"], deny: [] },
		},
		mcp: {
			servers: { allow: ["review-server*"] },
			tools: { deny: ["mcp:review-server.dangerous-tool"] },
			resources: { allow: "*" },
		},
		skills: {
			skillNames: { allow: ["review"] },
			load: "allow",
		},
	}),
	accepted("Agent, TypeScript, and Variable bounds", {
		id: "policy_nested_execution",
		agents: {
			spawn: "allow",
			agentKinds: {
				allow: ["ordinary", "nimbling"],
				deny: ["captain"],
			},
			maxDepth: 0,
			maxFanout: 2,
			maxParallelChildren: 1,
		},
		typescript: {
			execute: "allow",
			bindings: {
				allow: ["inputs", "logs"],
				deny: ["variables.write"],
			},
			maxTimeoutMs: 2_000,
		},
		variables: {
			read: { allow: "*" },
			write: { deny: ["secrets*"] },
		},
	}),
	rejected("policy must be an object", [], "type", "/requested_ability_policy"),
	rejected(
		"missing policy id",
		{ tools: { mutating: "deny" } },
		"required",
		"/requested_ability_policy",
		{ missingProperty: "id" },
	),
	rejected(
		"empty policy id",
		{ id: "" },
		"minLength",
		"/requested_ability_policy/id",
	),
	rejected(
		"invalid profile enum",
		{ id: "policy_profile", profile: "automatic" },
		"enum",
		"/requested_ability_policy/profile",
	),
	rejected(
		"missing source kind",
		{ id: "policy_source_kind", source: { ref: "session:one" } },
		"required",
		"/requested_ability_policy/source",
		{ missingProperty: "kind" },
	),
	rejected(
		"missing source ref",
		{ id: "policy_source_ref", source: { kind: "session" } },
		"required",
		"/requested_ability_policy/source",
		{ missingProperty: "ref" },
	),
	rejected(
		"invalid source kind enum",
		{
			id: "policy_source_enum",
			source: { kind: "workspace", ref: "workspace:one" },
		},
		"enum",
		"/requested_ability_policy/source/kind",
	),
	rejected(
		"empty source ref",
		{ id: "policy_source_empty", source: { kind: "session", ref: "" } },
		"minLength",
		"/requested_ability_policy/source/ref",
	),
	rejected(
		"extra source field",
		{
			id: "policy_source_extra",
			source: { kind: "session", ref: "session:one", extra: true },
		},
		"additionalProperties",
		"/requested_ability_policy/source",
	),
	rejected(
		"extra policy field",
		{ id: "policy_extra", extra: true },
		"additionalProperties",
		"/requested_ability_policy",
	),
	rejected(
		"extra Tool field",
		{ id: "policy_tools_extra", tools: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/tools",
	),
	rejected(
		"extra Tool PatternSet field",
		{
			id: "policy_tool_pattern_extra",
			tools: { toolIds: { allow: ["tool:file.read"], extra: true } },
		},
		"additionalProperties",
		"/requested_ability_policy/tools/toolIds",
	),
	rejected(
		"non-wildcard literal PatternSet allow",
		{
			id: "policy_tool_allow_literal",
			tools: { toolIds: { allow: "tool:file.read" } },
		},
		"anyOf",
		"/requested_ability_policy/tools/toolIds/allow",
	),
	rejected(
		"non-array PatternSet deny",
		{
			id: "policy_tool_deny_type",
			tools: { toolIds: { deny: "tool:shell.exec" } },
		},
		"type",
		"/requested_ability_policy/tools/toolIds/deny",
	),
	rejected(
		"non-string PatternSet item",
		{
			id: "policy_tool_item_type",
			tools: { toolIds: { deny: [7] } },
		},
		"type",
		"/requested_ability_policy/tools/toolIds/deny/0",
	),
	rejected(
		"empty Tool ID item",
		{ id: "policy_tool_empty", tools: { toolIds: { allow: [""] } } },
		"minLength",
		"/requested_ability_policy/tools/toolIds/allow/0",
	),
	rejected(
		"invalid Tool tag item enum",
		{
			id: "policy_tool_tag",
			tools: { toolTags: { allow: ["database"] } },
		},
		"enum",
		"/requested_ability_policy/tools/toolTags/allow/0",
	),
	rejected(
		"invalid Tool mutating enum",
		{ id: "policy_tool_mutating", tools: { mutating: "prompt" } },
		"enum",
		"/requested_ability_policy/tools/mutating",
	),
	rejected(
		"extra File field",
		{ id: "policy_files_extra", files: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/files",
	),
	rejected(
		"extra File PatternSet field",
		{
			id: "policy_file_pattern_extra",
			files: { read: { allow: ["gallery/**"], extra: true } },
		},
		"additionalProperties",
		"/requested_ability_policy/files/read",
	),
	rejected(
		"internal File allow globstar",
		{
			id: "policy_file_allow_globstar",
			files: { read: { allow: ["gallery/**/secret.txt"] } },
		},
		"pattern",
		"/requested_ability_policy/files/read/allow/0",
	),
	rejected(
		"internal File deny globstar",
		{
			id: "policy_file_deny_globstar",
			files: { write: { deny: ["gallery/**/secret.txt"] } },
		},
		"pattern",
		"/requested_ability_policy/files/write/deny/0",
	),
	rejected(
		"empty File pattern item",
		{ id: "policy_file_empty", files: { delete: { allow: [""] } } },
		"minLength",
		"/requested_ability_policy/files/delete/allow/0",
	),
	rejected(
		"extra Shell field",
		{ id: "policy_shell_extra", shell: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/shell",
	),
	rejected(
		"non-boolean Shell enabled",
		{ id: "policy_shell_enabled", shell: { enabled: "yes" } },
		"type",
		"/requested_ability_policy/shell/enabled",
	),
	rejected(
		"non-wildcard Shell cwd literal",
		{ id: "policy_shell_cwd", shell: { cwd: { allow: "workspace" } } },
		"anyOf",
		"/requested_ability_policy/shell/cwd/allow",
	),
	rejected(
		"empty Shell command item",
		{ id: "policy_shell_command", shell: { commands: { deny: [""] } } },
		"minLength",
		"/requested_ability_policy/shell/commands/deny/0",
	),
	rejected(
		"extra Shell timeout field",
		{ id: "policy_timeout_extra", shell: { timeout_ms: { extra: 1 } } },
		"additionalProperties",
		"/requested_ability_policy/shell/timeout_ms",
	),
	rejected(
		"zero Shell timeout",
		{ id: "policy_timeout_zero", shell: { timeout_ms: { max: 0 } } },
		"minimum",
		"/requested_ability_policy/shell/timeout_ms/max",
	),
	rejected(
		"fractional Shell timeout",
		{ id: "policy_timeout_fraction", shell: { timeout_ms: { max: 1.5 } } },
		"type",
		"/requested_ability_policy/shell/timeout_ms/max",
	),
	rejected(
		"extra Shell output field",
		{ id: "policy_output_extra", shell: { output: { extra: 1 } } },
		"additionalProperties",
		"/requested_ability_policy/shell/output",
	),
	rejected(
		"negative Shell output limit",
		{ id: "policy_output_negative", shell: { output: { max_bytes: -1 } } },
		"minimum",
		"/requested_ability_policy/shell/output/max_bytes",
	),
	rejected(
		"fractional Shell output limit",
		{ id: "policy_output_fraction", shell: { output: { max_bytes: 1.5 } } },
		"type",
		"/requested_ability_policy/shell/output/max_bytes",
	),
	rejected(
		"invalid Shell PTY enum",
		{ id: "policy_shell_pty", shell: { pty: "prompt" } },
		"enum",
		"/requested_ability_policy/shell/pty",
	),
	rejected(
		"extra Web field",
		{ id: "policy_web_extra", web: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/web",
	),
	rejected(
		"invalid Web switch enum",
		{ id: "policy_web_switch", web: { search: "sometimes" } },
		"enum",
		"/requested_ability_policy/web/search",
	),
	rejected(
		"empty Web domain item",
		{ id: "policy_web_domain", web: { domains: { allow: [""] } } },
		"minLength",
		"/requested_ability_policy/web/domains/allow/0",
	),
	rejected(
		"extra MCP field",
		{ id: "policy_mcp_extra", mcp: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/mcp",
	),
	rejected(
		"non-wildcard MCP server literal",
		{ id: "policy_mcp_server", mcp: { servers: { allow: "server-one" } } },
		"anyOf",
		"/requested_ability_policy/mcp/servers/allow",
	),
	rejected(
		"empty MCP Tool item",
		{ id: "policy_mcp_tool", mcp: { tools: { deny: [""] } } },
		"minLength",
		"/requested_ability_policy/mcp/tools/deny/0",
	),
	rejected(
		"non-wildcard MCP resource literal",
		{
			id: "policy_mcp_resource",
			mcp: { resources: { allow: "resource-one" } },
		},
		"anyOf",
		"/requested_ability_policy/mcp/resources/allow",
	),
	rejected(
		"extra Skill field",
		{ id: "policy_skill_extra", skills: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/skills",
	),
	rejected(
		"empty Skill name item",
		{ id: "policy_skill_name", skills: { skillNames: { allow: [""] } } },
		"minLength",
		"/requested_ability_policy/skills/skillNames/allow/0",
	),
	rejected(
		"invalid Skill load enum",
		{ id: "policy_skill_load", skills: { load: "prompt" } },
		"enum",
		"/requested_ability_policy/skills/load",
	),
	rejected(
		"extra Agent field",
		{ id: "policy_agent_extra", agents: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/agents",
	),
	rejected(
		"invalid Agent spawn enum",
		{ id: "policy_agent_spawn", agents: { spawn: "prompt" } },
		"enum",
		"/requested_ability_policy/agents/spawn",
	),
	rejected(
		"invalid Agent kind item enum",
		{
			id: "policy_agent_kind",
			agents: { agentKinds: { allow: ["teammate"] } },
		},
		"enum",
		"/requested_ability_policy/agents/agentKinds/allow/0",
	),
	rejected(
		"negative Agent depth",
		{ id: "policy_agent_depth", agents: { maxDepth: -1 } },
		"minimum",
		"/requested_ability_policy/agents/maxDepth",
	),
	rejected(
		"fractional Agent fanout",
		{ id: "policy_agent_fanout", agents: { maxFanout: 1.5 } },
		"type",
		"/requested_ability_policy/agents/maxFanout",
	),
	rejected(
		"negative Agent parallel-child limit",
		{
			id: "policy_agent_parallel",
			agents: { maxParallelChildren: -1 },
		},
		"minimum",
		"/requested_ability_policy/agents/maxParallelChildren",
	),
	rejected(
		"extra TypeScript field",
		{ id: "policy_typescript_extra", typescript: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/typescript",
	),
	rejected(
		"invalid TypeScript execute enum",
		{ id: "policy_typescript_execute", typescript: { execute: "prompt" } },
		"enum",
		"/requested_ability_policy/typescript/execute",
	),
	rejected(
		"invalid TypeScript binding item enum",
		{
			id: "policy_typescript_binding",
			typescript: { bindings: { allow: ["filesystem"] } },
		},
		"enum",
		"/requested_ability_policy/typescript/bindings/allow/0",
	),
	rejected(
		"zero TypeScript timeout",
		{ id: "policy_typescript_zero", typescript: { maxTimeoutMs: 0 } },
		"minimum",
		"/requested_ability_policy/typescript/maxTimeoutMs",
	),
	rejected(
		"fractional TypeScript timeout",
		{ id: "policy_typescript_fraction", typescript: { maxTimeoutMs: 1.5 } },
		"type",
		"/requested_ability_policy/typescript/maxTimeoutMs",
	),
	rejected(
		"extra Variable field",
		{ id: "policy_variable_extra", variables: { extra: true } },
		"additionalProperties",
		"/requested_ability_policy/variables",
	),
	rejected(
		"empty Variable item",
		{ id: "policy_variable_empty", variables: { read: { allow: [""] } } },
		"minLength",
		"/requested_ability_policy/variables/read/allow/0",
	),
	rejected(
		"non-wildcard Variable literal",
		{ id: "policy_variable_literal", variables: { write: { allow: "state" } } },
		"anyOf",
		"/requested_ability_policy/variables/write/allow",
	),
];

describe("agent.spawn requested ability policy schema parity", () => {
	it("reports all invalid file patterns and the supported replacement forms", () => {
		let failure: unknown;
		try {
			validateAgentSpawnToolInput({
				prompt: "delegate",
				requested_ability_policy: {
					id: "bad_file_patterns",
					files: {
						read: { allow: ["**"] },
						write: { deny: ["**"] },
						delete: { deny: ["**"] },
					},
				},
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({
			code: "tool_input_invalid",
			path: "$.requested_ability_policy.files.read.allow[0]",
		});
		const message = (failure as Error).message;
		for (const path of [
			"files.read.allow[0]",
			"files.write.deny[0]",
			"files.delete.deny[0]",
		]) {
			expect(message).toContain(path);
		}
		expect(message).toContain('allow: "*"');
		expect(message).toContain('allow: ["docs/**"]');
		expect(message).toContain('deny: ["secrets/**"]');
		expect(message).toContain('bare "**" is invalid');
	});

	it.each(policyParityVectors)(
		"matches provider and runtime acceptance for $label",
		(vector) => {
			const input: JsonValue = {
				prompt: "delegate focused work",
				requested_ability_policy: vector.policy,
			};
			const provider = evaluateProviderSchema(input);
			const runtime = evaluateRuntimeSchema(input);

			expect(provider.valid, formatProviderErrors(provider.errors)).toBe(
				vector.expectedValid,
			);
			expect(runtime.valid, formatRuntimeError(runtime.error)).toBe(
				vector.expectedValid,
			);
			if (vector.expectedValid) {
				expect(runtime.policy).toEqual(vector.policy);
				expect(provider.errors).toEqual([]);
				return;
			}

			expect(runtime.error).toMatchObject({
				code: "tool_input_invalid",
				path: expect.stringMatching(/^\$\.requested_ability_policy/),
			});
			expect((runtime.error as Error).message).toContain(
				"requested_ability_policy is invalid",
			);
			const expectedFailure = vector.expectedProviderFailure;
			if (!expectedFailure) {
				throw new Error(`Missing provider failure oracle for ${vector.label}.`);
			}
			expect(
				provider.errors.some((error) =>
					matchesProviderFailure(error, expectedFailure),
				),
				formatProviderErrors(provider.errors),
			).toBe(true);
		},
	);

	it("rejects missing id in the provider schema before invoking runtime", () => {
		const input: JsonValue = {
			prompt: "delegate focused work",
			requested_ability_policy: { tools: { mutating: "deny" } },
		};
		const provider = evaluateProviderSchema(input);
		let runtimeInvoked = false;
		if (provider.valid) {
			runtimeInvoked = true;
			validateAgentSpawnToolInput(input);
		}

		expect(provider.valid).toBe(false);
		expect(
			provider.errors.some((error) =>
				matchesProviderFailure(error, {
					instancePath: "/requested_ability_policy",
					keyword: "required",
					params: { missingProperty: "id" },
				}),
			),
			formatProviderErrors(provider.errors),
		).toBe(true);
		expect(runtimeInvoked).toBe(false);
	});

	it("advertises the strict nested policy object and exact File globstar constraint", () => {
		const policySchema = requestedPolicySchema(providerSchema);
		const sourceSchema = objectProperty(policySchema, "source");
		const toolsSchema = objectProperty(policySchema, "tools");
		const filesSchema = objectProperty(policySchema, "files");
		const readSchema = objectProperty(filesSchema, "read");
		const allowSchema = objectProperty(readSchema, "allow");
		const fileItemSchema = arrayItemSchema(anyOfBranch(allowSchema, 1));
		const pattern = fileItemSchema.pattern;

		expect(policySchema.required).toEqual(["id"]);
		expect(policySchema.additionalProperties).toBe(false);
		expect(sourceSchema.required).toEqual(["kind", "ref"]);
		expect(sourceSchema.additionalProperties).toBe(false);
		expect(toolsSchema.additionalProperties).toBe(false);
		expect(typeof pattern).toBe("string");
		if (typeof pattern !== "string") {
			throw new Error("Expected advertised File-pattern constraint.");
		}
		const filePattern = new RegExp(pattern);
		for (const candidate of [
			"gallery/**",
			"gallery/*.ts",
			"/**",
			"*gallery",
			"gallery/**/secret.txt",
			"gallery/**/**",
			"gallery/**\n",
			"**",
			"",
		]) {
			expect(filePattern.test(candidate), candidate).toBe(
				candidate.length > 0 && isSupportedFilePathPattern(candidate),
			);
		}
	});

	it("guards the current-target normalized ToolSpec contract", () => {
		expect(AGENT_SPAWN_TOOL_SPEC.spec_version).toBe(1);
		expect(AGENT_SPAWN_TOOL_SPEC.spec_hash).toBe(EXPECTED_SPEC_HASH);
		expect(normalizedToolSpecHash(AGENT_SPAWN_TOOL_SPEC)).toBe(
			EXPECTED_SPEC_HASH,
		);
	});

	it("starts a Nimbling when no target is supplied and offers no requested_kind", () => {
		const input: JsonValue = { prompt: "delegate scoped work" };
		const provider = evaluateProviderSchema(input);

		expect(provider.valid, formatProviderErrors(provider.errors)).toBe(true);
		const validated = validateAgentSpawnToolInput(input);
		expect(validated).toEqual({
			prompt: "delegate scoped work",
			target: undefined,
			requested_ability_policy: undefined,
		});
		expect(agentSpawnGuardKind(validated)).toBe("nimbling");
		expect(
			(AGENT_SPAWN_TOOL_SPEC.input_schema as { properties: Record<string, unknown> }).properties.requested_kind,
		).toBeUndefined();
		expect(evaluateProviderSchema({ prompt: "x", requested_kind: "nimbling" }).valid).toBe(false);
	});

	it("accepts an optional short single-line title and validates its bounds", () => {
		expect(evaluateProviderSchema({ prompt: "x", title: "Review test results" }).valid).toBe(true);
		expect(evaluateProviderSchema({ prompt: "x", title: "" }).valid).toBe(false);
		expect(evaluateProviderSchema({ prompt: "x", title: "a".repeat(61) }).valid).toBe(false);
		expect(validateAgentSpawnToolInput({ prompt: "x", title: "  Review\n  test  results  " })).toMatchObject({
			title: "Review test results",
		});
		expect(validateAgentSpawnToolInput({ prompt: "x" })).not.toHaveProperty("title");
		for (const bad of ["", "   ", "a".repeat(61), 42 as unknown as JsonValue]) {
			let error: unknown;
			try { validateAgentSpawnToolInput({ prompt: "x", title: bad }); } catch (caught) { error = caught; }
			expect(error).toMatchObject({ code: "tool_input_invalid" });
		}
	});

	it("offers mode foreground or background and keeps foreground as the default", () => {
		expect(evaluateProviderSchema({ prompt: "x", mode: "background" }).valid).toBe(true);
		expect(evaluateProviderSchema({ prompt: "x", mode: "later" }).valid).toBe(false);
		expect(evaluateProviderSchema({ prompt: "x", completion_mode: "notify" }).valid).toBe(false);
		const property = (AGENT_SPAWN_TOOL_SPEC.input_schema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties.mode;
		expect(property?.enum).toEqual(["foreground", "background"]);
		expect(property?.description).toContain("runtime notice (not a user message)");
		expect(validateAgentSpawnToolInput({ prompt: "x", mode: "background" })).toMatchObject({ mode: "background" });
		expect(() => validateAgentSpawnToolInput({ prompt: "x", completion_mode: "notify" })).toThrow(/completion_mode/);
		expect(validateAgentSpawnToolInput({ prompt: "x" })).not.toHaveProperty("mode");
		let error: unknown;
		try { validateAgentSpawnToolInput({ prompt: "x", mode: "later" }); } catch (caught) { error = caught; }
		expect(error).toMatchObject({ code: "tool_input_invalid" });
	});

	it("refuses requested_kind, and tells a new ordinary Agent apart by target alone", () => {
		for (const input of [{ prompt: "review", requested_kind: "ordinary", target: { kind: "teammate", teammate_id: "reviewer" } }, { prompt: "scan", requested_kind: "nimbling" }] as JsonValue[]) {
			let error: unknown;
			try { validateAgentSpawnToolInput(input); } catch (caught) { error = caught; }
			expect(error).toMatchObject({ code: "tool_input_invalid", message: expect.stringMatching(/requested_kind/) });
		}
		expect(validateAgentSpawnToolInput({ prompt: "review", target: { kind: "teammate", teammate_id: "reviewer" } }))
			.toEqual({ prompt: "review", target: { kind: "teammate", teammate_id: "reviewer" }, requested_ability_policy: undefined });
		expect(agentSpawnGuardKind({ prompt: "review", target: { kind: "teammate", teammate_id: "reviewer" } })).toBe("ordinary");
		expect(agentSpawnGuardKind({ prompt: "more", target: { kind: "agent", actor_id: "actor_old" } }, "ordinary")).toBe("ordinary");
		expect(agentSpawnGuardKind({ prompt: "more", target: { kind: "agent", actor_id: "actor_min" } }, "nimbling")).toBe("nimbling");
	});

	it("rejects retired target context and stale Teammate hash selectors", () => {
		const retiredInputs: JsonValue[] = [
			{
				prompt: "delegate without compatibility context",
				target_context: { scope: "teammate" },
			},
			{
				prompt: "delegate current Teammate",
				target: {
					kind: "teammate",
					teammate_id: "reviewer",
					expected_definition_hash: "stale-definition",
				},
			},
		];
		for (const input of retiredInputs) {
			const provider = evaluateProviderSchema(input);
			expect(provider.valid, formatProviderErrors(provider.errors)).toBe(false);
			expect(() => validateAgentSpawnToolInput(input)).toThrow(
				/contains unexpected field/,
			);
		}
	});
});

function accepted(label: string, policy: JsonValue): PolicyParityVector {
	return { label, expectedValid: true, policy };
}

function rejected(
	label: string,
	policy: JsonValue,
	keyword: string,
	instancePath: string,
	params?: Record<string, unknown>,
): PolicyParityVector {
	return {
		label,
		expectedValid: false,
		policy,
		expectedProviderFailure: {
			instancePath,
			keyword,
			...(params ? { params } : {}),
		},
	};
}

function evaluateProviderSchema(input: JsonValue): {
	valid: boolean;
	errors: readonly ErrorObject[];
} {
	const valid = providerInputValidator(input);
	if (typeof valid !== "boolean") {
		throw new Error("Expected synchronous provider JSON Schema validation.");
	}
	return {
		valid,
		errors: providerInputValidator.errors
			? [...providerInputValidator.errors]
			: [],
	};
}

function evaluateRuntimeSchema(input: JsonValue): {
	valid: boolean;
	policy?: unknown;
	error?: unknown;
} {
	try {
		return {
			valid: true,
			policy: validateAgentSpawnToolInput(input).requested_ability_policy,
		};
	} catch (error) {
		return { valid: false, error };
	}
}

function matchesProviderFailure(
	error: ErrorObject,
	expected: ProviderFailureExpectation,
): boolean {
	if (
		error.instancePath !== expected.instancePath ||
		error.keyword !== expected.keyword
	) {
		return false;
	}
	return Object.entries(expected.params ?? {}).every(
		([key, value]) => error.params[key] === value,
	);
}

function formatProviderErrors(errors: readonly ErrorObject[]): string {
	return JSON.stringify(
		errors.map((error) => ({
			instancePath: error.instancePath,
			keyword: error.keyword,
			params: error.params,
		})),
	);
}

function formatRuntimeError(error: unknown): string {
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

function requestedPolicySchema(schema: JsonValue): Record<string, JsonValue> {
	const root = objectSchema(schema, "provider agent.spawn schema");
	return objectSchema(
		objectProperty(root, "requested_ability_policy"),
		"requested ability policy schema",
	);
}

function objectProperty(
	schema: Record<string, JsonValue>,
	key: string,
): Record<string, JsonValue> {
	const properties = objectSchema(schema.properties, "JSON Schema properties");
	return objectSchema(properties[key], `JSON Schema property ${key}`);
}

function anyOfBranch(
	schema: Record<string, JsonValue>,
	index: number,
): Record<string, JsonValue> {
	if (!Array.isArray(schema.anyOf)) {
		throw new Error("Expected JSON Schema anyOf branches.");
	}
	return objectSchema(schema.anyOf[index], `JSON Schema anyOf branch ${index}`);
}

function arrayItemSchema(
	schema: Record<string, JsonValue>,
): Record<string, JsonValue> {
	return objectSchema(schema.items, "JSON Schema array items");
}

function objectSchema(
	value: JsonValue | undefined,
	label: string,
): Record<string, JsonValue> {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value;
	}
	throw new Error(`Expected ${label}.`);
}

describe("new agent.spawn calls with a tool pattern that can never match", () => {
	const input = (policy: JsonValue): JsonValue => ({
		prompt: "delegate",
		requested_ability_policy: policy,
	});

	it.each([
		[
			{ id: "p", mcp: { tools: { deny: ["search"] } } },
			"$.requested_ability_policy.mcp.tools.deny[0]",
			"search",
			"mcp",
		],
		[
			{ id: "p", tools: { toolIds: { allow: ["tool:file.read", "file.read"] } } },
			"$.requested_ability_policy.tools.toolIds.allow[1]",
			"file.read",
			"tools",
		],
	] as const)("rejects %j at %s", (policy, path, pattern, domain) => {
		let failure: unknown;
		try {
			validateNewAgentSpawnToolInput(input(policy as unknown as JsonValue));
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({
			code: "tool_input_invalid",
			path,
			message: `tool:agent.spawn requested_ability_policy is invalid: ${toolPatternIssueMessage({ path, pattern, domain })} Omit requested_ability_policy to inherit permitted parent abilities.`,
		});
	});

	it("accepts full IDs and supported patterns", () => {
		const policy = {
			id: "p",
			tools: { toolIds: { allow: ["tool:*", "mcp:github.*"] } },
			mcp: { tools: { deny: ["mcp:github.search", "*.search", "*search"] } },
		};
		expect(validateNewAgentSpawnToolInput(input(policy))).toMatchObject({
			requested_ability_policy: policy,
		});
	});

	it("is what the tool handler validates new calls with, while recovery still parses an older call", () => {
		const [handler] = createAgentSpawnToolHandlers({} as Parameters<typeof createAgentSpawnToolHandlers>[0]);
		expect(handler?.validate).toBe(validateNewAgentSpawnToolInput);
		const older = input({ id: "p", mcp: { tools: { deny: ["search"] } } });
		expect(validateAgentSpawnToolInput(older)).toMatchObject({
			requested_ability_policy: { mcp: { tools: { deny: ["search"] } } },
		});
	});
});
