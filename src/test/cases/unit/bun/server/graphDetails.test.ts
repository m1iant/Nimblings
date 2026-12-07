import { describe, expect, it } from "vitest";

import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import {
	createAppServerContextWithoutCaptain,
	getGraphVariableDetailRoute,
	getTypeScriptSourceDetailRoute,
	readGraphVariableDetail,
	readSessionPage,
} from "../../../../../server";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createFlowRun,
	createNodeRun,
	markFlowRunRunning,
	startNodeRun,
	writeFlowRunVariable,
} from "../../../../../storage";
import {
	persistGraphVersion,
	testGraphIdForVersion,
	writeTestGraphPreview,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { prepareFlowRunVariableContentResponse } from "../../../../../server/flowRuns/flowOutputContent";

describe("Graph Variable and immutable TypeScript source details", () => {
	it("returns current/unset state from the Flow-bound Snapshot without invented history", async () => {
		const db = await openTempSessionDb();
		const versionId = "graph_version_variable_detail";
		const graphId = testGraphIdForVersion(versionId);
		const draft = variableTypeScriptGraph();
		await persistGraphVersion(db, versionId, draft);
		createFlowRun(db, {
			flow_run_id: "flow_run_variable_detail",
			graph_snapshot_id: versionId,
			created_at: "2026-08-26T01:00:00.000Z",
		});
		markFlowRunRunning(db, "flow_run_variable_detail", "2026-08-26T01:00:00.100Z");
		createNodeRun(db, {
			node_run_id: "node_run_variable_detail",
			flow_run_id: "flow_run_variable_detail",
			graph_node_id: "increment",
			status: "ready",
			created_at: "2026-08-26T01:00:00.200Z",
		});
		startNodeRun(db, "node_run_variable_detail", "2026-08-26T01:00:00.300Z");
		writeFlowRunVariable(db, {
			flow_run_id: "flow_run_variable_detail",
			node_run_id: "node_run_variable_detail",
			variable_name: "count",
			is_set: true,
			value: 2,
		});
		const context = appContext(db);
		const setValue = await readGraphVariableDetail(context, {
			graphId, variableName: "count", flowRunId: "flow_run_variable_detail",
		});
		expect(setValue?.current_value?.value_content_url).toBe(
			`/sessions/${db.session.session_id}/flow-runs/flow_run_variable_detail/variables/count/content`,
		);
		expect((await prepareFlowRunVariableContentResponse(context, {
			sessionId: db.session.session_id,
			flowRunId: "flow_run_variable_detail",
			variableName: "count",
		})).body).toBe("2");
		expect((await readSessionPage(context)).graphs.find((graph) => graph.graph_id === graphId)?.variables).toMatchObject([
			{ name: "count", watch_value: { state: "current", preview: { text: "2" } } },
		]);
		writeFlowRunVariable(db, {
			flow_run_id: "flow_run_variable_detail",
			node_run_id: "node_run_variable_detail",
			variable_name: "count",
			is_set: false,
		});
		expect((await readSessionPage(context)).graphs.find((graph) => graph.graph_id === graphId)?.variables).toMatchObject([
			{ name: "count", watch_value: { state: "unset" } },
		]);
		const current = await readGraphVariableDetail(context, {
			graphId,
			variableName: "count",
			flowRunId: "flow_run_variable_detail",
		});
		expect(current).toMatchObject({
			status: "ok",
			graph_id: graphId,
			variable_name: "count",
			selected_flow_run_id: "flow_run_variable_detail",
			current_value: {
				flow_run_id: "flow_run_variable_detail",
				is_set: false,
			},
		});
		expect(current).not.toHaveProperty("history");
		expect(current?.current_value).not.toHaveProperty("last_event_seq");
		expect(current?.current_value?.value_content_url).toBeUndefined();

		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_variable_removed",
			graphId,
			revisionOrdinal: 2,
			name: "Variable graph",
			draftGraph: createGraphFixtureBuilder()
				.start("start")
				.end("end")
				.edge("e_start_end", "start", "end")
				.build(),
		});
		const unchanged = await readGraphVariableDetail(context, {
			graphId,
			variableName: "count",
		});
		expect(unchanged).toMatchObject({
			status: "ok",
			graph_name: `Fixture ${versionId}`,
			declaration: { graph_version_id: versionId },
		});
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_variable_removed_confirmed",
			graphId,
			revisionOrdinal: 2,
			parentPreviewId: "graph_preview_variable_removed",
			name: "Variable graph",
			draftGraph: createGraphFixtureBuilder()
				.start("start")
				.end("end")
				.edge("e_start_end", "start", "end")
				.build(),
			confirmedGraphVersionId: "graph_version_variable_removed",
		});
		await expect(
			readGraphVariableDetail(context, { graphId, variableName: "count" }),
		).resolves.toBeNull();
		await expect(
			readGraphVariableDetail(context, {
				graphId,
				variableName: "count",
				flowRunId: "flow_run_variable_detail",
			}),
		).resolves.toMatchObject({
			declaration: { graph_version_id: versionId },
			current_value: { is_set: false },
		});

		const missing = await getGraphVariableDetailRoute(context, {
			sessionId: db.session.session_id,
			graphId,
			variableName: "missing",
		});
		expect(missing.http_status).toBe(404);
		const wrongSession = await getGraphVariableDetailRoute(context, {
			sessionId: "session_other",
			graphId,
			variableName: "count",
		});
		expect(wrongSession.http_status).toBe(404);
	});

	it("reads exact pre-run Preview and confirmed Version TypeScript source", async () => {
		const db = await openTempSessionDb();
		const versionId = "graph_version_typescript_source_detail";
		const graphId = testGraphIdForVersion(versionId);
		const draft = variableTypeScriptGraph();
		await persistGraphVersion(db, versionId, draft);
		const context = appContext(db);
		const revisionService = context.graphRevisionService;
		if (!revisionService) throw new Error("Graph revision service missing.");
		const transient = await revisionService.create({
			revision: authoredRevision("Transient TypeScript source", draft),
			coordinate: {
				captain_turn_ordinal: 1,
				captain_model_call_ordinal: 1,
				model_tool_call_ordinal: 1,
			},
			requester: graphRequester("turn_typescript_source", "tool_typescript_source"),
			actor: captainGraphActor(),
		});
		const previewId = transient.preview.graph_preview_id;

		const preview = await getTypeScriptSourceDetailRoute(context, {
			sessionId: db.session.session_id,
			graphPreviewId: previewId,
			graphNodeId: "increment",
		});
		expect(preview).toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				graph_node_id: "increment",
				source_coordinate: {
					kind: "graph_preview",
					graph_preview_id: previewId,
				},
				language: "typescript",
				line_count: 3,
				reads_variables: ["count"],
				writes_variables: ["count"],
				source: {
					// biome-ignore lint/suspicious/noTemplateCurlyInString: exact TypeScript fixture source.
					text: 'const count = ctx.variables.get("count") ?? 0\nctx.variables.set("count", count + 1)\nreturn `count=${count + 1}`',
				},
			},
		});
		const version = await getTypeScriptSourceDetailRoute(context, {
			sessionId: db.session.session_id,
			graphVersionId: versionId,
			graphNodeId: "increment",
		});
		expect(version).toMatchObject({
			http_status: 200,
			body: {
				source_coordinate: {
					kind: "graph_version",
					graph_version_id: versionId,
				},
			},
		});
		const nonTypeScript = await getTypeScriptSourceDetailRoute(context, {
			sessionId: db.session.session_id,
			graphVersionId: versionId,
			graphNodeId: "start",
		});
		expect(nonTypeScript.http_status).toBe(404);
		const wrongSession = await getTypeScriptSourceDetailRoute(context, {
			sessionId: "session_other",
			graphVersionId: versionId,
			graphNodeId: "increment",
		});
		expect(wrongSession.http_status).toBe(404);
		const ambiguousCoordinate = await getTypeScriptSourceDetailRoute(context, {
			sessionId: db.session.session_id,
			graphPreviewId: previewId,
			graphVersionId: versionId,
			graphNodeId: "increment",
		});
		expect(ambiguousCoordinate.http_status).toBe(404);

		const longSource = `/*${"x".repeat(100_240)}*/\nreturn "ok";`;
		const longPreview = await revisionService.update({
			graph_id: transient.graph.graph_id,
			base_preview_id: transient.preview.graph_preview_id,
			base_preview_hash: transient.preview.preview_hash,
			revision: authoredRevision(
				"Long source preview",
				variableTypeScriptGraph(longSource),
			),
			requester: graphRequester("turn_typescript_long", "tool_typescript_long"),
			actor: captainGraphActor(),
		});
		const bounded = await getTypeScriptSourceDetailRoute(context, {
			sessionId: db.session.session_id,
			graphPreviewId: longPreview.preview.graph_preview_id,
			graphNodeId: "increment",
		});
		expect(bounded).toMatchObject({
			http_status: 200,
			body: {
				status: "ok",
				line_count: 2,
				source: {
					text: longSource.slice(0, 100_000),
					truncated: true,
					omitted_chars: 257,
					max_chars: 100_000,
				},
			},
		});
	});
});

