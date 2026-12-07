import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { JsonValue, RequestedAbilityPolicy } from "../../../../../core";
import { checkAINodeShellInvocationAllowed, checkFileAllowed, toolCallArgumentDenial, type AINodeShellInvocationPolicyRequest } from "../../../../../abilityPolicy";
import { createCaptainEffectivePolicy, buildCaptainToolRequestSet } from "../../../../../server/captain/captainToolSet";
import { invokeCaptainModelToolCall } from "../../../../../server/captain/captainToolBatch";
import { createFileSystemToolHandlers, createToolInvocationService, createToolRegistry, type ToolHandler } from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { tempDir } from "../../../../support/harnesses/toolsHarness";

const cases: { name: string; shell: RequestedAbilityPolicy["shell"]; request: AINodeShellInvocationPolicyRequest; code: string; message: string; model?: JsonValue }[] = [
	{ name: "disabled", shell: { enabled: false }, request: { command: "printf safe" }, code: "shell_disabled", message: "Not run: this node does not allow you to run Shell commands. Do this work with other tools, or say Shell is unavailable." },
	{ name: "PTY", shell: { pty: "deny" }, request: { command: "printf safe", interactive: true }, code: "shell_command_denied", message: "Not run: this node does not allow you to start an interactive PTY shell. Use a foreground Shell call without a PTY." },
	{ name: "implicit cwd", shell: { cwd: { allow: ["work/**"] } }, request: { command: "printf safe" }, model: { command: "printf safe" }, code: "shell_command_denied", message: "Not run: this node does not allow you to run Shell in the project root (.) without an explicit cwd. Allowed working directories here: work/**." },
	{ name: "denied cwd", shell: { cwd: { allow: ["work/**"] } }, request: { command: "printf safe", cwd: "elsewhere" }, model: { command: "printf safe", cwd: "elsewhere" }, code: "shell_command_denied", message: "Not run: this node does not allow you to run Shell in directory elsewhere. Allowed working directories here: work/**." },
	{ name: "command", shell: { commands: { allow: ["printf safe"] } }, request: { command: "printf blocked" }, model: { command: "printf blocked" }, code: "shell_command_denied", message: "Not run: this node does not allow you to run this Shell command. Allowed commands here: printf safe." },
	{ name: "timeout", shell: { timeout_ms: { max: 100 } }, request: { command: "printf safe", timeoutMs: 101 }, model: { command: "printf safe", timeout_ms: 101 }, code: "shell_command_denied", message: "Not run: this node does not allow you to run Shell with timeout_ms 101. Use timeout_ms at most 100." },
	{ name: "output", shell: { output: { max_bytes: 100 } }, request: { command: "printf safe", maxStdoutBytes: 101, maxStderrBytes: 100 }, model: { command: "printf safe", output_limit: { max_stdout_bytes: 101, max_stderr_bytes: 100 } }, code: "shell_command_denied", message: "Not run: this node does not allow you to run Shell with these output limits. Set output_limit.max_stdout_bytes and output_limit.max_stderr_bytes to at most 100." },
];

