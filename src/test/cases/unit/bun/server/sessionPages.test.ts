import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	getSessionListRoute,
	readSessionList,
	readSessionPage,
} from "../../../../../server";
import { handleAppServerHttpReadRequest } from "../../../../../server/http/readRouter";
import {
	createFlowRun,
	markFlowRunRunning,
} from "../../../../../storage";
import { interruptSettledFlowRun, terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import { createGraphFixtureBuilder } from "../../../../support";
import {
	persistGraphVersion,
	testGraphIdForVersion,
	writeTestGraphPreview,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

describe("server Session pages", () => {
	it("lists sessions without exposing local project or database paths", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);

		const list = await readSessionList(context);
		expect(list).toMatchObject({
			status: "ok",
			sessions: [
				{
					session_id: "session_app_server",
					title: "Session session_app_server",
					session_status: "open",
					conversation_count: 0,
					flow_run_count: 0,
					active_flow_run_count: 0,

					interrupted_flow_run_count: 0,
				},
			],
		});
		const route = await getSessionListRoute(context);
		expect(route).toMatchObject({
			http_status: 200,
			body: list,
		});
		const serialized = JSON.stringify(route.body);
		expect(serialized).not.toContain("project_root");
		expect(serialized).not.toContain("db_path");
		expect(serialized).not.toContain(db.session.project_root);
		expect(serialized).not.toContain(db.session.db_path);
		expect(serialized).not.toContain("message_count");
		expect(serialized).not.toContain("operation_count");
	});

	it("projects each Graph's latest declared variables and bounded initial watch values", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		const revisedVersionId = "graph_version_session_variables_revised";
		const revisedGraphId = testGraphIdForVersion(revisedVersionId);
		const firstDraft = createGraphFixtureBuilder({
			contract: {
				variables: [
					{
						name: "old_count",
						type: "number",
						initial: 0,
						description: "Must not leak into the Session DTO.",
					},
				],
			},
		})
			.start("start")
			.end("end")
			.edge("e_start_end", "start", "end")
			.build();
		await persistGraphVersion(db, revisedVersionId, firstDraft);

		const firstPage = await readSessionPage(context);
		if (firstPage.status !== "ok")
			throw new Error("Expected Session page DTO.");
		expect(
			firstPage.graphs.find((graph) => graph.graph_id === revisedGraphId),
		).toMatchObject({
			selected_graph_version_id: revisedVersionId,
			revision_ordinal: 1,
			variables: [{ name: "old_count", type: "number" }],
		});

		const latestDraft = createGraphFixtureBuilder({
			contract: {
				variables: [
					{ name: "label", type: "string", initial: "ready" },
					{ name: "state", type: "json", initial: { attempts: 0 } },
				],
			},
		})
			.start("start")
			.end("end")
			.edge("e_start_end", "start", "end")
			.build();
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_session_variables_latest",
			graphId: revisedGraphId,
			revisionOrdinal: 2,
			draftGraph: latestDraft,
			name: "Revised variables",
		});
		const transientPage = await readSessionPage(context);
		expect(
			transientPage.graphs.find((graph) => graph.graph_id === revisedGraphId),
		).toMatchObject({
			selected_graph_version_id: revisedVersionId,
			revision_ordinal: 1,
			variables: [{ name: "old_count", type: "number" }],
		});
		const selectedVersionId = "graph_version_session_variables_revision_2";
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_session_variables_confirmed",
			graphId: revisedGraphId,
			revisionOrdinal: 2,
			parentPreviewId: "graph_preview_session_variables_latest",
			draftGraph: latestDraft,
			name: "Revised variables",
			confirmedGraphVersionId: selectedVersionId,
		});
		const otherVersionId = "graph_version_session_variables_other";
		await persistGraphVersion(
			db,
			otherVersionId,
			createGraphFixtureBuilder({
				contract: {
					variables: [{ name: "enabled", type: "boolean", initial: false }],
				},
			})
				.start("start")
				.end("end")
				.edge("e_start_end", "start", "end")
				.build(),
		);
		await writeTestGraphPreview(db, {
			graphPreviewId: "graph_preview_session_variables_empty",
			graphId: "graph_session_variables_empty",
			name: "No variables",
		});

		const page = await readSessionPage(context);
		if (page.status !== "ok") throw new Error("Expected Session page DTO.");
		const byGraphId = new Map(
			page.graphs.map((graph) => [graph.graph_id, graph]),
		);
		expect(byGraphId.get(revisedGraphId)).toMatchObject({
			selected_graph_version_id: selectedVersionId,
			revision_ordinal: 2,
			variables: [
				{ name: "label", type: "string" },
				{ name: "state", type: "json" },
			],
		});
		expect(byGraphId.get(revisedGraphId)?.variables).not.toContainEqual(
			expect.objectContaining({ name: "old_count" }),
		);
		expect(
			byGraphId.get(testGraphIdForVersion(otherVersionId))?.variables,
		).toEqual([expect.objectContaining({
			name: "enabled", type: "boolean",
			watch_value: { state: "initial", preview: expect.objectContaining({ text: "false" }) },
		})]);
		expect(byGraphId.has("graph_session_variables_empty")).toBe(false);
		expect(byGraphId.get(revisedGraphId)?.variables).toMatchObject([
			{ name: "label", watch_value: { state: "initial", preview: { text: "ready" } } },
			{ name: "state", watch_value: { state: "initial", preview: { text: "attempts: 0" } } },
		]);
	});

	it("reads active FlowRuns beside terminal interrupted history", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		await appendFlowRunStarted(context, {
			flowRunId: "flow_run_running",
			graphVersionId: "graph_version_running",
			occurredAt: "2026-05-19T09:00:00.000Z",
		});
		await appendFlowRunStatusChanged(context, {
			flowRunId: "flow_run_running",
			fromStatus: "running",
			toStatus: "succeeded",
			occurredAt: "2026-05-19T09:00:15.000Z",
		});
		await appendFlowRunStarted(context, {
			flowRunId: "flow_run_interrupted",
			graphVersionId: "graph_version_interrupted",
			occurredAt: "2026-05-19T09:00:30.000Z",
		});
		await appendFlowRunStatusChanged(context, {
			flowRunId: "flow_run_interrupted",
			fromStatus: "running",
			toStatus: "interrupted",
			occurredAt: "2026-05-19T09:00:45.000Z",
		});
		await appendFlowRunStarted(context, {
			flowRunId: "flow_run_active",
			graphVersionId: "graph_version_active",
			occurredAt: "2026-05-19T09:01:00.000Z",
		});

		const page = await readSessionPage(context);
		expect(page).toMatchObject({
			status: "ok",
			kind: "session",
			session_id: "session_app_server",
			session_status: "open",
			graphs: expect.arrayContaining([
				expect.objectContaining({
					graph_id: testGraphIdForVersion("graph_version_running"),
					selected_graph_version_id: "graph_version_running",
					name: "Fixture graph_version_running",
				}),
				expect.objectContaining({
					graph_id: testGraphIdForVersion("graph_version_active"),
					selected_graph_version_id: "graph_version_active",
					name: "Fixture graph_version_active",
				}),
			]),
			active_flow_run_ids: ["flow_run_active"],
			active_flow_runs: [
					expect.objectContaining({
						flow_run_id: "flow_run_active",
						graph_id: testGraphIdForVersion("graph_version_active"),
						graph_version_id: "graph_version_active",
						status: "running",

					}),
			],
			recovery: {

				recovery_flow_run_ids: [],
				interrupted_flow_run_ids: ["flow_run_interrupted"],
			},
		});
		expect(page).not.toHaveProperty("project_root");
		expect(page).not.toHaveProperty("db_path");
		if (page.status !== "ok") throw new Error("Expected Session page DTO.");
		expect(page.active_flow_runs[0]).not.toHaveProperty(
			"latest_error_ref_json",
		);
		await expect(readSessionList(context)).resolves.toMatchObject({
			status: "ok",
			sessions: [
				expect.objectContaining({
					session_id: "session_app_server",
					session_status: "open",
					flow_run_count: 3,
					active_flow_run_count: 1,

					interrupted_flow_run_count: 1,
					updated_at: "2026-05-19T09:01:00.000Z",
				}),
			],
		});
	});

	it("serves Session page DTOs through the HTTP read router", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db);
		await appendFlowRunStarted(context, {
			flowRunId: "flow_run_http",
			graphVersionId: "graph_version_http",
			occurredAt: "2026-05-19T09:10:00.000Z",
		});

		const response = await handleAppServerHttpReadRequest(context, {
			method: "GET",
			path: "/sessions/session_app_server",
		});

		expect(response.statusCode).toBe(200);
		expect(JSON.parse(response.body)).toMatchObject({
			status: "ok",
			session_id: "session_app_server",
			active_flow_run_ids: ["flow_run_http"],
			recovery: {

				recovery_flow_run_ids: [],
				interrupted_flow_run_ids: [],
			},
		});
	});

	it("omits retired runtime, lease, work-item, and later-phase detail summaries", async () => {
		const db = await openTempSessionDb();
		const context = createContext(db, {
			toolRuntimeManifest: {
				kind: "tool_runtime_manifest",
				generated_at: "2026-05-19T09:39:59.000Z",
				handler_count: 4,
				tool_ids: [
					"tool:ai_node.complete",
					"tool:ai_node.fail",
					"tool:user.input_request",
					"tool:shell.exec",
				],
				runtime_capability_id_by_tool_id: {
					"tool:ai_node.complete": "runtime.framework_controls",
					"tool:ai_node.fail": "runtime.framework_controls",
					"tool:user.input_request": "runtime.framework_controls",
					"tool:runtime.introspection.read": "runtime.introspection.storage",
				},
				capabilities: [
					{
						capability_id: "runtime.framework_controls",
						display_name: "AINode framework controls",
						status: "enabled",
						phase: "phase1",
						tool_ids: [
							"tool:ai_node.complete",
							"tool:ai_node.fail",
							"tool:user.input_request",
						],
						handler_count: 3,
					},
					{
						capability_id: "runtime.shell.default_real",
						display_name: "Default real shell",
						status: "unavailable",
						reason: "SECRET_RUNTIME_REASON: local shell disabled",
						phase: "phase2",
						tool_ids: [],
						handler_count: 0,
					},
					{
						capability_id: "runtime.introspection.storage",
						display_name: "Storage introspection",
						status: "enabled",
						phase: "phase2",
						tool_ids: ["tool:runtime.introspection.read"],
						handler_count: 1,
					},
				],
			},
		});
		await appendFlowRunStarted(context, {
			flowRunId: "flow_run_runtime",
			graphVersionId: "graph_version_runtime",
			occurredAt: "2026-05-19T09:40:00.000Z",
		});
		const response = await handleAppServerHttpReadRequest(context, {
			method: "GET",
			path: "/sessions/session_app_server",
		});
		const body = JSON.parse(response.body);

		expect(response.statusCode).toBe(200);
		expect(body).not.toHaveProperty("project_root");
		expect(body).not.toHaveProperty("db_path");
		expect(body).not.toHaveProperty("runtime");
		expect(body).not.toHaveProperty("work_queue");
		expect(JSON.stringify(body)).not.toContain("SECRET_RUNTIME_REASON");
	});

});

