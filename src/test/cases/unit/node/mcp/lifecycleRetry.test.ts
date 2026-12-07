import { describe, expect, it } from "vitest";

import {
	type McpEventDraft,
	createLifecycleMcpManager,
} from "../../../../../mcp";
import {
	createNowSequence,
	createRetryCountingClientFactory,
} from "../../../../support/harnesses/mcpHarness";

describe("mcp: lifecycle retry", () => {
	it("retries transient connect failures with configured backoff and becomes ready", async () => {
		const emitted: McpEventDraft[] = [];
		const sleepDelays: number[] = [];
		const { clientFactory, counters } = createRetryCountingClientFactory({
			failConnectAttempts: 2,
		});
		const now = createNowSequence("2026-05-17T02:00:00.000Z");
		const manager = createLifecycleMcpManager({
			now,
			sleep(delayMs) {
				sleepDelays.push(delayMs);
			},
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory,
			servers: [
				{
					server_id: "flaky",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: {
						timeout_ms: 123,
						retry: {
							max_attempts: 3,
							initial_delay_ms: 25,
							max_delay_ms: 50,
							backoff_multiplier: 2,
						},
					},
				},
			],
		});

		const result = await manager.start({
			event_provenance: { actor_id: "actor-captain" },
		});

		expect(result).toMatchObject({
			states: [{ server_id: "flaky", state: "ready" }],
			catalog: {
				tools: [
					{
						server_id: "flaky",
						tool_name: "issues.search",
						enabled: true,
					},
				],
			},
		});
		expect(result.states[0].ready_at).toBe(result.catalog.generated_at);
		expect(counters.connectCalls).toBe(3);
		expect(counters.connectInputs).toEqual([
			{ timeout_ms: 123 },
			{ timeout_ms: 123 },
			{ timeout_ms: 123 },
		]);
		expect(counters.listToolsCalls).toBe(1);
		expect(sleepDelays).toEqual([25, 50]);
		expect(emitted.map((event) => event.event_type)).toEqual(
			expect.arrayContaining([
				"mcp.connection.ready",
				"mcp.discovery.completed",
				"mcp.catalog.refreshed",
			]),
		);
		expect(emitted.map((event) => event.event_type)).not.toContain(
			"mcp.connection.failed",
		);
		expect(
			manager
				.getLifecycleEvents()
				.filter((event) => event.kind === "mcp.connection.started"),
		).toHaveLength(3);
		expect(
			manager.getLifecycleEvents().map((event) => event.kind),
		).not.toContain("mcp.connection.failed");
		await expect(
			manager.executeTool({
				server_id: "flaky",
				tool_name: "issues.search",
				arguments_json: {},
			}),
		).resolves.toMatchObject({ ok: true, summary: "issues.search complete" });
	});

	it("marks retry-exhausted connect failures failed and emits/records failure", async () => {
		const emitted: McpEventDraft[] = [];
		const sleepDelays: number[] = [];
		const { clientFactory, counters } = createRetryCountingClientFactory({
			failConnectAttempts: 99,
		});
		const manager = createLifecycleMcpManager({
			now: createNowSequence("2026-05-17T03:00:00.000Z"),
			sleep(delayMs) {
				sleepDelays.push(delayMs);
			},
			eventSink: {
				emit(event) {
					emitted.push(event);
				},
			},
			clientFactory,
			servers: [
				{
					server_id: "broken",
					transport: { kind: "stdio", command: "never-executed" },
					discovery: {
						timeout_ms: 321,
						retry: {
							max_attempts: 3,
							initial_delay_ms: 10,
							max_delay_ms: 20,
							backoff_multiplier: 2,
						},
					},
				},
			],
		});

		await expect(
			manager.start({ event_provenance: { actor_id: "actor-captain" } }),
		).resolves.toMatchObject({
			states: [
				{
					server_id: "broken",
					state: "failed",
					last_error: {
						code: "TransientConnectError",
						message: "transient connect failure 3",
					},
				},
			],
			catalog: { tools: [] },
		});
		expect(counters.connectCalls).toBe(3);
		expect(counters.connectInputs).toEqual([
			{ timeout_ms: 321 },
			{ timeout_ms: 321 },
			{ timeout_ms: 321 },
		]);
		expect(counters.listToolsCalls).toBe(0);
		expect(sleepDelays).toEqual([10, 20]);

		const emittedFailures = emitted.filter(
			(event) => event.event_type === "mcp.connection.failed",
		);
		expect(emittedFailures).toHaveLength(1);
		expect(emittedFailures[0]).toMatchObject({
			payload: {
				server_id: "broken",
				phase: "connect",
				error: {
					code: "TransientConnectError",
					message: "transient connect failure 3",
				},
			},
		});
		const recordedFailures = manager
			.getLifecycleEvents()
			.filter((event) => event.kind === "mcp.connection.failed");
		expect(recordedFailures).toHaveLength(1);
		expect(recordedFailures[0]).toMatchObject({
			code: "TransientConnectError",
			message: "transient connect failure 3",
		});
	});
});
