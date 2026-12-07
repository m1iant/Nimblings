import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import {
	type AppServerContext,
	type ServerPushBus,
	type ServerPushSubscription,
	createAppServerContextWithoutCaptain,
	createInMemoryServerPushBus,
	listenAppServerNodeHttpServer,
	readFlowRunPage,
	runGraphVersionCommand,
} from "../../../../../server";
import type { ServerPush } from "../../../../../core";
import {
	type AdapterStreamInput,
	type ModelStreamEvent,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot, readModelCallSync } from "../../../../../storage";
import { readModelRequestProgressSync } from "../../../../../storage/operations/modelRequestProgress";
import { teammateDefinition } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { queryKeysForTargetUpdated } from "../../../../../webUI/data/liveInvalidation";
import { qk } from "../../../../../webUI/data/queryKeys";
import {
	buildPromptAINodeDraftGraph,
	createInMemoryTeammateRegistry,
	drainAppServerRuntime,
	persistGraphVersion,
	testGraphIdForVersion,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server live model content_delta composition", () => {
	it("refreshes only the owning Flow page while the next sequential AINode model call is in flight", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphVersionId = "graph_version_live_progress";
		await persistGraphVersion(
			db,
			graphVersionId,
			createGraphFixtureBuilder()
				.start("start")
				.aiNode("first", {
					context_mode: "fresh",
					initial_prompt: "Complete the first step.",
				})
				.aiNode("second", {
					context_mode: "fresh",
					initial_prompt: "Complete the second step.",
				})
				.end("end")
				.edge("to_first", "start", "first")
				.edge("to_second", "first", "second")
				.edge("to_end", "second", "end")
				.build(),
		);
		const gates = ["first", "second"].map((graphNodeId) => ({
			graphNodeId,
			entered: Promise.withResolvers<AdapterStreamInput>(),
			release: Promise.withResolvers<void>(),
		}));
		let holdCalls = false;
		const fake = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "sequential_complete",
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_complete",
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: "Step completed." },
							},
						},
					],
				},
			],
		});
		const published: ServerPush[] = [];
		const bus = recordingServerPushBus(
			createInMemoryServerPushBus(),
			published,
		);
		const clock = createDeterministicClock({
			now: "2026-09-12T00:00:00.000Z",
			step_ms: 1,
		});
		const context = createAppServerContextWithoutCaptain({
			sessionId: db.session.session_id,
			db,
			ids: createDeterministicIdSource("live-progress"),
			now: () => clock.tick(),
			model: { provider_id: fake.id, model_id: "deterministic" },
			adapter: {
				id: fake.id,
				capabilities: (selection) => fake.capabilities(selection),
				async *stream(input) {
					if (holdCalls) {
						const gate = gates.find(
							(candidate) =>
								candidate.graphNodeId ===
								input.request.provenance.graph_node_id,
						);
						if (!gate) throw new Error("Unexpected held AINode request.");
						gate.entered.resolve(input);
						await gate.release.promise;
					}
					yield* fake.stream(input);
				},
			},
			serverPushBus: bus,
		});
		// Defer the normal command wake; this fixture owns and awaits each drain.
		context.wakeFlowRuntime = () => {};
		const queryClient = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity, retry: false } },
		});
		let draining: Promise<string | undefined> | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			const historyFlowRunId = await startGraphVersionRun(
				context,
				graphVersionId,
				"client_progress_history",
			);
			expect(await drainAppServerRuntime(context, historyFlowRunId)).toBe(
				"succeeded",
			);
			const historyKey = qk.flowRun(context.sessionId, historyFlowRunId);
			const historyPage = await queryClient.fetchQuery({
				queryKey: historyKey,
				queryFn: () => readFlowRunPage(context, historyFlowRunId),
			});
			holdCalls = true;
			const flowRunId = await startGraphVersionRun(
				context,
				graphVersionId,
				"client_progress_active",
			);
			expect(flowRunId).not.toBe(historyFlowRunId);
			let drainFinished = false;
			draining = drainAppServerRuntime(context, flowRunId).then((status) => {
				drainFinished = true;
				return status;
			});
			const stoppedBeforeGate = draining.then(() => {
				throw new Error("Runtime finished before the held ModelCall.");
			});
			// Bound fixture failure without relying on wall-clock sleeps for progress.
			const deadline = new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error("Held ModelCall was not reached.")),
					3_000,
				);
			});
			await Promise.race([
				gates[0].entered.promise,
				stoppedBeforeGate,
				deadline,
			]);
			const activeQuery = {
				queryKey: qk.flowRun(context.sessionId, flowRunId),
				queryFn: () => readFlowRunPage(context, flowRunId),
			};
			const before = await queryClient.fetchQuery(activeQuery);
			expect(
				before?.graph.nodes
					.filter((node) => node.runtime?.current)
					.map((node) => node.graph_node_id),
			).toEqual(["first"]);
			gates[0].release.resolve();
			const later = await Promise.race([
				gates[1].entered.promise,
				stoppedBeforeGate,
				deadline,
			]);
			const callId = later.call_context?.model_call_id;
			if (!callId) throw new Error("Missing durable ModelCall identity.");
			const call = readModelCallSync(db, callId);
			expect(call).toMatchObject({
				flow_run_id: flowRunId,
				graph_node_id: "second",
				node_run_id: later.request.provenance.node_run_id,
				operation_status: "running",
			});
			expect(call?.terminal_at).toBeUndefined();
			expect(call?.response_first_item_id).toBeUndefined();
			const startPush = published.find(
				(candidate) =>
					candidate.kind === "target_updated" &&
					candidate.server_message_id.startsWith(
						`model_call_update:${callId}:model.model_call.started:`,
					),
			);
			if (startPush?.kind !== "target_updated")
				throw new Error("Missing ModelCall start publication.");
			const progress = readModelRequestProgressSync(db, callId);
			expect(progress?.progress.phase).toBe("preparing_provider_request");
			const push = published.find(
				(candidate) =>
					candidate.kind === "target_updated" &&
					candidate.server_message_id.startsWith(
						`model_call_update:${callId}:model.model_call.progress:`,
					) &&
					candidate.latest_event_seq === progress?.event_seq,
			);
			if (push?.kind !== "target_updated")
				throw new Error("Missing current ModelCall progress publication.");
			expect(startPush.latest_event_seq).toBeLessThan(push.latest_event_seq);
			const latest = db.sqlite
				.prepare("SELECT MAX(event_seq) AS event_seq FROM events")
				.get() as { event_seq: number };
			expect(push.latest_event_seq).toBe(latest.event_seq);
			expect(push.latest_event_seq).toBe(call?.last_event_seq);
			for (const queryKey of queryKeysForTargetUpdated(
				push,
				context.sessionId,
			)) {
				await queryClient.invalidateQueries({ queryKey });
			}
			const after = await queryClient.fetchQuery(activeQuery);
			expect(drainFinished).toBe(false);
			expect(after).toMatchObject({
				flow_run_id: flowRunId,
				flow_status: "running",
			});
			expect(after?.terminal_at).toBeUndefined();
			expect(
				after?.graph.nodes
					.filter((node) => node.runtime?.current)
					.map((node) => node.graph_node_id),
			).toEqual(["second"]);
			expect(
				after?.graph.nodes.find((node) => node.graph_node_id === "first")
					?.runtime,
			).toMatchObject({ status: "succeeded", current: false });
			expect(
				after?.graph.nodes.find((node) => node.graph_node_id === "second")
					?.runtime,
			).toMatchObject({
				status: "running",
				current: true,
				node_run_id: call?.node_run_id,
			});
			expect(
				push.read_model_hints.filter(
					(hint) =>
						hint.kind === "flow_run_page" || hint.kind === "flow_run_timeline",
				),
			).toEqual([
				{
					kind: "flow_run_page",
					session_id: context.sessionId,
					flow_run_id: flowRunId,
				},
				{
					kind: "flow_run_timeline",
					session_id: context.sessionId,
					flow_run_id: flowRunId,
				},
			]);
			expect(
				push.affected_targets.filter((target) => target.kind === "flow_run"),
			).toEqual([
				{
					kind: "flow_run",
					session_id: context.sessionId,
					flow_run_id: flowRunId,
				},
			]);
			expect(queryClient.getQueryState(historyKey)?.isInvalidated).toBe(false);
			expect(queryClient.getQueryData(historyKey)).toBe(historyPage);
		} finally {
			if (timeout) clearTimeout(timeout);
			for (const gate of gates) gate.release.resolve();
			try {
				if (draining) expect(await draining).toBe("succeeded");
			} finally {
				queryClient.clear();
				bus.closeSession(context.sessionId);
			}
		}
	});

	it("delivers later Teammate and Agent-child Flow updates over one held HTTP SSE connection", async () => {
		const db = await openTempSessionDb("session_app_server");
		const graphVersionId = "graph_version_teammate_http_live";
		const graph = createGraphFixtureBuilder({
			contract: { teammate_refs: [{ teammateId: "reviewer" }, { teammateId: "child" }] },
		})
			.start("start")
			.aiNode("parent", {
				context_mode: "fresh",
				initial_prompt: "Delegate one check.",
				teammate_ref: { teammateId: "reviewer" },
			})
			.aiNode("next", {
				context_mode: "fresh",
				initial_prompt: "Use the completed handoff.",
				teammate_ref: { teammateId: "reviewer" },
			})
			.end("end")
			.edge("to_parent", "start", "parent")
			.edge("to_next", "parent", "next")
			.edge("to_end", "next", "end")
			.build();
		for (const node of graph.nodes.filter((node) => node.kind === "AINode")) {
			node.ability_request = {
				id: `policy_${node.graph_node_id}`,
				profile: "custom",
				tools: {
					toolIds: { allow: ["tool:agent.spawn", "tool:ai_node.complete"] },
				},
			};
		}
		createGraphWithSnapshot(db, {
			graph_id: testGraphIdForVersion(graphVersionId),
			graph_snapshot_id: graphVersionId,
			graph_json: graphSnapshotDocument(graph),
		});
		const gates = ["parent/1", "child/1", "parent/2", "next/1"].map((key) => ({
			key,
			entered: Promise.withResolvers<AdapterStreamInput>(),
			release: Promise.withResolvers<void>(),
		}));
		const calls = new Map<string, number>();
		const fake = new FakeProviderAdapter();
		const published: ServerPush[] = [];
		const bus = recordingServerPushBus(
			createInMemoryServerPushBus(),
			published,
		);
		const context = createAppServerContextWithoutCaptain({
			sessionId: db.session.session_id,
			db,
			ids: createDeterministicIdSource("teammate-http-live"),
			model: { provider_id: fake.id, model_id: "deterministic" },
			teammateRegistry: createInMemoryTeammateRegistry([
				teammateDefinition("reviewer", "Reviewer live fixture"),
				teammateDefinition("child", "Child live fixture"),
			]).registry,
			adapter: {
				id: fake.id,
				capabilities: (selection) => fake.capabilities(selection),
				async *stream(input): AsyncIterable<ModelStreamEvent> {
					const actor = db.sqlite
						.prepare("SELECT parent_actor_id FROM actors WHERE actor_id=?")
						.get(input.request.provenance.actor_id ?? "") as {
						parent_actor_id: string | null;
					};
					const key = actor.parent_actor_id
						? "child"
						: (input.request.provenance.graph_node_id ?? "missing");
					const ordinal = (calls.get(key) ?? 0) + 1;
					calls.set(key, ordinal);
					const gate = gates.find(
						(candidate) => candidate.key === `${key}/${ordinal}`,
					);
					if (!gate)
						throw new Error(`Unexpected held request ${key}/${ordinal}`);
					gate.entered.resolve(input);
					await gate.release.promise;
					if (key === "child") {
						yield { kind: "text_delta", text: "Child inspection complete." };
						yield {
							kind: "completed",
							response: { status: "completed", stop_reason: "stop" },
						};
						return;
					}
					const spawn = key === "parent" && ordinal === 1;
					yield {
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: `call_${key}_${ordinal}`,
							tool_id: spawn ? "tool:agent.spawn" : "tool:ai_node.complete",
							arguments_json: spawn
								? {
										prompt: "Inspect the handoff.",
										target: { kind: "teammate", teammate_id: "child" },
									}
								: { text: `${key} complete` },
						},
					};
					yield {
						kind: "completed",
						response: { status: "completed", stop_reason: "tool_calls" },
					};
				},
			},
			serverPushBus: bus,
		});
		context.wakeFlowRuntime = () => {};
		const listener = await listenAppServerNodeHttpServer(context, {
			host: "127.0.0.1",
			port: 0,
		});
		console.info(
			"[live-http-fixture]",
			JSON.stringify({
				pid: process.pid,
				url: listener.url,
				database: db.session.db_path,
			}),
		);
		const abort = new AbortController();
		const queryClient = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity, retry: false } },
		});
		let draining: Promise<string | undefined> | undefined;
		let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			const deadline = new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() =>
						reject(
							new Error("Held HTTP SSE ModelCall boundary was not delivered."),
						),
					10_000,
				);
			});
			const response = await fetch(
				`${listener.url}/sessions/${context.sessionId}/live`,
				{ signal: abort.signal },
			);
			expect(response.status).toBe(200);
			reader = response.body?.getReader();
			if (!reader) throw new Error("Missing real HTTP SSE body.");
			const flowRunId = await startGraphVersionRun(
				context,
				graphVersionId,
				"client_teammate_http_live",
			);
			let drainFinished = false;
			draining = drainAppServerRuntime(context, flowRunId).then((status) => {
				drainFinished = true;
				return status;
			});
			const stoppedEarly = draining.then(() => {
				throw new Error("Runtime finished before the held ModelCall.");
			});
			let buffered = "";
			const decoder = new TextDecoder();
			const nextPush = async (
				messageId: string,
			): Promise<Extract<ServerPush, { kind: "target_updated" }>> => {
				for (;;) {
					const boundary = buffered.indexOf("\n\n");
					if (boundary >= 0) {
						const frame = buffered.slice(0, boundary);
						buffered = buffered.slice(boundary + 2);
						const data = frame
							.split("\n")
							.find((line) => line.startsWith("data: "));
						if (!data) continue;
						const push = JSON.parse(data.slice(6)) as ServerPush;
						if (
							push.kind === "target_updated" &&
							push.server_message_id === messageId
						)
							return push;
						continue;
					}
					const chunk = await reader!.read();
					if (chunk.done)
						throw new Error(
							"HTTP SSE stream closed before the ModelCall update.",
						);
					buffered += decoder.decode(chunk.value, { stream: true });
				}
			};
			const activeQuery = {
				queryKey: qk.flowRun(context.sessionId, flowRunId),
				queryFn: async () => {
					const page = await fetch(
						`${listener.url}/sessions/${context.sessionId}/flow-runs/${flowRunId}`,
					);
					expect(page.status).toBe(200);
					return page.json() as Promise<
						NonNullable<Awaited<ReturnType<typeof readFlowRunPage>>>
					>;
				},
			};
			for (const gate of gates) {
				const held = await Promise.race([
					gate.entered.promise,
					stoppedEarly,
					deadline,
				]);
				const callId = held.call_context?.model_call_id;
				if (!callId) throw new Error("Missing held ModelCall identity.");
				const started = published.find(
					(push) =>
						push.kind === "target_updated" &&
						push.server_message_id.startsWith(
							`model_call_update:${callId}:model.model_call.started:`,
						),
				);
				if (started?.kind !== "target_updated")
					throw new Error("Missing exact ModelCall start publication.");
				const messageId = started.server_message_id;
				const push = await Promise.race([nextPush(messageId), deadline]);
				expect(push.read_model_hints).toEqual(
					expect.arrayContaining([
						{
							kind: "conversation_page",
							session_id: context.sessionId,
							conversation_id: held.request.provenance.conversation_id,
						},
					]),
				);
				if (gate.key !== "child/1") {
					expect(held.request.provenance.flow_run_id).toBe(flowRunId);
					expect(push.read_model_hints).toContainEqual({
						kind: "flow_run_page",
						session_id: context.sessionId,
						flow_run_id: flowRunId,
					});
				}
				for (const queryKey of queryKeysForTargetUpdated(
					push,
					context.sessionId,
				))
					await queryClient.invalidateQueries({ queryKey });
				const page = await queryClient.fetchQuery(activeQuery);
				expect(
					page.graph.nodes
						.filter((node) => node.runtime?.current)
						.map((node) => node.graph_node_id),
				).toEqual([gate.key === "next/1" ? "next" : "parent"]);
				expect(drainFinished).toBe(false);
				expect(bus.getSubscriberCount(context.sessionId)).toBe(1);
				console.info(
					"[live-http-fixture]",
					JSON.stringify({
						gate: gate.key,
						modelCallId: callId,
						delivered: push.server_message_id,
						flowStatus: page.flow_status,
					}),
				);
				gate.release.resolve();
			}
			expect(await draining).toBe("succeeded");
		} finally {
			if (timeout) clearTimeout(timeout);
			for (const gate of gates) gate.release.resolve();
			try {
				if (draining) await draining;
			} finally {
				abort.abort();
				await reader?.cancel().catch(() => {});
				bus.closeSession(context.sessionId);
				await listener.close();
				queryClient.clear();
				await expect(fetch(listener.url)).rejects.toThrow();
				console.info(
					"[live-http-fixture]",
					JSON.stringify({
						pid: process.pid,
						url: listener.url,
						closed: true,
						subscribers: bus.getSubscriberCount(context.sessionId),
					}),
				);
			}
		}
	});

	it("publishes AINode model text deltas to the injected ServerPush bus", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_model_live",
			buildPromptAINodeDraftGraph("Stream model text through AppServer."),
		);
		const published: ServerPush[] = [];
		const bus = recordingServerPushBus(
			createInMemoryServerPushBus(),
			published,
		);
		const subscription = bus.subscribe({ sessionId: "session_app_server" });
		const context = createModelDeltaContext({
			db,
			bus,
			idSeed: "server-model-live",
			textDelta: "Live model text.",
			resultText: "Model live composition completed.",
		});

		const flowRunId = await startGraphVersionRun(
			context,
			"graph_version_model_live",
			"client_model_live",
		);
		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);

		const { delta, activity } = await nextModelLivePushes(subscription);
		expect(delta).toMatchObject({
			kind: "content_delta",
			session_id: "session_app_server",
			content_kind: "model_text",
			text_delta: "Live model text.",
			sequence: 0,
		});
		expect(delta.stream_id).toMatch(/^model:.+:text$/);
		expect(activity).toMatchObject({
			kind: "model_activity",
			session_id: "session_app_server",
			tool_id: "tool:ai_node.complete",
			status: "preparing",
		});
		const modelCallStart = published.find(
			(push) =>
				push.kind === "target_updated" &&
				push.server_message_id.startsWith("model_call_update:") &&
				push.server_message_id.includes(":model.model_call.started:"),
		);
		expect(modelCallStart?.kind).toBe("target_updated");
		expect(
			modelCallStart?.kind === "target_updated" &&
				modelCallStart.read_model_hints.some(
					(hint) => hint.kind === "conversation_page",
				),
		).toBe(true);
		subscription.close();
	});

	it("keeps model completion best-effort when the live sink publish fails", async () => {
		const db = await openTempSessionDb();
		await persistGraphVersion(
			db,
			"graph_version_model_sink_error",
			buildPromptAINodeDraftGraph("Ignore live sink failures."),
		);
		const published: ServerPush[] = [];
		const bus: ServerPushBus = {
			publish(push) {
				published.push(push);
				if (push.kind === "content_delta") {
					throw new Error("content_delta bus publish failed");
				}
			},
			subscribe() {
				throw new Error("test does not subscribe to throwing bus");
			},
			closeSession() {},
			getSubscriberCount() {
				return 0;
			},
		};
		const context = createModelDeltaContext({
			db,
			bus,
			idSeed: "server-model-sink-error",
			textDelta: "Best-effort live text.",
			resultText: "Completed despite live sink failure.",
		});

		const flowRunId = await startGraphVersionRun(
			context,
			"graph_version_model_sink_error",
			"client_model_sink_error",
		);

		await expect(drainAppServerRuntime(context, flowRunId)).resolves.toBe(
			"succeeded",
		);
		expect(published).toContainEqual(
			expect.objectContaining({
				kind: "content_delta",
				content_kind: "model_text",
				text_delta: "Best-effort live text.",
			}),
		);
	});
});

