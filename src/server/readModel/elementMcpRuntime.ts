import type { AppServerContext } from "../bootstrap/contextTypes";
import { pageRef, captainBreadcrumb } from "./elementLinks";
import { EPOCH_TIMESTAMP } from "./readTimestamps";
import {
	sessionRuntimeRef,
} from "./readRuntimeRefs";
import type {
	ElementPageDTO,
	ElementTreeNodeDTO,
} from "./elementContracts";
import {
	type McpRuntimeCatalogReadDTO,
	getMcpRuntimeCatalogRoute,
} from "../runtime/mcpRuntime";
import { ROOT_ELEMENT_ID } from "./elementIds";

const MCP_RUNTIME_ELEMENT_ID = "mcp-runtime";

export function parseMcpRuntimeElementId(elementId: string): boolean {
	return elementId === MCP_RUNTIME_ELEMENT_ID;
}

export async function readMcpRuntimeElementTreeNodes(
	context: AppServerContext,
): Promise<{ nodes: ElementTreeNodeDTO[]; updated_at?: string }> {
	const body = await readConfiguredMcpRuntimeCatalog(context);
	if (!body) return { nodes: [] };
	return {
		nodes: [mcpRuntimeTreeNode(context, body)],
		updated_at: mcpRuntimeUpdatedAt(body),
	};
}

export async function readMcpRuntimeElementPage(
	context: AppServerContext,
	elementId: string,
): Promise<ElementPageDTO | null> {
	if (!parseMcpRuntimeElementId(elementId)) return null;
	const body = await readConfiguredMcpRuntimeCatalog(context);
	if (!body) return null;
	const targetRef = sessionRuntimeRef(context.sessionId);
	return {
		status: "ok",
		session_id: context.sessionId,
		element_id: elementId,
		page_kind: "mcp_runtime_catalog",
		title: "MCP runtime",
		subtitle: `${body.servers.length} servers / ${body.executable_tools.length} executable tools`,
		page_status: mcpRuntimeStatus(body),
		target_ref: targetRef,
		breadcrumbs: [captainBreadcrumb(context)],
		body,
		related_refs: [targetRef],
		actions: [],
		updated_at: mcpRuntimeUpdatedAt(body),
	};
}

async function readConfiguredMcpRuntimeCatalog(
	context: AppServerContext,
): Promise<McpRuntimeCatalogReadDTO | null> {
	const route = await getMcpRuntimeCatalogRoute(context, {
		sessionId: context.sessionId,
	});
	return route.http_status === 200 && isMcpRuntimeCatalogReadDTO(route.body)
		? route.body
		: null;
}

function isMcpRuntimeCatalogReadDTO(
	body: unknown,
): body is McpRuntimeCatalogReadDTO {
	return (
		typeof body === "object" &&
		body !== null &&
		"kind" in body &&
		body.kind === "mcp_runtime_catalog"
	);
}

function mcpRuntimeTreeNode(
	context: AppServerContext,
	body: McpRuntimeCatalogReadDTO,
): ElementTreeNodeDTO {
	const targetRef = sessionRuntimeRef(context.sessionId);
	return {
		element_id: MCP_RUNTIME_ELEMENT_ID,
		parent_element_id: ROOT_ELEMENT_ID,
		kind: "mcp_runtime_catalog",
		label: "MCP runtime",
		status: mcpRuntimeStatus(body),
		badge: {
			label: `${body.servers.length} servers / ${body.executable_tools.length} tools`,
			tone: "info",
		},
		target_ref: targetRef,
		page_ref: pageRef(MCP_RUNTIME_ELEMENT_ID, "mcp_runtime_catalog", targetRef),
		related_refs: [targetRef],
	};
}

function mcpRuntimeStatus(body: McpRuntimeCatalogReadDTO): string {
	if (body.servers.length === 0) return "empty";
	if (body.servers.some((server) => server.state === "ready")) return "ready";
	if (body.servers.some((server) => server.state === "failed")) return "failed";
	return "configured";
}

function mcpRuntimeUpdatedAt(body: McpRuntimeCatalogReadDTO): string {
	return latestTimestamp([
		...body.servers.map((server) => server.updated_at),
		...body.tools.map((tool) => tool.discovered_at),
		...body.resources.map((resource) => resource.discovered_at),
		...body.resource_templates.map((template) => template.discovered_at),
	]);
}

function latestTimestamp(values: readonly (string | undefined)[]): string {
	return (
		values
			.filter((value): value is string => Boolean(value))
			.sort()
			.at(-1) ?? EPOCH_TIMESTAMP
	);
}

