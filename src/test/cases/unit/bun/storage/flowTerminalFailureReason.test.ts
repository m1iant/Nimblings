import { describe, expect, it } from "vitest";

import { buildLinearDraftGraph } from "../../../../support";
import {
	type AppServerContext,
	listenAppServerNodeHttpServer,
} from "../../../../../server";
import { failRuntimeException } from "../../../../../storage/sessions/runtimeExceptionFactOwner";
import {
	createRunningGraphNodeFixture,
} from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

type Db = Awaited<ReturnType<typeof openTempSessionDb>>;

async function openFixture(): Promise<Db> {
	const db = await openTempSessionDb();
	await createRunningGraphNodeFixture(db, {
		graphVersionId: "graph_version_failure_reason",
		flowRunId: "flow_run_failure_reason",
		nodeRunId: "node_run_failure_reason",
		graphNodeId: "ai_complete",
		draft: buildLinearDraftGraph(),
		createdAt: "2026-05-23T21:00:00.000Z",
	});
	return db;
}

function terminalPayload(db: Db): Record<string, unknown> {
	const row = db.sqlite
		.prepare(
			"SELECT payload_json FROM events WHERE event_type='flow_run.terminal' AND subject_id='flow_run_failure_reason'",
		)
		.get() as { payload_json: string };
	return JSON.parse(row.payload_json);
}

async function readPage(db: Db): Promise<Record<string, any>> {
	const context = {
		sessionId: "session_app_server",
		projectRoot: db.session.project_root,
		db,
	} as AppServerContext;
	const listener = await listenAppServerNodeHttpServer(context);
	try {
		const response = await fetch(
			`${listener.url}/sessions/session_app_server/flow-runs/flow_run_failure_reason`,
		);
		return (await response.json()) as Record<string, any>;
	} finally {
		await listener.close();
	}
}

