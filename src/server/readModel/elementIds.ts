export const ROOT_ELEMENT_ID = "captain";
const ACTOR_PREFIX = "actor:";
const TEAMMATE_PREFIX = "teammate:";
const CONVERSATION_PREFIX = "conversation:";
const CONVERSATION_TURN_PREFIX = "conversation-turn:";
const MESSAGE_PREFIX = "message:";
const COMMAND_PREFIX = "command:";
const INPUT_REQUEST_PREFIX = "input-request:";
const OUTPUT_NODE_EMISSION_PREFIX = "output-node-emission:";
const GRAPH_PREFIX = "graph:";
const GRAPH_VERSION_PREFIX = "graph-version:";
const FLOW_RUN_PREFIX = "flow-run:";
const OPERATION_PREFIX = "operation:";

export type ParsedElementId =
	| { kind: "captain_agent" }
	| { kind: "actor"; actorId: string }
	| { kind: "teammate"; teammateId: string }
	| { kind: "conversation"; conversationId: string }
	| { kind: "conversation_turn"; conversationId: string; turnId: string }
	| { kind: "message"; messageId: string }
	| { kind: "command"; commandId: string }
	| { kind: "input_request"; inputRequestId: string }
	| { kind: "output_node_emission"; outputEmissionId: string }
	| { kind: "graph"; graphId: string }
	| { kind: "graph_version"; graphVersionId: string }
	| { kind: "flow_run"; flowRunId: string }
	| { kind: "operation"; operationId: string };

export function actorElementId(actorId: string): string {
	return `${ACTOR_PREFIX}${encodeURIComponent(actorId)}`;
}

export function conversationElementId(conversationId: string): string {
	return `${CONVERSATION_PREFIX}${conversationId}`;
}

export function teammateElementId(teammateId: string): string {
	return `${TEAMMATE_PREFIX}${encodeURIComponent(teammateId)}`;
}

export function conversationTurnElementId(
	conversationId: string,
	turnId: string,
): string {
	return `${CONVERSATION_TURN_PREFIX}${encodeURIComponent(
		conversationId,
	)}:${encodeURIComponent(turnId)}`;
}

export function graphElementId(graphId: string): string {
	return `${GRAPH_PREFIX}${encodeURIComponent(graphId)}`;
}

export function graphVersionElementId(graphVersionId: string): string {
	return `${GRAPH_VERSION_PREFIX}${graphVersionId}`;
}

export function flowRunElementId(flowRunId: string): string {
	return `${FLOW_RUN_PREFIX}${flowRunId}`;
}

/**
 * Which object an element ID names. Actor, Teammate, Message, Command,
 * InputRequest, OutputNodeEmission and Graph IDs are percent-decoded;
 * Conversation, GraphVersion, FlowRun and Operation IDs are read as written.
 */
export function parseElementId(elementId: string): ParsedElementId | null {
	if (elementId === ROOT_ELEMENT_ID) return { kind: "captain_agent" };
	if (elementId.startsWith(ACTOR_PREFIX)) {
		const actorId = decodePrefixedId(elementId, ACTOR_PREFIX);
		return actorId ? { kind: "actor", actorId } : null;
	}
	if (elementId.startsWith(TEAMMATE_PREFIX)) {
		const teammateId = decodePrefixedId(elementId, TEAMMATE_PREFIX);
		return teammateId ? { kind: "teammate", teammateId: teammateId } : null;
	}
	if (elementId.startsWith(CONVERSATION_PREFIX)) {
		const conversationId = elementId.slice(CONVERSATION_PREFIX.length);
		return conversationId ? { kind: "conversation", conversationId } : null;
	}
	if (elementId.startsWith(CONVERSATION_TURN_PREFIX)) {
		const ids = decodeConversationTurnElementId(elementId);
		return ids
			? {
					kind: "conversation_turn",
					conversationId: ids.conversationId,
					turnId: ids.turnId,
				}
			: null;
	}
	if (elementId.startsWith(MESSAGE_PREFIX)) {
		const messageId = decodePrefixedId(elementId, MESSAGE_PREFIX);
		return messageId ? { kind: "message", messageId } : null;
	}
	if (elementId.startsWith(COMMAND_PREFIX)) {
		const commandId = decodePrefixedId(elementId, COMMAND_PREFIX);
		return commandId ? { kind: "command", commandId } : null;
	}
	if (elementId.startsWith(INPUT_REQUEST_PREFIX)) {
		const inputRequestId = decodePrefixedId(elementId, INPUT_REQUEST_PREFIX);
		return inputRequestId ? { kind: "input_request", inputRequestId } : null;
	}
	if (elementId.startsWith(OUTPUT_NODE_EMISSION_PREFIX)) {
		const outputEmissionId = decodePrefixedId(
			elementId,
			OUTPUT_NODE_EMISSION_PREFIX,
		);
		return outputEmissionId
			? { kind: "output_node_emission", outputEmissionId }
			: null;
	}
	if (elementId.startsWith(GRAPH_PREFIX)) {
		const graphId = decodePrefixedId(elementId, GRAPH_PREFIX);
		return graphId ? { kind: "graph", graphId } : null;
	}
	if (elementId.startsWith(GRAPH_VERSION_PREFIX)) {
		const graphVersionId = elementId.slice(GRAPH_VERSION_PREFIX.length);
		return graphVersionId ? { kind: "graph_version", graphVersionId } : null;
	}
	if (elementId.startsWith(FLOW_RUN_PREFIX)) {
		const flowRunId = elementId.slice(FLOW_RUN_PREFIX.length);
		return flowRunId ? { kind: "flow_run", flowRunId: flowRunId } : null;
	}
	if (elementId.startsWith(OPERATION_PREFIX)) {
		const operationId = elementId.slice(OPERATION_PREFIX.length);
		return operationId ? { kind: "operation", operationId } : null;
	}
	return null;
}

/** The percent-decoded rest after `prefix`; undefined when empty or undecodable. */
function decodePrefixedId(elementId: string, prefix: string): string | undefined {
	const rest = elementId.slice(prefix.length);
	if (!rest) return undefined;
	try {
		const id = decodeURIComponent(rest);
		return id || undefined;
	} catch {
		return undefined;
	}
}

function decodeConversationTurnElementId(
	elementId: string,
): { conversationId: string; turnId: string } | undefined {
	const rest = elementId.slice(CONVERSATION_TURN_PREFIX.length);
	const separator = rest.indexOf(":");
	if (separator <= 0 || separator === rest.length - 1) return undefined;
	try {
		const conversationId = decodeURIComponent(rest.slice(0, separator));
		const turnId = decodeURIComponent(rest.slice(separator + 1));
		return conversationId && turnId ? { conversationId, turnId } : undefined;
	} catch {
		return undefined;
	}
}
