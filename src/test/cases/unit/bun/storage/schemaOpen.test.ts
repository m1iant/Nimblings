import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import {
	closeSessionDb,
	openSessionDb,
	resolveSessionDbRef,
	type SessionDbHandle,
} from "../../../../../storage";
import type {
	OpenSessionDbInput,
} from "../../../../../storage/types";
import type {
	SqliteDatabase,
} from "../../../../../storage/sqlite/driverTypes";
import {
	SESSION_SCHEMA_SQL,
	PRODUCT_TABLE_NAMES,
} from "../../../../../storage/sqlite/schema/schema";
import { installOrValidateSchema } from "../../../../../storage/sqlite/schema/schemaInstaller";

const roots: string[] = [];
const handles: SessionDbHandle[] = [];
const at = "2026-08-30T00:00:00.000Z";

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

describe("fresh Session schema and open boundary", () => {
	it("rejects databases with incompatible metadata or schema objects and leaves them unmodified", () => {
		const db = new Database(":memory:", { strict: true });
		try {
			db.exec("PRAGMA foreign_keys = ON");
			db.exec("PRAGMA recursive_triggers = ON");
			db.exec(SESSION_SCHEMA_SQL);
			db.exec("ALTER TABLE storage_metadata ADD COLUMN obsolete_marker TEXT");
			db.prepare("INSERT INTO storage_metadata (session_id, created_at, obsolete_marker) VALUES (?, ?, ?)").run("session_old", at, "legacy");
			db.prepare("INSERT INTO actors (actor_id, actor_kind, lifecycle, created_at, updated_at) VALUES ('actor_captain', 'captain', 'active', ?, ?)").run(at, at);
			expect(() => installOrValidateSchema(db as unknown as SqliteDatabase, "session_old", at)).toThrow("do not exactly match");
			expect(db.prepare("SELECT obsolete_marker FROM storage_metadata").get()).toEqual({ obsolete_marker: "legacy" });
			expect(db.prepare("SELECT actor_id FROM actors").all()).toEqual([{ actor_id: "actor_captain" }]);
		} finally { db.close(); }
		const drifted = new Database(":memory:", { strict: true });
		try {
			drifted.exec(SESSION_SCHEMA_SQL.replace("CREATE TRIGGER storage_metadata_no_delete", "CREATE TRIGGER storage_metadata_no_delete_renamed"));
			drifted.prepare("INSERT INTO storage_metadata (session_id, created_at) VALUES (?, ?)").run("session_drift", at);
			expect(() => installOrValidateSchema(drifted as unknown as SqliteDatabase, "session_drift", at)).toThrow("session_schema_rejected");
		} finally { drifted.close(); }
	});
	it("admits stored reasoning items inside a Model response range and still rejects other system Items", () => {
		const db = runtimeDb();
		insertModelCall(db, "model_reasoning", "turn_captain", 1);
		insertProducedItem(db, "reasoning_1", "turn_captain", 2, "system",
			'{"kind":"reasoning","provider_item_id":"rs_1","summary":["Plan"],"encrypted_content":"enc","provider_id":"provider","model_id":"model"}');
		insertProducedItem(db, "call_after_reasoning", "turn_captain", 3, "tool_call");
		insertProducedItem(db, "message_1", "turn_captain", 4, "assistant_output");
		setModelResponse(db, "model_reasoning", "reasoning_1", "message_1");
		insertModelCall(db, "model_note", "turn_captain", 2);
		insertProducedItem(db, "note_1", "turn_captain", 5, "system", '{"kind":"note"}');
		expect(() => setModelResponse(db, "model_note", "note_1", "note_1")).toThrow("non-response Item kind");
		db.close();
	});
	it("creates exactly the 26 product tables and one immutable metadata row", async () => {
		const opened = await openFileSession("session_schema");
		const tableNames = rows<{ name: string }>(
			opened.sqlite,
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
		).map((row) => row.name);
		expect(tableNames).toEqual([...PRODUCT_TABLE_NAMES].sort());
		expect(tableNames).not.toContain("_storage_migrations");
		expect(
			opened.sqlite
				.prepare("SELECT session_id FROM storage_metadata")
				.get(),
		).toEqual({
			session_id: "session_schema",
		});
		expect("projection_health" in opened).toBe(false);
		expect(opened.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
			integrity_check: "ok",
		});
		expect(opened.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(() =>
			opened.sqlite
				.prepare(
					"UPDATE storage_metadata SET created_at = 'changed'",
				)
				.run(),
		).toThrow("storage_metadata is immutable");
	});

	it("reopens only the exact schema and Session identity", async () => {
		const root = tempRoot();
		const first = await openSessionDb({
			session_id: "session_exact",
			project_root: root,
			state_dir: root,
		});
		await closeSessionDb(first.db);
		const reopened = await openSessionDb({
			session_id: "session_exact",
			project_root: root,
			state_dir: root,
			create_if_missing: false,
		});
		handles.push(reopened.db);

		for (const fixture of [
			{
				id: "legacy",
				setup: (db: Database) =>
					db.exec("CREATE TABLE legacy_payload (id TEXT PRIMARY KEY)"),
			},
			{
				id: "partial",
				setup: (db: Database) =>
					db.exec(
						"CREATE TABLE storage_metadata (session_id TEXT PRIMARY KEY, created_at TEXT)",
					),
			},
		] as const) {
			const db = new Database(join(root, `${fixture.id}.sqlite`), {
				strict: true,
			});
			fixture.setup(db);
			db.close();
			await expect(
				openSessionDb({
					session_id: fixture.id,
					project_root: root,
					state_dir: root,
					create_if_missing: false,
				}),
			).rejects.toMatchObject({ code: "session_schema_rejected" });
		}

		createRawContractDb(
			join(root, "wrong_session.sqlite"),
			"another_session",
		);
		await expect(
			openSessionDb({
				session_id: "wrong_session",
				project_root: root,
				state_dir: root,
				create_if_missing: false,
			}),
		).rejects.toMatchObject({ code: "session_schema_rejected" });

		const extraPath = join(root, "extra.sqlite");
		createRawContractDb(extraPath, "extra");
		const extra = new Database(extraPath, { strict: true });
		extra.exec("CREATE TABLE extra_table (id TEXT PRIMARY KEY) STRICT");
		extra.close();
		await expect(
			openSessionDb({
				session_id: "extra",
				project_root: root,
				state_dir: root,
				create_if_missing: false,
			}),
		).rejects.toMatchObject({ code: "session_schema_rejected" });
	});

	it("rejects a sqlite_sequence-only database and exposes no rebuild compatibility input", async () => {
		const compatibilityInputWasRemoved: "auto_rebuild_small_sessions" extends keyof OpenSessionDbInput
			? false
			: true = true;
		expect(compatibilityInputWasRemoved).toBe(true);

		const root = tempRoot();
		const path = join(root, "sqlite_sequence.sqlite");
		const db = new Database(path, { strict: true });
		db.exec("CREATE TABLE disposable (id INTEGER PRIMARY KEY AUTOINCREMENT)");
		db.exec("DROP TABLE disposable");
		expect(
			db.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
			).all(),
		).toEqual([{ name: "sqlite_sequence" }]);
		db.close();

		await expect(
			openSessionDb({
				session_id: "sqlite_sequence",
				project_root: root,
				state_dir: root,
				create_if_missing: false,
			}),
		).rejects.toMatchObject({ code: "session_schema_rejected" });
	});

	it("uses normalized durable Session IDs and refuses case-variant aliases", async () => {
		const root = tempRoot();
		for (const invalid of [
			"Session",
			"slash/id",
			"colon:id",
			"%2f",
			"_leading",
		] as const) {
			await expect(
				openSessionDb({
					session_id: invalid,
					project_root: root,
					state_dir: root,
				}),
			).rejects.toMatchObject({ code: "invalid_durable_session_id" });
		}

		const ref = resolveSessionDbRef({
			session_id: "session.path-1",
			project_root: join(root, "nested", ".."),
			state_dir: "state/../state",
		});
		expect(ref.db_path).toBe(resolve(root, "state", "session.path-1.sqlite"));
		expect(ref.session_id).toBe("session.path-1");

		writeFileSync(join(root, "Session_case.sqlite"), "");
		await expect(
			openSessionDb({
				session_id: "session_case",
				project_root: root,
				state_dir: root,
			}),
		).rejects.toMatchObject({ code: "session_path_identity_conflict" });
	});

	it("excludes a second file owner until the first handle closes", async () => {
		const root = tempRoot();
		const first = await openSessionDb({
			session_id: "session_lock",
			project_root: root,
			state_dir: root,
		});
		await expect(
			openSessionDb({
				session_id: "session_lock",
				project_root: root,
				state_dir: root,
			}),
		).rejects.toMatchObject({ code: "session_db_locked" });
		await closeSessionDb(first.db);
		const successor = await openSessionDb({
			session_id: "session_lock",
			project_root: root,
			state_dir: root,
			create_if_missing: false,
		});
		handles.push(successor.db);
	});
});

