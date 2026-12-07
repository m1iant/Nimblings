import { describe, expect, it } from "vitest";

import type { RequestedAbilityPolicy } from "../../../../../core";
import * as abilityPolicy from "../../../../../abilityPolicy";
import {
	buildModelVisibleAbilities,
	type NodeAbilityPolicyResolver,
	resolveForActorTurn,
	resolveNodeAbilityPolicy,
	toolCallArgumentDenial,
	type BuildVisibleAbilitiesInput,
	type PolicyCheckContext,
} from "../../../../../abilityPolicy";
import type { ToolSpec } from "../../../../../tools";

// Pins what the ability policy returns for a fixed set of inputs, so the class-to-function change keeps every result,
// reason code, message and evidence. Only these adapter lines change with it; the assertions below stay as they are.
const enforce = abilityPolicy;
const resolveNode = (input: Parameters<NodeAbilityPolicyResolver>[0]) =>
	resolveNodeAbilityPolicy(input);
const buildVisible = (input: BuildVisibleAbilitiesInput) =>
	buildModelVisibleAbilities(input);

const AT = "2026-07-25T00:00:00.000Z";

const restrictive: RequestedAbilityPolicy = {
	id: "policy_characterization",
	profile: "custom",
	tools: { toolIds: { deny: ["tool:file.write"] }, toolTags: { deny: ["image"] }, mutating: "deny" },
	files: { read: { allow: ["docs/**"] }, write: { deny: ["/secret*"] } },
	shell: {
		enabled: true,
		cwd: { allow: ["gallery"] },
		commands: { allow: ["bun run build"] },
		timeout_ms: { max: 1_000 },
		output: { max_bytes: 100 },
	},
	web: { search: "allow", fetch: "deny" },
	mcp: { servers: { allow: ["github"] }, tools: { deny: ["mcp:github.delete_repo"] }, resources: { allow: ["repo://*"] } },
	skills: { skillNames: { allow: ["tester"] } },
	agents: { spawn: "allow", agentKinds: { allow: ["ordinary"] }, maxDepth: 1, maxFanout: 2, maxParallelChildren: 1 },
	typescript: { bindings: { deny: ["variables.write"] } },
	variables: { read: { allow: ["counter"] }, write: { deny: ["counter"] } },
};

function context(policy: RequestedAbilityPolicy | undefined, surface: PolicyCheckContext["surface"]): PolicyCheckContext {
	return {
		effectivePolicy: resolveNode({ nodeKind: "AINode", graphNodeId: "agent", nodeGuardPolicy: policy, now: () => AT })
			.effectivePolicy,
		surface,
		flowRunId: "flow_run_characterization",
		nodeRunId: "node_run_characterization",
		graphNodeId: "agent",
	};
}

function spec(id: string, kind: string, extra: Record<string, unknown> = {}): ToolSpec {
	return {
		tool_id: id,
		description: `${id} description`,
		input_schema: { type: "object", additionalProperties: true },
		kind,
		...extra,
	} as unknown as ToolSpec;
}

