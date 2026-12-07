import {
	checkEffectiveWebPolicy,
	type EffectiveAbilityPolicy,
	type JsonValue,
} from "../../core";
import type { ToolError } from "../types";
import {
	WEB_FETCH_TOOL_ID,
	WEB_SEARCH_TOOL_ID,
} from "../toolIds";
import { normalizePublicHttpsUrl } from "./publicInternetRules";

/** Invocation-service argument admission shared by Captain, AINode, and ToolNode. */
export function webInvocationPolicyDenial(input: {
	toolId: string;
	rawInput: JsonValue;
	policy?: EffectiveAbilityPolicy;
	nodeRunId?: string;
	refusalContext?: string;
	graphNodeId?: string;
}): ToolError | undefined {
	if (!input.policy) return undefined;
	const action =
		input.toolId === WEB_SEARCH_TOOL_ID
			? "search"
			: input.toolId === WEB_FETCH_TOOL_ID
				? "fetch"
				: undefined;
	if (!action) return undefined;
	const domains = invocationDomains(action, input.rawInput);
	const admission = checkEffectiveWebPolicy({
		policy: input.policy,
		graphNodeId: input.graphNodeId,
		nodeRunId: input.nodeRunId,
		refusalContext: input.refusalContext,
		action,
		domains,
	});
	if (admission.allowed) return undefined;
	return {
		code: admission.code,
		message: admission.message,
		retryable: false,
		detail_json: {
			kind: "web_policy_denial",
			action,
			...(admission.domain ? { domain: admission.domain } : {}),
		},
	};
}

function invocationDomains(
	action: "search" | "fetch",
	rawInput: JsonValue,
): readonly string[] | undefined {
	if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
		return undefined;
	}
	const record = rawInput as Record<string, JsonValue>;
	if (action === "search") {
		return Array.isArray(record.domains) &&
			record.domains.every((value) => typeof value === "string")
			? record.domains
			: undefined;
	}
	if (typeof record.url !== "string") return undefined;
	try {
		return [normalizePublicHttpsUrl(record.url).hostname];
	} catch {
		return undefined;
	}
}