function createModelDeltaContext(input: {
	db: AppServerContext["db"];
	bus: ServerPushBus;
	idSeed: string;
	textDelta: string;
	resultText: string;
}): AppServerContext {
	const clock = createDeterministicClock({
		now: "2026-05-18T00:00:00.000Z",
		step_ms: 1,
	});
	return createAppServerContextWithoutCaptain({
		sessionId: "session_app_server",
		db: input.db,
		ids: createDeterministicIdSource(input.idSeed),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter({
			scripts: [
				{
					script_id: `${input.idSeed}_complete`,
					events: [
						{ kind: "text_delta", text: input.textDelta },
						{
							kind: "tool_call_started",
							tool_call_id: `call_${input.idSeed}_complete`,
							tool_id: "tool:ai_node.complete",
						},
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: `call_${input.idSeed}_complete`,
								tool_id: "tool:ai_node.complete",
								arguments_json: { text: input.resultText },
							},
						},
					],
				},
			],
		}),
		serverPushBus: input.bus,
	});
}

function recordingServerPushBus(
	base: ServerPushBus,
	pushes: ServerPush[],
): ServerPushBus {
	return {
		publish(push) {
			pushes.push(push);
			base.publish(push);
		},
		subscribe: (input) => base.subscribe(input),
		closeSession: (sessionId) => base.closeSession(sessionId),
		getSubscriberCount: (sessionId) => base.getSubscriberCount(sessionId),
	};
}

