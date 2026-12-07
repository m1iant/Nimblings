import { buildSourceLinearDraftGraph as buildLinearDraftGraph } from "../../../../support/builders/graphSource";
import { describe, expect, it } from "vitest";

import { createRecordedCaptainGraphGeneratorAppServerContext } from "../../../../support/harnesses/appServerContextVariants";
import {
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readGraphPreview,
} from "../../../../../server";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import type { ToolResultFollowupSnapshot } from "../../../../../modelContext";
import {
	graphPreviewIdFromResult,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	createCaptainGraphGeneratorFollowupRecording,
	createCaptainGraphGeneratorRecording,
} from "../../../../support/builders/captainGraphGenerator";

describe("recorded Captain Graph tool loop", () => {
	it.each([
		{ failure: "two_starts", rejections: 1 },
		{ failure: "parallel_merge", rejections: 1 },
		{ failure: "two_starts", rejections: 5 },
	])(
		"preserves $failure diagnostics through $rejections rejected candidates and a real correction",
		async ({ failure, rejections }) => {
			const db = await openTempSessionDb();
			await ensureCaptainSessionFacts(db, undefined, undefined);
			const invalid =
				failure === "two_starts"
					? buildLinearDraftGraph()
					: createGraphFixtureBuilder()
							.start("start_1")
							.typeScriptNode("left_1", { code: 'return "left_1";' })
							.typeScriptNode("right_1", { code: 'return "right_1";' })
							.end("end_1")
							.edge("start_left", "start_1", "left_1")
							.edge("start_right", "start_1", "right_1")
							.edge("left_end", "left_1", "end_1")
							.edge("right_end", "right_1", "end_1")
							.build();
			// A Graph has exactly one StartNode (it may have several EndNodes).
			if (failure === "two_starts")
				invalid.nodes.push({
					graph_node_id: "second_start_1",
					kind: "StartNode",
					config: {},

				});
			const followups: Array<readonly ToolResultFollowupSnapshot[]> = [];
			const context = createRecordedCaptainGraphGeneratorAppServerContext({
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db,
				model: { provider_id: "recorded", model_id: "fixture" },
				graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
				recordings: [...Array.from({ length: rejections }, () => invalid), buildLinearDraftGraph()]
					.map((draftGraph, index) =>
						createCaptainGraphGeneratorRecording({
							recordingId: `diagnostic_${index}`,
							requestMatchKey: `diagnostic.${index}`,
							toolCallId: `diagnostic_call_${index}`,
							graphName: "Compiler correction",
							executionProfile: {
								rerun: "safe",
								recovery: "restart",
								reason: "Fixture only",
							},
							draftGraph,
						}),
					)
					.concat([
						createCaptainGraphGeneratorFollowupRecording({
							recordingId: "done",
							requestMatchKey: `diagnostic.${rejections + 1}`,
							assistantMessage: "Corrected graph created.",
						}),
					]),
				recordingRequestMatchKey: (input) => {
					followups.push(structuredClone(input.toolResultFollowups ?? []));
					return `diagnostic.${input.toolResultFollowups?.length ?? 0}`;
				},
			});
			const route = await postCaptainUserMessageRoute(
				context,
				{ sessionId: db.session.session_id },
				{
					client_command_id: `diagnostic_${failure}`,
					payload: {
						message_text: "Create a graph; correct any compile errors.",
						conversation_id: "conversation_captain",
						requested_by: {
							actor_id: "actor_captain",
							conversation_id: "conversation_captain",
						},
					},
				},
			);
			expect(route.http_status).toBe(200);
			const previewId = graphPreviewIdFromResult(route.body);
			await expect(readGraphPreview(context, previewId)).resolves.toMatchObject(
				{ status: "ok", revision_ordinal: 1 },
			);
			expect(followups).toHaveLength(rejections + 2);
			const failed = followups[1]?.[0];
			const expectedDiagnostic =
				failure === "two_starts"
					? {
							code: "GRAPH_START_END_COUNT",
							message: "DraftGraph must contain exactly one StartNode and at least one EndNode; it has 2 StartNodes and 1 EndNode",
						}
					: {
							code: "GRAPH_PARALLEL_BRANCH_END",
							line: expect.any(Number), message: expect.stringContaining("left_1-end_1"),
						};
			// Branches straight from the StartNode also break the parallel rules (they start at a TypeScriptNode).
			const expectedDiagnostics = failure === "two_starts"
				? [expect.objectContaining(expectedDiagnostic)]
				: expect.arrayContaining([
						expect.objectContaining(expectedDiagnostic),
						expect.objectContaining({ code: "GRAPH_PARALLEL_FORK_KIND", line: expect.any(Number), message: expect.stringContaining("start_1") }),
					]);
			expect(failed).toMatchObject({
				ok: false,
				structured: {
					kind: "graph.source_rejected",
					diagnostics: expectedDiagnostics,
				},
			});
			expect(JSON.parse(failed?.modelText ?? "null")).toMatchObject({
				diagnostics: expectedDiagnostics,
			});
			expect(followups[rejections + 1]?.[rejections]).toMatchObject({ ok: true });
			expect(
				await context.graphPreviewStore?.listBySession(db.session.session_id),
			).toHaveLength(1);
		},
	);

	it("uses an explicit complete Graph create action followed by a real ToolResult request", async () => {
		const db = await openTempSessionDb();
		await ensureCaptainSessionFacts(db, undefined, undefined);
		const toolKey = "captain.graph_generator.initial.tool";
		const followupKey = "captain.graph_generator.initial.followup";
		const clock = createDeterministicClock({
			now: "2026-08-13T05:00:00.000Z",
			step_ms: 1,
		});
		const context = createRecordedCaptainGraphGeneratorAppServerContext({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
			ids: createDeterministicIdSource("recorded-captain-create"),
			now: () => clock.tick(),
			model: { provider_id: "recorded", model_id: "fixture" },
			graphGeneratorModel: { provider_id: "recorded", model_id: "fixture" },
			recordings: [
				createCaptainGraphGeneratorRecording({
					recordingId: "recording_captain_create_tool",
					requestMatchKey: toolKey,
					toolCallId: "call_captain_create",
					graphName: "Recorded workflow",
					executionProfile: {
						rerun: "safe",
						recovery: "restart",
						reason: "The recorded workflow is deterministic.",
					},
					draftGraph: buildLinearDraftGraph(),
				}),
				createCaptainGraphGeneratorFollowupRecording({
					recordingId: "recording_captain_create_followup",
					requestMatchKey: followupKey,
					assistantMessage: "Created the recorded workflow.",
				}),
			],
			recordingRequestMatchKey: (input) =>
				input.toolResultFollowups?.length ? followupKey : toolKey,
		});

		const route = await postCaptainUserMessageRoute(
			context,
			{ sessionId: db.session.session_id },
			{
				client_command_id: "client_recorded_captain_create",
				payload: {
					message_text: "Create the recorded workflow.",
					conversation_id: "conversation_captain",
					requested_by: {
						actor_id: "actor_captain",
						conversation_id: "conversation_captain",
					},
				},
			},
		);
		const previewId = graphPreviewIdFromResult(route.body);
		await expect(readGraphPreview(context, previewId)).resolves.toMatchObject({
			status: "ok",
			name: "Recorded workflow",
			revision_ordinal: 1,
			created_by_model_call_id:
				"model_call_for_captain_client_recorded_captain_create",
		});
		expect(
			db.sqlite
				.prepare(`
					SELECT tool.tool_id, operation.outcome
					FROM tool_invocations AS tool
					JOIN operations AS operation
					  ON operation.operation_id=tool.tool_invocation_id
					ORDER BY operation.created_at, tool.tool_invocation_id
				`)
				.all()
				.map((invocation) => {
					const row = invocation as { tool_id: string; outcome: string };
					return [row.tool_id, row.outcome];
				}),
		).toEqual([["tool:graph.create", "success"]]);
		expect(
			db.sqlite
				.prepare(
					"SELECT model_call_id FROM model_calls ORDER BY call_ordinal, model_call_id",
				)
				.all()
				.map((call) => (call as { model_call_id: string }).model_call_id),
		).toEqual([
			"model_call_for_captain_client_recorded_captain_create",
			"model_call_for_captain_client_recorded_captain_create_tool_followup_1",
		]);
	});
});
