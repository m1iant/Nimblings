import { type RuntimeRef, uniqueRuntimeRefs } from "../../core";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type { ElementBreadcrumbDTO, ElementPageDTO } from "./elementContracts";
import {
	flowRunBreadcrumb,
	graphVersionBreadcrumb,
	captainBreadcrumb,
	toElementPageDTO,
} from "./elementLinks";
import { readOperationDetail } from "../operations/operationShell";
import { readFlowRunPage, readGraphVersionPage } from "../flowRuns/graphAndRunPages";
import { flowRunRuntimeRef, graphVersionRuntimeRef } from "./readRuntimeRefs";

export function graphVersionElementPage(
	context: AppServerContext,
	elementId: string,
	pageKind: "graph" | "graph_version",
	body: Awaited<ReturnType<typeof readGraphVersionPage>> & { status: "ok" },
): ElementPageDTO {
	const stableGraphPage = pageKind === "graph";
	const targetRef: RuntimeRef = stableGraphPage
		? {
				kind: "graph",
				session_id: context.sessionId,
				graph_id: body.graph_id,
			}
		: graphVersionRuntimeRef(context.sessionId, body.graph_version_id);
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: stableGraphPage ? "graph" : "graph_version",
		title: body.name,
		subtitle: `Revision ${body.revision_ordinal}`,
		page_status: "ready",
		target_ref: targetRef,
		breadcrumbs: [captainBreadcrumb(context)],
		body,
		related_refs: uniqueRuntimeRefs([
			{ kind: "graph", session_id: context.sessionId, graph_id: body.graph_id },
			graphVersionRuntimeRef(context.sessionId, body.graph_version_id),
		]),
		actions: body.actions,
		updated_at: body.created_at,
	});
}

export function flowRunElementPage(
	context: AppServerContext,
	elementId: string,
	body: Awaited<ReturnType<typeof readFlowRunPage>> & { status: "ok" },
): ElementPageDTO {
	const graphRef = graphVersionRuntimeRef(context.sessionId, body.graph_version_id);
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "flow_run",
		title: `FlowRun ${body.flow_run_id}`,
		subtitle: body.graph_version_id,
		page_status: body.flow_status,
		target_ref: flowRunRuntimeRef(context.sessionId, body.flow_run_id),
		breadcrumbs: [
			captainBreadcrumb(context),
			graphVersionBreadcrumb(context, body.graph_version_id),
		],
		body,
		related_refs: uniqueRuntimeRefs([
			graphRef,
			{ kind: "graph", session_id: context.sessionId, graph_id: body.graph_id },
		]),
		actions: body.actions,
		updated_at: body.terminal_at ?? body.started_at ?? body.created_at,
	});
}

export function operationElementPage(
	context: AppServerContext,
	elementId: string,
	body: Awaited<ReturnType<typeof readOperationDetail>> & { status: "ok" },
): ElementPageDTO {
	const graphRef = body.operation.provenance_refs.find(
		(ref) => ref.kind === "graph_version",
	);
	const flowRunProvenance = body.operation.provenance_refs.find(
		(ref) => ref.kind === "flow_run",
	);
	return toElementPageDTO(context, {
		element_id: elementId,
		page_kind: "operation_detail",
		title: body.title,
		subtitle: body.detail_kind,
		page_status: body.operation.operation_status,
		target_ref: body.operation.target_ref,
		breadcrumbs: operationBreadcrumbs(context, graphRef, flowRunProvenance),
		body,
		related_refs: uniqueRuntimeRefs([
			...body.operation.provenance_refs,
			...body.related_refs,
		]),
		actions: body.actions,
		updated_at: body.operation.updated_at,
	});
}

function operationBreadcrumbs(
	context: AppServerContext,
	graphRef: RuntimeRef | undefined,
	flowRunProvenance: RuntimeRef | undefined,
): ElementBreadcrumbDTO[] {
	const breadcrumbs = [captainBreadcrumb(context)];
	if (graphRef?.kind === "graph_version") {
		breadcrumbs.push(
			graphVersionBreadcrumb(context, graphRef.graph_version_id),
		);
	}
	if (flowRunProvenance?.kind === "flow_run") {
		breadcrumbs.push(flowRunBreadcrumb(context, flowRunProvenance.flow_run_id));
	}
	return breadcrumbs;
}