async function startGraphVersionRun(
	context: AppServerContext,
	graphVersionId: string,
	clientCommandId: string,
): Promise<string> {
	const result = await runGraphVersionCommand(context, {
		graphId: testGraphIdForVersion(graphVersionId),
		graphVersionId,
		clientCommandId,
		requestedBy: {
			actorId: "actor_captain",
			conversationId: "conversation_model_live",
			turnId: "turn_model_live",
		},
	});
	if (result.status !== "accepted" || result.target_ref?.kind !== "flow_run") {
		throw new Error("Expected GraphVersion run to be accepted.");
	}
	return result.target_ref.flow_run_id;
}

async function nextModelLivePushes(
	subscription: ServerPushSubscription,
): Promise<{
	delta: Extract<ServerPush, { kind: "content_delta" }>;
	activity: Extract<ServerPush, { kind: "model_activity" }>;
}> {
	let delta: Extract<ServerPush, { kind: "content_delta" }> | undefined;
	let activity: Extract<ServerPush, { kind: "model_activity" }> | undefined;
	const timeout = new Promise<never>((_, reject) =>
		setTimeout(
			() => reject(new Error("Timed out waiting for model live pushes.")),
			1_000,
		),
	);
	for (let index = 0; index < 30 && (!delta || !activity); index += 1) {
		const result = await Promise.race([subscription.next(), timeout]);
		if (result.done) throw new Error("ServerPush subscription closed.");
		if (result.value.kind === "content_delta") delta = result.value;
		if (result.value.kind === "model_activity") activity = result.value;
	}
	if (!delta || !activity) throw new Error("Missing model live push.");
	return { delta, activity };
}
