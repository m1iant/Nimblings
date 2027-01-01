import { describe, expect, it } from "vitest";

import type {
	AppServerContext,
	OperationDTO,
} from "../../../../../server";
import {
	operationRowToDTO,
	type ToolInvocationDetailSource,
} from "../../../../../server/readModel/detailDtos";
import { buildCaptainToolRequestSet, createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { toolOperationDetailDTO } from "../../../../../server/operations/toolOperationDetailDtos";
import { createProductWebRuntimeCapabilities } from "../../../../../server/settings/webRuntimeCapabilities";
import {
	resolveDefaultProductModelRuntimeConfig,
	resolveModelRuntimeConfig,
} from "../../../../../config";
import { buildModelVisibleAbilities } from "../../../../../abilityPolicy";
import { buildPolicyFilteredAbilityLayer } from "../../../../../modelContext";
import type { OperationDetailSource } from "../../../../../server/readModel/detailDtos";
import {
	ATTACHMENT_EXPORT_TOOL_ID,
	ATTACHMENT_LIST_TOOL_ID,
	createFileSystemToolHandlers,
	createToolInvocationService,
	createToolRegistry,
	FILE_READ_TOOL_ID,
	FILE_UPDATE_TOOL_ID,
	FILE_WRITE_TOOL_ID,
	IMAGE_READ_TOOL_ID,
	SEARCH_GLOB_TOOL_ID,
	SEARCH_GREP_TOOL_ID,
	SHELL_EXEC_TOOL_ID,
	type ToolRuntimeCapabilityInput,
	WEB_FETCH_TOOL_ID,
	WEB_SEARCH_TOOL_ID,
	type WebSearchBackend,
} from "../../../../../tools";
import { createInMemoryToolInvocationPersistence } from "../../../../support/fakes/toolInvocationPersistenceMemory";
import { createFakeShellToolHandlers } from "../../../../support/fixtures/tools/fakeShell";

const fakeSearchBackend: WebSearchBackend = {
	async search() {
		return {
			backend: "fake",
			results: [
				{
					url: "https://example.com/result",
					title: "Example result",
					snippet: "Bounded detail text.",
				},
			],
		};
	},
};

describe("product Web runtime capability wiring", () => {
	it("enables Web search as an ordinary tool that the default Codex-auth OpenAI model runs", () => {
		const capabilities = createProductWebRuntimeCapabilities({
			modelRuntimeConfig: resolveDefaultProductModelRuntimeConfig(),
			liveProviderCalls: true,
		});

		expect(capabilitySummary(capabilities)).toEqual([
			{
				capability_id: "runtime.web.fetch.public_https",
				status: "enabled",
				tool_ids: [WEB_FETCH_TOOL_ID],
			},
			{
				capability_id: "runtime.web.search.openai_model",
				status: "enabled",
				tool_ids: [WEB_SEARCH_TOOL_ID],
			},
		]);
		// The program runs it, so each call is checked against its caller's abilities first.
		expect(capabilities[1]?.handlers?.[0]?.spec.provider_execution).toBeUndefined();
		expect(JSON.stringify(capabilities)).not.toContain("alpha/search");
	});

	it("accepts an injected backend and preserves fail-closed Web specs during Replay", () => {
		const configured = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			searchBackend: fakeSearchBackend,
		});
		expect(capabilitySummary(configured)).toEqual([
			{
				capability_id: "runtime.web.fetch.public_https",
				status: "enabled",
				tool_ids: [WEB_FETCH_TOOL_ID],
			},
			{
				capability_id: "runtime.web.search.injected",
				status: "enabled",
				tool_ids: [WEB_SEARCH_TOOL_ID],
			},
		]);
		expect(
			configured[1]?.handlers?.[0]?.spec.provider_execution,
		).toBeUndefined();
		const replay = createProductWebRuntimeCapabilities({
			liveProviderCalls: true,
			replayMode: true,
			searchBackend: fakeSearchBackend,
		});
		expect(capabilitySummary(replay)).toEqual(capabilitySummary(configured));
	});

	it("reuses an exact durable search result in Replay and denies a missing result without network access", async () => {
		let recordingBackendCalls = 0;
		const recordingBackend: WebSearchBackend = {
			async search() {
				recordingBackendCalls += 1;
				return {
					backend: "recording.fake",
					results: [{ url: "https://example.com/durable" }],
				};
			},
		};
		const persistence = createInMemoryToolInvocationPersistence();
		const recordingCapabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			searchBackend: recordingBackend,
		});
		const replayCapabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			replayMode: true,
			searchBackend: recordingBackend,
		});
		const request = {
			tool_id: WEB_SEARCH_TOOL_ID,
			input: { query: "durable replay" },
			surface: "ai_node_tool_call" as const,
			tool_invocation_id: "tool_invocation_web_replay",
			operation_id: "operation_web_replay",
			provenance: { actor_id: "actor_web", model_call_id: "model_web" },
		};
		const recorded = await capabilityService(
			recordingCapabilities,
			persistence,
		).execute(request);
		const replayed = await capabilityService(
			replayCapabilities,
			persistence,
		).execute(request);

		expect(recorded.result).toMatchObject({ ok: true });
		expect(replayed.result).toEqual(recorded.result);
		expect(recordingBackendCalls).toBe(1);

		const missing = await capabilityService(
			replayCapabilities,
			createInMemoryToolInvocationPersistence(),
		).execute({
			...request,
			tool_invocation_id: "tool_invocation_web_replay_missing",
			operation_id: "operation_web_replay_missing",
		});
		expect(missing.result).toMatchObject({
			ok: false,
			error: { code: "web_replay_network_denied" },
		});
		expect(recordingBackendCalls).toBe(1);
	});

	it("reuses an exact durable fetch result in Replay and blocks missing-result DNS", async () => {
		let recordingDnsCalls = 0;
		let recordingTransportCalls = 0;
		const recordingCapabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			searchBackend: fakeSearchBackend,
			fetch: {
				dnsResolver: {
					async resolve() {
						recordingDnsCalls += 1;
						return [{ address: "93.184.216.34", family: 4 }];
					},
				},
				transport: {
					async request() {
						recordingTransportCalls += 1;
						return {
							statusCode: 200,
							headers: { "content-type": ["text/plain"] },
							peerAddress: "93.184.216.34",
							body: (async function* () {
								yield Buffer.from("durable fetch");
							})(),
							close() {},
						};
					},
				},
			},
		});
		const replayCapabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			replayMode: true,
			searchBackend: fakeSearchBackend,
		});
		const persistence = createInMemoryToolInvocationPersistence();
		const request = {
			tool_id: WEB_FETCH_TOOL_ID,
			input: { url: "https://example.com/durable" },
			surface: "ai_node_tool_call" as const,
			tool_invocation_id: "tool_invocation_web_fetch_replay",
			operation_id: "operation_web_fetch_replay",
			provenance: { actor_id: "actor_web", model_call_id: "model_web" },
		};
		const recorded = await capabilityService(
			recordingCapabilities,
			persistence,
		).execute(request);
		const replayed = await capabilityService(
			replayCapabilities,
			persistence,
		).execute(request);

		expect(recorded.result).toMatchObject({ ok: true });
		expect(replayed.result).toEqual(recorded.result);
		expect([recordingDnsCalls, recordingTransportCalls]).toEqual([1, 1]);

		const missing = await capabilityService(
			replayCapabilities,
			createInMemoryToolInvocationPersistence(),
		).execute({
			...request,
			tool_invocation_id: "tool_invocation_web_fetch_replay_missing",
			operation_id: "operation_web_fetch_replay_missing",
		});
		expect(missing.result).toMatchObject({
			ok: false,
			error: { code: "web_replay_network_denied" },
		});
		expect([recordingDnsCalls, recordingTransportCalls]).toEqual([1, 1]);
	});

	it("runs searches with the selected OpenAI ModelCall auth instead of requiring a search API key", () => {
		const resolved = resolveModelRuntimeConfig({
			default_provider_id: "openai",
			default_model_id: "gpt-5",
			providers: {
				openai: {
					model_id: "gpt-5",
					auth_source: "api_key_env",
					api_key_env: "NIMBLINGS_TEST_OPENAI_API_KEY",
				},
			},
			flow_runtime: { provider_id: "openai", model_id: "gpt-5" },
			captain_graph_generator: { provider_id: "openai", model_id: "gpt-5" },
		});
		if (!resolved.ok) throw new Error(JSON.stringify(resolved.diagnostics));

		const configured = createProductWebRuntimeCapabilities({
			modelRuntimeConfig: resolved.config,
			liveProviderCalls: true,
		});
		expect(configured[1]).toMatchObject({
			capability_id: "runtime.web.search.openai_model",
			status: "enabled",
			handlers: [{ spec: { tool_id: WEB_SEARCH_TOOL_ID } }],
		});
		expect(configured[1]?.handlers?.[0]?.spec.provider_execution).toBeUndefined();
		expect(JSON.stringify(configured)).not.toContain("api_key_env");
	});

	it("exposes Web tools to Captain and AINode only when action/domain policy can admit them", () => {
		const capabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			searchBackend: fakeSearchBackend,
		});
		const handlers = capabilities.flatMap((capability) => [
			...(capability.handlers ?? []),
		]);
		const service = createToolInvocationService({
			registry: createToolRegistry(handlers),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const fullPolicy = createCaptainEffectivePolicy();
		const captainToolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: fullPolicy,
			fileSystem: { defaultCwd: "/workspace" },
		});
		expect([...captainToolSet.visibleToolIds].sort()).toEqual([
			WEB_FETCH_TOOL_ID,
			WEB_SEARCH_TOOL_ID,
		]);

		const searchDeniedPolicy = createCaptainEffectivePolicy({
			id: "policy_search_denied",
			web: {
				search: "deny",
				fetch: "allow",
				domains: { allow: ["example.com"] },
			},
		});
		const aiVisible =
			buildModelVisibleAbilities({
				effectivePolicy: searchDeniedPolicy,
				nodeKind: "AINode",
				actorKind: "ordinary_agent",
				graphNodeId: "agent",
				toolCatalog: {
					specs: handlers.map((handler) => {
						const { tool_id: id, ...spec } = handler.spec;
						return { id, ...spec };
					}),
				},
			});
		expect(aiVisible.toolIds).toContain(WEB_FETCH_TOOL_ID);
		expect(aiVisible.toolIds).not.toContain(WEB_SEARCH_TOOL_ID);
		expect(aiVisible.filtered).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					abilityId: WEB_SEARCH_TOOL_ID,
					reasonCode: "web_disabled",
				}),
			]),
		);

		const noDomainPolicy = createCaptainEffectivePolicy({
			id: "policy_web_no_domain",
			web: { domains: { allow: "*", deny: ["*"] } },
		});
		const none = buildCaptainToolRequestSet({
			service,
			effectivePolicy: noDomainPolicy,
			fileSystem: { defaultCwd: "/workspace" },
		});
		expect([...none.visibleToolIds]).toEqual([]);
	});

	it("lists Web search the same for every provider and leaves domains to the call-time check", () => {
		const capabilities = createProductWebRuntimeCapabilities({
			modelRuntimeConfig: resolveDefaultProductModelRuntimeConfig(),
			liveProviderCalls: true,
		});
		const handlers = capabilities.flatMap((capability) => [
			...(capability.handlers ?? []),
		]);
		const service = createToolInvocationService({
			registry: createToolRegistry(handlers),
			persistence: createInMemoryToolInvocationPersistence(),
		});
		const denyPolicy = createCaptainEffectivePolicy({
			id: "policy_web_deny_one_domain",
			web: {
				search: "allow",
				fetch: "allow",
				domains: { allow: "*", deny: ["blocked.example.com"] },
			},
		});
		for (const model of [
			{ provider_id: "openai", model_id: "gpt-5.6" },
			{ provider_id: "anthropic", model_id: "claude" },
		]) {
			const captainToolSet = buildCaptainToolRequestSet({
				service,
				effectivePolicy: denyPolicy,
				fileSystem: { defaultCwd: "/workspace" },
				model,
			});
			const search = captainToolSet.modelTools.find((tool) => tool.id === WEB_SEARCH_TOOL_ID);
			expect(search).toBeDefined();
			expect(search?.provider_execution).toBeUndefined();
		}
	});

	it("adds Web to Captain without removing existing direct file, search, or Shell tools", () => {
		const capabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			searchBackend: fakeSearchBackend,
		});
		const handlers = [
			...createFileSystemToolHandlers({ defaultCwd: "/workspace" }),
			...createFakeShellToolHandlers({ defaultCwd: "/workspace" }),
			...capabilities.flatMap((capability) => [...(capability.handlers ?? [])]),
		];
		const service = createToolInvocationService({
			registry: createToolRegistry(handlers),
			persistence: createInMemoryToolInvocationPersistence(),
		});

		const captainToolSet = buildCaptainToolRequestSet({
			service,
			effectivePolicy: createCaptainEffectivePolicy(),
			fileSystem: { defaultCwd: "/workspace" },
		});

		expect([...captainToolSet.visibleToolIds].sort()).toEqual(
			[
				ATTACHMENT_EXPORT_TOOL_ID,
				ATTACHMENT_LIST_TOOL_ID,
				FILE_READ_TOOL_ID,
				FILE_UPDATE_TOOL_ID,
				FILE_WRITE_TOOL_ID,
				IMAGE_READ_TOOL_ID,
				SEARCH_GLOB_TOOL_ID,
				SEARCH_GREP_TOOL_ID,
				SHELL_EXEC_TOOL_ID,
				WEB_FETCH_TOOL_ID,
				WEB_SEARCH_TOOL_ID,
			].sort(),
		);
	});

	it("uses the bounded generic AppServer detail DTO for normalized Web results", async () => {
		const capabilities = createProductWebRuntimeCapabilities({
			liveProviderCalls: false,
			searchBackend: fakeSearchBackend,
		});
		const handler = capabilities
			.flatMap((capability) => [...(capability.handlers ?? [])])
			.find((candidate) => candidate.spec.tool_id === WEB_SEARCH_TOOL_ID);
		if (!handler) throw new Error("Expected Web search handler.");
		const service = createToolInvocationService({
			registry: createToolRegistry([handler]),
			persistence: createInMemoryToolInvocationPersistence(),
			now: () => "2026-08-26T03:04:05.000Z",
		});
		const execution = await service.execute({
			tool_id: WEB_SEARCH_TOOL_ID,
			input: { query: "bounded detail" },
			surface: "ai_node_tool_call",
			provenance: {},
		});
		const invocation = webToolInvocationRow(execution.result);
		const detail = toolOperationDetailDTO(
			{ sessionId: "session_web" } as AppServerContext,
			operationRow(),
			operationDTO(),
			invocation,
		);

		expect(
			Buffer.byteLength(JSON.stringify(execution.result.structured)),
		).toBeLessThanOrEqual(64_000);
		expect(detail).toMatchObject({
			detail_kind: "tool",
			view: {
				kind: "tool",
				renderer_hint: "generic",
				tool_id: WEB_SEARCH_TOOL_ID,
				tool_kind: "web",
				generic: {
					tool_detail_kind: "generic",
					structured_value: {
						kind: "web.search",
						result_count: 1,
						results: [
							expect.objectContaining({
								url: "https://example.com/result",
							}),
						],
					},
				},
			},
		});
	});
});

