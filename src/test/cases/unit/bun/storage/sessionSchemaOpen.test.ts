import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ensureCaptainActorConversation } from "../../../../../storage/agents/actorWriter";
import { createSessionDbHandle, openSessionDbSync, resolveSessionDbRef } from "../../../../../storage/sessions/sessionDb";
import { SESSION_SCHEMA_SQL } from "../../../../../storage/sqlite/schema/schema";
import * as installer from "../../../../../storage/sqlite/schema/schemaInstaller";
import { validateSchema } from "../../../../../storage/sqlite/schema/schemaInstaller";
import type { SqliteDatabase } from "../../../../../storage/sqlite/driverTypes";
import { createWorkspaceSessionCatalog } from "../../../../../storage/sessions/workspaceSessionCatalog";

const roots: string[] = [];
const at = "2026-09-27T00:00:00.000Z";
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function workspace() {
	const root = mkdtempSync(join(tmpdir(), "nimblings-schema-open-"));
	roots.push(root);
	return root;
}
function sameBytesDigest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}
function seedSession(projectRoot: string, sessionId: string, schemaSql = SESSION_SCHEMA_SQL) {
	const session = resolveSessionDbRef({ project_root: projectRoot, session_id: sessionId });
	mkdirSync(dirname(session.db_path), { recursive: true });
	const sqlite = new Database(session.db_path, { strict: true });
	const db = createSessionDbHandle(sqlite as unknown as SqliteDatabase, session);
	try {
		sqlite.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
		sqlite.exec("BEGIN");
		sqlite.exec(schemaSql);
		sqlite.prepare("INSERT INTO storage_metadata (session_id, created_at) VALUES (?, ?)").run(sessionId, at);
		sqlite.exec("COMMIT");
		ensureCaptainActorConversation(db, { title: `History ${sessionId}`, created_at: at });
		return { path: session.db_path };
	} finally { db.close(); }
}
const mismatch = /Database objects do not exactly match.*Please create a new Session/u;
const obsoleteSchema = SESSION_SCHEMA_SQL.replace("CREATE TABLE storage_metadata (", "CREATE TABLE storage_metadata (obsolete_marker TEXT,");

describe("Session databases and the exact schema", () => {
	it("creates a new database with Session identity", () => {
		const root = workspace();
		const created = openSessionDbSync({ project_root: root, session_id: "fresh" });
		try { expect(created.db.sqlite.prepare("SELECT session_id FROM storage_metadata").get()).toEqual({ session_id: "fresh" }); }
		finally { created.db.close(); }
	});

	it("rejects obsolete metadata without copying or rewriting the database", () => {
		const root = workspace();
		const old = seedSession(root, "older", obsoleteSchema);
		const bytes = readFileSync(old.path);
		expect(() => openSessionDbSync({ project_root: root, session_id: "older", create_if_missing: false })).toThrow(mismatch);
		expect(sameBytesDigest(readFileSync(old.path))).toBe(sameBytesDigest(bytes));
		expect(readdirSync(dirname(old.path)).filter(name => name.includes("backup"))).toEqual([]);
	});

	it("rejects a database whose objects differ from the current schema", () => {
		const root = workspace();
		seedSession(root, "drift", SESSION_SCHEMA_SQL.replace("CREATE TRIGGER storage_metadata_no_delete", "CREATE TRIGGER storage_metadata_no_delete_renamed"));
		expect(() => openSessionDbSync({ project_root: root, session_id: "drift", create_if_missing: false })).toThrow("do not exactly match");
	});

	it("has no upgrade step left: no entry point, no handle field", () => {
		expect(installer).not.toHaveProperty("migrateAndValidateSessionSchema");
		expect(installer).not.toHaveProperty("validateReadableSessionSchema");
		const root = workspace();
		const created = openSessionDbSync({ project_root: root, session_id: "handle" });
		try { expect(created.db).not.toHaveProperty("upgradedFromSchema"); }
		finally { created.db.close(); }
	});

	it("rejects a database of another Session's identity without copying it", () => {
		const root = workspace();
		const old = seedSession(root, "old");
		const bytes = readFileSync(old.path);
		const misnamed = resolveSessionDbRef({ project_root: root, session_id: "renamed" }).db_path;
		writeFileSync(misnamed, bytes);
		expect(() => openSessionDbSync({ project_root: root, session_id: "renamed", create_if_missing: false })).toThrow("session_schema_rejected");
		expect(sameBytesDigest(readFileSync(misnamed))).toBe(sameBytesDigest(bytes));
		expect(readdirSync(dirname(misnamed)).filter(name => name.includes("backup"))).toEqual([]);
	});

	it("lists a database with obsolete metadata as one row that cannot be opened and says why, and lists the others as before", () => {
		const root = workspace();
		const old = seedSession(root, "old", obsoleteSchema);
		const bytes = readFileSync(old.path);
		const fresh = openSessionDbSync({ project_root: root, session_id: "new" }).db;
		try { ensureCaptainActorConversation(fresh, { title: "New history", created_at: at }); }
		finally { fresh.close(); }
		const catalog = createWorkspaceSessionCatalog({ project_root: root });
		const rows = catalog.list();
		expect(rows.map(row => row.session_id).sort()).toEqual(["new", "old"]);
		const oldRow = rows.find(row => row.session_id === "old")!;
		expect(oldRow.unopenable_reason).toMatch(mismatch);
		expect(oldRow).toMatchObject({ conversation_count: 0, flow_run_count: 0, active_flow_run_count: 0, needs_recovery_flow_run_count: 0, interrupted_flow_run_count: 0, reopen_report_open_item_count: null });
		expect(rows.find(row => row.session_id === "new")).not.toHaveProperty("unopenable_reason");
		expect(() => catalog.read("old", () => true)).toThrow("session_schema_rejected");
		expect(sameBytesDigest(readFileSync(old.path))).toBe(sameBytesDigest(bytes));
	});

	it("keeps empty and missing files rejected without initialization", () => {
		const root = workspace();
		const empty = resolveSessionDbRef({ project_root: root, session_id: "empty" }).db_path;
		mkdirSync(dirname(empty), { recursive: true });
		writeFileSync(empty, "");
		expect(() => openSessionDbSync({ project_root: root, session_id: "empty", create_if_missing: false })).toThrow("session_schema_rejected");
		expect(readFileSync(empty)).toHaveLength(0);
		expect(() => openSessionDbSync({ project_root: root, session_id: "missing", create_if_missing: false })).toThrow("does not exist");
		expect(existsSync(resolveSessionDbRef({ project_root: root, session_id: "missing" }).db_path)).toBe(false);
	});

	it("requires the exact Session identity for the current schema", () => {
		const db = new Database(":memory:", { strict: true });
		try {
			db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON");
			db.exec(SESSION_SCHEMA_SQL);
			db.prepare("INSERT INTO storage_metadata VALUES (?, ?)").run("exact", at);
			expect(() => validateSchema(db as unknown as SqliteDatabase, "other")).toThrow("session_schema_rejected");
			validateSchema(db as unknown as SqliteDatabase, "exact");
		} finally { db.close(); }
	});
});
