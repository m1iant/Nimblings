import type { JsonValue } from "../core";
import type {
	McpEventContentRef,
	McpEventPayloadByType,
	McpEventProvenance,
	McpEventType,
} from "./events";
import type {
	ExecuteMcpToolResult,
	McpCatalogSnapshot,
	McpLifecycleEvent,
	McpProtocolClient,
	McpResourceContentWriter,
	McpResourcePolicyCheck,
	McpServerId,
	ReadMcpResourceResult,
} from "./types";

type ResourceReadEntry = {
	client?: McpProtocolClient;
	snapshot?: McpCatalogSnapshot;
};

export type ReadMcpResourceInput = {
	server_id: McpServerId;
	uri: string;
	event_provenance?: McpEventProvenance;
	policy?: McpResourcePolicyCheck;
};

export type ResourceReadDependencies<TEntry extends ResourceReadEntry> = {
	lookupEntry(serverId: McpServerId): TEntry | undefined;
	unavailableFailure(
		entry: TEntry | undefined,
		serverId: McpServerId,
	): Extract<ExecuteMcpToolResult, { ok: false }> | undefined;
	protocolFailure(
		serverId: McpServerId,
		error: unknown,
	): Extract<ExecuteMcpToolResult, { ok: false }>;
	normalizeError(error: unknown): { code: string; message: string };
	markRuntimeProtocolBreak(
		entry: TEntry,
		error: unknown,
		provenance?: McpEventProvenance,
	): Promise<{ code: string; message: string }>;
	writeResourceContent(
		input: Parameters<McpResourceContentWriter["writeResourceContent"]>[0],
	): ReturnType<McpResourceContentWriter["writeResourceContent"]> | undefined;
	record(
		kind: McpLifecycleEvent["kind"],
		serverId: McpServerId,
		error?: { code: string; message: string },
	): void;
	emitEvent<T extends McpEventType>(
		eventType: T,
		payload: McpEventPayloadByType[T],
		provenance?: McpEventProvenance,
		options?: { content_refs?: McpEventContentRef[] },
	): Promise<void>;
	emitResourceDenied(
		input: ReadMcpResourceInput,
		denied: {
			reason: McpEventPayloadByType["mcp.resource.denied"]["reason"];
			error: McpEventPayloadByType["mcp.resource.denied"]["error"];
			structured?: McpEventPayloadByType["mcp.resource.denied"]["structured"];
		},
	): Promise<void>;
};

export async function readMcpResource<TEntry extends ResourceReadEntry>(
	input: ReadMcpResourceInput,
	deps: ResourceReadDependencies<TEntry>,
): Promise<ReadMcpResourceResult> {
	const deny = async (
		denied: Parameters<ResourceReadDependencies<TEntry>["emitResourceDenied"]>[1],
	): Promise<ReadMcpResourceResult> => {
		await deps.emitResourceDenied(input, denied);
		return {
			ok: false,
			code: denied.error.code,
			message: denied.error.message,
			structured: denied.structured,
		};
	};

	const entry = deps.lookupEntry(input.server_id);
	const unavailable = deps.unavailableFailure(entry, input.server_id);
	if (unavailable) {
		return await deny({
			reason: "server_unavailable",
			error: { code: unavailable.code, message: unavailable.message },
			structured: unavailable.structured,
		});
	}
	if (!entry?.client) {
		return await deny({
			reason: "server_unavailable",
			error: {
				code: "mcp_server_unavailable",
				message: `MCP server ${input.server_id} is unavailable.`,
			},
			structured: { server_id: input.server_id },
		});
	}
	const policyDecision = await input.policy?.checkResource({
		server_id: input.server_id,
		uri: input.uri,
		resource_ref: input.uri,
		event_provenance: input.event_provenance,
	});
	if (policyDecision && !policyDecision.allowed) {
		const structured: Record<string, JsonValue> = {
			server_id: input.server_id,
			uri: input.uri,
			reason_code: policyDecision.reason_code,
		};
		if (policyDecision.evidence !== undefined) {
			structured.evidence = policyDecision.evidence;
		}
		return await deny({
			reason: "policy_denied",
			error: {
				code: "mcp_resource_denied",
				message: policyDecision.message,
			},
			structured,
		});
	}

	const resource = entry.snapshot?.resources?.find(
		(candidate) => candidate.uri === input.uri,
	);
	if (!resource) {
		const message = `MCP resource ${input.server_id}:${input.uri} is not available.`;
		return await deny({
			reason: "resource_not_found",
			error: { code: "mcp_resource_not_found", message },
			structured: { server_id: input.server_id, uri: input.uri },
		});
	}
	try {
		const result = await entry.client.readResource({ uri: input.uri });
		if (!result.ok) {
			await deps.emitResourceDenied(input, {
				reason: readResourceDeniedReason(result.code),
				error: { code: result.code, message: result.message },
				structured: result.structured,
			});
			return result;
		}
		let contentRef: { content_id: string; role: string } | undefined;
		try {
			contentRef =
				await deps.writeResourceContent({
					server_id: input.server_id,
					uri: input.uri,
					resource: result.resource,
					content: result.content,
					summary: result.summary,
				});
		} catch (error) {
			const normalized = deps.normalizeError(error);
			const message = normalized.message;
			return await deny({
				reason: "content_write_failed",
				error: { code: "mcp_resource_content_write_failed", message },
				structured: {
					server_id: input.server_id,
					uri: input.uri,
					code: normalized.code,
				},
			});
		}
		deps.record("mcp.resource.read", input.server_id);
		await deps.emitEvent(
			"mcp.resource.read",
			{
				server_id: input.server_id,
				uri: input.uri,
				mime: result.content.mime ?? result.resource.mime,
				summary: result.summary,
				content_ref: contentRef?.content_id,
				content_role: contentRef?.role,
			},
			input.event_provenance,
			contentRef
				? {
						content_refs: [
							{ content_id: contentRef.content_id, role: contentRef.role },
						],
					}
				: undefined,
		);
		return {
			...result,
			content_ref: contentRef?.content_id,
			content_role: contentRef?.role,
		};
	} catch (error) {
		const normalized = await deps.markRuntimeProtocolBreak(
			entry,
			error,
			input.event_provenance,
		);
		const failed = deps.protocolFailure(input.server_id, normalized);
		return await deny({
			reason: "protocol_error",
			error: { code: failed.code, message: failed.message },
			structured: failed.structured,
		});
	}
}

function readResourceDeniedReason(
	code: string,
): McpEventPayloadByType["mcp.resource.denied"]["reason"] {
	if (code === "mcp_resource_not_found") return "resource_not_found";
	if (code === "mcp_server_disabled") return "policy_denied";
	if (code === "mcp_server_not_found" || code === "mcp_server_unavailable") {
		return "server_unavailable";
	}
	return "protocol_error";
}
