import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { createGraphWithSnapshot, TimelineReadError } from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const AT = "2026-09-04T13:00:00.000Z";
const BODY_SECRET = "HTTP_SESSION_TIMELINE_BODY_SECRET";

describe("server Node HTTP Session timeline read route", () => {
	it("serves one fixed-S normalized page and rejects unsafe requests without body leakage", async () => {
		const db = await openTempSessionDb();
		createGraph(db, "first", BODY_SECRET);
		const listener = await listenAppServerNodeHttpServer({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext);
		reportListener(listener.port);

		try {
			const first = await fetchJson(
				`${listener.url}/sessions/${db.session.session_id}/timeline?after_event_seq=0&limit=1`,
			);
			const body = requiredObject(first.body);
			const snapshotEventSeq = requiredNumber(body.snapshot_event_seq);
			const firstItems = requiredArray(body.items);
			const firstEventSeq = requiredNumber(
				requiredObject(firstItems[0]).event_seq,
			);
			expect(first).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					session_id: db.session.session_id,
					target: { kind: "session", session_id: db.session.session_id },
					items: [
						expect.objectContaining({
							event_seq: 1,
							event_type: "graph.created",
							title: "Graph created",
						}),
					],
					has_older: false,
					has_newer: true,
				},
			});
			createGraph(db, "after_capture", "S_PLUS_ONE_BODY_SECRET");
			const rest = await fetchJson(
				`${listener.url}/sessions/${db.session.session_id}/timeline?after_event_seq=${firstEventSeq}&snapshot_event_seq=${snapshotEventSeq}&limit=100`,
			);
			expect(rest).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					snapshot_event_seq: snapshotEventSeq,
					has_newer: false,
				},
			});
			const restBody = requiredObject(rest.body);
			expect(
				requiredArray(restBody.items).every(
					(item) =>
						requiredNumber(requiredObject(item).event_seq) <= snapshotEventSeq,
				),
			).toBe(true);
			const cappedLimit = await fetchJson(
				`${listener.url}/sessions/${db.session.session_id}/timeline?limit=101`,
			);
			expect(cappedLimit).toMatchObject({
				statusCode: 200,
				body: { status: "ok", limit: 100 },
			});

			for (const query of [
				"after_event_seq=-1",
				"before_event_seq=1.5",
				"after_event_seq=NaN",
				"before_event_seq=9007199254740992",
				"snapshot_event_seq=9007199254740991",
				"after_event_seq=1&before_event_seq=2",
			]) {
				const invalid = await fetchJson(
					`${listener.url}/sessions/${db.session.session_id}/timeline?${query}`,
				);
				expect(invalid, query).toMatchObject({
					statusCode: 400,
					body: { status: "invalid_request" },
				});
			}
			for (const query of [
				"limit=0",
				"limit=-1",
				"limit=1.5",
				"limit=9007199254740992",
			]) {
				expect(
					await fetchJson(
						`${listener.url}/sessions/${db.session.session_id}/timeline?${query}`,
					),
					query,
				).toMatchObject({
					statusCode: 400,
					body: {
						status: "invalid_request",
						code: "timeline_invalid_limit",
						message: "Timeline limit must be a positive safe integer.",
					},
				});
			}

			const wrongSession = await fetchJson(
				`${listener.url}/sessions/session_other/timeline?limit=10`,
			);
			expect(wrongSession).toMatchObject({
				statusCode: 404,
				body: { status: "not_found", session_id: "session_other" },
			});

			const inconsistentListener = await listenAppServerNodeHttpServer({
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db: {
					...db,
					transaction: () => {
						throw new TimelineReadError(
							"timeline_flow_run_not_found",
							"PRIVATE_OWNER_ID_MUST_NOT_LEAK",
						);
					},
				},
			} as unknown as AppServerContext);
			reportListener(inconsistentListener.port);
			try {
				const inconsistent = await fetchJson(
					`${inconsistentListener.url}/sessions/${db.session.session_id}/timeline`,
				);
				expect(inconsistent).toMatchObject({
					statusCode: 500,
					body: {
						status: "error",
						code: "internal_server_error",
						message: "Timeline materialization failed.",
					},
				});
				expect(JSON.stringify(inconsistent)).not.toContain(
					"PRIVATE_OWNER_ID_MUST_NOT_LEAK",
				);
			} finally {
				await inconsistentListener.close();
				expect(inconsistentListener.server.listening).toBe(false);
			}

			const serialized = JSON.stringify([first.body, rest.body, wrongSession.body]);
			for (const forbidden of [
				BODY_SECRET,
				"S_PLUS_ONE_BODY_SECRET",
				"payload",
				"event_id",
			]) {
				expect(serialized).not.toContain(forbidden);
			}
		} finally {
			await listener.close();
			expect(listener.server.listening).toBe(false);
		}
	});
});

function createGraph(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	suffix: string,
	label: string,
): void {
	const graph = createGraphFixtureBuilder()
		.start()
		.typeScriptNode("typescript", { label, code: "return 1" })
		.end()
		.edge("start_typescript", "start", "typescript")
		.edge("typescript_end", "typescript", "end")
		.build();
	createGraphWithSnapshot(db, {
		graph_id: `graph_http_session_${suffix}`,
		graph_snapshot_id: `snapshot_http_session_${suffix}`,
		graph_json: graphSnapshotDocument(graphPayloadFixture(graph)),
		created_at: AT,
	});
}

function reportListener(port: number): void {
	if (process.env.PHASE4C_REPORT_LISTENER === "1") {
		console.info(`[phase4c-http-listener] pid=${process.pid} port=${port}`);
	}
}

async function fetchJson(url: string): Promise<{
	statusCode: number;
	body: unknown;
}> {
	const response = await fetch(url);
	return { statusCode: response.status, body: await response.json() };
}

function requiredObject(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("Expected an object response.");
	}
	return value as Record<string, unknown>;
}

function requiredArray(value: unknown): unknown[] {
	if (!Array.isArray(value)) throw new Error("Expected an array response.");
	return value;
}

function requiredNumber(value: unknown): number {
	if (typeof value !== "number") throw new Error("Expected a numeric response.");
	return value;
}