describe("fresh schema constraints", () => {
	it("creates a Graph and its first selected Snapshot through deferred circular FKs", () => {
		const db = memoryDb();
		seedGraph(db, "graph", "snapshot", 1);
		expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		expect(
			db.prepare("SELECT graph_id, selected_snapshot_id FROM graphs").get(),
		).toEqual({ graph_id: "graph", selected_snapshot_id: "snapshot" });
		expect(() =>
			db
				.prepare("UPDATE graph_snapshots SET graph_json = '{\"changed\":true}'")
				.run(),
		).toThrow("GraphSnapshot is immutable");
		db.close();
	});

	it("enforces child-first exact-one Operation subtypes and terminal child cardinality", () => {
		const db = runtimeDb();
		expect(() => insertOperationParent(db, "bare", "tool")).toThrow(
			"exactly one concrete child",
		);

		expect(() =>
			transaction(db, () => {
				insertDirectToolChild(db, "wrong_kind", "node_pending");
				insertOperationParent(db, "wrong_kind", "model");
			}),
		).toThrow("kind does not match");

		expect(() =>
			transaction(db, () => {
				insertDirectToolChild(db, "multi", "node_pending");
				db.prepare(
					"INSERT INTO typescript_executions (typescript_execution_id, node_run_id, input_json) VALUES ('multi', 'node_ts', '{}')",
				).run();
				insertOperationParent(db, "multi", "tool");
			}),
		).toThrow("exactly one concrete child");

		transaction(db, () => {
			insertDirectToolChild(db, "tool_valid", "node_pending");
			insertOperationParent(db, "tool_valid", "tool");
		});
		expect(() => terminalizeOperation(db, "tool_valid", "success")).toThrow(
			"ToolInvocation terminal content",
		);
		db.prepare(
			"UPDATE tool_invocations SET result_json = '{\"ok\":true}' WHERE tool_invocation_id = 'tool_valid'",
		).run();
		terminalizeOperation(db, "tool_valid", "success");
		expect(() =>
			db
				.prepare(
					"UPDATE operations SET updated_at = terminal_at WHERE operation_id = 'tool_valid'",
				)
				.run(),
		).toThrow("terminal Operation is immutable");
		db.close();
	});

	it("enforces concrete terminal content for Model, TypeScript, and managed Shell children", () => {
		const db = runtimeDb();
		transaction(db, () => {
			db.prepare(`
				INSERT INTO model_calls (
				  model_call_id, turn_id, call_ordinal, provider_id, model_id
				) VALUES ('model', 'turn_captain', 1, 'provider', 'model')
			`).run();
			insertOperationParent(db, "model", "model");
		});
		db.prepare(`
			INSERT INTO conversation_items (
			  item_id, conversation_id, item_ordinal, item_kind, text_body,
			  producer_turn_id, created_at
			) VALUES ('assistant', 'conversation_captain', 2, 'assistant_output', 'done',
			  'turn_captain', ?)
		`).run(at);
		db.prepare(
			"UPDATE model_calls SET response_first_item_id = 'assistant', response_last_item_id = 'assistant' WHERE model_call_id = 'model'",
		).run();
		terminalizeOperation(db, "model", "success");

		transaction(db, () => {
			db.prepare(
				"INSERT INTO typescript_executions (typescript_execution_id, node_run_id, input_json) VALUES ('typescript', 'node_ts', '{}')",
			).run();
			insertOperationParent(db, "typescript", "typescript");
		});
		expect(() => terminalizeOperation(db, "typescript", "success")).toThrow(
			"TypeScript terminal content",
		);
		db.prepare(
			"UPDATE typescript_executions SET result_json = 'null' WHERE typescript_execution_id = 'typescript'",
		).run();
		terminalizeOperation(db, "typescript", "success");

		transaction(db, () => {
			insertDirectToolChild(
				db,
				"launcher_cardinality",
				"node_pending",
				"tool:shell.exec",
			);
			insertOperationParent(db, "launcher_cardinality", "tool");
		});
		db.prepare(
			"UPDATE tool_invocations SET result_json = '{\"process_ref\":\"shell_cardinality\"}' WHERE tool_invocation_id = 'launcher_cardinality'",
		).run();
		terminalizeOperation(db, "launcher_cardinality", "success");
		transaction(db, () => {
			db.prepare(`
				INSERT INTO shell_processes (
				  process_ref, origin_tool_invocation_id, command,
				  stdout_bytes, stderr_bytes, stdout_truncated, stderr_truncated
				) VALUES ('shell_cardinality', 'launcher_cardinality', 'true', 0, 0, 0, 0)
			`).run();
			insertOperationParent(db, "shell_cardinality", "shell");
		});
		expect(() =>
			terminalizeOperation(db, "shell_cardinality", "success"),
		).toThrow("ShellProcess terminal content");
		db.prepare(
			"UPDATE shell_processes SET exit_code = 0, timed_out = 0 WHERE process_ref = 'shell_cardinality'",
		).run();
		terminalizeOperation(db, "shell_cardinality", "success");
		db.close();
	});

	it("admits the twelve live Command types in their thirteen normalized selector shapes", () => {
		const shapes = commandShapes();
		expect(shapes).toHaveLength(13);
		expect(new Set(shapes.map((shape) => shape.command_type)).size).toBe(12);
		for (const [index, shape] of shapes.entries()) {
			const db = commandFixtureDb(shape);
			commitNormalizedCommandShape(db, shape, index);
			expect(
				db.prepare("SELECT command_type FROM commands WHERE command_id = ?")
					.get(`command_${index}`),
			).toEqual({ command_type: shape.command_type });
			db.close();
		}

		const queueableShapes = shapes.filter(
			(shape) =>
				shape.command_type === "captain.send_message" ||
				shape.command_type === "graph.run" ||
				shape.command_type === "ainode.send_message",
		);
		for (const [index, shape] of queueableShapes.entries()) {
			for (const status of ["applied", "cancelled", "failed"] as const) {
				const db = commandFixtureDb(shape);
				expect(() =>
					insertCommand(db, {
						...shape,
						command_id: `terminal_born_${index}_${status}`,
						client_command_id: `terminal_born_client_${index}_${status}`,
						queue_seq: 100 + index,
						status,
						failure_code: status === "failed" ? "failed" : undefined,
					}),
				).toThrow("queueable Command must start queued");
				db.close();
			}
		}

		const immediateShapes = shapes.filter(
			(shape) =>
				shape.command_type !== "captain.send_message" &&
				shape.command_type !== "graph.run" &&
				shape.command_type !== "ainode.send_message",
		);
		for (const [index, shape] of immediateShapes.entries()) {
			const db = commandFixtureDb(shape);
			for (const status of ["queued", "cancelled", "failed"] as const) {
				expect(() =>
					insertCommand(db, {
						...shape,
						command_id: `impossible_${index}_${status}`,
						client_command_id: `impossible_client_${index}_${status}`,
						queue_seq: 100 + index,
						status,
						failure_code: status === "failed" ? "stale" : undefined,
					}),
				).toThrow();
			}
			db.close();
		}
	});

	it("binds selected FlowRun at application and exact Run to its named same-Graph Snapshot", () => {
		const db = memoryDb();
		seedGraph(db, "graph", "snapshot_1", 1);
		transaction(db, () => {
			db.prepare(
				"INSERT INTO graph_snapshots (graph_snapshot_id, graph_id, revision_no, graph_json, created_at) VALUES ('snapshot_2', 'graph', 2, '{}', ?)",
			).run(at);
			db.prepare(
				"UPDATE graphs SET selected_snapshot_id = 'snapshot_2', updated_at = ? WHERE graph_id = 'graph'",
			).run(at);
		});
		insertCommand(db, {
			command_id: "selected",
			client_command_id: "selected_client",
			command_type: "graph.run",
			queue_scope: "session:flow",
			queue_seq: 1,
			target_graph_id: "graph",
			status: "queued",
		});
		db.prepare(
			"INSERT INTO flow_runs (flow_run_id, graph_snapshot_id, status, created_at) VALUES ('flow_selected', 'snapshot_2', 'queued', ?)",
		).run(at);
		applyCommand(db, "selected", { applied_flow_run_id: "flow_selected" });
		db.prepare(
			"UPDATE flow_runs SET status = 'cancelled', terminal_at = ? WHERE flow_run_id = 'flow_selected'",
		).run(at);

		insertCommand(db, {
			command_id: "exact",
			client_command_id: "exact_client",
			command_type: "graph.run",
			queue_scope: "session:flow",
			queue_seq: 2,
			target_graph_id: "graph",
			target_graph_snapshot_id: "snapshot_1",
			status: "queued",
		});
		db.prepare(
			"INSERT INTO flow_runs (flow_run_id, graph_snapshot_id, status, created_at) VALUES ('flow_exact', 'snapshot_1', 'queued', ?)",
		).run(at);
		applyCommand(db, "exact", { applied_flow_run_id: "flow_exact" });
		expect(
			rows<{ flow_run_id: string; graph_snapshot_id: string }>(
				db,
				"SELECT flow_run_id, graph_snapshot_id FROM flow_runs ORDER BY flow_run_id",
			),
		).toEqual([
			{ flow_run_id: "flow_exact", graph_snapshot_id: "snapshot_1" },
			{ flow_run_id: "flow_selected", graph_snapshot_id: "snapshot_2" },
		]);
		db.close();
	});

	it("enforces one active Flow, Turn owner lanes, Teammate serialization, and Captain retry uniqueness", () => {
		const db = runtimeDb();
		expect(() =>
			db
				.prepare(
					"INSERT INTO flow_runs (flow_run_id, graph_snapshot_id, status, created_at) VALUES ('flow_other', 'snapshot', 'queued', ?)",
				)
				.run(at),
		).toThrow();

		seedActorConversation(
			db,
			"actor_teammate_1",
			"teammate",
			"teammate_same",
			"conversation_teammate_1",
		);
		seedUserItem(db, "conversation_teammate_1", "item_teammate_1", 1);
		const firstTeammateReady = readyEvent(
			db,
			"turn.ready",
			"turn",
			"turn_teammate_1",
		);
		db.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, execution_teammate_id,
			  ready_event_seq, status, turn_ordinal, created_at, started_at
			) VALUES ('turn_teammate_1', 'conversation_teammate_1', 'item_teammate_1',
			  'actor_teammate_1', 'teammate_same', ?, 'running', 1, ?, ?)
		`).run(firstTeammateReady, at, at);
		// One Teammate owns exactly one Actor (and so one Conversation) in a Session.
		expect(() =>
			seedActorConversation(
				db,
				"actor_teammate_2",
				"teammate",
				"teammate_same",
				"conversation_teammate_2",
			),
		).toThrow("UNIQUE constraint failed: actors.teammate_id");
		// The Teammate lane still admits only one running Turn, whoever executes it.
		seedActorConversation(db, "actor_lane_ordinary", "ordinary", undefined, "conversation_lane_ordinary");
		seedUserItem(db, "conversation_lane_ordinary", "item_lane_ordinary", 1);
		const ready = readyEvent(db, "turn.ready", "turn", "turn_teammate_2");
		expect(() =>
			db
				.prepare(`
				INSERT INTO turns (
				  turn_id, conversation_id, input_item_id, actor_id, execution_teammate_id,
				  ready_event_seq, status, turn_ordinal, created_at, started_at
				) VALUES ('turn_teammate_2', 'conversation_lane_ordinary', 'item_lane_ordinary',
				  'actor_lane_ordinary', 'teammate_same', ?, 'running', 1, ?, ?)
			`)
				.run(ready, at, at),
		).toThrow();

		db.prepare(
			"UPDATE turns SET status = 'interrupted', terminal_at = ? WHERE turn_id = 'turn_captain'",
		).run(at);
		const retryReady = readyEvent(db, "turn.ready", "turn", "turn_retry");
		db.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, retry_of_turn_id,
			  ready_event_seq, status, turn_ordinal, created_at
			) VALUES ('turn_retry', 'conversation_captain', 'item_captain', 'actor_captain',
			  'turn_captain', ?, 'queued', 2, ?)
		`).run(retryReady, at);
		expect(() =>
			db
				.prepare(`
				INSERT INTO turns (
				  turn_id, conversation_id, input_item_id, actor_id, retry_of_turn_id,
				  ready_event_seq, status, turn_ordinal, created_at
				) VALUES ('turn_retry_2', 'conversation_captain', 'item_captain', 'actor_captain',
				  'turn_captain', ?, 'queued', 3, ?)
			`)
				.run(retryReady, at),
		).toThrow();
		db.close();
	});

	it("allows the terminal Stop fence from every nonterminal Flow, Turn, and Node state", () => {
		for (const status of [
			"queued",
			"running",
			"pausing",
			"paused",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
		] as const) {
			const db = memoryDb();
			seedGraph(db, "graph", "snapshot", 1);
			seedFlow(db, "flow", "snapshot", status);
			db.prepare(
				"UPDATE flow_runs SET status = 'cancelled', terminal_at = ? WHERE flow_run_id = 'flow'",
			).run(at);
			expect(db.prepare("SELECT status FROM flow_runs").get()).toEqual({
				status: "cancelled",
			});
			db.close();
		}

		for (const status of [
			"queued",
			"running",
			"pausing",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
			"paused",
		] as const) {
			const db = memoryDb();
			seedActorConversation(db, "actor", "captain", undefined, "conversation");
			seedUserItem(db, "conversation", "item", 1);
			const ready = readyEvent(db, "turn.ready", "turn", "turn");
			db.prepare(`
				INSERT INTO turns (
				  turn_id, conversation_id, input_item_id, actor_id, ready_event_seq,
				  status, turn_ordinal, created_at, started_at
				) VALUES ('turn', 'conversation', 'item', 'actor', ?, ?, 1, ?, ?)
			`).run(
				ready,
				status,
				at,
				["queued", "paused"].includes(status) ? null : at,
			);
			db.prepare(
				"UPDATE turns SET status = 'cancelled', terminal_at = ? WHERE turn_id = 'turn'",
			).run(at);
			db.close();
		}

		for (const status of [
			"pending",
			"ready",
			"running",
			"waiting_input",
			"waiting_agent",
			"waiting_tool",
		] as const) {
			const db = memoryDb();
			seedGraph(db, "graph", "snapshot", 1);
			seedFlow(db, "flow", "snapshot", "running");
			seedNode(db, "flow", "node", "graph_node", 1, status);
			db.prepare(
				"UPDATE node_runs SET status = 'cancelled', terminal_at = ? WHERE node_run_id = 'node'",
			).run(at);
			db.close();
		}
	});

	it("requires a fresh exact ready Event only on Node and Turn wake edges", () => {
		const db = runtimeDb();
		seedNode(db, "flow", "node_wake", "graph_wake", 1, "pending");
		const firstNodeReady = readyEvent(
			db,
			"node_run.ready",
			"node_run",
			"node_wake",
		);
		db.prepare(
			"UPDATE node_runs SET status = 'ready', ready_event_seq = ? WHERE node_run_id = 'node_wake'",
		).run(firstNodeReady);
		db.prepare(
			"UPDATE node_runs SET status = 'running', started_at = ? WHERE node_run_id = 'node_wake'",
		).run(at);
		db.prepare(
			"UPDATE node_runs SET status = 'waiting_input' WHERE node_run_id = 'node_wake'",
		).run();
		expect(() =>
			db
				.prepare("UPDATE node_runs SET status = 'ready' WHERE node_run_id = 'node_wake'")
				.run(),
		).toThrow("fresh ready Event");
		const secondNodeReady = readyEvent(
			db,
			"node_run.ready",
			"node_run",
			"node_wake",
		);
		db.prepare(
			"UPDATE node_runs SET status = 'ready', ready_event_seq = ? WHERE node_run_id = 'node_wake'",
		).run(secondNodeReady);
		const arbitraryNodeReady = readyEvent(
			db,
			"node_run.ready",
			"node_run",
			"node_wake",
		);
		expect(() =>
			db
				.prepare(
					"UPDATE node_runs SET status = 'running', ready_event_seq = ? WHERE node_run_id = 'node_wake'",
				)
				.run(arbitraryNodeReady),
		).toThrow("changes only on a wake edge");

		db.prepare("UPDATE turns SET status = 'waiting_input' WHERE turn_id = 'turn_captain'").run();
		expect(() =>
			db.prepare("UPDATE turns SET status = 'queued' WHERE turn_id = 'turn_captain'").run(),
		).toThrow("fresh ready Event");
		const turnReady = readyEvent(db, "turn.ready", "turn", "turn_captain");
		db.prepare(
			"UPDATE turns SET status = 'queued', ready_event_seq = ? WHERE turn_id = 'turn_captain'",
		).run(turnReady);
		const arbitraryTurnReady = readyEvent(db, "turn.ready", "turn", "turn_captain");
		expect(() =>
			db
				.prepare(
					"UPDATE turns SET status = 'running', ready_event_seq = ? WHERE turn_id = 'turn_captain'",
				)
				.run(arbitraryTurnReady),
		).toThrow("changes only on a wake edge");
		db.close();
	});

	it("enforces exclusive Agent child ownership and waits for both prior round terminals", () => {
		const db = runtimeDb();
		const first = seedModelToolCall(db, "spawn_1", "turn_captain", 1, 2);
		transaction(db, () => {
			seedActorConversation(
				db,
				"actor_child",
				"ordinary",
				undefined,
				"conversation_child",
			);
			insertChildTurn(
				db,
				"child_1",
				"actor_child",
				"conversation_child",
				"turn_captain",
				1,
			);
			db.prepare(
				"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'child_1')",
			).run(first.toolInvocationId);
		});
		expect(() =>
			db.prepare(
				"UPDATE actors SET parent_actor_id = 'actor_teammate_parent' WHERE actor_id = 'actor_child'",
			).run(),
		).toThrow("parent, and Teammate are immutable");

		const busy = seedModelToolCall(db, "spawn_busy", "turn_captain", 2, 3);
		expect(() =>
			transaction(db, () => {
				insertChildTurn(
					db,
					"child_busy",
					"actor_child",
					"conversation_child",
					"turn_captain",
					2,
				);
				db.prepare(
					"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'child_busy')",
				).run(busy.toolInvocationId);
			}),
		).toThrow();
		expect(db.prepare("SELECT turn_id FROM turns WHERE turn_id = 'child_busy'").get()).toBeNull();

		db.prepare(
			"UPDATE turns SET status = 'running', started_at = ? WHERE turn_id = 'child_1'",
		).run(at);
		db.prepare(
			"UPDATE turns SET status = 'completed', terminal_at = ? WHERE turn_id = 'child_1'",
		).run(at);
		expect(() =>
			transaction(db, () => {
				insertChildTurn(
					db,
					"child_tool_busy",
					"actor_child",
					"conversation_child",
					"turn_captain",
					2,
				);
				db.prepare(
					"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'child_tool_busy')",
				).run(busy.toolInvocationId);
			}),
		).toThrow("Agent child is busy");
		expect(
			db.prepare("SELECT turn_id FROM turns WHERE turn_id = 'child_tool_busy'").get(),
		).toBeNull();

		finishModelTool(db, busy.toolInvocationId, "turn_captain", "busy_result", 4, "invalid");
		finishModelTool(db, first.toolInvocationId, "turn_captain", "first_result", 5, "success");

		seedActorConversation(
			db,
			"actor_teammate_parent",
			"teammate",
			"teammate_parent",
			"conversation_teammate_parent",
		);
		seedUserItem(db, "conversation_teammate_parent", "teammate_parent_input", 1);
		const teammateReady = readyEvent(
			db,
			"turn.ready",
			"turn",
			"turn_teammate_parent",
		);
		db.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, execution_teammate_id,
			  ready_event_seq, status, turn_ordinal, created_at, started_at
			) VALUES ('turn_teammate_parent', 'conversation_teammate_parent',
			  'teammate_parent_input', 'actor_teammate_parent', 'teammate_parent',
			  ?, 'running', 1, ?, ?)
		`).run(teammateReady, at, at);
		const crossParent = seedModelToolCall(
			db,
			"spawn_cross_parent",
			"turn_teammate_parent",
			1,
			2,
		);
		expect(() =>
			transaction(db, () => {
				insertChildTurn(
					db,
					"child_cross_parent",
					"actor_child",
					"conversation_child",
					"turn_teammate_parent",
					2,
				);
				db.prepare(
					"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'child_cross_parent')",
				).run(crossParent.toolInvocationId);
			}),
		).toThrow("exclusive real parent");

		const later = seedModelToolCall(db, "spawn_later", "turn_captain", 3, 6);
		transaction(db, () => {
			insertChildTurn(
				db,
				"child_2",
				"actor_child",
				"conversation_child",
				"turn_captain",
				2,
			);
			db.prepare(
				"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'child_2')",
			).run(later.toolInvocationId);
		});
		expect(
			db.prepare(
				"SELECT agent_spawn_id, child_turn_id FROM agent_spawns ORDER BY child_turn_id",
			).all(),
		).toEqual([
			{ agent_spawn_id: "spawn_1_tool", child_turn_id: "child_1" },
			{ agent_spawn_id: "spawn_later_tool", child_turn_id: "child_2" },
		]);
		db.close();
	});

	it("admits an ordinary Agent parent and rejects nimbling and Default parents", () => {
		for (const actorKind of ["ordinary", "nimbling"] as const) {
			const db = runtimeDb();
			const parentActorId = `actor_${actorKind}_parent`;
			const parentConversationId = `conversation_${actorKind}_parent`;
			const parentTurnId = `turn_${actorKind}_parent`;
			seedActorConversation(
				db,
				parentActorId,
				actorKind,
				undefined,
				parentConversationId,
			);
			seedUserItem(db, parentConversationId, `${actorKind}_parent_input`, 1);
			const parentReady = readyEvent(db, "turn.ready", "turn", parentTurnId);
			db.prepare(`
				INSERT INTO turns (
				  turn_id, conversation_id, input_item_id, actor_id, ready_event_seq,
				  status, turn_ordinal, created_at, started_at
				) VALUES (?, ?, ?, ?, ?, 'running', 1, ?, ?)
			`).run(
				parentTurnId,
				parentConversationId,
				`${actorKind}_parent_input`,
				parentActorId,
				parentReady,
				at,
				at,
			);
			seedActorConversationWithParent(
				db,
				`actor_${actorKind}_child`,
				parentActorId,
				`conversation_${actorKind}_child`,
			);
			const source = seedModelToolCall(
				db,
				`${actorKind}_spawn`,
				parentTurnId,
				1,
				2,
			);
			const admit = () =>
				transaction(db, () => {
					insertChildTurn(
						db,
						`${actorKind}_child_turn`,
						`actor_${actorKind}_child`,
						`conversation_${actorKind}_child`,
						parentTurnId,
						1,
					);
					db.prepare(
						"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, ?)",
					).run(source.toolInvocationId, `${actorKind}_child_turn`);
				});
			if (actorKind === "ordinary") {
				expect(admit).not.toThrow();
				expect(
					db.prepare(
						"SELECT child_turn_id FROM agent_spawns WHERE agent_spawn_id=?",
					).get(source.toolInvocationId),
				).toEqual({ child_turn_id: "ordinary_child_turn" });
			} else {
				expect(admit).toThrow("exclusive real parent");
			}
			db.close();
		}

		const defaultDb = memoryDb();
		defaultDb.prepare(`
			INSERT INTO conversations (
			  conversation_id, owner_discriminator, title, created_at
			) VALUES ('conversation_default', 'actor_default_ai_node', 'default', ?)
		`).run(at);
		seedUserItem(defaultDb, "conversation_default", "default_input", 1);
		const defaultReady = readyEvent(defaultDb, "turn.ready", "turn", "turn_default");
		defaultDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_discriminator,
			  ready_event_seq, status, turn_ordinal, created_at, started_at
			) VALUES ('turn_default', 'conversation_default', 'default_input',
			  'actor_default_ai_node', ?, 'running', 1, ?, ?)
		`).run(defaultReady, at, at);
		seedActorConversation(
			defaultDb,
			"actor_captain",
			"captain",
			undefined,
			"conversation_unused_captain",
		);
		seedActorConversation(
			defaultDb,
			"actor_default_child",
			"ordinary",
			undefined,
			"conversation_default_child",
		);
		const defaultSource = seedModelToolCall(
			defaultDb,
			"default_spawn",
			"turn_default",
			1,
			2,
		);
		expect(() =>
			transaction(defaultDb, () => {
				insertChildTurn(
					defaultDb,
					"default_child_turn",
					"actor_default_child",
					"conversation_default_child",
					"turn_default",
					1,
				);
				defaultDb.prepare(
					"INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'default_child_turn')",
				).run(defaultSource.toolInvocationId);
			}),
		).toThrow();
		defaultDb.close();
	});

	it("binds interrupted-retry Events to their exact live causes", () => {
		const db = runtimeDb();
		seedUnknownCaptainModelBoundary(db, "exact_retry_unknown", 1);
		expect(() =>
			captainRetryEvent(db, "turn.interrupted_retryable", "turn_captain"),
		).toThrow("interrupted Turn of a named Agent");
		db.prepare(
			"UPDATE turns SET status = 'interrupted', terminal_at = ? WHERE turn_id = 'turn_captain'",
		).run(at);
		const retryable = captainRetryEvent(
			db,
			"turn.interrupted_retryable",
			"turn_captain",
		);
		const retryReady = readyEvent(db, "turn.ready", "turn", "turn_retry_exact");
		db.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, retry_of_turn_id,
			  ready_event_seq, status, turn_ordinal, created_at
			) VALUES ('turn_retry_exact', 'conversation_captain', 'item_captain', 'actor_captain',
			  'turn_captain', ?, 'queued', 2, ?)
		`).run(retryReady, at);
		expect(() =>
			captainRetryEvent(
				db,
				"turn.interrupted_retried",
				"turn_captain",
				retryable,
				"missing_retry",
			),
		).toThrow("exact source and one retry child");
		const retried = captainRetryEvent(
			db,
			"turn.interrupted_retried",
			"turn_captain",
			retryable,
			"turn_retry_exact",
		);
		expect(retried).toBeGreaterThan(retryable);
		db.close();
	});

	it("rejects ambiguous Model response ranges and duplicate Tool source/result facts", () => {
		const db = runtimeDb();
		insertModelCall(db, "model_1", "turn_captain", 1);
		insertProducedItem(db, "response_1", "turn_captain", 2, "assistant_output");
		insertProducedItem(db, "call_1", "turn_captain", 3, "tool_call");
		setModelResponse(db, "model_1", "response_1", "call_1");
		terminalizeOperation(db, "model_1", "success");

		insertModelCall(db, "model_2", "turn_captain", 2);
		insertProducedItem(db, "response_2", "turn_captain", 4, "assistant_output");
		expect(() => setModelResponse(db, "model_2", "call_1", "response_2")).toThrow(
			"overlap or invert",
		);
		setModelResponse(db, "model_2", "response_2", "response_2");

		insertModelCall(db, "model_3", "turn_captain", 3);
		insertProducedItem(db, "non_response", "turn_captain", 5, "tool_result");
		expect(() =>
			setModelResponse(db, "model_3", "non_response", "non_response"),
		).toThrow("non-response Item kind");

		insertModelCall(db, "model_4", "turn_captain", 4);
		insertProducedItem(db, "later_call", "turn_captain", 8, "assistant_output");
		setModelResponse(db, "model_4", "later_call", "later_call");
		insertModelCall(db, "model_5", "turn_captain", 5);
		insertProducedItem(db, "inverted_call", "turn_captain", 7, "assistant_output");
		expect(() =>
			setModelResponse(db, "model_5", "inverted_call", "inverted_call"),
		).toThrow("overlap or invert");

		transaction(db, () => {
			db.prepare(`
				INSERT INTO tool_invocations (
				  tool_invocation_id, tool_id, source_model_call_id, source_tool_call_item_id
				) VALUES ('tool_1', 'tool:test', 'model_1', 'call_1')
			`).run();
			insertOperationParent(db, "tool_1", "tool");
		});
		expect(() =>
			transaction(db, () => {
				db.prepare(`
					INSERT INTO tool_invocations (
					  tool_invocation_id, tool_id, source_model_call_id, source_tool_call_item_id
					) VALUES ('tool_duplicate_source', 'tool:test', 'model_1', 'call_1')
				`).run();
				insertOperationParent(db, "tool_duplicate_source", "tool");
			}),
		).toThrow();

		insertModelCall(db, "model_6", "turn_captain", 6);
		insertProducedItem(db, "call_2", "turn_captain", 9, "tool_call");
		setModelResponse(db, "model_6", "call_2", "call_2");
		terminalizeOperation(db, "model_6", "success");
		transaction(db, () => {
			db.prepare(`
				INSERT INTO tool_invocations (
				  tool_invocation_id, tool_id, source_model_call_id, source_tool_call_item_id
				) VALUES ('tool_2', 'tool:test', 'model_6', 'call_2')
			`).run();
			insertOperationParent(db, "tool_2", "tool");
		});
		insertProducedItem(db, "shared_result", "turn_captain", 10, "tool_result");
		db.prepare(
			"UPDATE tool_invocations SET result_item_id = 'shared_result' WHERE tool_invocation_id = 'tool_1'",
		).run();
		expect(() =>
			db.prepare(
				"UPDATE tool_invocations SET result_item_id = 'shared_result' WHERE tool_invocation_id = 'tool_2'",
			).run(),
		).toThrow();
		db.close();
	});

	it("fences dispatch and Item publication against the owning Node and Flow", () => {
		const dispatchDb = runtimeDb();
		seedNode(dispatchDb, "flow", "node_blocked", "graph_blocked", 1, "pending");
		expect(() =>
			transaction(dispatchDb, () => {
				insertDirectToolChild(dispatchDb, "blocked_tool", "node_blocked");
				insertOperationParent(dispatchDb, "blocked_tool", "tool");
			}),
		).toThrow("runnable owner ancestry");
		expect(() =>
			transaction(dispatchDb, () => {
				dispatchDb.prepare(
					"INSERT INTO typescript_executions (typescript_execution_id, node_run_id, input_json) VALUES ('ts_blocked', 'node_blocked', '{}')",
				).run();
				insertOperationParent(dispatchDb, "ts_blocked", "typescript");
			}),
		).toThrow("runnable Node ancestry");

		seedActorConversation(
			dispatchDb,
			"actor_node",
			"ordinary",
			undefined,
			"conversation_node",
		);
		seedUserItem(dispatchDb, "conversation_node", "node_turn_input", 1);
		const nodeTurnReady = readyEvent(
			dispatchDb,
			"turn.ready",
			"turn",
			"turn_node",
		);
		dispatchDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, node_run_id,
			  ready_event_seq, status, turn_ordinal, created_at, started_at
			) VALUES ('turn_node', 'conversation_node', 'node_turn_input', 'actor_node',
			  'node_pending', ?, 'running', 1, ?, ?)
		`).run(nodeTurnReady, at, at);
		dispatchDb
			.prepare("UPDATE flow_runs SET status = 'pausing' WHERE flow_run_id = 'flow'")
			.run();
		expect(() => insertModelCall(dispatchDb, "model_paused", "turn_node", 1)).toThrow(
			"runnable Turn ancestry",
		);
		dispatchDb.close();

		const resultDb = runtimeDb();
		seedActorConversation(
			resultDb,
			"actor_result",
			"ordinary",
			undefined,
			"conversation_result",
		);
		seedUserItem(resultDb, "conversation_result", "result_input", 1);
		const resultReady = readyEvent(resultDb, "turn.ready", "turn", "turn_result");
		resultDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, node_run_id,
			  ready_event_seq, status, turn_ordinal, created_at, started_at
			) VALUES ('turn_result', 'conversation_result', 'result_input', 'actor_result',
			  'node_pending', ?, 'running', 1, ?, ?)
		`).run(resultReady, at, at);
		insertProducedItem(
			resultDb,
			"published_before_fence",
			"turn_result",
			2,
			"assistant_output",
		);
		resultDb.prepare(`
			INSERT INTO artifacts (
			  artifact_id, artifact_kind, mime, size_bytes, sha256,
			  storage_kind, inline_bytes, created_at
			) VALUES ('late_artifact', 'test', 'text/plain', 1,
			  'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
			  'inline', x'62', ?)
		`).run(at);
		resultDb.prepare(
			"UPDATE node_runs SET status = 'cancelled', terminal_at = ? WHERE node_run_id = 'node_pending'",
		).run(at);
		expect(() =>
			insertProducedItem(
				resultDb,
				"published_after_fence",
				"turn_result",
				3,
				"assistant_output",
			),
		).toThrow("producer ancestry is terminal");
		expect(() =>
			resultDb.prepare(`
				INSERT INTO artifact_links (
				  artifact_id, conversation_item_id, role, ordinal
				) VALUES ('late_artifact', 'published_before_fence', 'result', 0)
			`).run(),
		).toThrow("Artifact link ancestry is terminal");
		resultDb.close();
	});

	it("requires input.answer bytes to equal the exact successful direct or normalized model Tool result", () => {
		const shape = commandShapes().find(
			(candidate) => candidate.command_type === "input.answer",
		);
		expect(shape).toBeDefined();
		const db = commandFixtureDb(shape as CommandShape);
		expect(() =>
			transaction(db, () => {
				db.prepare(
					"UPDATE tool_invocations SET result_json = '{\"answer\":2}' WHERE tool_invocation_id = 'input_request'",
				).run();
				terminalizeOperation(db, "input_request", "success");
				db.prepare(
					"UPDATE input_requests SET status = 'answered' WHERE input_request_id = 'input_request'",
				).run();
				insertCommand(db, {
					...(shape as CommandShape),
					command_id: "mismatched_answer",
					client_command_id: "mismatched_answer_client",
					queue_seq: 1,
					status: "applied",
				});
			}),
		).toThrow("byte-exact successful Tool result");
		expect(
			db.prepare("SELECT command_id FROM commands WHERE command_id = 'mismatched_answer'").get(),
		).toBeNull();
		db.close();

		const modelDb = runtimeDb();
		const modelInput = seedModelToolCall(
			modelDb,
			"model_input_answer",
			"turn_captain",
			1,
			2,
			"tool:user.input_request",
		);
		modelDb
			.prepare(
				"INSERT INTO input_requests (input_request_id, status) VALUES (?, 'pending')",
			)
			.run(modelInput.toolInvocationId);
		expect(() =>
			transaction(modelDb, () => {
				const resultItemId = "model_input_answer_result";
				modelDb.prepare(`
					INSERT INTO conversation_items (
					  item_id, conversation_id, item_ordinal, item_kind, json_body,
					  producer_turn_id, created_at
					) VALUES (?, 'conversation_captain', 3, 'tool_result', ?, 'turn_captain', ?)
				`).run(
					resultItemId,
					JSON.stringify({
						error: null,
						ok: true,
						payload: {
							answer_json: '{"answer":2}',
							codec: "inputAnswer",
							structured: { kind: "user.input_response" },
							summary: "User answered required input.",
						},
						payload_kind: "tool_result",
						render_profile: "toolResult",
						tool_invocation_id: modelInput.toolInvocationId,
					}),
					at,
				);
				modelDb
					.prepare(
						"UPDATE tool_invocations SET result_item_id=? WHERE tool_invocation_id=?",
					)
					.run(resultItemId, modelInput.toolInvocationId);
				terminalizeOperation(modelDb, modelInput.toolInvocationId, "success");
				modelDb
					.prepare(
						"UPDATE input_requests SET status='answered' WHERE input_request_id=?",
					)
					.run(modelInput.toolInvocationId);
				insertCommand(modelDb, {
					...(shape as CommandShape),
					command_id: "mismatched_model_answer",
					client_command_id: "mismatched_model_answer_client",
					queue_seq: 1,
					answer_json: '{"answer":1}',
					queue_scope: `input:${modelInput.toolInvocationId}`,
					target_input_request_id: modelInput.toolInvocationId,
					status: "applied",
				});
			}),
		).toThrow("byte-exact successful Tool result");
		expect(
			modelDb
				.prepare(
					"SELECT command_id FROM commands WHERE command_id='mismatched_model_answer'",
				)
				.get(),
		).toBeNull();
		expect(
			modelDb
				.prepare(
					"SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?",
				)
				.get(modelInput.toolInvocationId),
		).toEqual({ result_item_id: null });
		modelDb.close();
	});

	it("starts concrete children empty and makes TypeScript and Shell result fields monotonic", () => {
		const db = runtimeDb();
		insertProducedItem(db, "premature_response", "turn_captain", 2, "assistant_output");
		expect(() =>
			transaction(db, () => {
				db.prepare(`
					INSERT INTO model_calls (
					  model_call_id, turn_id, call_ordinal, provider_id, model_id,
					  response_first_item_id, response_last_item_id
					) VALUES ('premature_model', 'turn_captain', 1, 'provider', 'model',
					  'premature_response', 'premature_response')
				`).run();
				insertOperationParent(db, "premature_model", "model");
			}),
		).toThrow("start without terminal result fields");
		expect(() =>
			transaction(db, () => {
				db.prepare(`
					INSERT INTO tool_invocations (
					  tool_invocation_id, tool_id, direct_node_run_id, direct_input_json,
					  result_json
					) VALUES ('premature_tool', 'tool:test', 'node_pending', '{}', '{}')
				`).run();
				insertOperationParent(db, "premature_tool", "tool");
			}),
		).toThrow("start without terminal result fields");
		expect(() =>
			transaction(db, () => {
				db.prepare(
					"INSERT INTO typescript_executions (typescript_execution_id, node_run_id, input_json, result_json) VALUES ('premature_ts', 'node_ts', '{}', '{}')",
				).run();
				insertOperationParent(db, "premature_ts", "typescript");
			}),
		).toThrow("start without terminal result fields");

		transaction(db, () => {
			db.prepare(
				"INSERT INTO typescript_executions (typescript_execution_id, node_run_id, input_json) VALUES ('ts_write_once', 'node_ts', '{}')",
			).run();
			insertOperationParent(db, "ts_write_once", "typescript");
		});
		db.prepare(
			"UPDATE typescript_executions SET result_json = '{}', diagnostics_json = '{}' WHERE typescript_execution_id = 'ts_write_once'",
		).run();
		expect(() =>
			db.prepare(
				"UPDATE typescript_executions SET result_json = '{\"changed\":true}' WHERE typescript_execution_id = 'ts_write_once'",
			).run(),
		).toThrow("write-once");

		transaction(db, () => {
			insertDirectToolChild(db, "wrong_launcher", "node_pending");
			insertOperationParent(db, "wrong_launcher", "tool");
		});
		db.prepare(
			"UPDATE tool_invocations SET result_json = '{\"process_ref\":\"wrong_shell\"}' WHERE tool_invocation_id = 'wrong_launcher'",
		).run();
		terminalizeOperation(db, "wrong_launcher", "success");
		expect(() =>
			transaction(db, () => {
				db.prepare(`
					INSERT INTO shell_processes (
					  process_ref, origin_tool_invocation_id, command
					) VALUES ('wrong_shell', 'wrong_launcher', 'true')
				`).run();
				insertOperationParent(db, "wrong_shell", "shell");
			}),
		).toThrow("successful exact shell launcher");

		transaction(db, () => {
			insertDirectToolChild(db, "shell_launcher", "node_pending", "tool:shell.exec");
			insertOperationParent(db, "shell_launcher", "tool");
		});
		db.prepare(
			"UPDATE tool_invocations SET result_json = '{\"process_ref\":\"shell_write_once\"}' WHERE tool_invocation_id = 'shell_launcher'",
		).run();
		terminalizeOperation(db, "shell_launcher", "success");
		expect(() =>
			transaction(db, () => {
				db.prepare(`
					INSERT INTO shell_processes (
					  process_ref, origin_tool_invocation_id, command, stdout_bytes
					) VALUES ('shell_write_once', 'shell_launcher', 'true', 1)
				`).run();
				insertOperationParent(db, "shell_write_once", "shell");
			}),
		).toThrow("start without process result fields");
		transaction(db, () => {
			db.prepare(`
				INSERT INTO shell_processes (
				  process_ref, origin_tool_invocation_id, command
				) VALUES ('shell_write_once', 'shell_launcher', 'true')
			`).run();
			insertOperationParent(db, "shell_write_once", "shell");
		});
		db.prepare(`
			UPDATE shell_processes SET stdout_bytes = 10, stderr_bytes = 5,
			  stdout_truncated = 1 WHERE process_ref = 'shell_write_once'
		`).run();
		expect(() =>
			db.prepare(
				"UPDATE shell_processes SET stdout_bytes = 9 WHERE process_ref = 'shell_write_once'",
			).run(),
		).toThrow("monotonic");
		expect(() =>
			db.prepare(
				"UPDATE shell_processes SET stdout_truncated = 0 WHERE process_ref = 'shell_write_once'",
			).run(),
		).toThrow("monotonic");
		db.prepare(
			"UPDATE shell_processes SET exit_code = 0, timed_out = 0 WHERE process_ref = 'shell_write_once'",
		).run();
		expect(() =>
			db.prepare(
				"UPDATE shell_processes SET exit_code = 1 WHERE process_ref = 'shell_write_once'",
			).run(),
		).toThrow("write-once");
		db.close();
	});

	it("rejects terminal-ancestor late results while a managed Shell follows its own Operation fence", () => {
		const db = runtimeDb();
		transaction(db, () => {
			insertDirectToolChild(db, "late_tool", "node_pending");
			insertOperationParent(db, "late_tool", "tool");
		});
		db.prepare(
			"UPDATE flow_runs SET status = 'cancelled', terminal_at = ? WHERE flow_run_id = 'flow'",
		).run(at);
		expect(() =>
			db
				.prepare(
					"UPDATE tool_invocations SET result_json = '{}' WHERE tool_invocation_id = 'late_tool'",
				)
				.run(),
		).toThrow("terminal ancestor");
		expect(() =>
			db
				.prepare(
					"INSERT INTO flow_variables (flow_run_id, variable_name, is_set, value_json) VALUES ('flow', 'late', 1, '1')",
				)
				.run(),
		).toThrow("terminal Flow");

		const shellDb = runtimeDb();
		transaction(shellDb, () => {
			insertDirectToolChild(
				shellDb,
				"launcher",
				"node_pending",
				"tool:shell.exec",
			);
			insertOperationParent(shellDb, "launcher", "tool");
		});
		shellDb
			.prepare(
				"UPDATE tool_invocations SET result_json = '{\"process_ref\":\"shell\"}' WHERE tool_invocation_id = 'launcher'",
			)
			.run();
		terminalizeOperation(shellDb, "launcher", "success");
		transaction(shellDb, () => {
			shellDb
				.prepare(`
				INSERT INTO shell_processes (
				  process_ref, origin_tool_invocation_id, command,
				  stdout_bytes, stderr_bytes, stdout_truncated, stderr_truncated
				) VALUES ('shell', 'launcher', 'sleep 1', 0, 0, 0, 0)
			`)
				.run();
			insertOperationParent(shellDb, "shell", "shell");
		});
		shellDb
			.prepare(
				"UPDATE flow_runs SET status = 'cancelled', terminal_at = ? WHERE flow_run_id = 'flow'",
			)
			.run(at);
		shellDb
			.prepare(
				"UPDATE shell_processes SET exit_code = 0, timed_out = 0 WHERE process_ref = 'shell'",
			)
			.run();
		terminalizeOperation(shellDb, "shell", "success");
		db.close();
		shellDb.close();
	});

	it("enforces source/body XOR, immutable owners, Artifact owner XOR, and unique slots", () => {
		const db = runtimeDb();
		expect(() =>
			db
				.prepare(`
				INSERT INTO tool_invocations (
				  tool_invocation_id, tool_id, direct_turn_id, direct_node_run_id, direct_input_json
				) VALUES ('bad_source', 'tool:test', 'turn_captain', 'node_pending', '{}')
			`)
				.run(),
		).toThrow();
		expect(() =>
			db
				.prepare(`
				INSERT INTO conversation_items (
				  item_id, conversation_id, item_ordinal, item_kind, text_body, json_body, created_at
				) VALUES ('bad_body', 'conversation_captain', 99, 'user_input', 'x', '{}', ?)
			`)
				.run(at),
		).toThrow();

		db.prepare(`
			INSERT INTO artifacts (
			  artifact_id, artifact_kind, mime, size_bytes, sha256,
			  storage_kind, inline_bytes, created_at
			) VALUES ('artifact', 'test', 'text/plain', 1,
			  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
			  'inline', x'61', ?)
		`).run(at);
		expect(() =>
			db
				.prepare(`
				INSERT INTO artifact_links (
				  artifact_id, operation_id, conversation_item_id, role, ordinal
				) VALUES ('artifact', 'missing_operation', 'item_captain', 'result', 0)
			`)
				.run(),
		).toThrow();
		db.prepare(
			"INSERT INTO artifact_links (artifact_id, conversation_item_id, role, ordinal) VALUES ('artifact', 'item_captain', 'attachment', 0)",
		).run();
		expect(() =>
			db
				.prepare(
					"INSERT INTO artifact_links (artifact_id, conversation_item_id, role, ordinal) VALUES ('artifact', 'item_captain', 'attachment', 0)",
				)
				.run(),
		).toThrow();
		expect(() =>
			db
				.prepare(
					"UPDATE conversation_items SET item_ordinal = 2 WHERE item_id = 'item_captain'",
				)
				.run(),
		).toThrow("ConversationItem is immutable");
		expect(() =>
			db
				.prepare(
					"UPDATE artifacts SET mime = 'application/octet-stream' WHERE artifact_id = 'artifact'",
				)
				.run(),
		).toThrow("Artifact is immutable");
		db.close();
	});

	it("accepts AINode sends for any Session Teammate and rejects a spawned ordinary Agent", () => {
		const db = runtimeDb();
		// A Teammate keeps one Conversation for the Session; the parent only records who spawned it first.
		db.prepare(`
			INSERT INTO actors (
			  actor_id, actor_kind, parent_actor_id, teammate_id, lifecycle, created_at, updated_at
			) VALUES ('spawned_teammate', 'teammate', 'actor_captain', 'spawned', 'active', ?, ?)
		`).run(at, at);
		db.prepare(`
			INSERT INTO conversations (conversation_id, owner_actor_id, title, created_at)
			VALUES ('spawned_conversation', 'spawned_teammate', 'spawned', ?)
		`).run(at);
		seedUserItem(db, "spawned_conversation", "spawned_input", 1);
		insertCommand(db, {
			command_id: "spawned_send",
			client_command_id: "spawned_send_client",
			command_type: "ainode.send_message",
			queue_scope: "conversation:spawned_conversation",
			queue_seq: 1,
			input_item_id: "spawned_input",
			target_conversation_id: "spawned_conversation",
			status: "queued",
		});
		db.prepare(`
			INSERT INTO actors (
			  actor_id, actor_kind, parent_actor_id, teammate_id, lifecycle, created_at, updated_at
			) VALUES ('spawned_ordinary', 'ordinary', 'actor_captain', NULL, 'active', ?, ?)
		`).run(at, at);
		db.prepare(`
			INSERT INTO conversations (conversation_id, owner_actor_id, title, created_at)
			VALUES ('ordinary_conversation', 'spawned_ordinary', 'ordinary', ?)
		`).run(at);
		seedUserItem(db, "ordinary_conversation", "ordinary_input", 1);
		expect(() =>
			insertCommand(db, {
				command_id: "ordinary_send",
				client_command_id: "ordinary_send_client",
				command_type: "ainode.send_message",
				queue_scope: "conversation:ordinary_conversation",
				queue_seq: 1,
				input_item_id: "ordinary_input",
				target_conversation_id: "ordinary_conversation",
				status: "queued",
			}),
		).toThrow("AINode Command requires a Teammate or AINode Conversation target");

		db.prepare(`
			INSERT INTO conversations (conversation_id, owner_discriminator, title, created_at)
			VALUES ('default_conversation', 'actor_default_ai_node', 'default', ?)
		`).run(at);
		seedUserItem(db, "default_conversation", "default_input", 1);
		insertCommand(db, {
			command_id: "default_send",
			client_command_id: "default_send_client",
			command_type: "ainode.send_message",
			queue_scope: "conversation:default_conversation",
			queue_seq: 1,
			input_item_id: "default_input",
			target_conversation_id: "default_conversation",
			status: "queued",
		});

		db.close();
	});

	it("requires a fresh Turn to apply queued Commands, permits selected cancellation, and keeps clocks monotonic", () => {
		const db = runtimeDb();
		seedUserItem(db, "conversation_captain", "fifo_one", 2);
		seedUserItem(db, "conversation_captain", "fifo_two", 3);
		for (const [id, item, seq] of [
			["fifo_1", "fifo_one", 1],
			["fifo_2", "fifo_two", 2],
		] as const) {
			insertCommand(db, {
				command_id: id,
				client_command_id: `${id}_client`,
				command_type: "captain.send_message",
				queue_scope: "conversation:conversation_captain",
				queue_seq: seq,
				input_item_id: item,
				target_conversation_id: "conversation_captain",
				status: "queued",
			});
		}
		expect(() => applyCommand(db, "fifo_2", { applied_turn_id: "missing" })).toThrow(
			"ordinary send must create a fresh queued Turn",
		);
		// Explicit Queue cancellation may select a non-head without executing it.
		db.prepare("UPDATE commands SET status='cancelled', terminal_at=? WHERE command_id='fifo_2'").run(at);
		expect(db.prepare("SELECT status FROM commands WHERE command_id='fifo_1'").get()).toEqual({ status: "queued" });
		db.prepare(`
			UPDATE commands SET status='failed', failure_code='failed', failure_json='{}', terminal_at=?
			WHERE command_id='fifo_1'
		`).run(at);

		const terminalBornDb = runtimeDb();
		terminalBornDb
			.prepare("UPDATE turns SET status='completed', terminal_at=? WHERE turn_id='turn_captain'")
			.run(at);
		seedUserItem(terminalBornDb, "conversation_captain", "terminal_born_head", 2);
		seedUserItem(terminalBornDb, "conversation_captain", "terminal_born_bypass", 3);
		insertCommand(terminalBornDb, {
			command_id: "terminal_born_head_command",
			client_command_id: "terminal_born_head_client",
			command_type: "captain.send_message",
			queue_scope: "conversation:conversation_captain",
			queue_seq: 1,
			input_item_id: "terminal_born_head",
			target_conversation_id: "conversation_captain",
			status: "queued",
		});
		const terminalBornReady = readyEvent(
			terminalBornDb,
			"turn.ready",
			"turn",
			"terminal_born_turn",
		);
		terminalBornDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, ready_event_seq,
			  status, turn_ordinal, created_at
			) VALUES ('terminal_born_turn', 'conversation_captain', 'terminal_born_bypass',
			  'actor_captain', ?, 'queued', 2, ?)
		`).run(terminalBornReady, at);
		expect(() =>
			insertCommand(terminalBornDb, {
				command_id: "terminal_born_bypass_command",
				client_command_id: "terminal_born_bypass_client",
				command_type: "captain.send_message",
				queue_scope: "conversation:conversation_captain",
				queue_seq: 2,
				input_item_id: "terminal_born_bypass",
				target_conversation_id: "conversation_captain",
				status: "applied",
				applied_turn_id: "terminal_born_turn",
			}),
		).toThrow("queueable Command must start queued");

		const clockDb = runtimeDb();
		seedUserItem(clockDb, "conversation_captain", "clock_input", 2);
		insertCommand(clockDb, {
			command_id: "clock_command",
			client_command_id: "clock_command_client",
			command_type: "captain.send_message",
			queue_scope: "conversation:conversation_captain",
			queue_seq: 1,
			input_item_id: "clock_input",
			target_conversation_id: "conversation_captain",
			status: "queued",
		});
		clockDb.prepare("UPDATE commands SET updated_at='2026-08-30T00:00:03.000Z' WHERE command_id='clock_command'").run();
		expect(() =>
			clockDb.prepare(`
				UPDATE commands SET status='cancelled', updated_at='2026-08-30T00:00:02.000Z',
				  terminal_at='2026-08-30T00:00:04.000Z' WHERE command_id='clock_command'
			`).run(),
		).toThrow("cannot move backward");
		clockDb.prepare(`
			INSERT INTO graph_snapshots (
			  graph_snapshot_id, graph_id, revision_no, graph_json, created_at
			) VALUES ('snapshot_clock', 'graph', 2, '{}', ?)
		`).run(at);
		clockDb.prepare(`
			UPDATE graphs SET selected_snapshot_id='snapshot_clock', updated_at='2026-08-30T00:00:03.000Z'
			WHERE graph_id='graph'
		`).run();
		expect(() =>
			clockDb.prepare(`
				UPDATE graphs SET selected_snapshot_id='snapshot', updated_at='2026-08-30T00:00:02.000Z'
				WHERE graph_id='graph'
			`).run(),
		).toThrow("cannot move backward");
		clockDb.prepare("UPDATE actors SET updated_at='2026-08-30T00:00:03.000Z' WHERE actor_id='actor_captain'").run();
		expect(() =>
			clockDb.prepare(`
				UPDATE actors SET lifecycle='closed', updated_at='2026-08-30T00:00:02.000Z',
				  terminal_at='2026-08-30T00:00:04.000Z' WHERE actor_id='actor_captain'
			`).run(),
		).toThrow("cannot move backward");
		db.close();
		terminalBornDb.close();
		clockDb.close();
	});

	it("binds Captain retry to one latest settled boundary before later Captain work", () => {
		const zeroDb = runtimeDb();
		zeroDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		expect(() => captainRetryEvent(zeroDb, "turn.interrupted_retryable", "turn_captain")).toThrow(
			"requires exactly one unknown Model boundary",
		);
		const knownDb = runtimeDb();
		insertModelCall(knownDb, "known_retry_model", "turn_captain", 1);
		knownDb.prepare("UPDATE model_calls SET error_json='{}' WHERE model_call_id='known_retry_model'").run();
		terminalizeOperation(knownDb, "known_retry_model", "failure");
		knownDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		expect(() => captainRetryEvent(knownDb, "turn.interrupted_retryable", "turn_captain")).toThrow(
			"requires exactly one unknown Model boundary",
		);
		const multipleDb = runtimeDb();
		seedUnknownCaptainModelBoundary(multipleDb, "multiple_retry_unknown_1", 1);
		seedUnknownCaptainModelBoundary(multipleDb, "multiple_retry_unknown_2", 2);
		multipleDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		expect(() =>
			captainRetryEvent(multipleDb, "turn.interrupted_retryable", "turn_captain"),
		).toThrow("requires exactly one unknown Model boundary");
		const nonlatestDb = runtimeDb();
		seedUnknownCaptainModelBoundary(nonlatestDb, "nonlatest_retry_unknown", 1);
		insertModelCall(nonlatestDb, "nonlatest_retry_known", "turn_captain", 2);
		nonlatestDb.prepare("UPDATE model_calls SET error_json='{}' WHERE model_call_id='nonlatest_retry_known'").run();
		terminalizeOperation(nonlatestDb, "nonlatest_retry_known", "failure");
		nonlatestDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		expect(() =>
			captainRetryEvent(nonlatestDb, "turn.interrupted_retryable", "turn_captain"),
		).toThrow("unknown Model boundary to be latest");

		const duplicateDb = runtimeDb();
		seedUnknownCaptainModelBoundary(duplicateDb, "duplicate_retry_unknown", 1);
		duplicateDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		captainRetryEvent(duplicateDb, "turn.interrupted_retryable", "turn_captain");
		expect(() =>
			captainRetryEvent(duplicateDb, "turn.interrupted_retryable", "turn_captain"),
		).toThrow();

		const laterDb = runtimeDb();
		seedUnknownCaptainModelBoundary(laterDb, "later_retry_unknown", 1);
		laterDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		seedUserItem(laterDb, "conversation_captain", "later_input", 2);
		const laterReady = readyEvent(laterDb, "turn.ready", "turn", "later_captain");
		laterDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, ready_event_seq,
			  status, turn_ordinal, created_at, started_at, terminal_at
			) VALUES ('later_captain', 'conversation_captain', 'later_input', 'actor_captain', ?,
			  'interrupted', 2, ?, ?, ?)
		`).run(laterReady, at, at, at);
		const laterChildReady = readyEvent(laterDb, "turn.ready", "turn", "later_retry_child");
		laterDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, retry_of_turn_id,
			  ready_event_seq, status, turn_ordinal, created_at
			) VALUES ('later_retry_child', 'conversation_captain', 'later_input', 'actor_captain',
			  'later_captain', ?, 'queued', 3, ?)
		`).run(laterChildReady, at);
		expect(() => captainRetryEvent(laterDb, "turn.interrupted_retryable", "turn_captain")).toThrow(
			"latest unresolved",
		);

		const liveDb = runtimeDb();
		insertModelCall(liveDb, "live_retry_model", "turn_captain", 1);
		seedUnknownCaptainModelBoundary(liveDb, "live_retry_unknown", 2);
		liveDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		expect(() => captainRetryEvent(liveDb, "turn.interrupted_retryable", "turn_captain")).toThrow(
			"settled descendant closure",
		);
		const agentDb = runtimeDb();
		const agent = seedModelToolCall(agentDb, "retry_agent", "turn_captain", 1, 2);
		seedUnknownCaptainModelBoundary(agentDb, "agent_retry_unknown", 2);
		seedActorConversationWithParent(agentDb, "retry_child_actor", "actor_captain", "retry_child_conversation");
		insertChildTurn(agentDb, "retry_child_turn", "retry_child_actor", "retry_child_conversation", "turn_captain", 1);
		agentDb.prepare("INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'retry_child_turn')").run(
			agent.toolInvocationId,
		);
		agentDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		expect(() => captainRetryEvent(agentDb, "turn.interrupted_retryable", "turn_captain")).toThrow(
			"settled descendant closure",
		);

		const missingEventDb = runtimeDb();
		missingEventDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		const retryReady = readyEvent(missingEventDb, "turn.ready", "turn", "retry_without_events");
		missingEventDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, retry_of_turn_id,
			  ready_event_seq, status, turn_ordinal, created_at
			) VALUES ('retry_without_events', 'conversation_captain', 'item_captain', 'actor_captain',
			  'turn_captain', ?, 'queued', 2, ?)
		`).run(retryReady, at);
		expect(() =>
			insertCommand(missingEventDb, {
				command_id: "retry_without_events_command",
				client_command_id: "retry_without_events_client",
				command_type: "turn.retry_interrupted",
				queue_scope: "turn-control:turn_captain",
				queue_seq: 1,
				target_conversation_id: "conversation_captain",
				target_turn_id: "turn_captain",
				status: "applied",
				applied_turn_id: "retry_without_events",
			}),
		).toThrow("exact causal Events");

		const messageDb = runtimeDb();
		seedUnknownCaptainModelBoundary(messageDb, "message_retry_unknown", 1);
		messageDb.prepare("UPDATE turns SET status='interrupted', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		captainRetryEvent(messageDb, "turn.interrupted_retryable", "turn_captain");
		seedUserItem(messageDb, "conversation_captain", "later_message", 2);
		const messageReady = readyEvent(messageDb, "turn.ready", "turn", "later_message_turn");
		messageDb.prepare(`
			INSERT INTO turns (
			  turn_id, conversation_id, input_item_id, actor_id, ready_event_seq,
			  status, turn_ordinal, created_at
			) VALUES ('later_message_turn', 'conversation_captain', 'later_message', 'actor_captain', ?,
			  'queued', 2, ?)
		`).run(messageReady, at);
		expect(() =>
			insertCommand(messageDb, {
				command_id: "terminal_born_later_message",
				client_command_id: "terminal_born_later_message_client",
				command_type: "captain.send_message",
				queue_scope: "conversation:conversation_captain",
				queue_seq: 1,
				input_item_id: "later_message",
				target_conversation_id: "conversation_captain",
				status: "applied",
				applied_turn_id: "later_message_turn",
			}),
		).toThrow("queueable Command must start queued");
		insertCommand(messageDb, {
			command_id: "later_message_command",
			client_command_id: "later_message_client",
			command_type: "captain.send_message",
			queue_scope: "conversation:conversation_captain",
			queue_seq: 1,
			input_item_id: "later_message",
			target_conversation_id: "conversation_captain",
			status: "queued",
		});
		expect(() =>
			applyCommand(messageDb, "later_message_command", { applied_turn_id: "later_message_turn" }),
		).toThrow("unresolved interrupted chain");
		for (const db of [
			zeroDb,
			knownDb,
			multipleDb,
			nonlatestDb,
			duplicateDb,
			laterDb,
			liveDb,
			agentDb,
			missingEventDb,
			messageDb,
		]) {
			db.close();
		}
	});

	it("starts InputRequests and Operations at their only legal initial states and preserves clocks", () => {
		for (const status of ["answered", "cancelled"] as const) {
			const db = runtimeDb();
			expect(() =>
				transaction(db, () => {
					insertDirectToolChild(db, `born_${status}`, "node_pending", "tool:user.input_request");
					db.prepare("INSERT INTO input_requests (input_request_id, status) VALUES (?, ?)").run(
						`born_${status}`,
						status,
					);
					insertOperationParent(db, `born_${status}`, "tool");
				}),
			).toThrow("start pending");
			db.close();
		}
		const answeredDb = runtimeDb();
		seedInputRequest(answeredDb);
		answeredDb.prepare("UPDATE tool_invocations SET result_json='{}' WHERE tool_invocation_id='input_request'").run();
		terminalizeOperation(answeredDb, "input_request", "success");
		answeredDb.prepare("UPDATE input_requests SET status='answered' WHERE input_request_id='input_request'").run();
		const cancelledDb = runtimeDb();
		seedInputRequest(cancelledDb);
		cancelledDb.prepare("UPDATE tool_invocations SET error_json='{}' WHERE tool_invocation_id='input_request'").run();
		terminalizeOperation(cancelledDb, "input_request", "cancelled");
		cancelledDb.prepare("UPDATE input_requests SET status='cancelled' WHERE input_request_id='input_request'").run();

		const initialDb = runtimeDb();
		expect(() =>
			transaction(initialDb, () => {
				initialDb.prepare(`
					INSERT INTO model_calls (model_call_id, turn_id, call_ordinal, provider_id, model_id)
					VALUES ('born_finished', 'turn_captain', 1, 'provider', 'model')
				`).run();
				initialDb.prepare(`
					INSERT INTO operations (
					  operation_id, operation_kind, operation_status, outcome,
					  created_at, updated_at, terminal_at
					) VALUES ('born_finished', 'model', 'finished', 'success', ?, ?, ?)
				`).run(at, at, at);
			}),
		).toThrow("start in starting state");
		insertModelCall(initialDb, "clock_model", "turn_captain", 1);
		initialDb.prepare(`
			UPDATE operations SET operation_status='running', started_at='2026-08-30T00:00:01.000Z',
			  updated_at='2026-08-30T00:00:03.000Z' WHERE operation_id='clock_model'
		`).run();
		expect(() =>
			initialDb.prepare(`
				UPDATE operations SET started_at='2026-08-30T00:00:02.000Z',
				  updated_at='2026-08-30T00:00:04.000Z' WHERE operation_id='clock_model'
			`).run(),
		).toThrow("started_at is immutable");
		expect(() =>
			initialDb.prepare(`
				UPDATE operations SET updated_at='2026-08-30T00:00:02.000Z'
				WHERE operation_id='clock_model'
			`).run(),
		).toThrow("cannot move backward");
		for (const db of [answeredDb, cancelledDb, initialDb]) db.close();
	});

	it("continues paused Turns only to a real wait or a freshly readied queue edge", () => {
		for (const [index, state] of ["waiting_input", "waiting_agent", "waiting_tool"].entries()) {
			const db = runtimeDb();
			db.prepare("UPDATE turns SET status='pausing' WHERE turn_id='turn_captain'").run();
			db.prepare("UPDATE turns SET status='paused' WHERE turn_id='turn_captain'").run();
			db.prepare("UPDATE turns SET status=? WHERE turn_id='turn_captain'").run(state);
			insertCommand(db, {
				command_id: `continue_${index}`,
				client_command_id: `continue_${index}_client`,
				command_type: "turn.continue",
				queue_scope: "turn-control:turn_captain",
				queue_seq: 1,
				target_conversation_id: "conversation_captain",
				target_turn_id: "turn_captain",
				status: "applied",
			});
			db.close();
		}
		const queuedDb = runtimeDb();
		queuedDb.prepare("UPDATE turns SET status='pausing' WHERE turn_id='turn_captain'").run();
		queuedDb.prepare("UPDATE turns SET status='paused' WHERE turn_id='turn_captain'").run();
		const freshReady = readyEvent(queuedDb, "turn.ready", "turn", "turn_captain");
		queuedDb.prepare("UPDATE turns SET status='queued', ready_event_seq=? WHERE turn_id='turn_captain'").run(freshReady);
		insertCommand(queuedDb, {
			command_id: "continue_queued",
			client_command_id: "continue_queued_client",
			command_type: "turn.continue",
			queue_scope: "turn-control:turn_captain",
			queue_seq: 1,
			target_conversation_id: "conversation_captain",
			target_turn_id: "turn_captain",
			status: "applied",
		});
		const badDb = runtimeDb();
		badDb.prepare("UPDATE turns SET status='pausing' WHERE turn_id='turn_captain'").run();
		badDb.prepare("UPDATE turns SET status='paused' WHERE turn_id='turn_captain'").run();
		expect(() => badDb.prepare("UPDATE turns SET status='running' WHERE turn_id='turn_captain'").run()).toThrow(
			"illegal Turn lifecycle",
		);
		expect(() => badDb.prepare("UPDATE turns SET status='queued' WHERE turn_id='turn_captain'").run()).toThrow(
			"fresh ready Event",
		);
		queuedDb.close();
		badDb.close();
	});

	it("requires every applied effect to be freshly schedulable", () => {
		const graphDb = memoryDb();
		seedGraph(graphDb, "fresh_graph", "fresh_snapshot", 1);
		seedFlow(graphDb, "running_effect", "fresh_snapshot", "running");
		insertCommand(graphDb, {
			command_id: "running_graph_run",
			client_command_id: "running_graph_run_client",
			command_type: "graph.run",
			queue_scope: "session:flow",
			queue_seq: 1,
			target_graph_id: "fresh_graph",
			status: "queued",
		});
		expect(() =>
			applyCommand(graphDb, "running_graph_run", {
				applied_flow_run_id: "running_effect",
			}),
		).toThrow("queued FlowRun");
		const sendDb = runtimeDb();
		sendDb.prepare("UPDATE turns SET status='completed', terminal_at=? WHERE turn_id='turn_captain'").run(at);
		insertCommand(sendDb, {
			command_id: "completed_send",
			client_command_id: "completed_send_client",
			command_type: "captain.send_message",
			queue_scope: "conversation:conversation_captain",
			queue_seq: 1,
			input_item_id: "item_captain",
			target_conversation_id: "conversation_captain",
			status: "queued",
		});
		expect(() =>
			applyCommand(sendDb, "completed_send", {
				applied_turn_id: "turn_captain",
			}),
		).toThrow("fresh queued Turn");
		const restartDb = memoryDb();
		seedGraph(restartDb, "restart_graph", "restart_snapshot", 1);
		seedFlow(restartDb, "restart_source", "restart_snapshot", "interrupted");
		seedFlow(restartDb, "restart_running", "restart_snapshot", "running");
		expect(() =>
			insertCommand(restartDb, {
				command_id: "running_restart",
				client_command_id: "running_restart_client",
				command_type: "flow.restart",
				queue_scope: "session:flow",
				queue_seq: 1,
				target_flow_run_id: "restart_source",
				status: "applied",
				applied_flow_run_id: "restart_running",
			}),
		).toThrow("queued FlowRun");
		const spawnDb = runtimeDb();
		const spawn = seedModelToolCall(spawnDb, "nonqueued_spawn", "turn_captain", 1, 2);
		seedActorConversationWithParent(spawnDb, "nonqueued_child_actor", "actor_captain", "nonqueued_child_conversation");
		insertChildTurn(spawnDb, "nonqueued_child", "nonqueued_child_actor", "nonqueued_child_conversation", "turn_captain", 1);
		spawnDb.prepare("UPDATE turns SET status='running', started_at=? WHERE turn_id='nonqueued_child'").run(at);
		expect(() =>
			spawnDb.prepare("INSERT INTO agent_spawns (agent_spawn_id, child_turn_id) VALUES (?, 'nonqueued_child')").run(
				spawn.toolInvocationId,
			),
		).toThrow("fresh queued Turn");
		for (const db of [graphDb, sendDb, restartDb, spawnDb]) db.close();
	});

	it("requires normalized model Tool failures to carry exact error_json and keeps NodeResult bodies exclusive", () => {
		const successDb = runtimeDb();
		const success = seedModelToolCall(successDb, "ordinary_success", "turn_captain", 1, 2, "tool:test");
		finishModelTool(successDb, success.toolInvocationId, "turn_captain", "ordinary_success_result", 3, "success");
		const mismatchDb = runtimeDb();
		const mismatch = seedModelToolCall(mismatchDb, "ordinary_failure", "turn_captain", 1, 2, "tool:test");
		mismatchDb.prepare(`
			INSERT INTO conversation_items (
			  item_id, conversation_id, item_ordinal, item_kind, text_body, producer_turn_id, created_at
			) VALUES ('mismatch_result', 'conversation_captain', 3, 'tool_result', 'looks fine', 'turn_captain', ?)
		`).run(at);
		mismatchDb.prepare(`
			UPDATE tool_invocations SET result_item_id='mismatch_result', error_json='{"code":"boom"}'
			WHERE tool_invocation_id=?
		`).run(mismatch.toolInvocationId);
		expect(() => terminalizeOperation(mismatchDb, mismatch.toolInvocationId, "failure")).toThrow(
			"carry exact error_json",
		);
		const validFailureDb = runtimeDb();
		const validFailure = seedModelToolCall(
			validFailureDb,
			"normalized_failure",
			"turn_captain",
			1,
			2,
			"tool:test",
		);
		prepareModelToolFailureResult(
			validFailureDb,
			validFailure.toolInvocationId,
			"normalized_failure_result",
			JSON.stringify({
				ok: false,
				payload_kind: "tool_result",
				payload: { summary: "failed" },
				render_profile: "toolResult",
				tool_invocation_id: validFailure.toolInvocationId,
				error: { code: "boom" },
			}),
			'{"code":"boom"}',
		);
		expect(() =>
			terminalizeOperation(
				validFailureDb,
				validFailure.toolInvocationId,
				"failure",
			),
		).not.toThrow();
		for (const control of [
			{
				prefix: "missing_error",
				body: '{"ok":false,"payload_kind":"tool_result"}',
			},
			{
				prefix: "nonobject_error",
				body: '{"ok":false,"error":"boom"}',
			},
			{
				prefix: "mismatched_error",
				body: '{"ok":false,"error":{"code":"other"}}',
			},
		]) {
			const db = runtimeDb();
			const tool = seedModelToolCall(
				db,
				control.prefix,
				"turn_captain",
				1,
				2,
				"tool:test",
			);
			prepareModelToolFailureResult(
				db,
				tool.toolInvocationId,
				`${control.prefix}_result`,
				control.body,
				'{"code":"boom"}',
			);
			expect(() =>
				terminalizeOperation(db, tool.toolInvocationId, "failure"),
			).toThrow("carry exact error_json");
			db.close();
		}
		const fenceDb = runtimeDb();
		const fence = seedModelToolCall(fenceDb, "ordinary_fence", "turn_captain", 1, 2, "tool:test");
		fenceDb.prepare("UPDATE tool_invocations SET error_json='{}' WHERE tool_invocation_id=?").run(
			fence.toolInvocationId,
		);
		terminalizeOperation(fenceDb, fence.toolInvocationId, "cancelled");

		const linkFirstDb = nodeResultDb();
		expect(() =>
			transaction(linkFirstDb, () => {
				linkFirstDb.prepare(`
					INSERT INTO artifact_links (artifact_id, node_result_id, role, ordinal)
					VALUES ('result_artifact', 'link_first_result', 'result', 0)
				`).run();
				linkFirstDb.prepare(`
					INSERT INTO node_results (node_result_id, node_run_id, value_kind, text_body, created_at)
					VALUES ('link_first_result', 'node_pending', 'text', 'plain', ?)
				`).run(at);
			}),
		).toThrow("cannot have a result Artifact link");
		const resultFirstDb = nodeResultDb();
		resultFirstDb.prepare(`
			INSERT INTO node_results (node_result_id, node_run_id, value_kind, json_body, created_at)
			VALUES ('result_first', 'node_pending', 'json', '{}', ?)
		`).run(at);
		expect(() =>
			resultFirstDb.prepare(`
				INSERT INTO artifact_links (artifact_id, node_result_id, role, ordinal)
				VALUES ('result_artifact', 'result_first', 'result', 0)
			`).run(),
		).toThrow("artifact-valued NodeResult");
		const artifactDb = nodeResultDb();
		transaction(artifactDb, () => {
			artifactDb.prepare(`
				INSERT INTO artifact_links (artifact_id, node_result_id, role, ordinal)
				VALUES ('result_artifact', 'artifact_result', 'result', 0)
			`).run();
			artifactDb.prepare(`
				INSERT INTO node_results (node_result_id, node_run_id, value_kind, created_at)
				VALUES ('artifact_result', 'node_pending', 'artifact', ?)
			`).run(at);
		});
		const attachmentDb = nodeResultDb();
		attachmentDb.prepare(`
			INSERT INTO node_results (node_result_id, node_run_id, value_kind, text_body, created_at)
			VALUES ('text_result', 'node_pending', 'text', 'plain', ?)
		`).run(at);
		attachmentDb.prepare(`
			INSERT INTO artifact_links (artifact_id, node_result_id, role, ordinal)
			VALUES ('result_artifact', 'text_result', 'attachment', 0)
		`).run();
		for (const db of [
			successDb,
			mismatchDb,
			validFailureDb,
			fenceDb,
			linkFirstDb,
			resultFirstDb,
			artifactDb,
			attachmentDb,
		])
			db.close();
	});
});

type CommandShape = {
	command_type: string;
	queue_scope: string;
	input_item_id?: string;
	answer_json?: string;
	target_graph_id?: string;
	target_graph_snapshot_id?: string;
	target_conversation_id?: string;
	target_turn_id?: string;
	target_flow_run_id?: string;
	target_input_request_id?: string;
};

function commandShapes(): CommandShape[] {
	return [
		{
			command_type: "captain.send_message",
			queue_scope: "conversation:conversation_captain",
			input_item_id: "item_captain_queued",
			target_conversation_id: "conversation_captain",
		},
		{
			command_type: "ainode.send_message",
			queue_scope: "conversation:conversation_teammate",
			input_item_id: "item_teammate",
			target_conversation_id: "conversation_teammate",
		},
		{
			command_type: "graph.run",
			queue_scope: "session:flow",
			target_graph_id: "graph",
		},
		{
			command_type: "graph.run",
			queue_scope: "session:flow",
			target_graph_id: "graph",
			target_graph_snapshot_id: "snapshot",
		},
		{
			command_type: "input.answer",
			queue_scope: "input:input_request",
			answer_json: '{"answer":1}',
			target_input_request_id: "input_request",
		},
		{
			command_type: "turn.pause",
			queue_scope: "turn-control:turn_captain",
			target_conversation_id: "conversation_captain",
			target_turn_id: "turn_captain",
		},
		{
			command_type: "turn.continue",
			queue_scope: "turn-control:turn_captain",
			target_conversation_id: "conversation_captain",
			target_turn_id: "turn_captain",
		},
		{
			command_type: "conversation.interrupt",
			queue_scope: "turn-control:turn_captain",
			target_conversation_id: "conversation_captain",
			target_turn_id: "turn_captain",
		},
		{
			command_type: "turn.retry_interrupted",
			queue_scope: "turn-control:turn_captain",
			target_conversation_id: "conversation_captain",
			target_turn_id: "turn_captain",
		},
		{
			command_type: "flow.pause",
			queue_scope: "session:flow",
			target_flow_run_id: "flow",
		},
		{
			command_type: "flow.continue",
			queue_scope: "session:flow",
			target_flow_run_id: "flow",
		},
		{
			command_type: "flow.stop",
			queue_scope: "session:flow",
			target_flow_run_id: "flow",
		},
		{
			command_type: "flow.restart",
			queue_scope: "session:flow",
			target_flow_run_id: "flow",
		},
	];
}

function commandFixtureDb(shape: CommandShape): Database {
	const db = runtimeDb();
	seedActorConversation(
		db,
		"actor_teammate",
		"teammate",
		"teammate",
		"conversation_teammate",
	);
	seedUserItem(db, "conversation_captain", "item_captain_queued", 2);
	seedUserItem(db, "conversation_teammate", "item_teammate", 1);
	if (shape.target_input_request_id) seedInputRequest(db);
	return db;
}

function seedInputRequest(db: Database): void {
	seedNode(db, "flow", "node_input", "graph_input", 1, "running");
	transaction(db, () => {
		insertDirectToolChild(
			db,
			"input_request",
			"node_input",
			"tool:user.input_request",
		);
		db.prepare(
			"INSERT INTO input_requests (input_request_id, status) VALUES ('input_request', 'pending')",
		).run();
		insertOperationParent(db, "input_request", "tool");
	});
}

function commitNormalizedCommandShape(
	db: Database,
	shape: CommandShape,
	index: number,
): void {
	const queued =
		shape.command_type === "captain.send_message" ||
		shape.command_type === "graph.run" ||
		shape.command_type === "ainode.send_message";
	if (queued) {
		insertCommand(db, {
			...shape,
			command_id: `command_${index}`,
			client_command_id: `client_${index}`,
			queue_seq: index + 1,
			status: "queued",
		});
		return;
	}

	transaction(db, () => {
		let appliedTurnId: string | undefined;
		let appliedFlowRunId: string | undefined;

		switch (shape.command_type) {
			case "input.answer": {
				if (shape.answer_json === undefined) {
					throw new Error("input.answer fixture requires answer_json");
				}
				db.prepare(
					"UPDATE tool_invocations SET result_json = ? WHERE tool_invocation_id = 'input_request'",
				).run(shape.answer_json);
				terminalizeOperation(db, "input_request", "success");
					db.prepare(
					"UPDATE input_requests SET status = 'answered' WHERE input_request_id = 'input_request'",
				).run();
				break;
			}
			case "turn.pause":
				db.prepare("UPDATE turns SET status = 'pausing' WHERE turn_id = 'turn_captain'").run();
				break;
			case "turn.continue": {
				db.prepare("UPDATE turns SET status = 'pausing' WHERE turn_id = 'turn_captain'").run();
				db.prepare("UPDATE turns SET status = 'paused' WHERE turn_id = 'turn_captain'").run();
				const ready = readyEvent(db, "turn.ready", "turn", "turn_captain");
				db.prepare(
					"UPDATE turns SET status = 'queued', ready_event_seq = ? WHERE turn_id = 'turn_captain'",
				).run(ready);
				break;
			}
			case "conversation.interrupt":
				db.prepare(
					"UPDATE turns SET status = 'interrupted', terminal_at = ? WHERE turn_id = 'turn_captain'",
				).run(at);
				break;
			case "turn.retry_interrupted": {
				seedUnknownCaptainModelBoundary(db, "command_retry_unknown", 1);
				db.prepare(
					"UPDATE turns SET status = 'interrupted', terminal_at = ? WHERE turn_id = 'turn_captain'",
				).run(at);
				const retryable = captainRetryEvent(db, "turn.interrupted_retryable", "turn_captain");
				const ready = readyEvent(db, "turn.ready", "turn", "turn_retry");
				db.prepare(`
					INSERT INTO turns (
					  turn_id, conversation_id, input_item_id, actor_id, retry_of_turn_id,
					  ready_event_seq, status, turn_ordinal, created_at
					) VALUES ('turn_retry', 'conversation_captain', 'item_captain', 'actor_captain',
					  'turn_captain', ?, 'queued', 2, ?)
				`).run(ready, at);
				captainRetryEvent(db, "turn.interrupted_retried", "turn_captain", retryable, "turn_retry");
				appliedTurnId = "turn_retry";
				break;
			}
			case "flow.pause":
				db.prepare("UPDATE flow_runs SET status = 'pausing' WHERE flow_run_id = 'flow'").run();
				break;
			case "flow.continue":
				db.prepare("UPDATE flow_runs SET status = 'pausing' WHERE flow_run_id = 'flow'").run();
				db.prepare("UPDATE flow_runs SET status = 'paused' WHERE flow_run_id = 'flow'").run();
				db.prepare("UPDATE flow_runs SET status = 'running' WHERE flow_run_id = 'flow'").run();
				break;
			case "flow.stop":
				db.prepare(
					"UPDATE flow_runs SET status = 'cancelled', terminal_at = ? WHERE flow_run_id = 'flow'",
				).run(at);
				terminalizeFixtureNodes(db, "cancelled");
				break;
			case "flow.restart":
				db.prepare(
					"UPDATE flow_runs SET status = 'interrupted', terminal_at = ? WHERE flow_run_id = 'flow'",
				).run(at);
				terminalizeFixtureNodes(db, "interrupted");
				db.prepare(
					"INSERT INTO flow_runs (flow_run_id, graph_snapshot_id, status, created_at) VALUES ('flow_restart', 'snapshot', 'queued', ?)",
				).run(at);
				appliedFlowRunId = "flow_restart";
				break;
		}

		insertCommand(db, {
			...shape,
			command_id: `command_${index}`,
			client_command_id: `client_${index}`,
			queue_seq: index + 1,
			status: "applied",
			applied_turn_id: appliedTurnId,
			applied_flow_run_id: appliedFlowRunId,
		});
	});
}

function terminalizeFixtureNodes(
	db: Database,
	status: "cancelled" | "interrupted",
): void {
	db.prepare(`
		UPDATE node_runs SET status = ?, terminal_at = ?
		WHERE flow_run_id = 'flow'
		  AND status NOT IN ('succeeded', 'failed', 'cancelled', 'interrupted')
	`).run(status, at);
}

function captainRetryEvent(
	db: Database,
	type: "turn.interrupted_retryable" | "turn.interrupted_retried",
	sourceTurnId: string,
	cause?: number,
	retryTurnId?: string,
): number {
	return Number(
		db.prepare(`
			INSERT INTO events (
			  event_type, occurred_at, subject_kind, subject_id, caused_by_event_seq, payload_json
			) VALUES (?, ?, 'turn', ?, ?, ?)
		`).run(
			type,
			at,
			sourceTurnId,
			cause ?? null,
			retryTurnId ? JSON.stringify({ retry_turn_id: retryTurnId }) : "{}",
		).lastInsertRowid,
	);
}

function runtimeDb(): Database {
	const db = memoryDb();
	seedGraph(db, "graph", "snapshot", 1);
	seedFlow(db, "flow", "snapshot", "running");
	seedNode(db, "flow", "node_pending", "graph_node", 1, "running");
	seedNode(db, "flow", "node_ts", "graph_node_ts", 1, "running");
	seedActorConversation(
		db,
		"actor_captain",
		"captain",
		undefined,
		"conversation_captain",
	);
	seedUserItem(db, "conversation_captain", "item_captain", 1);
	const ready = readyEvent(db, "turn.ready", "turn", "turn_captain");
	db.prepare(`
		INSERT INTO turns (
		  turn_id, conversation_id, input_item_id, actor_id, ready_event_seq,
		  status, turn_ordinal, created_at, started_at
		) VALUES ('turn_captain', 'conversation_captain', 'item_captain', 'actor_captain', ?,
		  'running', 1, ?, ?)
	`).run(ready, at, at);
	return db;
}

function memoryDb(): Database {
	const db = new Database(":memory:", { strict: true });
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA recursive_triggers = ON");
	installOrValidateSchema(
		db as unknown as SqliteDatabase,
		"session_test",
		at,
	);
	return db;
}

function seedGraph(
	db: Database,
	graphId: string,
	snapshotId: string,
	revision: number,
): void {
	transaction(db, () => {
		db.prepare(`
			INSERT INTO graph_snapshots (
			  graph_snapshot_id, graph_id, revision_no, graph_json, created_at
			) VALUES (?, ?, ?, '{}', ?)
		`).run(snapshotId, graphId, revision, at);
		db.prepare(
			"INSERT INTO graphs (graph_id, selected_snapshot_id, created_at, updated_at) VALUES (?, ?, ?, ?)",
		).run(graphId, snapshotId, at, at);
	});
}

function seedFlow(
	db: Database,
	flowRunId: string,
	snapshotId: string,
	status: string,
): void {
	db.prepare(`
		INSERT INTO flow_runs (
		  flow_run_id, graph_snapshot_id, status, created_at, started_at, terminal_at
		) VALUES (?, ?, ?, ?, ?, ?)
	`).run(
		flowRunId,
		snapshotId,
		status,
		at,
		["queued", "cancelled", "interrupted"].includes(status) ? null : at,
		["succeeded", "failed", "cancelled", "interrupted"].includes(status)
			? at
			: null,
	);
}

function seedNode(
	db: Database,
	flowRunId: string,
	nodeRunId: string,
	graphNodeId: string,
	attempt: number,
	status: string,
): number | null {
	const ready =
		status === "pending"
			? null
			: readyEvent(db, "node_run.ready", "node_run", nodeRunId);
	const started = ["pending", "ready", "cancelled", "interrupted"].includes(
		status,
	)
		? null
		: at;
	const terminal = ["succeeded", "failed", "cancelled", "interrupted"].includes(
		status,
	)
		? at
		: null;
	db.prepare(`
		INSERT INTO node_runs (
		  node_run_id, flow_run_id, graph_node_id, attempt, status, error_json,
		  ready_event_seq, created_at, started_at, terminal_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		nodeRunId,
		flowRunId,
		graphNodeId,
		attempt,
		status,
		status === "failed" ? '{"code":"failed"}' : null,
		ready,
		at,
		started,
		terminal,
	);
	return ready;
}

