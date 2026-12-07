import type { ToolExecutionContext, ToolHandler, ToolResult } from "../types";
import {
	INTROSPECTION_DOMAINS,
	normalizeIntrospectionRequest,
	introspectionModelInputSchema,
	introspectionViewParameters,
	type IntrospectionDomain,
	type IntrospectionRequest,
} from "../../introspection";
import { IntrospectionReadError } from "../../introspection";
import { buildIntrospectionFailure } from "../../introspection";

import { INTROSPECTION_DESCRIPTIONS } from "../../prompts";
export { INTROSPECTION_DESCRIPTIONS } from "../../prompts";
export function createIntrospectionToolHandlers(
	read: (
		domain: IntrospectionDomain,
		request: IntrospectionRequest,
		context: ToolExecutionContext,
	) => ToolResult | Promise<ToolResult>,
): ToolHandler<IntrospectionRequest>[] {
	return INTROSPECTION_DOMAINS.map((domain) => ({
		spec: {
			tool_id: `tool:introspection.${domain}`,
			display_name: `Inspect ${domain === "query" ? "Runtime" : domain[0]!.toUpperCase() + domain.slice(1)}`,
			description: INTROSPECTION_DESCRIPTIONS[domain] + introspectionViewParameters(domain),
			input_schema: introspectionModelInputSchema(domain),
			kind: "introspection",
			mutating: false,
			spec_hash: `introspection_${domain}:behavior`,
			source: { component: "introspection", ref: `introspection.${domain}` },
			annotations: { read_only: true, mutating: false },
		},
		validate: (value, context) =>
			normalizeIntrospectionRequest(
				domain,
				value,
				context.surface === "ai_node_tool_call"
					? context.provenance.flow_run_id
					: undefined,
			),
		async execute(request, context) {
			try {
				return await read(domain, request, context);
			} catch (error) {
				if (error instanceof IntrospectionReadError)
					return buildIntrospectionFailure(error);
				throw error;
			}
		},
	}));
}