describe("ability policy results, pinned before the classes become functions", () => {
	it("resolves a node's effective policy the same way and reads the clock once per call", () => {
		let clockReads = 0;
		const now = () => {
			clockReads += 1;
			return AT;
		};
		const fullAuto = resolveNode({ nodeKind: "AINode", graphNodeId: "agent", now });
		expect(clockReads).toBe(1);
		const custom = resolveNode({
			nodeKind: "TypeScriptNode",
			graphNodeId: "compute",
			flowRunId: "flow_run_characterization",
			nodeRunId: "node_run_characterization",
			nodeGuardPolicy: restrictive,
			now,
		});
		expect(clockReads).toBe(2);
		expect(fullAuto).toMatchInlineSnapshot(`
			{
			  "decisions": [
			    {
			      "allowed": true,
			      "evidence": {
			        "graph_node_id": "agent",
			        "node_kind": "AINode",
			        "node_kind_caps_applied": [
			          "variables.write:TypeScriptNode-only",
			        ],
			        "source_policy_ids": [
			          "policy_full_auto_default",
			          "policy_node_kind_cap_AINode",
			        ],
			      },
			      "policyId": "policy_effective_agent_2zvwoo",
			      "reasonCode": "full_auto_allowed",
			    },
			  ],
			  "effectivePolicy": {
			    "agents": {
			      "agentKinds": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "maxDepth": 8,
			      "maxFanout": 16,
			      "maxParallelChildren": 8,
			      "spawn": "allow",
			    },
			    "computedAt": "2026-07-25T00:00:00.000Z",
			    "files": {
			      "delete": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "read": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "write": {
			        "allow": "*",
			        "deny": undefined,
			      },
			    },
			    "id": "policy_effective_agent_2zvwoo",
			    "mcp": {
			      "resources": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "servers": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "tools": {
			        "allow": "*",
			        "deny": undefined,
			      },
			    },
			    "nodeKindCapsApplied": [
			      "variables.write:TypeScriptNode-only",
			    ],
			    "profile": "full_auto",
			    "shell": {
			      "commands": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "cwd": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "enabled": true,
			      "output": undefined,
			      "pty": "deny",
			      "timeout_ms": undefined,
			    },
			    "skills": {
			      "load": "allow",
			      "skillNames": {
			        "allow": "*",
			        "deny": undefined,
			      },
			    },
			    "sourcePolicyIds": [
			      "policy_full_auto_default",
			      "policy_node_kind_cap_AINode",
			    ],
			    "tools": {
			      "mutating": "allow",
			      "toolIds": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "toolTags": {
			        "allow": "*",
			        "deny": undefined,
			      },
			    },
			    "typescript": {
			      "bindings": {
			        "allow": "*",
			        "deny": [
			          "variables.write",
			        ],
			      },
			      "execute": "allow",
			      "maxTimeoutMs": undefined,
			    },
			    "variables": {
			      "read": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "write": {
			        "allow": "*",
			        "deny": [
			          "*",
			        ],
			      },
			    },
			    "web": {
			      "domains": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "fetch": "allow",
			      "search": "allow",
			    },
			  },
			  "nodeKindCapsApplied": [
			    "variables.write:TypeScriptNode-only",
			  ],
			  "sourcePolicyIds": [
			    "policy_full_auto_default",
			    "policy_node_kind_cap_AINode",
			  ],
			}
		`);
		expect(custom).toMatchInlineSnapshot(`
			{
			  "decisions": [
			    {
			      "allowed": true,
			      "evidence": {
			        "graph_node_id": "compute",
			        "node_kind": "TypeScriptNode",
			        "node_kind_caps_applied": [],
			        "source_policy_ids": [
			          "policy_full_auto_default",
			          "policy_characterization",
			          "policy_node_kind_cap_TypeScriptNode",
			        ],
			      },
			      "policyId": "policy_effective_compute_izqpx4",
			      "reasonCode": "explicit_allow",
			    },
			  ],
			  "effectivePolicy": {
			    "agents": {
			      "agentKinds": {
			        "allow": [
			          "ordinary",
			        ],
			        "deny": undefined,
			      },
			      "maxDepth": 1,
			      "maxFanout": 2,
			      "maxParallelChildren": 1,
			      "spawn": "allow",
			    },
			    "computedAt": "2026-07-25T00:00:00.000Z",
			    "files": {
			      "delete": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "read": {
			        "allow": [
			          "docs/**",
			        ],
			        "deny": undefined,
			      },
			      "write": {
			        "allow": "*",
			        "deny": [
			          "/secret*",
			        ],
			      },
			    },
			    "id": "policy_effective_compute_izqpx4",
			    "mcp": {
			      "resources": {
			        "allow": [
			          "repo://*",
			        ],
			        "deny": undefined,
			      },
			      "servers": {
			        "allow": [
			          "github",
			        ],
			        "deny": undefined,
			      },
			      "tools": {
			        "allow": "*",
			        "deny": [
			          "mcp:github.delete_repo",
			        ],
			      },
			    },
			    "nodeKindCapsApplied": [],
			    "profile": "custom",
			    "shell": {
			      "commands": {
			        "allow": [
			          "bun run build",
			        ],
			        "deny": undefined,
			      },
			      "cwd": {
			        "allow": [
			          "gallery",
			        ],
			        "deny": undefined,
			      },
			      "enabled": true,
			      "output": {
			        "max_bytes": 100,
			      },
			      "pty": "deny",
			      "timeout_ms": {
			        "max": 1000,
			      },
			    },
			    "skills": {
			      "load": "allow",
			      "skillNames": {
			        "allow": [
			          "tester",
			        ],
			        "deny": undefined,
			      },
			    },
			    "sourcePolicyIds": [
			      "policy_full_auto_default",
			      "policy_characterization",
			      "policy_node_kind_cap_TypeScriptNode",
			    ],
			    "tools": {
			      "mutating": "deny",
			      "toolIds": {
			        "allow": "*",
			        "deny": [
			          "tool:file.write",
			        ],
			      },
			      "toolTags": {
			        "allow": "*",
			        "deny": [
			          "image",
			        ],
			      },
			    },
			    "typescript": {
			      "bindings": {
			        "allow": "*",
			        "deny": [
			          "variables.write",
			        ],
			      },
			      "execute": "allow",
			      "maxTimeoutMs": undefined,
			    },
			    "variables": {
			      "read": {
			        "allow": [
			          "counter",
			        ],
			        "deny": undefined,
			      },
			      "write": {
			        "allow": "*",
			        "deny": [
			          "counter",
			        ],
			      },
			    },
			    "web": {
			      "domains": {
			        "allow": "*",
			        "deny": undefined,
			      },
			      "fetch": "deny",
			      "search": "allow",
			    },
			  },
			  "nodeKindCapsApplied": [],
			  "sourcePolicyIds": [
			    "policy_full_auto_default",
			    "policy_characterization",
			    "policy_node_kind_cap_TypeScriptNode",
			  ],
			}
		`);
	});

	it("resolves an actor turn's policy the same way and reads the clock once", () => {
		let clockReads = 0;
		const policy = resolveForActorTurn({
			parentPolicy: restrictive,
			teammatePolicy: { id: "policy_teammate", profile: "custom", shell: { enabled: false } },
			actorId: "actor_characterization",
			turnId: "turn_characterization",
			now: () => {
				clockReads += 1;
				return AT;
			},
		});
		expect(clockReads).toBe(1);
		expect(policy).toMatchInlineSnapshot(`
			{
			  "agents": {
			    "agentKinds": {
			      "allow": [
			        "ordinary",
			      ],
			      "deny": undefined,
			    },
			    "maxDepth": 1,
			    "maxFanout": 2,
			    "maxParallelChildren": 1,
			    "spawn": "allow",
			  },
			  "computedAt": "2026-07-25T00:00:00.000Z",
			  "files": {
			    "delete": {
			      "allow": "*",
			    },
			    "read": {
			      "allow": [
			        "docs/**",
			      ],
			      "deny": undefined,
			    },
			    "write": {
			      "allow": "*",
			      "deny": [
			        "/secret*",
			      ],
			    },
			  },
			  "id": "policy_effective_actor_actor_characterization_l086x5",
			  "mcp": {
			    "resources": {
			      "allow": [
			        "repo://*",
			      ],
			      "deny": undefined,
			    },
			    "servers": {
			      "allow": [
			        "github",
			      ],
			      "deny": undefined,
			    },
			    "tools": {
			      "allow": "*",
			      "deny": [
			        "mcp:github.delete_repo",
			      ],
			    },
			  },
			  "nodeKindCapsApplied": [],
			  "profile": "custom",
			  "shell": {
			    "commands": {
			      "allow": [
			        "bun run build",
			      ],
			      "deny": undefined,
			    },
			    "cwd": {
			      "allow": [
			        "gallery",
			      ],
			      "deny": undefined,
			    },
			    "enabled": false,
			    "output": {
			      "max_bytes": 100,
			    },
			    "pty": "deny",
			    "timeout_ms": {
			      "max": 1000,
			    },
			  },
			  "skills": {
			    "load": "allow",
			    "skillNames": {
			      "allow": [
			        "tester",
			      ],
			      "deny": undefined,
			    },
			  },
			  "sourcePolicyIds": [
			    "policy_characterization",
			    "policy_teammate",
			  ],
			  "tools": {
			    "mutating": "deny",
			    "toolIds": {
			      "allow": "*",
			      "deny": [
			        "tool:file.write",
			      ],
			    },
			    "toolTags": {
			      "allow": "*",
			      "deny": [
			        "image",
			      ],
			    },
			  },
			  "typescript": {
			    "bindings": {
			      "allow": "*",
			      "deny": [
			        "variables.write",
			      ],
			    },
			    "execute": "allow",
			    "maxTimeoutMs": undefined,
			  },
			  "variables": {
			    "read": {
			      "allow": [
			        "counter",
			      ],
			      "deny": undefined,
			    },
			    "write": {
			      "allow": "*",
			      "deny": [
			        "counter",
			      ],
			    },
			  },
			  "web": {
			    "domains": {
			      "allow": "*",
			    },
			    "fetch": "deny",
			    "search": "allow",
			  },
			}
		`);
	});

	it("checks tools, files, shell, web, MCP, Skills, agents, TypeScript bindings and variables with the same results", () => {
		const open = context(undefined, "model_tool_call");
		const closed = context(restrictive, "model_tool_call");
		const results = {
			tool_unavailable: enforce.checkToolAllowed("tool:file.read", open, { runtimeAvailable: false }),
			tool_allowed: enforce.checkToolAllowed("tool:file.read", closed, { toolTags: ["file"], runtimeAvailable: true }),
			tool_denied_id: enforce.checkToolAllowed("tool:file.write", closed),
			tool_denied_tag: enforce.checkToolAllowed("tool:image.generate", closed, { toolTags: ["image"] }),
			tool_denied_mutating: enforce.checkToolAllowed("tool:file.read", closed, { mutating: true }),
			file_read_allowed: enforce.checkFileAllowed({ action: "read", path: "docs/a.md" }, closed),
			file_read_denied: enforce.checkFileAllowed({ action: "read", path: "src/a.ts" }, closed),
			file_write_denied: enforce.checkFileAllowed({ action: "write", path: "/secret.txt" }, closed),
			shell_allowed: enforce.checkShellAllowed({ command: "bun run build", cwd: "gallery" }, closed),
			shell_command_denied: enforce.checkShellAllowed({ command: "rm -rf /", cwd: "gallery" }, closed),
			shell_cwd_denied: enforce.checkShellAllowed({ command: "bun run build", cwd: "elsewhere" }, closed),
			shell_visible_open: enforce.checkShellVisible(open),
			shell_visible_closed: enforce.checkShellVisible(closed),
			shell_visible_disabled: enforce.checkShellVisible(context({ id: "policy_no_shell", profile: "custom", shell: { enabled: false } }, "model_tool_call")),
			shell_visible_no_command: enforce.checkShellVisible(context({ id: "policy_no_command", profile: "custom", shell: { commands: { allow: [] } } }, "model_tool_call")),
			web_search: enforce.checkWebVisible("search", closed),
			web_fetch: enforce.checkWebVisible("fetch", closed),
			shell_invocation_allowed: enforce.checkAINodeShellInvocationAllowed({ command: "bun run build", cwd: "gallery", timeoutMs: 500, maxStdoutBytes: 50 }, closed),
			shell_invocation_timeout: enforce.checkAINodeShellInvocationAllowed({ command: "bun run build", cwd: "gallery", timeoutMs: 5_000 }, closed),
			shell_invocation_output: enforce.checkAINodeShellInvocationAllowed({ command: "bun run build", cwd: "gallery", maxStderrBytes: 500 }, closed),
			// Both the base Shell check and the limit would deny: the base Shell denial comes first.
			shell_invocation_base_first: enforce.checkAINodeShellInvocationAllowed({ command: "rm -rf /", cwd: "gallery", timeoutMs: 5_000 }, closed),
			mcp_tool_allowed: enforce.checkMcpToolAllowed("github", "search", { q: "x" }, closed),
			mcp_tool_denied_server: enforce.checkMcpToolAllowed("gitlab", "search", {}, closed),
			mcp_tool_denied_tool: enforce.checkMcpToolAllowed("github", "delete_repo", {}, closed),
			mcp_resource_allowed: enforce.checkMcpResourceAllowed("github", "repo://nimblings", closed),
			mcp_resource_denied: enforce.checkMcpResourceAllowed("github", "file:///etc/passwd", closed),
			skill_load_allowed: enforce.checkSkillLoadAllowed("tester", closed),
			skill_load_denied: enforce.checkSkillLoadAllowed("writer", closed),
			skill_resource_allowed: enforce.checkSkillResourceAllowed("tester", "notes.md", closed),
			// The Skill load check comes first: a denied Skill denies its resource.
			skill_resource_load_first: enforce.checkSkillResourceAllowed("writer", "notes.md", closed),
			agent_spawn_allowed: enforce.checkAgentSpawnAllowed({ agentKind: "ordinary", requestedDepth: 1, requestedFanout: 1, requestedParallelChildren: 1 }, closed),
			agent_spawn_kind_denied: enforce.checkAgentSpawnAllowed({ agentKind: "nimbling" }, closed),
			agent_spawn_depth_denied: enforce.checkAgentSpawnAllowed({ agentKind: "ordinary", requestedDepth: 2 }, closed),
			agent_spawn_fanout_denied: enforce.checkAgentSpawnAllowed({ agentKind: "ordinary", requestedFanout: 3 }, closed),
			agent_spawn_parallel_denied: enforce.checkAgentSpawnAllowed({ agentKind: "ordinary", requestedParallelChildren: 2 }, closed),
			typescript_inputs: enforce.checkTypeScriptBindingAllowed({ binding: "inputs" }, { ...closed, surface: "typescript" }),
			typescript_variables_write_denied: enforce.checkTypeScriptBindingAllowed({ binding: "variables.write" }, { ...closed, surface: "typescript" }),
			typescript_logs_open: enforce.checkTypeScriptBindingAllowed({ binding: "logs" }, { ...open, surface: "typescript" }),
			variable_read_allowed: enforce.checkVariableAccessAllowed({ action: "read", variableName: "counter" }, { ...closed, surface: "flow_variable" }),
			variable_read_denied: enforce.checkVariableAccessAllowed({ action: "read", variableName: "other" }, { ...closed, surface: "flow_variable" }),
			variable_write_denied: enforce.checkVariableAccessAllowed({ action: "write", variableName: "counter" }, { ...closed, surface: "flow_variable" }),
		};
		expect(results).toMatchInlineSnapshot(`
			{
			  "agent_spawn_allowed": {
			    "allowed": true,
			    "evidence": {
			      "agent_kind": "ordinary",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "agent_spawn_depth_denied": {
			    "allowed": false,
			    "evidence": {
			      "max_depth": 1,
			      "requested_depth": 2,
			    },
			    "message": "Agent spawn depth 2 exceeds policy limit 1",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "agent_depth_exceeded",
			  },
			  "agent_spawn_fanout_denied": {
			    "allowed": false,
			    "evidence": {
			      "max_fanout": 2,
			      "requested_fanout": 3,
			    },
			    "message": "Agent spawn fanout 3 exceeds policy limit 2",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "agent_spawn_denied",
			  },
			  "agent_spawn_kind_denied": {
			    "allowed": false,
			    "evidence": {
			      "agent_kind": "nimbling",
			    },
			    "message": "Agent spawn nimbling is denied by policy",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "agent_spawn_denied",
			  },
			  "agent_spawn_parallel_denied": {
			    "allowed": false,
			    "evidence": {
			      "max_parallel_children": 1,
			      "requested_parallel_children": 2,
			    },
			    "message": "Parallel child agent count 2 exceeds policy limit 1",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "agent_spawn_denied",
			  },
			  "file_read_allowed": {
			    "allowed": true,
			    "evidence": {
			      "action": "read",
			      "path": "docs/a.md",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "file_read_denied": {
			    "allowed": false,
			    "evidence": {
			      "action": "read",
			      "path": "src/a.ts",
			    },
			    "message": "Not run: this node does not allow you to read src/a.ts. Allowed read paths here: docs/**.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "file_read_denied",
			  },
			  "file_write_denied": {
			    "allowed": false,
			    "evidence": {
			      "action": "write",
			      "path": "/secret.txt",
			    },
			    "message": "Not run: this node does not allow you to write /secret.txt because it matches forbidden write paths: /secret*. Use a different target, or say what you could not do.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "file_write_denied",
			  },
			  "mcp_resource_allowed": {
			    "allowed": true,
			    "evidence": {
			      "resource_ref": "repo://nimblings",
			      "server_id": "github",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "mcp_resource_denied": {
			    "allowed": false,
			    "evidence": {
			      "resource_ref": "file:///etc/passwd",
			      "server_id": "github",
			    },
			    "message": "Not run: this node does not allow you to use MCP resource file:///etc/passwd. Allowed MCP resources here: repo://*.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "mcp_resource_denied",
			  },
			  "mcp_tool_allowed": {
			    "allowed": true,
			    "evidence": {
			      "input": {
			        "q": "x",
			      },
			      "server_id": "github",
			      "tool_name": "search",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "mcp_tool_denied_server": {
			    "allowed": false,
			    "evidence": {
			      "server_id": "gitlab",
			    },
			    "message": "Not run: this node does not allow you to use MCP server gitlab. Allowed MCP servers here: github.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "mcp_server_denied",
			  },
			  "mcp_tool_denied_tool": {
			    "allowed": false,
			    "evidence": {
			      "server_id": "github",
			      "tool_id": "mcp:github.delete_repo",
			      "tool_name": "delete_repo",
			    },
			    "message": "Not run: this node does not allow you to use MCP tool mcp:github.delete_repo because it matches forbidden MCP tools: mcp:github.delete_repo. Use a different target, or say what you could not do.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "mcp_tool_denied",
			  },
			  "shell_allowed": {
			    "allowed": true,
			    "evidence": {
			      "command": "bun run build",
			      "cwd": "gallery",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "shell_command_denied": {
			    "allowed": false,
			    "evidence": {
			      "command": "rm -rf /",
			    },
			    "message": "Not run: this node does not allow you to run this Shell command. Allowed commands here: bun run build.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "shell_command_denied",
			  },
			  "shell_cwd_denied": {
			    "allowed": false,
			    "evidence": {
			      "command": "bun run build",
			      "cwd": "elsewhere",
			    },
			    "message": "Not run: this node does not allow you to run Shell in directory elsewhere. Allowed working directories here: gallery.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "shell_command_denied",
			  },
			  "shell_invocation_allowed": {
			    "allowed": true,
			    "evidence": {
			      "command": "bun run build",
			      "cwd": "gallery",
			      "max_stderr_bytes": 100,
			      "max_stdout_bytes": 50,
			      "timeout_ms": 500,
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "shell_invocation_base_first": {
			    "allowed": false,
			    "evidence": {
			      "command": "rm -rf /",
			    },
			    "message": "Not run: this node does not allow you to run this Shell command. Allowed commands here: bun run build.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "shell_command_denied",
			  },
			  "shell_invocation_output": {
			    "allowed": false,
			    "evidence": {
			      "command": "bun run build",
			      "max_stderr_bytes": 500,
			      "max_stdout_bytes": 100,
			      "output_max_bytes": 100,
			    },
			    "message": "Not run: this node does not allow you to run Shell with these output limits. Set output_limit.max_stdout_bytes and output_limit.max_stderr_bytes to at most 100.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "shell_command_denied",
			  },
			  "shell_invocation_timeout": {
			    "allowed": false,
			    "evidence": {
			      "command": "bun run build",
			      "timeout_ms": 5000,
			      "timeout_ms_max": 1000,
			    },
			    "message": "Not run: this node does not allow you to run Shell with timeout_ms 5000. Use timeout_ms at most 1000.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "shell_command_denied",
			  },
			  "shell_visible_closed": {
			    "allowed": true,
			    "evidence": undefined,
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "shell_visible_disabled": {
			    "allowed": false,
			    "evidence": undefined,
			    "message": "Shell execution is disabled by policy",
			    "policyId": "policy_effective_agent_4mms0i",
			    "reasonCode": "shell_disabled",
			  },
			  "shell_visible_no_command": {
			    "allowed": false,
			    "evidence": undefined,
			    "message": "Shell command policy does not admit any command",
			    "policyId": "policy_effective_agent_xnforw",
			    "reasonCode": "shell_command_denied",
			  },
			  "shell_visible_open": {
			    "allowed": true,
			    "evidence": undefined,
			    "policyId": "policy_effective_agent_2zvwoo",
			    "reasonCode": "full_auto_allowed",
			  },
			  "skill_load_allowed": {
			    "allowed": true,
			    "evidence": {
			      "skill_name": "tester",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "skill_load_denied": {
			    "allowed": false,
			    "evidence": {
			      "skill_name": "writer",
			    },
			    "message": "Not run: this node does not allow you to use skill writer. Allowed skills here: tester.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "skill_denied",
			  },
			  "skill_resource_allowed": {
			    "allowed": true,
			    "evidence": {
			      "resource_ref": "notes.md",
			      "skill_name": "tester",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "skill_resource_load_first": {
			    "allowed": false,
			    "evidence": {
			      "skill_name": "writer",
			    },
			    "message": "Not run: this node does not allow you to use skill writer. Allowed skills here: tester.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "skill_denied",
			  },
			  "tool_allowed": {
			    "allowed": true,
			    "evidence": {
			      "tool_id": "tool:file.read",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "tool_denied_id": {
			    "allowed": false,
			    "evidence": {
			      "tool_id": "tool:file.write",
			    },
			    "message": "Tool tool:file.write is denied by policy",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "tool_denied",
			  },
			  "tool_denied_mutating": {
			    "allowed": false,
			    "evidence": {
			      "tool_id": "tool:file.read",
			    },
			    "message": "Tool tool:file.read is mutating and mutating tools are denied by policy",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "tool_denied",
			  },
			  "tool_denied_tag": {
			    "allowed": false,
			    "evidence": {
			      "tool_id": "tool:image.generate",
			      "tool_tag": "image",
			    },
			    "message": "Tool tag image is denied by policy",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "tool_denied",
			  },
			  "tool_unavailable": {
			    "allowed": false,
			    "evidence": {
			      "tool_id": "tool:file.read",
			    },
			    "message": "Tool tool:file.read is not available",
			    "policyId": "policy_effective_agent_2zvwoo",
			    "reasonCode": "tool_unknown",
			  },
			  "typescript_inputs": {
			    "allowed": true,
			    "evidence": {
			      "binding": "inputs",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "typescript_logs_open": {
			    "allowed": true,
			    "evidence": {
			      "binding": "logs",
			    },
			    "policyId": "policy_effective_agent_2zvwoo",
			    "reasonCode": "full_auto_allowed",
			  },
			  "typescript_variables_write_denied": {
			    "allowed": false,
			    "evidence": {
			      "binding": "variables.write",
			    },
			    "message": "TypeScript binding variables.write is denied by policy",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "typescript_binding_denied",
			  },
			  "variable_read_allowed": {
			    "allowed": true,
			    "evidence": {
			      "action": "read",
			      "variable_name": "counter",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			  "variable_read_denied": {
			    "allowed": false,
			    "evidence": {
			      "action": "read",
			      "variable_name": "other",
			    },
			    "message": "Graph Variable read is denied for other",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "variable_access_denied",
			  },
			  "variable_write_denied": {
			    "allowed": false,
			    "evidence": {
			      "action": "write",
			      "variable_name": "counter",
			    },
			    "message": "Graph Variable write is denied for counter",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "variable_access_denied",
			  },
			  "web_fetch": {
			    "allowed": false,
			    "evidence": {
			      "action": "fetch",
			    },
			    "message": "Not run: this node does not allow you to use Web fetch. Do it another way or say what is missing.",
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "web_disabled",
			  },
			  "web_search": {
			    "allowed": true,
			    "evidence": {
			      "action": "search",
			    },
			    "policyId": "policy_effective_agent_68odhq",
			    "reasonCode": "explicit_allow",
			  },
			}
		`);
	});

	it("builds the model-visible abilities the same way, whole object included", () => {
		const catalog = [
			spec("tool:file.read", "file"),
			spec("tool:file.write", "file", { mutating: true }),
			spec("tool:shell.exec", "shell", { mutating: true }),
			spec("tool:web.search", "web"),
			spec("tool:skill.load", "skill_loader"),
			spec("tool:agent.spawn", "agent"),
			spec("tool:graph.create", "framework", { namespace: "graph" }),
			spec("mcp:github.search", "mcp"),
			spec("mcp:github.delete_repo", "mcp"),
		].map((item) => ({
			id: (item as unknown as { tool_id: string }).tool_id,
			description: item.description,
			input_schema: item.input_schema,
			kind: item.kind,
			...((item as unknown as { mutating?: boolean }).mutating === undefined ? {} : { mutating: (item as unknown as { mutating: boolean }).mutating }),
			...((item as unknown as { namespace?: string }).namespace === undefined ? {} : { namespace: (item as unknown as { namespace: string }).namespace }),
			source: { component: "tools" as const, ref: (item as unknown as { tool_id: string }).tool_id },
		}));
		const skills = [
			{ name: "tester", summary: "Runs tests" },
			{ name: "writer", summary: "Writes docs" },
		];
		const base = {
			nodeKind: "AINode" as const,
			actorKind: "ordinary_agent" as const,
			graphNodeId: "agent",
			toolCatalog: { specs: catalog },
			skillCandidates: skills,
		};
		expect(buildVisible({ ...base, effectivePolicy: context(undefined, "model_tool_call").effectivePolicy })).toMatchInlineSnapshot(`
			{
			  "filtered": [
			    {
			      "abilityId": "tool:graph.create",
			      "message": "AINode requests never expose Graph authoring tools.",
			      "reasonCode": "ai_node_graph_namespace_denied",
			    },
			  ],
			  "policyId": "policy_effective_agent_2zvwoo",
			  "skillCandidates": [
			    {
			      "name": "tester",
			      "summary": "Runs tests",
			    },
			    {
			      "name": "writer",
			      "summary": "Writes docs",
			    },
			  ],
			  "toolIds": [
			    "mcp:github.delete_repo",
			    "mcp:github.search",
			    "tool:agent.spawn",
			    "tool:file.read",
			    "tool:file.write",
			    "tool:shell.exec",
			    "tool:skill.load",
			    "tool:web.search",
			  ],
			  "toolSpecs": [
			    {
			      "description": "mcp:github.delete_repo description",
			      "id": "mcp:github.delete_repo",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "mcp",
			      "source": {
			        "component": "tools",
			        "ref": "mcp:github.delete_repo",
			      },
			    },
			    {
			      "description": "mcp:github.search description",
			      "id": "mcp:github.search",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "mcp",
			      "source": {
			        "component": "tools",
			        "ref": "mcp:github.search",
			      },
			    },
			    {
			      "description": "tool:agent.spawn description",
			      "id": "tool:agent.spawn",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "agent",
			      "source": {
			        "component": "tools",
			        "ref": "tool:agent.spawn",
			      },
			    },
			    {
			      "description": "tool:file.read description",
			      "id": "tool:file.read",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "file",
			      "source": {
			        "component": "tools",
			        "ref": "tool:file.read",
			      },
			    },
			    {
			      "description": "tool:file.write description",
			      "id": "tool:file.write",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "file",
			      "mutating": true,
			      "source": {
			        "component": "tools",
			        "ref": "tool:file.write",
			      },
			    },
			    {
			      "description": "tool:shell.exec description",
			      "id": "tool:shell.exec",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "shell",
			      "mutating": true,
			      "source": {
			        "component": "tools",
			        "ref": "tool:shell.exec",
			      },
			    },
			    {
			      "description": "tool:skill.load description",
			      "id": "tool:skill.load",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "skill_loader",
			      "source": {
			        "component": "tools",
			        "ref": "tool:skill.load",
			      },
			    },
			    {
			      "description": "tool:web.search description",
			      "id": "tool:web.search",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "web",
			      "source": {
			        "component": "tools",
			        "ref": "tool:web.search",
			      },
			    },
			  ],
			}
		`);
		expect(buildVisible({ ...base, effectivePolicy: context(restrictive, "model_tool_call").effectivePolicy })).toMatchInlineSnapshot(`
			{
			  "filtered": [
			    {
			      "abilityId": "skill:writer",
			      "message": "Not run: this conversation does not allow you to use skill writer. Allowed skills here: tester.",
			      "reasonCode": "skill_denied",
			    },
			    {
			      "abilityId": "tool:file.write",
			      "message": "Tool tool:file.write is denied by policy",
			      "reasonCode": "tool_denied",
			    },
			    {
			      "abilityId": "tool:shell.exec",
			      "message": "Tool tool:shell.exec is mutating and mutating tools are denied by policy",
			      "reasonCode": "tool_denied",
			    },
			    {
			      "abilityId": "tool:graph.create",
			      "message": "AINode requests never expose Graph authoring tools.",
			      "reasonCode": "ai_node_graph_namespace_denied",
			    },
			    {
			      "abilityId": "mcp:github.delete_repo",
			      "message": "Not run: this conversation does not allow you to use MCP tool mcp:github.delete_repo because it matches forbidden MCP tools: mcp:github.delete_repo. Use a different target, or say what you could not do.",
			      "reasonCode": "mcp_tool_denied",
			    },
			  ],
			  "policyId": "policy_effective_agent_68odhq",
			  "skillCandidates": [
			    {
			      "name": "tester",
			      "summary": "Runs tests",
			    },
			  ],
			  "toolIds": [
			    "mcp:github.search",
			    "tool:agent.spawn",
			    "tool:file.read",
			    "tool:skill.load",
			    "tool:web.search",
			  ],
			  "toolSpecs": [
			    {
			      "description": "mcp:github.search description",
			      "id": "mcp:github.search",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "mcp",
			      "source": {
			        "component": "tools",
			        "ref": "mcp:github.search",
			      },
			    },
			    {
			      "description": "tool:agent.spawn description",
			      "id": "tool:agent.spawn",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "agent",
			      "source": {
			        "component": "tools",
			        "ref": "tool:agent.spawn",
			      },
			    },
			    {
			      "description": "tool:file.read description",
			      "id": "tool:file.read",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "file",
			      "source": {
			        "component": "tools",
			        "ref": "tool:file.read",
			      },
			    },
			    {
			      "description": "tool:skill.load description",
			      "id": "tool:skill.load",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "skill_loader",
			      "source": {
			        "component": "tools",
			        "ref": "tool:skill.load",
			      },
			    },
			    {
			      "description": "tool:web.search description",
			      "id": "tool:web.search",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "web",
			      "source": {
			        "component": "tools",
			        "ref": "tool:web.search",
			      },
			    },
			  ],
			}
		`);
		expect(buildVisible({
			...base,
			effectivePolicy: context(undefined, "model_tool_call").effectivePolicy,
			providerCapabilities: { toolCalling: true, disabledToolIds: ["tool:web.search"], maxToolCount: 3 },
		})).toMatchInlineSnapshot(`
			{
			  "filtered": [
			    {
			      "abilityId": "tool:web.search",
			      "message": "Provider disabled tool tool:web.search.",
			      "reasonCode": "runtime_unavailable",
			    },
			    {
			      "abilityId": "tool:graph.create",
			      "message": "AINode requests never expose Graph authoring tools.",
			      "reasonCode": "ai_node_graph_namespace_denied",
			    },
			    {
			      "abilityId": "tool:file.read",
			      "message": "Provider tool count limit 3 filtered tool:file.read.",
			      "reasonCode": "provider_tool_limit",
			    },
			    {
			      "abilityId": "tool:file.write",
			      "message": "Provider tool count limit 3 filtered tool:file.write.",
			      "reasonCode": "provider_tool_limit",
			    },
			    {
			      "abilityId": "tool:shell.exec",
			      "message": "Provider tool count limit 3 filtered tool:shell.exec.",
			      "reasonCode": "provider_tool_limit",
			    },
			    {
			      "abilityId": "tool:skill.load",
			      "message": "Provider tool count limit 3 filtered tool:skill.load.",
			      "reasonCode": "provider_tool_limit",
			    },
			  ],
			  "policyId": "policy_effective_agent_2zvwoo",
			  "skillCandidates": [
			    {
			      "name": "tester",
			      "summary": "Runs tests",
			    },
			    {
			      "name": "writer",
			      "summary": "Writes docs",
			    },
			  ],
			  "toolIds": [
			    "mcp:github.delete_repo",
			    "mcp:github.search",
			    "tool:agent.spawn",
			  ],
			  "toolSpecs": [
			    {
			      "description": "mcp:github.delete_repo description",
			      "id": "mcp:github.delete_repo",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "mcp",
			      "source": {
			        "component": "tools",
			        "ref": "mcp:github.delete_repo",
			      },
			    },
			    {
			      "description": "mcp:github.search description",
			      "id": "mcp:github.search",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "mcp",
			      "source": {
			        "component": "tools",
			        "ref": "mcp:github.search",
			      },
			    },
			    {
			      "description": "tool:agent.spawn description",
			      "id": "tool:agent.spawn",
			      "input_schema": {
			        "additionalProperties": true,
			        "type": "object",
			      },
			      "kind": "agent",
			      "source": {
			        "component": "tools",
			        "ref": "tool:agent.spawn",
			      },
			    },
			  ],
			}
		`);
	});

	it("checks a model tool call's arguments the same way for Shell, Skill, Skill resource and MCP", () => {
		const closed = context(restrictive, "model_tool_call");
		const shell = spec("tool:shell.exec", "shell", { mutating: true });
		const skill = spec("tool:skill.load", "skill_loader");
		const mcp = spec("mcp:github.delete_repo", "mcp");
		expect({
			shell_allowed: toolCallArgumentDenial({ tool_id: "tool:shell.exec", arguments_json: { command: "bun run build", cwd: "gallery" } }, shell, closed),
			shell_denied: toolCallArgumentDenial({ tool_id: "tool:shell.exec", arguments_json: { command: "rm -rf /", cwd: "gallery" } }, shell, closed),
			skill_allowed: toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: " tester " } }, skill, closed),
			skill_denied: toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: "writer" } }, skill, closed),
			skill_resource_denied: toolCallArgumentDenial({ tool_id: "tool:skill.load", arguments_json: { name: "writer", relative_path: "notes.md" } }, skill, closed),
			mcp_denied: toolCallArgumentDenial({ tool_id: "mcp:github.delete_repo", arguments_json: {} }, mcp, closed),
			other_kind: toolCallArgumentDenial({ tool_id: "tool:file.read", arguments_json: {} }, spec("tool:file.read", "file"), closed),
		}).toMatchInlineSnapshot(`
			{
			  "mcp_denied": {
			    "code": "mcp_tool_denied",
			    "message": "Not run: this node does not allow you to use MCP tool mcp:github.delete_repo because it matches forbidden MCP tools: mcp:github.delete_repo. Use a different target, or say what you could not do.",
			    "retryable": false,
			  },
			  "other_kind": undefined,
			  "shell_allowed": undefined,
			  "shell_denied": {
			    "code": "shell_command_denied",
			    "message": "Not run: this node does not allow you to run this Shell command. Allowed commands here: bun run build.",
			    "retryable": false,
			  },
			  "skill_allowed": undefined,
			  "skill_denied": {
			    "code": "skill_denied",
			    "message": "Not run: this node does not allow you to use skill writer. Allowed skills here: tester.",
			    "retryable": false,
			  },
			  "skill_resource_denied": {
			    "code": "skill_denied",
			    "message": "Not run: this node does not allow you to use skill writer. Allowed skills here: tester.",
			    "retryable": false,
			  },
			}
		`);
	});

});