function seedActorConversation(
	db: Database,
	actorId: string,
	actorKind: "captain" | "ordinary" | "teammate" | "nimbling",
	teammateId: string | undefined,
	conversationId: string,
): void {
	let parent: string | null = null;
	if (actorKind === "ordinary" || actorKind === "nimbling") parent = "actor_captain";
	db.prepare(`
		INSERT INTO actors (
		  actor_id, actor_kind, parent_actor_id, teammate_id, lifecycle,
		  created_at, updated_at
		) VALUES (?, ?, ?, ?, 'active', ?, ?)
	`).run(actorId, actorKind, parent, teammateId ?? null, at, at);
	db.prepare(
		"INSERT INTO conversations (conversation_id, owner_actor_id, title, created_at) VALUES (?, ?, ?, ?)",
	).run(conversationId, actorId, conversationId, at);
}

function seedActorConversationWithParent(
	db: Database,
	actorId: string,
	parentActorId: string,
	conversationId: string,
): void {
	db.prepare(`
		INSERT INTO actors (
		  actor_id, actor_kind, parent_actor_id, lifecycle, created_at, updated_at
		) VALUES (?, 'ordinary', ?, 'active', ?, ?)
	`).run(actorId, parentActorId, at, at);
	db.prepare(
		"INSERT INTO conversations (conversation_id, owner_actor_id, title, created_at) VALUES (?, ?, ?, ?)",
	).run(conversationId, actorId, conversationId, at);
}