function capabilitySummary(
	capabilities: readonly ToolRuntimeCapabilityInput[],
) {
	return capabilities.map((capability) => ({
		capability_id: capability.capability_id,
		status:
			capability.status ??
			((capability.handlers?.length ?? 0) > 0 ? "enabled" : "unavailable"),
		tool_ids: (capability.handlers ?? []).map(
			(handler) => handler.spec.tool_id,
		),
		...(capability.reason ? { reason: capability.reason } : {}),
	}));
}

function capabilityService(
	capabilities: readonly ToolRuntimeCapabilityInput[],
	persistence: ReturnType<typeof createInMemoryToolInvocationPersistence>,
) {
	return createToolInvocationService({
		registry: createToolRegistry(
			capabilities.flatMap((capability) => [...(capability.handlers ?? [])]),
			{
				runtime_capability_id_by_tool_id: Object.fromEntries(
					capabilities.flatMap((capability) =>
						(capability.handlers ?? []).map((handler) => [
							handler.spec.tool_id,
							capability.capability_id,
						]),
					),
				),
			},
		),
		persistence,
		now: () => "2026-08-26T03:04:05.000Z",
	});
}

function operationRow(): OperationDetailSource {
	return {
		operation_id: "operation_web_search",
		operation_kind: "tool",
		operation_status: "finished",
		outcome: "success",
		created_at: "2026-08-26T03:04:04.000Z",
		started_at: "2026-08-26T03:04:04.000Z",
		updated_at: "2026-08-26T03:04:05.000Z",
		terminal_at: "2026-08-26T03:04:05.000Z",
	};
}

function operationDTO(): OperationDTO {
	return operationRowToDTO(
		{ sessionId: "session_web" } as AppServerContext,
		operationRow(),
	);
}

function webToolInvocationRow(
	result: Awaited<
		ReturnType<ReturnType<typeof createToolInvocationService>["execute"]>
	>["result"],
): ToolInvocationDetailSource {
	return {
		tool_invocation_id: "tool_invocation_web_search",
		operation_id: "operation_web_search",
		tool_kind: "web",
		tool_id: WEB_SEARCH_TOOL_ID,
		invocation_surface: "ai_node_tool_call",
		operation_status: "finished",
		outcome: "success",
		input_json: { query: "bounded detail" },
		result_json: result,
		operation_artifact_ids: [],
		operation_artifacts_truncated: false,
		detail_json: {
			policy_evidence: {
				kind: "tool_argument_policy_evidence",
				read_only: true,
				parallel_safe: true,
				argument_keys: ["query"],
			},
		},
		created_at: "2026-08-26T03:04:04.000Z",
		updated_at: "2026-08-26T03:04:05.000Z",
		terminal_at: "2026-08-26T03:04:05.000Z",
	};
}