describe("flow_run.terminal records why a Flow failed outside any node", () => {
	it("stores kind, message and where, and the FlowRun page shows them", async () => {
		const db = await openFixture();
		// No node_run_id: the exception was thrown outside every node, so no node is marked failed.
		failRuntimeException(db, {
			flow_run_id: "flow_run_failure_reason",
			where: "flow_loop",
			error: {
				name: "TypeError",
				message: "x".repeat(5000),
				stack: "STACK_SHOULD_NOT_BE_COPIED",
				secret: "SECRET_SHOULD_NOT_BE_COPIED",
			},
			terminal_at: "2026-05-23T21:00:02.000Z",
		});
		const payload = terminalPayload(db) as any;
		expect(payload.status).toBe("failed");
		expect(payload.failure.kind).toBe("TypeError");
		expect(payload.failure.where).toBe("flow_loop");
		expect(payload.failure.message.length).toBe(2000);
		expect(Object.keys(payload.failure).sort()).toEqual(["kind", "message", "where"]);
		expect(JSON.stringify(payload)).not.toContain("SECRET_SHOULD_NOT_BE_COPIED");
		expect(JSON.stringify(payload)).not.toContain("STACK_SHOULD_NOT_BE_COPIED");

		const page = await readPage(db);
		expect(page.flow_status).toBe("failed");
		expect(page.nodes.some((node: any) => node.status === "failed")).toBe(false);
		expect(page.latest_error.code).toBe("flow_run_failed");
		expect(page.latest_error.message).toContain("TypeError");
		expect(page.latest_error.message).toContain("flow_loop");
		// The page shows the message in the one form it keeps for any failure text (cut to its display length), in the
		// sentence and in details alike.
		expect(page.latest_error.details.failure).toEqual({ ...payload.failure, message: page.latest_error.details.failure.message });
		expect(page.latest_error.details.failure.message.length).toBeLessThanOrEqual(1201); // 1200 characters and the cut mark
		expect(page.latest_error.message).toBe(`Failure: TypeError in flow_loop: ${page.latest_error.details.failure.message}`);
	});

	it("keeps a terminal event without failure readable (older events)", async () => {
		const db = await openFixture();
		// An event written before the field existed: payload is only {status}. Status rows are
		// written directly because the fixture Flow has no other way to end without a node.
		db.sqlite.exec("PRAGMA foreign_keys=OFF");
		db.sqlite
			.prepare("UPDATE node_runs SET status='interrupted', terminal_at='2026-05-23T21:00:02.000Z' WHERE node_run_id='node_run_failure_reason'")
			.run();
		db.sqlite
			.prepare("UPDATE flow_runs SET status='failed', terminal_at='2026-05-23T21:00:02.000Z' WHERE flow_run_id='flow_run_failure_reason'")
			.run();
		db.sqlite
			.prepare(
				"INSERT INTO events (event_type, occurred_at, subject_kind, subject_id, payload_json) VALUES ('flow_run.terminal','2026-05-23T21:00:02.000Z','flow_run','flow_run_failure_reason','{\"status\":\"failed\"}')",
			)
			.run();
		const page = await readPage(db);
		expect(page.latest_error.code).toBe("flow_run_failed");
		expect(page.latest_error.details?.failure).toBeUndefined();
	});

	// Length and well-formedness only; the text itself is shown as it is (tool-display.md: errors verbatim).
	const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
	it("cuts the stored message without splitting a surrogate pair, and the page shows well-formed text in both places", async () => {
		const db = await openFixture();
		failRuntimeException(db, {
			flow_run_id: "flow_run_failure_reason",
			where: "flow_loop",
			// The 2000th teammate is the first half of a pair, and a lone half sits earlier.
			error: { name: "RangeError", message: `bad\ud800 ${"x".repeat(1994)}\u{1F600} tail` },
			terminal_at: "2026-05-23T21:00:02.000Z",
		});
		const stored = (terminalPayload(db) as any).failure.message as string;
		expect(stored.length).toBeLessThanOrEqual(2000);
		expect(stored).not.toMatch(loneSurrogate);
		expect(stored.startsWith("bad\ufffd ")).toBe(true);
		const page = await readPage(db);
		expect(page.latest_error.message).not.toMatch(loneSurrogate);
		expect(JSON.stringify(page.latest_error.details.failure.message)).not.toMatch(/\\ud[89ab]/i);
	});

	it("shows the message as it is, paths and tokens included, like a node failure (documented policy, not redaction)", async () => {
		const db = await openFixture();
		const message = "ENOENT: open '/Users/someone/project/.env' while token=abc123 was set";
		failRuntimeException(db, { flow_run_id: "flow_run_failure_reason", where: "flow_loop", error: { code: "ENOENT", message }, terminal_at: "2026-05-23T21:00:02.000Z" });
		expect((terminalPayload(db) as any).failure.message).toBe(message);
		const page = await readPage(db);
		expect(page.latest_error.message).toContain(message);
		expect(page.latest_error.details.failure.message).toBe(message);
	});

	// `where` and `kind` are never empty, so the event contract cannot refuse the Flow's end.
	it("an empty where falls back instead of making the event invalid, so the Flow still ends as failed", async () => {
		const db = await openFixture();
		failRuntimeException(db, { flow_run_id: "flow_run_failure_reason", where: "", error: { code: "", name: "", message: "" }, terminal_at: "2026-05-23T21:00:02.000Z" });
		const payload = terminalPayload(db) as any;
		expect(payload.status).toBe("failed");
		expect(payload.failure).toEqual({ kind: "Error", message: "(no message)", where: "unknown" });
		expect((db.sqlite.prepare("SELECT status FROM flow_runs WHERE flow_run_id='flow_run_failure_reason'").get() as { status: string }).status).toBe("failed");
	});

	it("an empty where falls back to the error's own node name when it has one", async () => {
		const db = await openFixture();
		failRuntimeException(db, { flow_run_id: "flow_run_failure_reason", where: "", error: { message: "boom", graph_node_id: "ai_complete" }, terminal_at: "2026-05-23T21:00:02.000Z" });
		expect((terminalPayload(db) as any).failure.where).toBe("ai_complete");
	});
});
