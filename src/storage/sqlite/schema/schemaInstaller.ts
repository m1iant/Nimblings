import { Database } from "bun:sqlite";
import { type SqliteDatabase } from "../driverTypes";
import { SESSION_SCHEMA_SQL } from "./schema";

type SchemaObject = {
	type: string;
	name: string;
	tbl_name: string;
	sql: string | null;
};

let expectedSchemaObjects: SchemaObject[] | undefined;

export class SessionSchemaRejectedError extends Error {
	readonly code = "session_schema_rejected";
	readonly reason: string;

	constructor(reason: string) {
		super(`session_schema_rejected: ${reason}`);
		this.name = "SessionSchemaRejectedError";
		this.reason = reason;
	}
}

export function installOrValidateSchema(
	sqlite: SqliteDatabase,
	sessionId: string,
	createdAt = new Date().toISOString(),
): "created" | "validated" {
	const objects = readSchemaObjects(sqlite);
	if (objects.length === 0) {
		installSchema(sqlite, sessionId, createdAt);
		validateSchema(sqlite, sessionId);
		return "created";
	}
	validateSchema(sqlite, sessionId);
	return "validated";
}

export function validateSchema(
	sqlite: SqliteDatabase,
	sessionId: string,
): void {
	const actual = readSchemaObjects(sqlite);
	const expected = getExpectedSchemaObjects();
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new SessionSchemaRejectedError(
			"Database objects do not exactly match the Session schema. Please create a new Session.",
		);
	}

	validateMetadata(sqlite, sessionId);
}

function validateMetadata(
	sqlite: SqliteDatabase,
	sessionId: string,
): void {
	const rows = sqlite
		.prepare(
			"SELECT session_id, created_at FROM storage_metadata",
		)
		.all() as Array<{
		session_id: string;
		created_at: string;
	}>;
	if (rows.length !== 1) {
		throw new SessionSchemaRejectedError(
			"storage_metadata must contain exactly one row",
		);
	}
	const [metadata] = rows;
	if (metadata.session_id !== sessionId) {
		throw new SessionSchemaRejectedError(
			`database belongs to Session ${metadata.session_id}, not ${sessionId}`,
		);
	}
}

function installSchema(
	sqlite: SqliteDatabase,
	sessionId: string,
	createdAt: string,
): void {
	sqlite.exec("BEGIN IMMEDIATE");
	try {
		sqlite.exec(SESSION_SCHEMA_SQL);
		sqlite
			.prepare(
				"INSERT INTO storage_metadata (session_id, created_at) VALUES (?, ?)",
			)
			.run(sessionId, createdAt);
		sqlite.exec("COMMIT");
	} catch (error) {
		try {
			sqlite.exec("ROLLBACK");
		} catch {
			// Preserve the original schema-installation error.
		}
		throw error;
	}
}

function getExpectedSchemaObjects(): SchemaObject[] {
	if (expectedSchemaObjects) return expectedSchemaObjects;
	const reference = new Database(":memory:", { strict: true });
	try {
		reference.exec("PRAGMA foreign_keys = ON");
		reference.exec("PRAGMA recursive_triggers = ON");
		reference.exec(SESSION_SCHEMA_SQL);
		expectedSchemaObjects = readSchemaObjects(
			reference as unknown as SqliteDatabase,
		);
		return expectedSchemaObjects;
	} finally {
		reference.close();
	}
}

function readSchemaObjects(sqlite: SqliteDatabase): SchemaObject[] {
	return sqlite
		.prepare(`
			SELECT type, name, tbl_name, sql
			FROM sqlite_master
			WHERE type IN ('table', 'index', 'trigger', 'view')
			ORDER BY type, name
		`)
		.all() as SchemaObject[];
}