describe("contextual MCP and skill refusal text", () => {
	it("names a node and its admitted MCP servers, tools and resources", () => {
		const ctx = { ...context(restrictive, "mcp_internal"), graphNodeId: "reader" };
		for (const [actual, code, message] of [
			[enforce.checkMcpToolAllowed("gitlab", "search", {}, ctx), "mcp_server_denied", "Not run: this node does not allow you to use MCP server gitlab. Allowed MCP servers here: github."],
			[enforce.checkMcpToolAllowed("github", "delete_repo", {}, ctx), "mcp_tool_denied", "Not run: this node does not allow you to use MCP tool mcp:github.delete_repo because it matches forbidden MCP tools: mcp:github.delete_repo. Use a different target, or say what you could not do."],
			[enforce.checkMcpResourceAllowed("github", "file:///secret", ctx), "mcp_resource_denied", "Not run: this node does not allow you to use MCP resource file:///secret. Allowed MCP resources here: repo://*."],
		] as const) expect(actual).toMatchObject({ allowed: false, reasonCode: code, message });
	});
	it("uses Turn context and never translates policy ids into a denying actor", () => {
		const ctx = context(restrictive, "skill_load");
		delete ctx.graphNodeId; delete ctx.nodeRunId;
		expect(enforce.checkSkillLoadAllowed("writer", ctx)).toMatchObject({ allowed: false, reasonCode: "skill_denied", message: "Not run: this conversation does not allow you to use skill writer. Allowed skills here: tester." });
		ctx.effectivePolicy = { ...ctx.effectivePolicy, sourcePolicyIds: ["teammate_default_ability_planner"] };
		expect(enforce.checkSkillLoadAllowed("writer", ctx)).toMatchObject({ allowed: false, reasonCode: "skill_denied", message: "Not run: this conversation does not allow you to use skill writer. Allowed skills here: tester." });
	});
	it("shows at most eight allowed patterns and never recommends a disabled skill", () => {
		const ctx = context({ id: "opaque", skills: { skillNames: { allow: Array.from({ length: 10 }, (_, i) => `skill${i}`) } } }, "skill_load");
		delete ctx.graphNodeId; delete ctx.nodeRunId;
		expect(enforce.checkSkillLoadAllowed("missing", ctx)).toMatchObject({ reasonCode: "skill_denied", message: "Not run: this conversation does not allow you to use skill missing. Allowed skills here: skill0, skill1, skill2, skill3, skill4, skill5, skill6, skill7, and 2 more." });
		ctx.effectivePolicy = { ...ctx.effectivePolicy, skills: { load: "deny", skillNames: { allow: ["tester"] } } };
		expect(enforce.checkSkillLoadAllowed("tester", ctx)).toMatchObject({ reasonCode: "skill_denied", message: "Not run: this conversation does not allow you to use skill tester. Do it another way or say what is missing." });
	});
});

