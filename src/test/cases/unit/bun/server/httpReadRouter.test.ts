import { describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	type AppServerReadRouteFacades,
	createAppServerHttpReadRouter,
	handleAppServerHttpReadRequest,
	isAppServerHttpReadPath,
} from "../../../../../server/http/readRouter";
import {
	completeToolInvocation,
	resolveSessionDbRef,
	readLatestEventSeq,
	startToolInvocation,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	CURRENT_HTTP_READ_ROUTE_VARIANTS,
	type HttpReadRouteCall,
	createRecordingReadFacades,
	routePathSegments,
} from "../../../../support/fixtures/server/httpRouteMatrixSupport";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";

describe("server HTTP read router", () => {
	it("recognizes every current read route matrix path as a read path", () => {
		for (const route of CURRENT_HTTP_READ_ROUTE_VARIANTS) {
			expect(isAppServerHttpReadPath(routePathSegments(route.path))).toBe(true);
		}
	});

	it("dispatches GET read paths to the framework-free facades", async () => {
		const calls: HttpReadRouteCall[] = [];
		const facades = createRecordingReadFacades(calls);
		const router = createAppServerHttpReadRouter(createContext(), { facades });

		for (const route of CURRENT_HTTP_READ_ROUTE_VARIANTS) {
			expectJsonResponse(
				await router.handle({
					method: "GET",
					path: route.path,
				}),
				{
					statusCode: 200,
					body: {
						route: route.expectedRoute,
						params: route.expectedParams as Record<string, unknown>,
					},
				},
			);
		}

		expect(calls).toEqual(
			CURRENT_HTTP_READ_ROUTE_VARIANTS.map((route) => ({
				route: route.expectedRoute,
				params: route.expectedParams,
			})),
		);
	});

	it("parses timeline query boundaries and limits", async () => {
		const calls: HttpReadRouteCall[] = [];
		const router = createAppServerHttpReadRouter(createContext(), {
			facades: createRecordingReadFacades(calls),
		});

		expectJsonResponse(
			await router.handle({
				method: "GET",
				path: "/sessions/session_app_server/timeline?after_event_seq=10&limit=25",
			}),
			{
				statusCode: 200,
				body: {
					route: "session_timeline",
					params: {
						sessionId: "session_app_server",
						options: { afterEventSeq: 10, limit: 25 },
					},
				},
			},
		);

		expectJsonResponse(
			await router.handle({
				method: "GET",
				path: "/sessions/session_app_server/flow-runs/flow_run_1/timeline?limit=1000",
				query: { before_event_seq: "30", limit: "3" },
			}),
			{
				statusCode: 200,
				body: {
					route: "flow_run_timeline",
					params: {
						sessionId: "session_app_server",
						flowRunId: "flow_run_1",
						options: { beforeEventSeq: 30, limit: 3 },
					},
				},
			},
		);
	});

	it("passes actual Turn page boundaries together with the exact conversation scope", async () => {
		const calls: HttpReadRouteCall[] = [];
		const router = createAppServerHttpReadRouter(createContext(), {
			facades: createRecordingReadFacades(calls),
		});
		await router.handle({ method: "GET",
			path: "/sessions/session_app_server/conversations/conversation_1?paging=actual&turn_limit=4&before_turn_ordinal=12&scope=node_run&node_run_id=node_1",
		});
		expect(calls[0]?.params).toMatchObject({ sessionId: "session_app_server", conversationId: "conversation_1",
			options: { turnPagingMode: "actual", turnLimit: 4, beforeTurnOrdinal: 12,
				transcriptScope: { kind: "node_run", nodeRunId: "node_1" } } });
	});

	it("lets scope=root outrank node_run_id without passing a scope, and does not pass graph_node_id", async () => {
		const calls: HttpReadRouteCall[] = [];
		const router = createAppServerHttpReadRouter(createContext(), {
			facades: createRecordingReadFacades(calls),
		});
		await router.handle({ method: "GET", path: "/sessions/session_app_server/conversations/conversation_1?scope=root" });
		await router.handle({ method: "GET", path: "/sessions/session_app_server/conversations/conversation_1?turn_limit=4&scope=root&node_run_id=node_1" });
		await router.handle({ method: "GET", path: "/sessions/session_app_server/conversations/conversation_1?node_run_id=node_1&graph_node_id=work" });
		expect(calls.map((call) => (call.params as { options?: unknown }).options)).toEqual([
			undefined,
			{ turnLimit: 4 },
			{ transcriptScope: { kind: "node_run", nodeRunId: "node_1" } },
		]);
	});

	it("wraps current-session skeleton routes as JSON responses", async () => {
		const db = await openTempSessionDb();
		const context = {
			...createContext(),
			db,
		} as AppServerContext;

		expectJsonResponse(
			await handleAppServerHttpReadRequest(context, {
				method: "GET",
				path: "/sessions",
			}),
			{
				statusCode: 200,
				body: {
					status: "ok",
					sessions: [
						{
							session_id: "session_app_server",
						},
					],
				},
			},
		);
		const sessionList = await handleAppServerHttpReadRequest(context, {
			method: "GET",
			path: "/sessions",
		});
		expect(sessionList.body).not.toContain("project_root");
		expect(sessionList.body).not.toContain("db_path");
		expect(sessionList.body).not.toContain("/tmp/nimblings-project");

		expectJsonResponse(
			await handleAppServerHttpReadRequest(context, {
				method: "GET",
				path: "/sessions/session_other",
			}),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
				},
			},
		);
	});

	it("serves real Operation current/fixed-S/reopen and rejects malformed coordinates", async () => {
		let db = await openTempSessionDb();
		const owner = createRunningTestTurnOwner(db, "http_operation_fixed_s");
		const beforeOperation = await readLatestEventSeq(db);
		startToolInvocation(db, {
			tool_invocation_id: "operation_http_fixed_s",
			tool_id: "tool:test.fixed_s",
			direct: { turn_id: owner.turn_id, input: { request: "fixed" } },
			created_at: "2026-09-06T00:00:00.000Z",
		});
		const startingS = await readLatestEventSeq(db);
		completeToolInvocation(db, {
			tool_invocation_id: "operation_http_fixed_s",
			outcome: "success",
			result: { fixed: true },
			terminal_at: "2026-09-06T00:00:01.000Z",
		});

		const request = (path: string) =>
			handleAppServerHttpReadRequest(realContext(db), {
				method: "GET",
				path,
			});
		expectJsonResponse(
			await request(
				`/sessions/${db.session.session_id}/operations/operation_http_fixed_s?snapshot_event_seq=${beforeOperation}`,
			),
			{ statusCode: 404, body: { status: "not_found" } },
		);
		const fixed = await request(
			`/sessions/${db.session.session_id}/operations/operation_http_fixed_s?snapshot_event_seq=${startingS}`,
		);
		expectJsonResponse(fixed, {
			statusCode: 200,
			body: {
				status: "ok",
				view_boundary: { kind: "event_snapshot", event_seq: startingS },
				operation: {
					operation_status: "starting",
					target_ref: { snapshot_event_seq: startingS },
				},
			},
		});
		expectJsonResponse(
			await request(
				`/sessions/${db.session.session_id}/operations/operation_http_fixed_s`,
			),
			{
				statusCode: 200,
				body: {
					status: "ok",
					view_boundary: { kind: "current_latest" },
					operation: { operation_status: "finished" },
				},
			},
		);
		for (const path of [
			`/sessions/${db.session.session_id}/operations/bad%20operation`,
			`/sessions/${db.session.session_id}/operations/operation_http_fixed_s?snapshot_event_seq=-1`,
			`/sessions/${db.session.session_id}/operations/operation_http_fixed_s?snapshot_event_seq=not-an-integer`,
		]) {
			expectJsonResponse(await request(path), {
				statusCode: 400,
				body: {
					status: "invalid_request",
					error: { code: "operation_identity_invalid" },
				},
			});
		}

		const fixedBody = JSON.parse(fixed.body);
		db = await reopenTempSessionDb(db);
		expect(
			JSON.parse(
				(
					await handleAppServerHttpReadRequest(realContext(db), {
						method: "GET",
						path: `/sessions/${db.session.session_id}/operations/operation_http_fixed_s?snapshot_event_seq=${startingS}`,
					})
				).body,
			),
		).toEqual(fixedBody);
	});

	it("delegates wrong-session and missing resource decisions to matched facades", async () => {
		const calls: Array<{ route: string; params: unknown }> = [];
		const router = createAppServerHttpReadRouter(createContext(), {
			facades: {
				getFlowRunPageRoute: (ignoredContext, params) => {
					calls.push({ route: "flow_run_page", params });
					return {
						http_status: 404,
						body: {
							status: "not_found",
							session_id: params.sessionId,
							flow_run_id: params.flowRunId,
						},
					};
				},
			},
		});

		expectJsonResponse(
			await router.handle({
				method: "GET",
				path: "/sessions/session_other/flow-runs/flow_run_missing",
			}),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					session_id: "session_other",
					flow_run_id: "flow_run_missing",
				},
			},
		);
		expect(calls).toEqual([
			{
				route: "flow_run_page",
				params: {
					sessionId: "session_other",
					flowRunId: "flow_run_missing",
				},
			},
		]);
	});

	it("returns JSON 404 for unknown routes and JSON 405 for unsupported methods", async () => {
		const router = createAppServerHttpReadRouter(createContext(), {
			facades: createThrowingFacades(),
		});

		expectJsonResponse(
			await router.handle({
				method: "GET",
				path: "/sessions/session_app_server/unknown/preview_1",
			}),
			{
				statusCode: 404,
				body: {
					status: "not_found",
					code: "route_not_found",
					path: "/sessions/session_app_server/unknown/preview_1",
				},
			},
		);

		expectJsonResponse(
			await router.handle({
				method: "POST",
				path: "/sessions/session_app_server/flow-runs/flow_run_1",
			}),
			{
				statusCode: 405,
				body: {
					status: "method_not_allowed",
					code: "method_not_allowed",
					allowed_methods: ["GET"],
				},
			},
		);
	});

	it("does not claim the graph preview confirm mutation path as a read path", () => {
		expect(
			isAppServerHttpReadPath([
				"sessions",
				"session_app_server",
				"graph-previews",
				"confirm",
			]),
		).toBe(false);
	});
});

