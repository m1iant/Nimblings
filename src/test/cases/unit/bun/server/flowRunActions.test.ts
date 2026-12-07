import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	postFlowRunRoute,
	postGraphVersionRunRoute,
} from "../../../../../server/flowRuns/flowCommandHandlers";
import { createAINodeExecutionServices } from "../../../../../execution";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createGraphWithSnapshot } from "../../../../../storage/graphs/graphSnapshotWriter";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import type { SessionDbHandle } from "../../../../../storage/types";
import type { SqliteParams } from "../../../../../storage/sqlite/driverTypes";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";

const handles: SessionDbHandle[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("FlowRun AppServer production routes", () => {
	it("converges selected FlowRun onto normalized Command, FlowRun, scheduler, and terminal facts", async () => {
		const db = await freshDb("app_graph_selected");
		createGraphWithSnapshot(db, {
			graph_id: "graph_selected_route",
			graph_snapshot_id: "snapshot_selected_route",
			graph_json: structuralGraph("selected route"),
		});
		createGraphWithSnapshot(db, {
			graph_id: "graph_selected_route_other",
			graph_snapshot_id: "snapshot_selected_route_other",
			graph_json: structuralGraph("selected route other"),
		});
		const context = createContext(db, "selected");

		const response = await postFlowRunRoute(
			context,
			{ sessionId: context.sessionId },
			flowRunBody("client_selected_route", "graph_selected_route"),
		);

		expect(response).toMatchObject({
			http_status: 200,
			body: {
				status: "accepted",
				command_type: "graph.run",
				target_ref: { kind: "flow_run", flow_run_id: expect.any(String) },
				read_model_hint: { kind: "flow_run_page" },
			},
		});
		expect(
			one<{
				command_type: string;
				status: string;
				target_graph_id: string;
				target_graph_snapshot_id: string | null;
				applied_flow_run_id: string;
			}>(
				db,
				`SELECT command_type, status, target_graph_id,
				        target_graph_snapshot_id, applied_flow_run_id
				 FROM commands WHERE client_command_id=?`,
				"client_selected_route",
			),
		).toEqual({
			command_type: "graph.run",
			status: "applied",
			target_graph_id: "graph_selected_route",
			target_graph_snapshot_id: null,
			applied_flow_run_id: expect.any(String),
		});
		expect(
			one<{ graph_snapshot_id: string; status: string }>(
				db,
				"SELECT graph_snapshot_id, status FROM flow_runs",
			),
		).toEqual({
			graph_snapshot_id: "snapshot_selected_route",
			status: "succeeded",
		});
		expect(count(db, "node_runs")).toBe(2);
		expect(
			all<{ event_type: string }>(
				db,
				"SELECT event_type FROM events ORDER BY event_seq",
			).map((row) => row.event_type),
		).toEqual(
			expect.arrayContaining([
				"command.applied",
				"flow_run.running",
				"node_run.running",
				"node_run.terminal",
				"flow_run.terminal",
			]),
		);
		expect(
			one<{ total: number }>(
				db,
				"SELECT COUNT(*) AS total FROM sqlite_master WHERE type='table' AND name='graph_run_actions'",
			),
		).toEqual({ total: 0 });

		const retried = await postFlowRunRoute(
			context,
			{ sessionId: context.sessionId },
			flowRunBody("client_selected_route", "graph_selected_route"),
		);
		expect(retried).toMatchObject({
			http_status: 200,
			body: {
				status: "already_applied",
				current_ref: { kind: "flow_run", flow_run_id: expect.any(String) },
			},
		});
		expect(count(db, "commands")).toBe(1);
		expect(count(db, "flow_runs")).toBe(1);
		expect(count(db, "node_runs")).toBe(2);

		const conflict = await postFlowRunRoute(
			context,
			{ sessionId: context.sessionId },
			flowRunBody("client_selected_route", "graph_selected_route_other"),
		);
		expect(conflict).toMatchObject({
			http_status: 200,
			body: {
				status: "command_conflict",
				existing_command_id: expect.any(String),
				reason: "request_hash_mismatch",
			},
		});
		expect(count(db, "commands")).toBe(1);
		expect(count(db, "flow_runs")).toBe(1);
		expect(count(db, "node_runs")).toBe(2);
		assertIntegrity(db);
	});

	it("rejects a cross-Graph exact route before Command mutation, then runs the owned immutable Snapshot", async () => {
		const db = await freshDb("app_graph_exact");
		createGraphWithSnapshot(db, {
			graph_id: "graph_exact_a",
			graph_snapshot_id: "snapshot_exact_a",
			graph_json: structuralGraph("exact A"),
		});
		createGraphWithSnapshot(db, {
			graph_id: "graph_exact_b",
			graph_snapshot_id: "snapshot_exact_b",
			graph_json: structuralGraph("exact B"),
		});
		const context = createContext(db, "exact");
		const beforeCommands = count(db, "commands");

		const rejected = await postGraphVersionRunRoute(
			context,
			{
				sessionId: context.sessionId,
				graphVersionId: "snapshot_exact_a",
			},
			exactRunBody("client_cross_route", "graph_exact_b"),
		);

		expect(rejected).toMatchObject({
			http_status: 200,
			body: {
				status: "failed",
				command_type: "graph.run",
				error: { message: expect.stringContaining("does not belong") },
			},
		});
		expect(count(db, "commands")).toBe(beforeCommands);
		expect(count(db, "flow_runs")).toBe(0);

		const accepted = await postGraphVersionRunRoute(
			context,
			{
				sessionId: context.sessionId,
				graphVersionId: "snapshot_exact_a",
			},
			exactRunBody("client_exact_route", "graph_exact_a"),
		);

		expect(accepted).toMatchObject({
			http_status: 200,
			body: {
				status: "accepted",
				command_type: "graph.run",
				target_ref: { kind: "flow_run", flow_run_id: expect.any(String) },
			},
		});
		expect(
			one<{
				target_graph_id: string;
				target_graph_snapshot_id: string;
				status: string;
			}>(
				db,
				`SELECT target_graph_id, target_graph_snapshot_id, status
				 FROM commands WHERE client_command_id='client_exact_route'`,
			),
		).toEqual({
			target_graph_id: "graph_exact_a",
			target_graph_snapshot_id: "snapshot_exact_a",
			status: "applied",
		});
		expect(
			one<{ graph_snapshot_id: string; status: string }>(
				db,
				"SELECT graph_snapshot_id, status FROM flow_runs",
			),
		).toEqual({ graph_snapshot_id: "snapshot_exact_a", status: "succeeded" });
		assertIntegrity(db);
	});
});

async function freshDb(name: string): Promise<SessionDbHandle> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase2c-app-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: name,
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return opened.db;
}