function seedUserItem(
	db: Database,
	conversationId: string,
	itemId: string,
	ordinal: number,
): void {
	db.prepare(`
		INSERT INTO conversation_items (
		  item_id, conversation_id, item_ordinal, item_kind, text_body, created_at
		) VALUES (?, ?, ?, 'user_input', 'input', ?)
	`).run(itemId, conversationId, ordinal, at);
}

function readyEvent(
	db: Database,
	type: "turn.ready" | "node_run.ready",
	subjectKind: "turn" | "node_run",
	subjectId: string,
): number {
	return Number(
		db
			.prepare(`
			INSERT INTO events (event_type, occurred_at, subject_kind, subject_id, payload_json)
			VALUES (?, ?, ?, ?, '{}')
		`)
			.run(type, at, subjectKind, subjectId).lastInsertRowid,
	);
}

function nodeResultDb(): Database {
	const db = runtimeDb();
	db.prepare("UPDATE node_runs SET status='succeeded', terminal_at=? WHERE node_run_id='node_pending'").run(at);
	db.prepare(`
		INSERT INTO artifacts (
		  artifact_id, artifact_kind, mime, size_bytes, sha256,
		  storage_kind, inline_bytes, created_at
		) VALUES ('result_artifact', 'test', 'text/plain', 1,
		  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
		  'inline', x'61', ?)
	`).run(at);
	return db;
}