function expectJsonResponse(
	response: {
		statusCode: number;
		headers: Record<string, string>;
		body: string;
	},
	expected: { statusCode: number; body: Record<string, unknown> },
): void {
	expect(response).toMatchObject({
		statusCode: expected.statusCode,
		headers: { "content-type": "application/json" },
	});
	expect(JSON.parse(response.body)).toMatchObject(expected.body);
}

function createContext(): AppServerContext {
	return {
		sessionId: "session_app_server",
		projectRoot: "/tmp/nimblings-project",
		db: {
			session: {
				session_id: "session_app_server",
				project_root: "/tmp/nimblings-project",
				db_path: resolveSessionDbRef({ project_root: "/tmp/nimblings-project", session_id: "session_app_server" }).db_path,
			},
		},
	} as AppServerContext;
}

function realContext(db: SessionDbHandle): AppServerContext {
	return {
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
	} as AppServerContext;
}

function createThrowingFacades(): AppServerReadRouteFacades {
	const route = () => {
		throw new Error("unexpected facade dispatch");
	};
	return {
		getReopenHandBackPreviewRoute: route,
		getConversationModelSelectionRoute: route,
		getConversationSteersRoute:route,
		getInputDeliveryRoute: route,
 getQueuePageRoute: route,
		getQueueEditRoute: route,
		getSessionReopenReportsRoute: route,
		getSessionListRoute: route,
		getArchivedItemsRoute: route,
		getSessionPageRoute: route,
		getSessionAttachmentListRoute: route,
		getElementTreeRoute: route,
		getElementPageRoute: route,
		getGraphVersionPageRoute: route,
		getGraphPreviewRoute: route,
		getGraphVariableDetailRoute: route,
		getTypeScriptSourceDetailRoute: route,
		getFlowRunSummaryRoute: route,
		getFlowRunPageRoute: route,
		getOperationDetailRoute: route,
		getArtifactDetailRoute: route,
		getCommandDetailRoute: route,
		getShellLiveOutputSnapshotRoute: route,
		getSessionTimelineRoute: route,
		getFlowRunTimelineRoute: route,
		getConversationPageRoute: route,
		getConversationTurnPageRoute: route,
		getMessageDetailRoute: route,
		getMcpRuntimeCatalogRoute: route,
		getSessionProcessesRoute: route,
		getSessionStopPreviewRoute: route,
		getTeammateListRoute: route,
		getTeammateDetailRoute: route,
		getSkillCatalogPageRoute: route,
		getSkillCatalogEntryPageRoute: route,
		getSkillCatalogResourcePageRoute: route,
	};
}