function createContext(db: SessionDbHandle, name: string): AppServerContext {
	const clock = createDeterministicClock({
		now: "2026-08-31T09:00:00.000Z",
		step_ms: 1,
	});
	const services = createAINodeExecutionServices({
		db,
		ids: createDeterministicIdSource(`phase2c-app-${name}`),
		now: () => clock.tick(),
		model: { provider_id: "fake", model_id: "deterministic" },
		adapter: new FakeProviderAdapter(),
	});
	return {
		sessionId: db.session.session_id,
		db,
		flowRunService: services.flowRunService,
		flowRuntimeService: services.flowRuntimeService,
		executionControlService: services.executionControlService,
	};
}

function structuralGraph(label: string) {
	return graphSnapshotDocument(
		graphPayloadFixture(
			createGraphFixtureBuilder()
				.start("start", label)
				.end("end")
				.edge("edge_start_end", "start", "end")
				.build(),
		),
		{ name: label },
	);
}

function flowRunBody(clientCommandId: string, graphId: string) {
	return {
		client_command_id: clientCommandId,
		payload: {
			conversation_id: "conversation_graph_route",
			graph_id: graphId,
			requested_by: {
				actor_id: "actor_captain",
				conversation_id: "conversation_graph_route",
			},
		},
	};
}

function exactRunBody(clientCommandId: string, graphId: string) {
	return {
		client_command_id: clientCommandId,
		payload: {
			graph_id: graphId,
			requested_by: { actor_id: "actor_captain" },
		},
	};
}

function one<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for ${sql}`);
	return row;
}

function all<T>(
	db: SessionDbHandle,
	sql: string,
	...params: SqliteParams[]
): T[] {
	return db.sqlite.prepare(sql).all(...params) as T[];
}

function count(db: SessionDbHandle, table: string): number {
	return one<{ total: number }>(db, `SELECT COUNT(*) AS total FROM ${table}`)
		.total;
}

function assertIntegrity(db: SessionDbHandle): void {
	expect(
		one<{ integrity_check: string }>(db, "PRAGMA integrity_check"),
	).toEqual({
		integrity_check: "ok",
	});
	expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
}