function variableTypeScriptGraph(
	source = [
		'const count = ctx.variables.get("count") ?? 0',
		'ctx.variables.set("count", count + 1)',
		// biome-ignore lint/suspicious/noTemplateCurlyInString: exact TypeScript fixture source.
		"return `count=${count + 1}`",
	].join("\n"),
) {
	return createGraphFixtureBuilder({
		contract: {
			variables: [
				{
					name: "count",
					type: "number",
					initial: 0,
					description: "Number of completed items.",
				},
			],
		},
	})
		.start("start")
		.typeScriptNode("increment", {
			label: "Increment",
			code: source,
			reads_variables: ["count"],
			writes_variables: ["count"],
		})
		.outputNode("output", { label: "Count output" })
		.end("end")
		.edge("e_start_increment", "start", "increment")
		.edge("e_increment_output", "increment", "output")
		.edge("e_output_end", "output", "end")
		.build();
}

function authoredRevision(
	name: string,
	draftGraph: ReturnType<typeof variableTypeScriptGraph>,
) {
	return {
		name,
		execution_profile: {
			rerun: "safe" as const,
			recovery: "resume" as const,
			reason: "Graph detail production fixture.",
		},
		draft_graph: draftGraph,
	};
}

function graphRequester(captainTurnId: string, toolInvocationId: string) {
	return {
		kind: "captain_tool" as const,
		captain_conversation_id: "conversation_captain",
		captain_turn_id: captainTurnId,
		tool_invocation_id: toolInvocationId,
	};
}

function captainGraphActor() {
	return {
		actor_id: "actor_captain",
		actor_kind: "captain" as const,
		captain_capability: true,
	};
}

function appContext(db: Awaited<ReturnType<typeof openTempSessionDb>>) {
	return createAppServerContextWithoutCaptain({
		sessionId: db.session.session_id,
		db,
		ids: createDeterministicIdSource("graph-details"),
		now: createDeterministicClock({
			now: "2026-08-26T01:01:00.000Z",
			step_ms: 1,
		}).tick,
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter({ scripts: [] }),
		shellRuntime: "disabled",
	});
}