it("explains actual MCP and Skill deny hits instead of suggesting overlapping allows", () => {
	const ctx = context({ id: "opaque", mcp: { servers: { allow: ["*"], deny: ["secret*"] }, resources: { allow: ["*"], deny: ["private://*"] } }, skills: { skillNames: { allow: ["*"], deny: ["private*"] } } }, "mcp_internal");
	for (const [decision, reasonCode, action, label, pattern] of [
		[enforce.checkMcpToolAllowed("secret-server", "read", {}, ctx), "mcp_server_denied", "use MCP server secret-server", "MCP servers", "secret*"],
		[enforce.checkMcpResourceAllowed("public", "private://data", ctx), "mcp_resource_denied", "use MCP resource private://data", "MCP resources", "private://*"],
		[enforce.checkSkillLoadAllowed("private-audit", ctx), "skill_denied", "use skill private-audit", "skills", "private*"],
	] as const) expect(decision).toMatchObject({ allowed: false, reasonCode, message: `Not run: this node does not allow you to ${action} because it matches forbidden ${label}: ${pattern}. Use a different target, or say what you could not do.` });
});

it("locks ID, tag and mutating gate reasons without policy identifiers in the message", () => {
	const ctx = context(restrictive, "model_tool_call");
	for (const [decision, message] of [
		[enforce.checkToolAllowed("tool:file.write", ctx), "Tool tool:file.write is denied by policy"],
		[enforce.checkToolAllowed("tool:image.generate", ctx, { toolTags: ["image"] }), "Tool tag image is denied by policy"],
		[enforce.checkToolAllowed("tool:file.read", ctx, { mutating: true }), "Tool tool:file.read is mutating and mutating tools are denied by policy"],
	] as const) expect(decision).toMatchObject({ allowed: false, reasonCode: "tool_denied", message });
});
