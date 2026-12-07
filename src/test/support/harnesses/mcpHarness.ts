

import {
	type McpClientFactory,
} from "../../../mcp";
export function createRetryCountingClientFactory(input: {
	failConnectAttempts: number;
}): {
	clientFactory: McpClientFactory;
	counters: {
		createClientCalls: number;
		connectCalls: number;
		connectInputs: { timeout_ms?: number }[];
		disconnectCalls: number;
		listToolsCalls: number;
		callToolCalls: number;
	};
} {
	const counters = {
		createClientCalls: 0,
		connectCalls: 0,
		connectInputs: [] as { timeout_ms?: number }[],
		disconnectCalls: 0,
		listToolsCalls: 0,
		callToolCalls: 0,
	};
	const clientFactory: McpClientFactory = {
		createClient(config) {
			counters.createClientCalls += 1;
			return {
				serverId: config.server_id,
				transportKind: config.transport.kind,
				async connect(connectInput = {}) {
					counters.connectCalls += 1;
					counters.connectInputs.push({ ...connectInput });
					if (counters.connectCalls <= input.failConnectAttempts) {
						const error = new Error(
							`transient connect failure ${counters.connectCalls}`,
						);
						error.name = "TransientConnectError";
						throw error;
					}
					return { protocol_version: "retry-fixture" };
				},
				async disconnect() {
					counters.disconnectCalls += 1;
				},
				async listTools() {
					counters.listToolsCalls += 1;
					return { tools: [{ name: "issues.search" }] };
				},
				async callTool(toolInput) {
					counters.callToolCalls += 1;
					return { ok: true, summary: `${toolInput.name} complete` };
				},
				async listResources() {
					return { resources: [] };
				},
				async readResource() {
					return {
						ok: false,
						code: "mcp_resource_not_found",
						message: "missing",
					};
				},
				async listResourceTemplates() {
					return { resourceTemplates: [] };
				},
			};
		},
	};
	return { clientFactory, counters };
}

export function createNowSequence(startIso: string): () => string {
	let currentMs = Date.parse(startIso);
	return () => {
		const value = new Date(currentMs).toISOString();
		currentMs += 1;
		return value;
	};
}
