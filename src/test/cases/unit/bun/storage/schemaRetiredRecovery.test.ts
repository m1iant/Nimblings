import { PRODUCT_TABLE_NAMES } from "../../../../../storage/sqlite/schema/schema";
import { submitCommand } from "../../../../../storage";
import { openIdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { startRunningFlow } from "../../../../support/fixtures/storage/sessionStopFixture";
import { parseEventDraft } from "../../../../../storage/eventWriter";
import { flowRunAttemptLinkPayloadSchema } from "../../../../../core";
import { Database } from "bun:sqlite";
import { describe, expect, it } from "vitest";

import type { SqliteDatabase } from "../../../../../storage/sqlite/driverTypes";
import { installOrValidateSchema } from "../../../../../storage/sqlite/schema/schemaInstaller";

// Version19 deletes the same-Run recovery protocol. Failed/interrupted/cancelled Restart,
// live Guard links and continuation retain their real invariants. Clock: 2030-01-01.

const at = "2030-01-01T00:00:00.000Z";

function memoryDb(): Database {
	const db = new Database(":memory:", { strict: true });
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA recursive_triggers = ON");
	installOrValidateSchema(db as unknown as SqliteDatabase, "session_test", at);
	return db;
}

function event(db: Database, type: string, subjectKind: string, subjectId: string, cause?: number, payload = "{}"): number {
	return Number(
		db.prepare(`
			INSERT INTO events (event_type, occurred_at, subject_kind, subject_id, caused_by_event_seq, payload_json)
			VALUES (?, ?, ?, ?, ?, ?)
		`).run(type, at, subjectKind, subjectId, cause ?? null, payload).lastInsertRowid,
	);
}

function seedFlow(db: Database, flowRunId: string, status: string): void {
	db.prepare(`
		INSERT INTO flow_runs (flow_run_id, graph_snapshot_id, status, created_at, started_at, terminal_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`).run(
		flowRunId,
		"snapshot",
		status,
		at,
		["queued", "interrupted"].includes(status) ? null : at,
		["succeeded", "failed", "cancelled", "interrupted"].includes(status) ? at : null,
	);
}

function seedNode(db: Database, flowRunId: string, nodeRunId: string, graphNodeId: string, attempt: number, status: string): void {
	const ready = event(db, "node_run.ready", "node_run", nodeRunId);
	const terminal = ["succeeded", "failed", "cancelled", "interrupted"].includes(status);
	db.prepare(`
		INSERT INTO node_runs (node_run_id, flow_run_id, graph_node_id, attempt, status, error_json, ready_event_seq, created_at, started_at, terminal_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(nodeRunId, flowRunId, graphNodeId, attempt, status, status === "failed" ? '{"code":"failed"}' : null, ready, at, at, terminal ? at : null);
}

function world(flowRunStatus: string = "running"): Database {
	const db = memoryDb();
	db.exec("BEGIN IMMEDIATE");
	db.prepare("INSERT INTO graph_snapshots (graph_snapshot_id, graph_id, revision_no, graph_json, created_at) VALUES ('snapshot','graph',1, '{}',?)").run(at);
	db.prepare("INSERT INTO graphs (graph_id, selected_snapshot_id, created_at, updated_at) VALUES ('graph','snapshot',?,?)").run(at, at);
	db.exec("COMMIT");
	seedFlow(db, "flow", flowRunStatus);
	seedNode(db, "flow", "node_a", "graph_node_a", 1, flowRunStatus === "running" ? "running" : "failed");
	return db;
}

interface CommandRow {
	id: string;
	type: string;
	scope: string;
	status: string;
	target_flow?: string;
	target_conversation?: string;
	input_item?: string;
	applied_turn?: string;
	applied_flow?: string;
}

let commandSeq = 0;

function insertCommand(db: Database, row: CommandRow): void {
	commandSeq += 1;
	db.prepare(`
		INSERT INTO commands (
		  command_id, client_command_id, request_hash, command_type, queue_scope, queue_seq, input_item_id,
		  target_conversation_id, target_flow_run_id, status,
		  applied_turn_id, applied_flow_run_id, failure_code, created_at, updated_at, terminal_at
		) VALUES (?, ?, 'hash', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
	`).run(
		row.id, `${row.id}_client`, row.type, row.scope, commandSeq, row.input_item ?? null, row.target_conversation ?? null,
		row.target_flow ?? null, row.status, row.applied_turn ?? null,
		row.applied_flow ?? null, at, at, row.status === "queued" ? null : at,
	);
}

const names = (db: Database, kind: "trigger" | "index"): string[] =>
	(db.prepare("SELECT name FROM sqlite_master WHERE type = ?").all(kind) as { name: string }[]).map((row) => row.name);

const RETIRED_TRIGGERS = [
	"flow_runs_validate_recovery_pointer_after_insert", "flow_runs_validate_recovery_pointer_after_update",
	"flow_runs_validate_exact_pointer_after_insert", "flow_runs_validate_exact_pointer_after_update",
	"flow_runs_reject_hidden_recovery_after_insert", "flow_runs_reject_hidden_recovery_after_update",
	"events_recovery_shape_after_insert", "events_validate_recovery_subject_after_insert",
	"events_validate_recovery_closure_after_insert", "events_validate_upstream_guard_recovery_after_insert",
	"commands_validate_recovery_fence_after_insert", "commands_validate_recovery_closure_after_insert",
	"commands_validate_recovery_protocol_after_insert", "commands_validate_recovery_protocol_after_update",
];
const RETIRED_INDEXES = [
	"events_one_recovery_eligibility_idx", "events_one_recovery_resolution_idx", "commands_one_live_recovery_choice_idx",
];

describe("the retired same-Run recovery protocol", () => {
	it("has none of its triggers or unique indexes, and keeps the live Attempt link, retry and continuation ones", () => {
		const db = memoryDb();
		const triggers = names(db, "trigger");
		const indexes = names(db, "index");
		for (const name of RETIRED_TRIGGERS) expect(triggers, name).not.toContain(name);
		for (const name of RETIRED_INDEXES) expect(indexes, name).not.toContain(name);
		for (const name of [
			"events_validate_attempt_link_after_insert", "events_validate_captain_retry_after_insert",
			"events_validate_captain_retry_chain_after_insert", "events_validate_captain_retry_descendants_after_insert",
			"commands_validate_fresh_effect_after_insert", "commands_validate_effect_after_insert",
			"commands_validate_effect_after_update", "commands_validate_fresh_effect_after_update",
			"commands_validate_control_effect_after_insert", "flow_runs_lifecycle_before_update",
		]) expect(triggers, name).toContain(name);
		for (const name of ["events_one_attempt_link_idx", "events_one_guard_recheck_idx", "events_one_captain_retryable_per_turn_idx"]) {
			expect(indexes, name).toContain(name);
		}
		db.close();
	});

	it("cannot put a Flow into the deleted needs_recovery state", () => {
		const db = world();
		expect(() => db.prepare("UPDATE flow_runs SET status='needs_recovery' WHERE flow_run_id='flow'").run()).toThrow(/illegal FlowRun lifecycle transition|CHECK constraint failed/);
		expect(db.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow'").get()).toEqual({status:"running"});
		db.close();
	});

	it("refuses the deleted Command type at schema admission", () => {
		const db = world("interrupted");
		expect(() => insertCommand(db, {id:"resume",type:"flow.recovery_resume",scope:"session:flow",status:"applied",target_flow:"flow"})).toThrow(/CHECK constraint failed/);
		db.close();
	});

	it("refuses an Attempt link of the retired recovery kind and keeps the Guard repair link exact", () => {
		const db = world("running");
		db.prepare("UPDATE node_runs SET status='failed', terminal_at=?, error_json='{\"code\":\"failed\"}' WHERE node_run_id='node_a'").run(at);
		seedNode(db, "flow", "node_b", "graph_node_a", 2, "running");
		const cause = event(db, "node_run.ready", "node_run", "node_cause");
		const link = (kind: string, extra: Record<string, string>) =>
			event(db, "node_run.attempt_linked", "node_run", "node_b", cause, JSON.stringify({ previous_node_run_id: "node_a", kind, ...extra }));
		expect(() => link("recovery", { recovery_id: "node_a" })).toThrow("attempt link requires its exact same-node predecessor and cause");
		// The cause of a Guard repair link must be the recorded Guard check it names.
		expect(() => link("guard_repair", { guard_check_id: "guard_missing" })).toThrow("attempt link requires its exact same-node predecessor and cause");
		db.close();
	});


	it("still applies the live Commands: Restart of an interrupted Flow", () => {
		const db = world("interrupted");
		seedFlow(db, "flow_new", "queued");
		db.exec("BEGIN IMMEDIATE");
		insertCommand(db, { id: "restart_ok", type: "flow.restart", scope: "session:flow", status: "applied", target_flow: "flow", applied_flow: "flow_new" });
		db.exec("COMMIT");
		expect(db.prepare("SELECT status FROM commands WHERE command_id='restart_ok'").get()).toEqual({ status: "applied" });
		// A Restart that does not create a distinct queued FlowRun is still refused.
		db.exec("BEGIN IMMEDIATE");
		expect(() => insertCommand(db, { id: "restart_same", type: "flow.restart", scope: "session:flow", status: "applied", target_flow: "flow", applied_flow: "flow" }))
			.toThrow();
		db.exec("ROLLBACK");
		db.close();
	});
});


describe("the fresh schema excludes sealed same-Run recovery slots", () => {
	for (const [table, column] of [["commands", "target_recovery_node_run_id"], ["flow_runs", "recovery_node_run_id"], ["commands", "applied_node_run_id"]]) {
		it(`does not install ${table}.${column}`, () => {
			const db = memoryDb();
			try { expect((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name)).not.toContain(column); }
			finally { db.close(); }
		});
	}
	it("enumerates exactly the installed product tables, without adding a parallel recovery table", () => {
		const db = memoryDb();
		try {
			const installed = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {name: string}[]).map(row => row.name);
			expect(installed).toEqual([...PRODUCT_TABLE_NAMES].sort());
			expect(installed).not.toContain("flow_reopen_retries"); expect(installed).not.toContain("conversation_reopen_gates");
		} finally { db.close(); }
	});
	it("does not install the dedicated retired-recovery-event rejection trigger", () => {
		const db = memoryDb();
		try { expect(db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='events_reject_retired_recovery_before_insert'").all()).toEqual([]); }
		finally { db.close(); }
	});
	it("rejects the deleted recovery command at public admission without changing history or effects", async () => {
		const world = await openIdleWorld(); startRunningFlow(world, "flow_source");
		const rows = () => ["commands", "events", "flow_runs", "node_runs", "turns"].map(table => world.db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
		const before = rows();
		const result = submitCommand(world.db, { command_type: "flow.recovery_resume" as never, client_command_id: "retired_command",
			flow_run_id: "flow_source", recovery_node_run_id: "retired_node", now: world.tick() } as Parameters<typeof submitCommand>[1]);
		expect.soft(result).toMatchObject({ kind: "rejected", code: expect.stringMatching(/invalid|unsupported|retired/), message: expect.any(String) });
		expect(rows()).toEqual(before);
	});

	for (const type of ["node_run.recovery_eligible", "node_run.recovery_selected", "node_run.recovery_abandoned"] as const) {
		it(`does not register ${type} in the normalized event contract`, () => {
			expect(() => parseEventDraft({event_type:type, subject_kind:"node_run",subject_id:"node",occurred_at:at,payload:{}})).toThrow();
		});
	}
	for (const type of ["turn.stop", "flow.recovery_resume"] as const) it(`does not accept ${type} as a command Event payload`, () => {
		expect(() => parseEventDraft({event_type:"command.applied",subject_kind:"command",subject_id:"old",occurred_at:at,payload:{command_type:type}})).toThrow();
	});
	it("rejects the old recovery attempt-link kind", () => {
		expect(flowRunAttemptLinkPayloadSchema.safeParse({ previous_node_run_id: "old", kind: "recovery", recovery_id: "old" }).success).toBe(false);
	});
	for (const [kind, payload] of [
		["guard_repair", { previous_node_run_id: "old", kind: "guard_repair", guard_check_id: "check" }],
		["guard_recheck", { previous_node_run_id: "old", kind: "guard_recheck", guard_check_id: "check" }],
		["host_reopen", { previous_node_run_id: "old", kind: "host_reopen" }],
	] as const) it(`preserves the live ${kind} attempt-link shape`, () => {
		expect(flowRunAttemptLinkPayloadSchema.safeParse(payload).success).toBe(true);
	});
});
