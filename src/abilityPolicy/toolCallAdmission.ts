import { type JsonValue, validateJsonSchemaLite } from "../core";
import type { ToolSpec } from "../tools";
import {
	type AINodeShellInvocationPolicyRequest,
	checkAINodeShellInvocationAllowed,
	checkMcpToolAllowed,
	checkSkillLoadAllowed,
	checkSkillResourceAllowed,
	type PolicyCheckContext,
} from "./policy";

/**
 * The call-time check of a model's tool call against the caller's ability policy, for the arguments a tool list
 * cannot express: the Shell command and its limits, the Skill a load or resource read names, and the MCP server and
 * tool. Whether the tool itself may be called is decided before this; file paths are checked by the file tools on
 * the exact path they touch, and Web domains by the invocation service. Undefined means the call may run.
 */
export function toolCallArgumentDenial(
	toolCall: { tool_id: string; arguments_json: JsonValue },
	spec: ToolSpec | undefined,
	ctx: PolicyCheckContext,
): { code: string; message: string; retryable: false } | undefined {
	const args = toolCall.arguments_json && typeof toolCall.arguments_json === "object" && !Array.isArray(toolCall.arguments_json)
		? (toolCall.arguments_json as Record<string, JsonValue>)
		: undefined;
	let decision: ReturnType<typeof checkSkillLoadAllowed> | undefined;
	if (spec?.kind === "shell") {
		const shell = policyCheckableShellInvocation(toolCall.arguments_json, spec);
		if (shell) decision = checkAINodeShellInvocationAllowed(shell, ctx);
	} else if (spec?.kind === "skill_loader" && typeof args?.name === "string") {
		// The tools read the name trimmed, so it is checked trimmed.
		const name = args.name.trim();
		decision = typeof args.relative_path === "string"
			? checkSkillResourceAllowed(name, args.relative_path, { ...ctx, surface: "skill_load" })
			: checkSkillLoadAllowed(name, { ...ctx, surface: "skill_load" });
	} else if (spec?.kind === "mcp") {
		const parsed = /^mcp:([^\s.]+)\.(.+)$/.exec(toolCall.tool_id);
		if (parsed?.[1] && parsed[2]) decision = checkMcpToolAllowed(parsed[1], parsed[2], toolCall.arguments_json, { ...ctx, surface: "mcp_internal" });
	}
	if (!decision || decision.allowed) return undefined;
	return { code: decision.reasonCode, message: decision.message.startsWith("Not run:") ? decision.message : `Not run: ${decision.message}.`, retryable: false };
}

function policyCheckableShellInvocation(
	input: JsonValue,
	spec: ToolSpec | undefined,
): AINodeShellInvocationPolicyRequest | undefined {
	if (spec?.kind !== "shell") return undefined;
	if (validateJsonSchemaLite(input, spec.input_schema)) return undefined;
	if (!input || typeof input !== "object" || Array.isArray(input)) {
		return undefined;
	}

	const record = input as Record<string, JsonValue>;
	const command = nonEmptyString(record.command);
	if (!command) return undefined;
	const cwd = optionalNonEmptyString(record.cwd);
	if (record.cwd !== undefined && cwd === undefined) return undefined;
	if (
		record.shell !== undefined &&
		optionalNonEmptyString(record.shell) === undefined
	) {
		return undefined;
	}
	if (!validShellEnv(record.env)) return undefined;

	const timeoutMs = optionalPositiveInteger(record.timeout_ms);
	if (record.timeout_ms !== undefined && timeoutMs === undefined) {
		return undefined;
	}
	const outputLimit = policyCheckableOutputLimit(record.output_limit);
	if (!outputLimit) return undefined;

	return {
		command,
		cwd,
		interactive: false,
		timeoutMs,
		...outputLimit,
	};
}

function nonEmptyString(value: JsonValue | undefined): string | undefined {
	return typeof value === "string" && value.trim().length > 0
		? value
		: undefined;
}

function optionalNonEmptyString(
	value: JsonValue | undefined,
): string | undefined {
	return value === undefined ? undefined : nonEmptyString(value);
}

function optionalPositiveInteger(
	value: JsonValue | undefined,
): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0
		? value
		: undefined;
}

function validShellEnv(value: JsonValue | undefined): boolean {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every((item) => typeof item === "string");
}

function policyCheckableOutputLimit(
	value: JsonValue | undefined,
):
	| Pick<
			AINodeShellInvocationPolicyRequest,
			"maxStdoutBytes" | "maxStderrBytes"
	  >
	| undefined {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const maxStdoutBytes = optionalPositiveInteger(value.max_stdout_bytes);
	const maxStderrBytes = optionalPositiveInteger(value.max_stderr_bytes);
	if (
		(value.max_stdout_bytes !== undefined && maxStdoutBytes === undefined) ||
		(value.max_stderr_bytes !== undefined && maxStderrBytes === undefined)
	) {
		return undefined;
	}
	return { maxStdoutBytes, maxStderrBytes };
}
