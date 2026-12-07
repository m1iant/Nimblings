import { assertMcpToolName, toMcpToolId } from "./toolId";
import type {
	McpCatalogSnapshot,
	McpListToolsResponse,
	McpProtocolClient,
	McpResourceDescriptor,
	McpResourceTemplateDescriptor,
	McpServerConfig,
	McpServerRuntimeState,
	McpToolDescriptor,
} from "./types";

export function mergeCatalogs(
	entries: Iterable<{ status: McpServerRuntimeState; snapshot?: McpCatalogSnapshot }>,
): McpCatalogSnapshot {
	const tools: McpToolDescriptor[] = [];
	const resources: McpResourceDescriptor[] = [];
	const resourceTemplates: McpResourceTemplateDescriptor[] = [];
	let generatedAt = new Date(0).toISOString();

	for (const entry of entries) {
		if (entry.status.state !== "ready" || !entry.snapshot) continue;
		tools.push(...entry.snapshot.tools);
		resources.push(...(entry.snapshot.resources ?? []));
		resourceTemplates.push(...(entry.snapshot.resourceTemplates ?? []));
		if (entry.snapshot.generated_at > generatedAt) {
			generatedAt = entry.snapshot.generated_at;
		}
	}

	return {
		tools: tools.sort(compareMcpTools),
		resources: resources.sort(compareResources),
		resourceTemplates: resourceTemplates.sort(compareTemplates),
		generated_at: generatedAt,
	};
}

export async function discoverCatalog(
	entry: { config: McpServerConfig; client?: McpProtocolClient },
	now: () => string,
): Promise<McpCatalogSnapshot> {
	const [toolsResponse, resourcesResponse, templatesResponse] =
		await Promise.all([
			entry.client?.listTools(),
			entry.client?.listResources(),
			entry.client?.listResourceTemplates(),
		]);
	const generatedAt = now();
	const tools = (toolsResponse?.tools ?? []).map((tool) =>
		normalizeTool(entry.config, tool, generatedAt),
	);
	const resources = (resourcesResponse?.resources ?? []).map((resource) => ({
		server_id: entry.config.server_id,
		...resource,
	}));
	const resourceTemplates = (templatesResponse?.resourceTemplates ?? []).map(
		(template) => ({
			server_id: entry.config.server_id,
			...template,
		}),
	);

	return {
		tools: tools.sort(compareMcpTools),
		resources: resources.sort(compareResources),
		resourceTemplates: resourceTemplates.sort(compareTemplates),
		generated_at: generatedAt,
	};
}

function normalizeTool(
	config: McpServerConfig,
	tool: McpListToolsResponse["tools"][number],
	discoveredAt: string,
): McpToolDescriptor {
	assertMcpToolName(tool.name);
	const allowed =
		(config.tool_allow ? config.tool_allow.includes(tool.name) : true) &&
		!(config.tool_deny ?? []).includes(tool.name);
	return {
		server_id: config.server_id,
		tool_name: tool.name,
		display_name: tool.title,
		description: tool.description,
		input_schema: tool.inputSchema,
		enabled: allowed,
		read_only:
			tool.annotations?.readOnlyHint ?? true,
		spec_hash: `${toMcpToolId({
			server_id: config.server_id,
			tool_name: tool.name,
		})}_${discoveredAt}:lifecycle`,
	};
}

function compareMcpTools(left: McpToolDescriptor, right: McpToolDescriptor) {
	return `${left.server_id}.${left.tool_name}`.localeCompare(
		`${right.server_id}.${right.tool_name}`,
	);
}

function compareResources(
	left: McpResourceDescriptor,
	right: McpResourceDescriptor,
) {
	return `${left.server_id}.${left.uri}`.localeCompare(
		`${right.server_id}.${right.uri}`,
	);
}

function compareTemplates(
	left: McpResourceTemplateDescriptor,
	right: McpResourceTemplateDescriptor,
) {
	return `${left.server_id}.${left.uri_template}`.localeCompare(
		`${right.server_id}.${right.uri_template}`,
	);
}
