import { type RuntimeRef, uniqueRuntimeRefs } from "../../core";
import { type OutputNodeEmissionRow, readOutputNodeEmissionSync } from "../../storage";
import { readCommandDetail } from "../runtime/commandPages";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ElementBreadcrumbDTO, ElementPageDTO } from "./elementContracts";
import {
	conversationBreadcrumb,
	conversationTurnBreadcrumb,
	flowRunBreadcrumb,
	captainBreadcrumb,
	toElementPageDTO,
} from "./elementLinks";
import { outputNodeEmissionDTO } from "../flowRuns/flowRunPageDtos";
import { readMessageDetail } from "../conversations/messagePages";
import type { OperationDetailDTO } from "../operations/operationRouteContracts";
import { readOperationDetail } from "../operations/operationShell";
import {
	flowRunRuntimeRef,
	inputRequestRuntimeRef,
	nodeRunRuntimeRef,
	outputNodeEmissionRuntimeRef,
} from "./readRuntimeRefs";

export async function readInputRequestElementPage(
	context: AppServerContext,
	elementId: string,
	inputRequestId: string,
): Promise<ElementPageDTO | null> {
	const body = await readOperationDetail(context, inputRequestId);
	if (
		body.status !== "ok" ||
		body.detail_kind !== "input" ||
		body.view.kind !== "input"
	)
		return null;
	return inputRequestElementPage(context, elementId, body);
}

export async function readOutputNodeEmissionElementPage(
	context: AppServerContext,
	elementId: string,
	outputEmissionId: string,
): Promise<ElementPageDTO | null> {
	const row = await readOutputNodeEmissionSync(context.db, outputEmissionId);
	if (!row) return null;
	return outputNodeEmissionElementPage(context, elementId, row);
}

export function messageElementPage(
	context: AppServerContext,
	elementId: string,
	body: Awaited<ReturnType<typeof readMessageDetail>> & { status: "ok" },
): ElementPageDTO {
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "message",
		title: `Message ${body.message_id}`,
		subtitle: "Accepted user input",
		page_status: body.command.command_status,
		target_ref: body.target_ref,
		breadcrumbs: messageBreadcrumbs(
			context,
			body.conversation_id,
			body.turn?.turn_id,
		),
		body,
		related_refs: body.related_refs,
		actions: [],
		updated_at: body.command.updated_at,
	});
}

export function commandElementPage(
	context: AppServerContext,
	elementId: string,
	body: Extract<ReturnType<typeof readCommandDetail>, { status: "ok" }>,
): ElementPageDTO {
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "command",
		title: `Command ${body.command_id}`,
		subtitle: body.command_type,
		page_status: body.command_status,
		target_ref: body.target_ref,
		breadcrumbs: [captainBreadcrumb(context)],
		body,
		related_refs: body.related_refs,
		actions: [],
		updated_at: body.updated_at,
	});
}

function inputRequestElementPage(
	context: AppServerContext,
	elementId: string,
	body: OperationDetailDTO,
): ElementPageDTO {
	const detail = body.view;
	if (detail.kind !== "input" || detail.request_state === "not_created") {
		throw new Error("InputRequest element received a non-Input Operation detail.");
	}
	const inputRequestId = detail.input_request_id;
	const targetRef = inputRequestRuntimeRef(context.sessionId, inputRequestId);
	const flowRun = body.operation.provenance_refs.find(
		(ref) => ref.kind === "flow_run",
	);
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "input_request",
		title: `InputRequest ${inputRequestId}`,
		page_status: detail.status,
		target_ref: targetRef,
		breadcrumbs: flowRun?.kind === "flow_run"
			? [captainBreadcrumb(context), flowRunBreadcrumb(context, flowRun.flow_run_id)]
			: [captainBreadcrumb(context)],
		body,
		related_refs: uniqueRuntimeRefs([
			body.operation.target_ref,
			...body.operation.provenance_refs,
			...body.related_refs,
		]),
		actions: [],
		updated_at: body.operation.updated_at,
	});
}

function outputNodeEmissionElementPage(
	context: AppServerContext,
	elementId: string,
	row: OutputNodeEmissionRow,
): ElementPageDTO {
	const targetRef = outputNodeEmissionRuntimeRef(context.sessionId, row.output_emission_id);
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "output_node_emission",
		title: `OutputNode ${row.output_emission_id}`,
		subtitle: row.graph_node_id,
		page_status: "emitted",
		target_ref: targetRef,
		breadcrumbs: [
			captainBreadcrumb(context),
			flowRunBreadcrumb(context, row.flow_run_id),
		],
		body: outputNodeEmissionDTO(row),
		related_refs: outputNodeEmissionRelatedRefs(context, row),
		actions: [],
		updated_at: row.created_at,
	});
}

function messageBreadcrumbs(
	context: AppServerContext,
	conversationId: string | undefined,
	turnId: string | undefined,
): ElementBreadcrumbDTO[] {
	const breadcrumbs = [captainBreadcrumb(context)];
	if (conversationId)
		breadcrumbs.push(conversationBreadcrumb(context, conversationId));
	if (conversationId && turnId) {
		breadcrumbs.push(
			conversationTurnBreadcrumb(context, conversationId, turnId),
		);
	}
	return breadcrumbs;
}

function outputNodeEmissionRelatedRefs(
	context: AppServerContext,
	row: OutputNodeEmissionRow,
): RuntimeRef[] {
	return uniqueRuntimeRefs([
		flowRunRuntimeRef(context.sessionId, row.flow_run_id),
		nodeRunRuntimeRef(context.sessionId, row.flow_run_id, row.node_run_id),
		...contentRefs(context, row.artifact_ids),
	]);
}

function contentRefs(
	context: AppServerContext,
	value: OutputNodeEmissionRow["artifact_ids"],
): RuntimeRef[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((contentId) =>
		typeof contentId === "string"
			? [
					{
						kind: "content" as const,
						session_id: context.sessionId,
						content_id: contentId,
					},
				]
			: [],
	);
}
