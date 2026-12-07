import { describe, expect, it } from "vitest";

import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import {
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	readLatestEventSeq,
	markFlowRunRunning,
	TimelineReadError,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

const AT = "2026-09-04T13:30:00.000Z";
const BODY_SECRET = "HTTP_FLOW_TIMELINE_BODY_SECRET";

describe("server Node HTTP FlowRun timeline read route", () => {
	it("isolates one Flow and keeps later pages on the first durable boundary", async () => {
		const db = await openTempSessionDb();
		const snapshotId = createGraph(db);
		createFlowRun(db, {
			flow_run_id: "flow_http_a",
			graph_snapshot_id: snapshotId,
			created_at: AT,
		});
		markFlowRunRunning(db, "flow_http_a", AT);
		terminalizeFlowRun(db, {
			flow_run_id: "flow_http_a",
			status: "succeeded",
			terminal_at: AT,
		});
		const beforeFlowB = await readLatestEventSeq(db);
		createFlowRun(db, {
			flow_run_id: "flow_http_b",
			graph_snapshot_id: snapshotId,
			created_at: AT,
		});
		markFlowRunRunning(db, "flow_http_b", AT);
		createNodeRun(db, {
			node_run_id: "node_http_b_1",
			flow_run_id: "flow_http_b",
			graph_node_id: "typescript",
			attempt: 1,
			status: "ready",
			created_at: AT,
		});

		const listener = await listenAppServerNodeHttpServer({
			sessionId: db.session.session_id,
			projectRoot: db.session.project_root,
			db,
		} as AppServerContext);
		reportListener(listener.port);
		try {
			const baseUrl = `${listener.url}/sessions/${db.session.session_id}/flow-runs/flow_http_b/timeline`;
			const first = await fetchJson(`${baseUrl}?after_event_seq=0&limit=1`);
			const firstBody = requiredObject(structuredClone(first.body));
			const snapshotEventSeq = requiredNumber(firstBody.snapshot_event_seq);
			const firstEventSeq = requiredNumber(
				requiredObject(requiredArray(firstBody.items)[0]).event_seq,
			);
			expect(first).toMatchObject({
				statusCode: 200,
				body: {
					status: "ok",
					target: {
						kind: "flow_run",
						session_id: db.session.session_id,
						flow_run_id: "flow_http_b",
					},
					items: [
						expect.objectContaining({ event_type: "flow_run.created" }),
					],
					has_newer: true,
				},
			});
			createNodeRun(db, {
				node_run_id: "node_http_b_after_capture",
				flow_run_id: "flow_http_b",
				graph_node_id: "typescript_after",
				attempt: 1,
				status: "ready",
				created_at: AT,
			});
			const rest = await fetchJson(
				`${baseUrl}?after_event_seq=${firstEventSeq}&snapshot_event_seq=${snapshotEventSeq}&limit=100`,
			);
			expect(rest).toMatchObject({
				statusCode: 200,
				body: { status: "ok", snapshot_event_seq: snapshotEventSeq },
			});
			const allItems = [
				...requiredArray(firstBody.items),
				...requiredArray(requiredObject(rest.body).items),
			].map(requiredObject);
			expect(
				allItems.map((item) => requiredString(item.event_type)),
			).toEqual(["flow_run.created", "flow_run.running", "node_run.ready"]);
			expect(
				new Set(
					allItems.map(
						(item) => requiredObject(item.ancestry).flow_run_id,
					),
				),
			).toEqual(new Set(["flow_http_b"]));
			expect(JSON.stringify(allItems)).not.toContain("flow_http_a");
			expect(JSON.stringify(allItems)).not.toContain("node_http_b_after_capture");

			for (const request of [
				`${listener.url}/sessions/session_other/flow-runs/flow_http_b/timeline`,
				`${listener.url}/sessions/${db.session.session_id}/flow-runs/flow_missing/timeline`,
			]) {
				expect(await fetchJson(request)).toMatchObject({
					statusCode: 404,
					body: { status: "not_found" },
				});
			}
			const notYetCreated = await fetchJson(
				`${baseUrl}?snapshot_event_seq=${beforeFlowB}`,
			);
			expect(notYetCreated).toMatchObject({
				statusCode: 404,
				body: {
					status: "not_found",
					flow_run_id: "flow_http_b",
				},
			});

			const serialized = JSON.stringify([first.body, rest.body, notYetCreated.body]);
			for (const forbidden of [BODY_SECRET, "payload", "event_id"]) {
				expect(serialized).not.toContain(forbidden);
			}

			const inconsistentListener = await listenAppServerNodeHttpServer({
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				db: {
					...db,
					transaction: () => {
						throw new TimelineReadError(
							"timeline_event_owner_mismatch",
							"PRIVATE_FLOW_OWNER_MUST_NOT_LEAK",
						);
					},
				},
			} as unknown as AppServerContext);
			reportListener(inconsistentListener.port);
			try {
				const inconsistent = await fetchJson(
					`${inconsistentListener.url}/sessions/${db.session.session_id}/flow-runs/flow_http_b/timeline`,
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
					"PRIVATE_FLOW_OWNER_MUST_NOT_LEAK",
				);
			} finally {
				await inconsistentListener.close();
				expect(inconsistentListener.server.listening).toBe(false);
			}
		} finally {
			await listener.close();
			expect(listener.server.listening).toBe(false);
		}
	});
});

function createGraph(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
): string {
	const graph = createGraphFixtureBuilder()
		.start()
		.typeScriptNode("typescript", { label: BODY_SECRET, code: "return 1" })
		.typeScriptNode("typescript_after", {
			label: "After capture",
			code: "return 2",
		})
		.end()
		.edge("start_typescript", "start", "typescript")
		.edge("typescript_after", "typescript", "typescript_after")
		.edge("typescript_end", "typescript_after", "end")
		.build();
	const stored = createGraphWithSnapshot(db, {
		graph_id: "graph_http_flow",
		graph_snapshot_id: "snapshot_http_flow",
		graph_json: graphSnapshotDocument(graphPayloadFixture(graph)),
		created_at: AT,
	});
	return stored.graph_snapshot_id;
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

function requiredString(value: unknown): string {
	if (typeof value !== "string") throw new Error("Expected a string response.");
	return value;
}
