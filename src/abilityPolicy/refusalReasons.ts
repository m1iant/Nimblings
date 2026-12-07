import type { PolicyDecision } from "./policy";

/** Preserve the underlying decision before the ready-node admission boundary persists its error. */
export function nodeAdmissionRefusal(graphNodeId: string, decision: Extract<PolicyDecision, { allowed: false }>): string {
	const evidence = decision.evidence;
	const action = typeof evidence?.binding === "string" ? `use TypeScript binding ${evidence.binding}`
		: typeof evidence?.variable_name === "string" && (evidence.action === "read" || evidence.action === "write") ? `${evidence.action} variable ${evidence.variable_name}`
			: typeof evidence?.tool_id === "string" ? `use tool ${evidence.tool_id}` : undefined;
	return action
		? `Node ${graphNodeId} may not ${action}. Allow it in the node's abilities, or change the node.`
		: `Node ${graphNodeId} was not admitted: ${decision.message.replace(/[.!]+$/, "")}. Change the node's abilities or its work before running it again.`;
}
