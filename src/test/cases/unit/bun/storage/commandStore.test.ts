import { afterEach, describe, expect, it } from "vitest";

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	closeSessionDb,
	openSessionDb,
	readCommandByClientIdSync,
	submitCommand,
	type SessionDbHandle,
} from "../../../../../storage";

let db: SessionDbHandle | undefined;
let root: string | undefined;

afterEach(async () => {
	if (db) await closeSessionDb(db);
	if (root) rmSync(root, { recursive: true, force: true });
	db = undefined;
	root = undefined;
});

describe("command store input-answer lineage", () => {
	it("AGENT-003 W remediation late distinct answer lineage leaves a missing request eligible for normal validation", async () => {
		root = mkdtempSync(join(tmpdir(), "nimblings-command-lineage-"));
		db = (
			await openSessionDb({
				session_id: "session_command_lineage",
				project_root: root,
				state_dir: root,
				create_if_missing: true,
			})
		).db;
		expect(
			submitCommand(db, {
				client_command_id: "command_missing_input_answer",
				command_type: "input.answer",
				input_request_id: "input_request_missing",
				answer: "late distinct answer",
				now: "2026-07-04T00:00:00.000Z",
			}),
		).toMatchObject({ kind: "rejected" });
		expect(
			readCommandByClientIdSync(db, "command_missing_input_answer"),
		).toBeNull();
	});
});