describe("complete file and Shell call refusal text", () => {
	it.each(cases)("locks the code and complete $name reason", ({ shell, request, code, message }) => {
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-never-present", shell });
		expect(checkAINodeShellInvocationAllowed(request, { effectivePolicy, surface: "model_tool_call", nodeRunId: "node_writer" })).toMatchObject({ allowed: false, reasonCode: code, message });
	});

	it.each(cases.filter(value => value.model !== undefined))("Captain and Agent use identical text for $name", async ({ shell, model, code, message }) => {
		let executions = 0;
		const handler: ToolHandler = { spec: { tool_id: "tool:shell.exec", display_name: "Shell", description: "A counting Shell boundary", kind: "shell", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: true }, source: { component: "tools", ref: "shell-text" } }, execute() { executions++; return { ok: true, summary: "Must not run" }; } };
		const service = createToolInvocationService({ registry: createToolRegistry([handler]), persistence: createInMemoryToolInvocationPersistence() });
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-never-present", shell });
		const fileSystem = { defaultCwd: "/task52" };
		const toolSet = buildCaptainToolRequestSet({ service, effectivePolicy, fileSystem });
		expect(toolSet.modelTools.map(tool => tool.id)).toEqual(["tool:shell.exec"]);
		const toolCall = { tool_call_id: "denied", tool_id: "tool:shell.exec", arguments_json: model! };
		const agent = toolCallArgumentDenial(toolCall, handler.spec, { effectivePolicy, surface: "model_tool_call" });
		const captainResult = await invokeCaptainModelToolCall({ service, effectivePolicy, fileSystem, toolSet, toolCall, sessionId: "session", actorId: "actor_captain", conversationId: "conversation", turnId: "turn" });
		const here = message.replace("this node", "this conversation");
		expect(agent).toEqual({ code, message: here, retryable: false });
		expect(captainResult.result.error).toEqual(agent);
		expect(executions).toBe(0);
	});

	it.each(["read", "write"] as const)("Captain and Agent give the same %s-path refusal and touch nothing", async action => {
		const cwd = tempDir(); mkdirSync(join(cwd, "docs")); writeFileSync(join(cwd, "secret.txt"), "SECRET CONTENT");
		const service = createToolInvocationService({ registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })), persistence: createInMemoryToolInvocationPersistence() });
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-files", files: { read: { allow: ["docs/**"] }, write: { allow: ["docs/**"] } } });
		const fileSystem = { defaultCwd: cwd }, path = join(cwd, action === "read" ? "secret.txt" : "new.txt");
		const toolSet = buildCaptainToolRequestSet({ service, effectivePolicy, fileSystem });
		const toolCall = { tool_call_id: "blocked-path", tool_id: `tool:file.${action}`, arguments_json: { path, ...(action === "write" ? { content: "Must not be written" } : {}) } };
		expect(toolSet.modelTools.map(tool => tool.id)).toContain(toolCall.tool_id);
		const captainResult = await invokeCaptainModelToolCall({ service, effectivePolicy, fileSystem, toolSet, toolCall, sessionId: "session", actorId: "actor_captain", conversationId: "conversation", turnId: "turn" });
		const agent = await service.invokeModelToolCall({ tool_call: { ...toolCall, tool_call_id: "agent-path" }, surface: "agent_tool_call", provenance: {}, effectivePolicy });
		const error = { code: `file_${action}_denied`, message: `Not run: this conversation does not allow you to ${action} ${path}. Allowed ${action} paths here: docs/**.`, retryable: false };
		expect(captainResult.result.error).toEqual(error);
		expect(agent.result.error).toMatchObject(error);
		expect(checkFileAllowed({ action, path }, { effectivePolicy, surface: "model_tool_call" })).toMatchObject({ allowed: false, reasonCode: error.code, message: error.message });
		expect(JSON.stringify([captainResult.result, agent.result])).not.toContain("SECRET CONTENT");
		expect(existsSync(join(cwd, "new.txt"))).toBe(false);
	});

	it("keeps the delete-path reason code when formatting the shared file admission result", () => {
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque", files: { delete: { allow: ["docs/**"] } } });
		expect(checkFileAllowed({ action: "delete", path: "/secret" }, { effectivePolicy, surface: "model_tool_call", nodeRunId: "node_writer" })).toMatchObject({ allowed: false, reasonCode: "file_delete_denied", message: "Not run: this node does not allow you to delete /secret. Allowed delete paths here: docs/**." });
	});

	it("caps file and command patterns at eight, includes exclusions, and explains an empty allowance", () => {
		const patterns = { allow: Array.from({ length: 10 }, (_, i) => `safe${i}/**`) };
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque", shell: { commands: patterns }, files: { read: patterns } });
		const ctx = { effectivePolicy, surface: "model_tool_call" as const };
		expect(checkFileAllowed({ action: "read", path: "/secret" }, ctx)).toMatchObject({ reasonCode: "file_read_denied", message: "Not run: this conversation does not allow you to read /secret. Allowed read paths here: safe0/**, safe1/**, safe2/**, safe3/**, safe4/**, safe5/**, safe6/**, safe7/**, and 2 more." });
		expect(checkAINodeShellInvocationAllowed({ command: "blocked" }, ctx)).toMatchObject({ reasonCode: "shell_command_denied", message: "Not run: this conversation does not allow you to run this Shell command. Allowed commands here: safe0/**, safe1/**, safe2/**, safe3/**, safe4/**, safe5/**, safe6/**, safe7/**, and 2 more." });
		const none = createCaptainEffectivePolicy({ id: "opaque", files: { write: { allow: [] } }, shell: { commands: { allow: [] } } });
		expect(checkFileAllowed({ action: "write", path: "/secret" }, { ...ctx, effectivePolicy: none })).toMatchObject({ reasonCode: "file_write_denied", message: "Not run: this conversation does not allow you to write /secret. Allowed write paths here: none; do it another way or say what is missing." });
		expect(checkAINodeShellInvocationAllowed({ command: "blocked" }, { ...ctx, effectivePolicy: none })).toMatchObject({ reasonCode: "shell_command_denied", message: "Not run: this conversation does not allow you to run this Shell command. Allowed commands here: none; do it another way or say what is missing." });
		const except = createCaptainEffectivePolicy({ id: "opaque", shell: { commands: { allow: "*", deny: ["rm *"] } } });
		expect(checkAINodeShellInvocationAllowed({ command: "rm file" }, { ...ctx, effectivePolicy: except })).toMatchObject({ reasonCode: "shell_command_denied", message: "Not run: this conversation does not allow you to run this Shell command because it matches forbidden commands: rm *. Use a different target, or say what you could not do." });
	});

	it.each(["read", "write", "delete"] as const)("names the actual forbidden %s pattern instead of advertising allow *", action => {
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-deny", files: { [action]: { allow: "*", deny: ["secret/**"] } } });
		expect(checkFileAllowed({ action, path: "secret/key.txt" }, { effectivePolicy, surface: "model_tool_call" })).toMatchObject({ allowed: false, reasonCode: `file_${action}_denied`, message: `Not run: this conversation does not allow you to ${action} secret/key.txt because it matches forbidden ${action} paths: secret/**. Use a different target, or say what you could not do.` });
	});

	it.each(["read", "write"] as const)("Captain and Agent name the same actual relative deny for %s", async action => {
		const cwd = tempDir(); mkdirSync(join(cwd, "secret")); const path = join(cwd, "secret", "key.txt"); writeFileSync(path, "SECRET CONTENT");
		const service = createToolInvocationService({ registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })), persistence: createInMemoryToolInvocationPersistence() });
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-deny", files: { [action]: { allow: "*", deny: ["secret/**"] } } });
		const fileSystem = { defaultCwd: cwd }, toolSet = buildCaptainToolRequestSet({ service, effectivePolicy, fileSystem });
		const toolCall = { tool_call_id: "denied-file", tool_id: `tool:file.${action}`, arguments_json: { path, ...(action === "write" ? { content: "REPLACED", overwrite: true } : {}) } };
		expect(toolSet.modelTools.some(tool => tool.id === toolCall.tool_id)).toBe(true);
		const captainResult = await invokeCaptainModelToolCall({ service, effectivePolicy, fileSystem, toolSet, toolCall, sessionId: "session", actorId: "actor_captain", conversationId: "conversation", turnId: "turn" });
		const agent = await service.invokeModelToolCall({ tool_call: { ...toolCall, tool_call_id: "agent-denied" }, surface: "agent_tool_call", provenance: {}, effectivePolicy });
		const error = { code: `file_${action}_denied`, message: `Not run: this conversation does not allow you to ${action} ${path} because it matches forbidden ${action} paths: secret/**. Use a different target, or say what you could not do.`, retryable: false };
		expect(captainResult.result.error).toEqual(error); expect(agent.result.error).toMatchObject(error);
		expect(readFileSync(path, "utf8")).toBe("SECRET CONTENT"); expect(JSON.stringify([captainResult.result, agent.result])).not.toContain("SECRET CONTENT");
	});

	it.each(["read", "write"] as const)("explains a %s symbolic-link escape without suggesting the forbidden path", async action => {
		const cwd = tempDir(); mkdirSync(join(cwd, "docs")); mkdirSync(join(cwd, "secret")); const target = join(cwd, "secret", "key.txt"); writeFileSync(target, "SECRET CONTENT");
		const path = join(cwd, "docs", "linked.txt"); symlinkSync(target, path);
		const service = createToolInvocationService({ registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })), persistence: createInMemoryToolInvocationPersistence() });
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-realpath", files: { [action]: { allow: ["docs/**"] } } });
		const fileSystem = { defaultCwd: cwd }, toolSet = buildCaptainToolRequestSet({ service, effectivePolicy, fileSystem });
		const toolCall = { tool_call_id: "linked-file", tool_id: `tool:file.${action}`, arguments_json: { path, ...(action === "write" ? { content: "REPLACED", overwrite: true } : {}) } };
		const captainResult = await invokeCaptainModelToolCall({ service, effectivePolicy, fileSystem, toolSet, toolCall, sessionId: "session", actorId: "actor_captain", conversationId: "conversation", turnId: "turn" });
		const agent = await service.invokeModelToolCall({ tool_call: { ...toolCall, tool_call_id: "agent-linked" }, surface: "agent_tool_call", provenance: {}, effectivePolicy });
		const error = { code: `file_${action}_denied`, message: `Not run: this conversation does not allow you to ${action} ${path} because it resolves through a symbolic link outside the allowed ${action} paths. Choose a path whose real target is allowed, or say what you could not do.`, retryable: false };
		expect(captainResult.result.error).toMatchObject(error); expect(agent.result.error).toMatchObject(error);
		expect(readFileSync(target, "utf8")).toBe("SECRET CONTENT"); expect(JSON.stringify([captainResult.result, agent.result])).not.toContain("SECRET CONTENT");
	});

	it.each([
		{ shell: { commands: { allow: "*" as const, deny: ["rm *"] } }, request: { command: "rm file" }, action: "run this Shell command", label: "commands", pattern: "rm *" },
		{ shell: { cwd: { allow: "*" as const, deny: ["secret/*"] } }, request: { command: "printf safe", cwd: "secret/work" }, action: "run Shell in directory secret/work", label: "working directories", pattern: "secret/*" },
	])("names the actual forbidden Shell $label", ({ shell, request, action, label, pattern }) => {
		const effectivePolicy = createCaptainEffectivePolicy({ id: "opaque-shell-deny", shell });
		expect(checkAINodeShellInvocationAllowed(request, { effectivePolicy, surface: "model_tool_call" })).toMatchObject({ allowed: false, reasonCode: "shell_command_denied", message: `Not run: this conversation does not allow you to ${action} because it matches forbidden ${label}: ${pattern}. Use a different target, or say what you could not do.` });
	});
});