function seedModelToolCall(
	db: Database,
	prefix: string,
	turnId: string,
	callOrdinal: number,
	itemOrdinal: number,
	toolId = "tool:agent.spawn",
): { modelCallId: string; toolInvocationId: string; toolCallItemId: string } {
	const modelCallId = `${prefix}_model`;
	const toolInvocationId = `${prefix}_tool`;
	const toolCallItemId = `${prefix}_call`;
	const conversationId = (
		db.prepare("SELECT conversation_id FROM turns WHERE turn_id = ?").get(turnId) as {
			conversation_id: string;
		}
	).conversation_id;
	transaction(db, () => {
		db.prepare(`
			INSERT INTO model_calls (
			  model_call_id, turn_id, call_ordinal, provider_id, model_id
			) VALUES (?, ?, ?, 'provider', 'model')
		`).run(modelCallId, turnId, callOrdinal);
		insertOperationParent(db, modelCallId, "model");
	});
	db.prepare(`
		INSERT INTO conversation_items (
		  item_id, conversation_id, item_ordinal, item_kind, json_body,
		  producer_turn_id, created_at
		) VALUES (?, ?, ?, 'tool_call', '{}', ?, ?)
	`).run(toolCallItemId, conversationId, itemOrdinal, turnId, at);
	db.prepare(`
		UPDATE model_calls SET response_first_item_id = ?, response_last_item_id = ?
		WHERE model_call_id = ?
	`).run(toolCallItemId, toolCallItemId, modelCallId);
	terminalizeOperation(db, modelCallId, "success");
	transaction(db, () => {
		db.prepare(`
			INSERT INTO tool_invocations (
			  tool_invocation_id, tool_id, source_model_call_id, source_tool_call_item_id
			) VALUES (?, ?, ?, ?)
		`).run(toolInvocationId, toolId, modelCallId, toolCallItemId);
		insertOperationParent(db, toolInvocationId, "tool");
	});
	return { modelCallId, toolInvocationId, toolCallItemId };
}

