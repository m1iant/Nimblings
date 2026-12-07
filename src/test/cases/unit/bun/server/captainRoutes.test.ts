import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	createGraphRevisionService,
	ensureCaptainSessionFacts,
	getGraphPreviewRoute,
	postGraphPreviewConfirmRoute,
	postGraphVersionRunRoute,
	postCaptainUserMessageRoute,
	submitCaptainUserMessageCommand,
} from "../../../../../server";
import { createMemoryGraphPreviewStore } from "../../../../support/fakes/graphPreviewStoreMemory";
import { readStoredEventsSync } from "../../../../../storage";
import { buildLinearDraftGraph, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createCurrentTestFlowServices } from "../../../../support/harnesses/flowHarness";

describe("server command boundary: Captain and Graph routes", () => {
	it("submits Captain user messages through the injected service with exact idempotency", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const calls: unknown[] = [];
		const context: AppServerContext = {
			sessionId: db.session.session_id,
			db,
			flowRunService: noRunService(),
			captainInteractionService: {
				submitUserMessage(input, persisted) {
					calls.push(input);
					return persisted;
				},
			},
		};
		const body = {
			client_command_id: "client_captain_turn",
			payload: {
				message_text: "Create a workflow.",
				conversation_id: "conversation_captain",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		};

		const first = await postCaptainUserMessageRoute(
			context,
			{ sessionId: db.session.session_id },
			body,
		);
		expect(first).toMatchObject({
			body: {
				status: "accepted",
				command_type: "captain_turn.submit",
				target_ref: {
					kind: "conversation",
					conversation_id: "conversation_captain",
				},
			},
		});
		const retry = await postCaptainUserMessageRoute(
			context,
			{ sessionId: db.session.session_id },
			body,
		);
		expect(retry).toMatchObject({
			body: {
				status: "accepted",
				command_id:
					"command_id" in first.body ? first.body.command_id : undefined,
			},
		});
		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					...body,
					payload: { ...body.payload, message_text: "Different request." },
				},
			),
		).resolves.toMatchObject({ body: { status: "command_conflict" } });
		expect(calls).toHaveLength(1);
		expect(
			readStoredEventsSync(db).filter(
				(event) => event.event_type === "flow.flow_run.started",
			),
		).toEqual([]);
	});

	it("guards Captain route sessions and validates envelopes before dispatch", async () => {
		const db = await openTempSessionDb();
		let calls = 0;
		const context: AppServerContext = {
			sessionId: db.session.session_id,
			db,
			flowRunService: noRunService(),
			captainInteractionService: {
				submitUserMessage() {
					calls += 1;
					return { userMessageId: "message_unused" };
				},
			},
		};

		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: "session_other" },
				{
					client_command_id: "client_wrong_session",
					payload: {
						message_text: "Hello",
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 404,
			body: { status: "not_found" },
		});
		await expect(
			postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: "client_invalid_message",
					payload: {
						message_text: "",
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({
			http_status: 400,
			body: { status: "invalid_request", code: "invalid_message_text" },
		});
		expect(calls).toBe(0);
	});

	it("fails cleanly when Captain interaction service is absent", async () => {
		const db = await openTempSessionDb();
		const context: AppServerContext = {
			sessionId: db.session.session_id,
			db,
			flowRunService: noRunService(),
		};
		await expect(
			submitCaptainUserMessageCommand(context, {
				clientCommandId: "client_missing_captain_service",
				messageText: "Create a workflow.",
				conversationId: "conversation_captain",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				},
			}),
		).resolves.toMatchObject({
			status: "failed",
			error: { code: "captain_interaction_service_missing" },
		});
	});

	it("reads and confirms an exact Graph-owned Preview before starting its Version", async () => {
		const db = await openTempSessionDb();
		const graphPreviewStore = createMemoryGraphPreviewStore();
		const services = createCurrentTestFlowServices({
			db,
			ids: createDeterministicIdSource("captain-routes"),
			now: () => "2026-08-13T04:00:00.000Z",
		});
		const context: AppServerContext = {
			sessionId: db.session.session_id,
			db,
			flowRunService: services.flowRunService,
			graphPreviewStore,
			graphRevisionService: createGraphRevisionService({
				db,
				projectRoot: db.session.project_root,
				graphPreviewStore,
				now: () => "2026-08-13T04:00:00.000Z",
			}),
		};
		const revisionService = context.graphRevisionService;
		if (!revisionService) throw new Error("Graph revision service is missing.");
		const draftGraph = buildLinearDraftGraph();
		draftGraph.contract.variables = [
			{
				name: "attempt_count",
				type: "number",
				initial: 0,
				description: "A private declaration detail.",
			},
		];
		const created = await revisionService.create({
			revision: {
				name: "Routable workflow",
				execution_profile: {
					rerun: "safe",
					recovery: "restart",
					reason: "The route fixture is deterministic.",
				},
				draft_graph: draftGraph,
			},
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: {
				kind: "captain_tool",
				captain_conversation_id: "conversation_captain",
				captain_turn_id: "turn_captain",
				tool_invocation_id: "tool_invocation_captain_create",
			},
			actor: {
				actor_id: "actor_captain",
				actor_kind: "captain",
				captain_capability: true,
			},
		});
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM graphs").get(),
		).toEqual({ count: 0 });
		expect(created.preview.draft_graph.contract.variables).toEqual([
			{
				name: "attempt_count",
				type: "number",
				initial: 0,
				description: "A private declaration detail.",
			},
		]);

		await expect(
			getGraphPreviewRoute(context, {
				sessionId: db.session.session_id,
				graphPreviewId: created.preview.graph_preview_id,
			}),
		).resolves.toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				graph_id: created.graph.graph_id,
				revision_ordinal: 1,
				is_latest_revision: true,
			},
		});
		const confirm = await postGraphPreviewConfirmRoute(
			context,
			{ sessionId: db.session.session_id },
			{
				client_command_id: "client_confirm_route",
				payload: {
					graph_id: created.graph.graph_id,
					preview_id: created.preview.graph_preview_id,
					confirmed: true,
					preview_hash: created.preview.preview_hash,
					source: "webui_graph_preview_confirm",
					requested_by: { actor_id: "actor_captain" },
				},
			},
		);
		if (
			confirm.body.status !== "completed" ||
			confirm.body.result_ref?.kind !== "graph_version"
		) {
			throw new Error("Graph confirmation failed.");
		}
		const graphVersionId = confirm.body.result_ref.graph_version_id;
		expect(
			db.sqlite
				.prepare(`
					SELECT graph.graph_id, graph.selected_snapshot_id,
					       snapshot.revision_no, snapshot.graph_json
					FROM graphs AS graph
					JOIN graph_snapshots AS snapshot
					  ON snapshot.graph_snapshot_id=graph.selected_snapshot_id
					WHERE graph.graph_id=?
				`)
				.get(created.graph.graph_id),
		).toMatchObject({
			graph_id: created.graph.graph_id,
			selected_snapshot_id: graphVersionId,
			revision_no: 1,
		});
		expect(
			await graphPreviewStore.read(created.preview.graph_preview_id),
		).toMatchObject({ confirmed_graph_version_id: graphVersionId });
		await expect(
			postGraphVersionRunRoute(
				context,
				{
					sessionId: db.session.session_id,
					graphVersionId,
				},
				{
					client_command_id: "client_run_graph_version",
					payload: {
						graph_id: created.graph.graph_id,
						requested_by: { actor_id: "actor_captain" },
					},
				},
			),
		).resolves.toMatchObject({
			body: { status: "accepted", target_ref: { kind: "flow_run" } },
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT graph_snapshot_id, status FROM flow_runs WHERE graph_snapshot_id=?",
				)
				.all(graphVersionId),
		).toEqual([{ graph_snapshot_id: graphVersionId, status: "queued" }]);
	});
});

function noRunService(): AppServerContext["flowRunService"] {
	return {
		startGraphVersionRun() {
			throw new Error("Captain route test must not start a FlowRun.");
		},
	};
}