function createContext(
	db: AppServerContext["db"],
	overrides: Partial<AppServerContext> = {},
): AppServerContext {
	return {
		sessionId: "session_app_server",
		projectRoot: db.session.project_root,
		db,
		...overrides,
	} as AppServerContext;
}

async function appendFlowRunStarted(
	context: AppServerContext,
	input: {
		flowRunId: string;
		graphVersionId: string;
		occurredAt: string;
	},
): Promise<void> {
	await persistGraphVersion(context.db, input.graphVersionId);
	createFlowRun(context.db, {
		flow_run_id: input.flowRunId,
		graph_snapshot_id: input.graphVersionId,
		created_at: input.occurredAt,
	});
	markFlowRunRunning(context.db, input.flowRunId, input.occurredAt);
}

async function appendFlowRunStatusChanged(
	context: AppServerContext,
	input: {
		flowRunId: string;
		fromStatus: string;
		toStatus: string;
		occurredAt: string;
		latestErrorRefJson?: Record<string, string>;
	},
): Promise<void> {
	if (input.fromStatus !== "running") {
		throw new Error(`Unsupported normalized Session fixture source ${input.fromStatus}.`);
	}
	if (input.toStatus === "succeeded") {
		terminalizeFlowRun(context.db, {
			flow_run_id: input.flowRunId,
			status: "succeeded",
			terminal_at: input.occurredAt,
		});
		return;
	}
	if (input.toStatus === "interrupted") {
		interruptSettledFlowRun(context.db, {
			flow_run_id: input.flowRunId,
			terminal_at: input.occurredAt,
		});
		return;
	}

	throw new Error(`Unsupported normalized Session fixture target ${input.toStatus}.`);
}