function insertModelCall(
	db: Database,
	modelCallId: string,
	turnId: string,
	callOrdinal: number,
): void {
	transaction(db, () => {
		db.prepare(`
			INSERT INTO model_calls (
			  model_call_id, turn_id, call_ordinal, provider_id, model_id
			) VALUES (?, ?, ?, 'provider', 'model')
		`).run(modelCallId, turnId, callOrdinal);
		insertOperationParent(db, modelCallId, "model");
	});
}

function seedUnknownCaptainModelBoundary(
	db: Database,
	modelCallId: string,
	callOrdinal: number,
): void {
	insertModelCall(db, modelCallId, "turn_captain", callOrdinal);
	db.prepare("UPDATE model_calls SET error_json='{}' WHERE model_call_id=?").run(
		modelCallId,
	);
	db.prepare(`
		UPDATE operations SET operation_status='crashed', outcome='unknown',
		  started_at=?, updated_at=?, terminal_at=? WHERE operation_id=?
	`).run(at, at, at, modelCallId);
}

function insertProducedItem(
	db: Database,
	itemId: string,
	turnId: string,
	itemOrdinal: number,
	itemKind: "assistant_output" | "tool_call" | "tool_result" | "system",
	jsonBody = "{}",
): void {
	const conversationId = (
		db.prepare("SELECT conversation_id FROM turns WHERE turn_id = ?").get(turnId) as {
			conversation_id: string;
		}
	).conversation_id;
	db.prepare(`
		INSERT INTO conversation_items (
		  item_id, conversation_id, item_ordinal, item_kind, json_body,
		  producer_turn_id, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?)
	`).run(itemId, conversationId, itemOrdinal, itemKind, jsonBody, turnId, at);
}

