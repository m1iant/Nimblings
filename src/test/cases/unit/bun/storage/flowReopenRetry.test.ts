import { describe, expect, it } from "vitest";
import {
	beginSessionRuntimeClose, completeSessionRuntimeClose, prepareSessionRuntimeStartup,
	createNodeRun, startNodeRun, recoverSessionStartup, readFlowRunPauseFactsSync,
	readFlowRunReopenRetryFactsSync,
} from "../../../../../storage";
import { createNodeRunInTx } from "../../../../../storage/flowRuns/nodeRunWriter";
import { linkFlowRunAttemptInTx } from "../../../../../storage/flowRuns/flowAttemptLinks";
import { insertEventInTx } from "../../../../../storage/eventInsert";
import { openIdleWorld } from "../../../../support/fixtures/storage/teammateIdleFixture";
import { startRunningFlow } from "../../../../support/fixtures/storage/sessionStopFixture";

// DONE-4-C. Product writers establish the epoch and pause. Malformed immutable
// events below exercise the expressly required Session schema rejection boundary.
async function pausedMember() {
	const w = await openIdleWorld();
	prepareSessionRuntimeStartup(w.db, w.tick());
	startRunningFlow(w, "flow_reopen");
	createNodeRun(w.db, { node_run_id: "old", flow_run_id: "flow_reopen", graph_node_id: "start", status: "ready", created_at: w.tick() });
	startNodeRun(w.db, "old", w.tick());
	beginSessionRuntimeClose(w.db, w.tick()); completeSessionRuntimeClose(w.db, w.tick());
	prepareSessionRuntimeStartup(w.db, w.tick()); recoverSessionStartup({ db: w.db, now: w.tick });
	return w;
}

describe("Flow reopen immutable retry facts", () => {
	it("reads exact ordered pending facts without writes; one predecessor can be claimed once", async () => {
		const w = await pausedMember(), db = w.db, pause = readFlowRunPauseFactsSync(db, "flow_reopen")!;
		expect(pause).toMatchObject({ reason: "host_reopen", is_host_reopen: true, retry_node_run_ids: ["old"] });
		if (pause.reason !== "host_reopen") throw new Error("missing host pause");
		const before = db.sqlite.prepare("SELECT COUNT(*) n FROM events").get();
		expect(readFlowRunReopenRetryFactsSync(db, "flow_reopen")).toEqual([{
			old_node_run_id: "old", graph_node_id: "start", attempt: 1,
			epoch_id: pause.epoch_id, pause_event_seq: pause.pause_event_seq, reason: "host_reopen"
		}]);
		expect(readFlowRunReopenRetryFactsSync(db, "missing")).toEqual([]);
		expect(readFlowRunPauseFactsSync(db, "missing")).toBeUndefined();
		expect(db.sqlite.prepare("SELECT COUNT(*) n FROM events").get()).toEqual(before);
		const link = { node_run_id: "fresh", previous_node_run_id: "old", kind: "host_reopen" as const, cause_event_seq: pause.pause_event_seq, created_at: w.tick() };
		db.transaction(tx => { createNodeRunInTx(tx, { node_run_id: "fresh", flow_run_id: "flow_reopen", graph_node_id: "start", attempt: 2, status: "ready", created_at: w.tick() }); linkFlowRunAttemptInTx(tx, link); });
		expect(readFlowRunReopenRetryFactsSync(db, "flow_reopen")).toEqual([]);
		expect(() => db.transaction(tx => linkFlowRunAttemptInTx(tx, link))).toThrow("events_one_host_reopen_successor");
		expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
	});
	for (const invalid of ["foreign-member", "duplicate-member", "wrong-epoch", "wrong-cause"] as const) it(`fresh pause rejects ${invalid}`, async () => {
		const w = await pausedMember(), pause = readFlowRunPauseFactsSync(w.db, "flow_reopen")!;
		if (pause.reason !== "host_reopen") throw new Error("missing host pause");
		const payload = {
			reason: "host_reopen" as const, epoch_id: invalid === "wrong-epoch" ? "not-the-cut" : pause.epoch_id,
			retry_node_run_ids: invalid === "foreign-member" ? ["not-a-member"] : invalid === "duplicate-member" ? ["old", "old"] : ["old"]
		};
		const cutCause = (w.db.sqlite.prepare("SELECT caused_by_event_seq FROM events WHERE event_seq=?").get(pause.caused_by_event_seq!) as { caused_by_event_seq: number }).caused_by_event_seq;
		const before = w.db.sqlite.prepare("SELECT COUNT(*) n FROM events").get();
		expect(() => w.db.transaction(tx => {
			const initiating = insertEventInTx(tx, {
				event_type: "flow_run.pausing", subject_kind: "flow_run", subject_id: "flow_reopen", occurred_at: w.tick(),
				caused_by_event_seq: cutCause, payload
			});
			insertEventInTx(tx, {
				event_type: "flow_run.paused", subject_kind: "flow_run", subject_id: "flow_reopen", occurred_at: w.tick(),
				caused_by_event_seq: invalid === "wrong-cause" ? pause.pause_event_seq : initiating.event_seq, payload
			});
		})).toThrow(/host reopen/);
		expect(w.db.sqlite.prepare("SELECT COUNT(*) n FROM events").get()).toEqual(before);
	});
	it("fresh schema rejects an empty host pause without its epoch", async () => {
		const w = await pausedMember(), pause = readFlowRunPauseFactsSync(w.db, "flow_reopen")!;
		const cut = (w.db.sqlite.prepare("SELECT caused_by_event_seq FROM events WHERE event_seq=?").get(pause.caused_by_event_seq!) as {caused_by_event_seq:number}).caused_by_event_seq;
		const payload = JSON.stringify({reason:"host_reopen",retry_node_run_ids:[]});
		expect(() => w.db.transaction(tx => {
			const initiating = tx.sqlite.prepare("INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES('flow_run.pausing',?,'flow_run','flow_reopen',?,?)").run(w.tick(),cut,payload);
			tx.sqlite.prepare("INSERT INTO events(event_type,occurred_at,subject_kind,subject_id,caused_by_event_seq,payload_json) VALUES('flow_run.paused',?,'flow_run','flow_reopen',?,?)").run(w.tick(),Number(initiating.lastInsertRowid),payload);
		})).toThrow("host reopen pause requires");
	});

	it("rejects an unlisted predecessor at link insertion", async () => {
		const w = await pausedMember(), pause = readFlowRunPauseFactsSync(w.db, "flow_reopen")!;
		createNodeRun(w.db, { node_run_id: "unlisted", flow_run_id: "flow_reopen", graph_node_id: "end", attempt: 1, status: "ready", created_at: w.tick() });
		expect(() => w.db.transaction(tx => {
			createNodeRunInTx(tx, { node_run_id: "bad", flow_run_id: "flow_reopen", graph_node_id: "start", attempt: 2, status: "ready", created_at: w.tick() });
			insertEventInTx(tx, { event_type: "node_run.attempt_linked", subject_kind: "node_run", subject_id: "bad", caused_by_event_seq: pause.pause_event_seq, occurred_at: w.tick(), payload: { previous_node_run_id: "unlisted", kind: "host_reopen" } });
		})).toThrow("host reopen successor requires");
		expect(w.db.sqlite.prepare("SELECT 1 FROM node_runs WHERE node_run_id='bad'").get()).toBeNull();
	});
});
