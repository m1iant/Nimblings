import type { RuntimeRef } from "../../core";
import type { ConversationOwnerRow } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	ElementBreadcrumbDTO,
	ElementPageDTO,
	ElementPageKind,
	ElementPageRefDTO,
} from "./elementContracts";
import {
	conversationElementId,
	conversationTurnElementId,
	flowRunElementId,
	graphVersionElementId,
	ROOT_ELEMENT_ID,
} from "./elementIds";
import {
	conversationRuntimeRef,
	conversationTurnRuntimeRef,
	flowRunRuntimeRef,
	graphVersionRuntimeRef,
	sessionRuntimeRef,
} from "./readRuntimeRefs";

export function conversationBreadcrumb(
	context: AppServerContext,
	conversationId: string,
): ElementBreadcrumbDTO {
	const elementId = conversationElementId(conversationId);
	const targetRef = conversationRuntimeRef(context.sessionId, conversationId);
	return {
		element_id: elementId,
		label: `Conversation ${conversationId}`,
		target_ref: targetRef,
		page_ref: pageRef(elementId, "conversation", targetRef),
	};
}

export function conversationTurnBreadcrumb(
	context: AppServerContext,
	conversationId: string,
	turnId: string,
): ElementBreadcrumbDTO {
	const elementId = conversationTurnElementId(conversationId, turnId);
	const targetRef = conversationTurnRuntimeRef(context.sessionId, conversationId, turnId);
	return {
		element_id: elementId,
		label: `Turn ${turnId}`,
		target_ref: targetRef,
		page_ref: pageRef(elementId, "conversation_turn", targetRef),
	};
}

export function graphVersionBreadcrumb(
	context: AppServerContext,
	graphVersionId: string,
): ElementBreadcrumbDTO {
	const elementId = graphVersionElementId(graphVersionId);
	const targetRef = graphVersionRuntimeRef(context.sessionId, graphVersionId);
	return {
		element_id: elementId,
		label: `GraphVersion ${graphVersionId}`,
		target_ref: targetRef,
		page_ref: pageRef(elementId, "graph_version", targetRef),
	};
}

export function flowRunBreadcrumb(
	context: AppServerContext,
	flowRunId: string,
): ElementBreadcrumbDTO {
	const elementId = flowRunElementId(flowRunId);
	const targetRef = flowRunRuntimeRef(context.sessionId, flowRunId);
	return {
		element_id: elementId,
		label: `FlowRun ${flowRunId}`,
		target_ref: targetRef,
		page_ref: pageRef(elementId, "flow_run", targetRef),
	};
}

export function conversationOwnerLabel(owner: ConversationOwnerRow): string {
	return owner.kind === "actor" ? owner.actor_kind : "default AINode";
}

export function pageRef(
	elementId: string,
	pageKind: ElementPageKind,
	targetRef: RuntimeRef,
): ElementPageRefDTO {
	return {
		element_id: elementId,
		page_kind: pageKind,
		target_ref: targetRef,
	};
}

/** The first breadcrumb of every Element page. */
export function captainBreadcrumb(context: AppServerContext): ElementBreadcrumbDTO {
	const targetRef = sessionRuntimeRef(context.sessionId);
	return {
		element_id: ROOT_ELEMENT_ID,
		label: "Captain Agent",
		target_ref: targetRef,
		page_ref: pageRef(ROOT_ELEMENT_ID, "captain_agent", targetRef),
	};
}

/** An Element page: the fields every page shares, then the page's own fields in its own order. */
export function toElementPageDTO(
	context: AppServerContext,
	page: Omit<ElementPageDTO, "status" | "session_id">,
): ElementPageDTO {
	return {
		status: "ok",
		session_id: context.sessionId,
		...page,
	};
}