function setModelResponse(
	db: Database,
	modelCallId: string,
	firstItemId: string,
	lastItemId: string,
): void {
	db.prepare(`
		UPDATE model_calls SET response_first_item_id = ?, response_last_item_id = ?
		WHERE model_call_id = ?
	`).run(firstItemId, lastItemId, modelCallId);
}

function finishModelTool(
	db: Database,
	toolInvocationId: string,
	turnId: string,
	resultItemId: string,
	itemOrdinal: number,
	outcome: "success" | "invalid",
): void {
	const conversationId = (
		db.prepare("SELECT conversation_id FROM turns WHERE turn_id = ?").get(turnId) as {
			conversation_id: string;
		}
	).conversation_id;
	const error =
		outcome === "invalid"
			? { code: "busy", message: "Tool is busy.", retryable: false }
			: null;
	const resultBody = {
		tool_invocation_id: toolInvocationId,
		ok: outcome === "success",
		payload_kind: "tool_result",
		payload: {
			summary: outcome === "success" ? "Tool completed." : "Tool is busy.",
			structured: error ?? { ok: true },
		},
		render_profile: "toolResult",
		error,
	};
	db.prepare(`
		INSERT INTO conversation_items (
		  item_id, conversation_id, item_ordinal, item_kind, json_body,
		  producer_turn_id, created_at
		) VALUES (?, ?, ?, 'tool_result', ?, ?, ?)
	`).run(
		resultItemId,
		conversationId,
		itemOrdinal,
		JSON.stringify(resultBody),
		turnId,
		at,
	);
	db.prepare(`
		UPDATE tool_invocations SET result_item_id = ?, error_json = ?
		WHERE tool_invocation_id = ?
	`).run(
		resultItemId,
		error === null ? null : JSON.stringify(error),
		toolInvocationId,
	);
	terminalizeOperation(db, toolInvocationId, outcome);
}

function prepareModelToolFailureResult(
	db: Database,
	toolInvocationId: string,
	resultItemId: string,
	resultJson: string,
	errorJson: string,
): void {
	db.prepare(`
		INSERT INTO conversation_items (
		  item_id, conversation_id, item_ordinal, item_kind, json_body,
		  producer_turn_id, created_at
		) VALUES (?, 'conversation_captain', 3, 'tool_result', ?, 'turn_captain', ?)
	`).run(resultItemId, resultJson, at);
	db.prepare(`
		UPDATE tool_invocations SET result_item_id=?, error_json=?
		WHERE tool_invocation_id=?
	`).run(resultItemId, errorJson, toolInvocationId);
}

function insertChildTurn(
	db: Database,
	turnId: string,
	actorId: string,
	conversationId: string,
	parentTurnId: string,
	turnOrdinal: number,
): void {
	const inputItemId = `${turnId}_input`;
	seedUserItem(db, conversationId, inputItemId, turnOrdinal);
	const ready = readyEvent(db, "turn.ready", "turn", turnId);
	db.prepare(`
		INSERT INTO turns (
		  turn_id, conversation_id, input_item_id, actor_id, parent_turn_id,
		  ready_event_seq, status, turn_ordinal, created_at
		) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)
	`).run(
		turnId,
		conversationId,
		inputItemId,
		actorId,
		parentTurnId,
		ready,
		turnOrdinal,
		at,
	);
}

function insertDirectToolChild(
	db: Database,
	id: string,
	nodeRunId: string,
	toolId = "tool:test",
): void {
	db.prepare(`
		INSERT INTO tool_invocations (
		  tool_invocation_id, tool_id, direct_node_run_id, direct_input_json
		) VALUES (?, ?, ?, '{}')
	`).run(id, toolId, nodeRunId);
}

function insertOperationParent(
	db: Database,
	id: string,
	kind: "model" | "tool" | "typescript" | "shell",
): void {
	db.prepare(`
		INSERT INTO operations (
		  operation_id, operation_kind, operation_status, created_at, updated_at
		) VALUES (?, ?, 'starting', ?, ?)
	`).run(id, kind, at, at);
}

function terminalizeOperation(db: Database, id: string, outcome: string): void {
	db.prepare(`
		UPDATE operations SET operation_status = 'finished', outcome = ?,
		  updated_at = ?, terminal_at = ? WHERE operation_id = ?
	`).run(outcome, at, at, id);
}

function insertCommand(
	db: Database,
	input: CommandShape & {
		command_id: string;
		client_command_id: string;
		queue_seq: number;
		status: string;
		applied_turn_id?: string;
		applied_flow_run_id?: string;
		failure_code?: string;
		failure_json?: string;
	},
): void {
	db.prepare(`
		INSERT INTO commands (
		  command_id, client_command_id, request_hash, command_type, queue_scope, queue_seq,
		  input_item_id, answer_json, target_graph_id, target_graph_snapshot_id,
		  target_conversation_id, target_turn_id, target_flow_run_id,
		   target_input_request_id, status,
		  applied_turn_id,  applied_flow_run_id,
		  failure_code, failure_json, created_at, updated_at, terminal_at
		) VALUES (?, ?, 'hash', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		input.command_id,
		input.client_command_id,
		input.command_type,
		input.queue_scope,
		input.queue_seq,
		input.input_item_id ?? null,
		input.answer_json ?? null,
		input.target_graph_id ?? null,
		input.target_graph_snapshot_id ?? null,
		input.target_conversation_id ?? null,
		input.target_turn_id ?? null,
		input.target_flow_run_id ?? null,
		input.target_input_request_id ?? null,
		input.status,
		input.applied_turn_id ?? null,
		input.applied_flow_run_id ?? null,
		input.failure_code ?? null,
		input.failure_json ?? null,
		at,
		at,
		input.status === "queued" ? null : at,
	);
}

function applyCommand(
	db: Database,
	commandId: string,
	effect: {
		applied_turn_id?: string;
		applied_flow_run_id?: string;
	},
): void {
	db.prepare(`
		UPDATE commands SET status = 'applied', applied_turn_id = ?,
		  applied_flow_run_id = ?, updated_at = ?, terminal_at = ? WHERE command_id = ?
	`).run(
		effect.applied_turn_id ?? null,
		effect.applied_flow_run_id ?? null,
		at,
		at,
		commandId,
	);
}

function transaction(db: Database, fn: () => void): void {
	const run = db.transaction(fn);
	run.immediate();
}

function rows<T>(db: SqliteDatabase | Database, sql: string): T[] {
	return db.prepare(sql).all() as T[];
}

async function openFileSession(sessionId: string): Promise<SessionDbHandle> {
	const root = tempRoot();
	const opened = await openSessionDb({
		session_id: sessionId,
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	return opened.db;
}

function createRawContractDb(
	path: string,
	sessionId: string,
): void {
	const db = new Database(path, { strict: true });
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA recursive_triggers = ON");
	// One transaction: about 380 statements committed one by one each wait for the disk,
	// which took 250 ms alone and over 1 s with eight test workers writing at once.
	db.exec("BEGIN");
	db.exec(SESSION_SCHEMA_SQL);
	db.prepare(
		"INSERT INTO storage_metadata (session_id, created_at) VALUES (?, ?)",
	).run(sessionId, at);
	db.exec("COMMIT");
	db.close();
}

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "nimblings-database-refactor-phase1-"));
	roots.push(root);
	mkdirSync(root, { recursive: true });
	return root;
}
