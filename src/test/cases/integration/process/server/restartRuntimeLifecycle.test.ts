import { readSessionReopenReportsSync } from "../../../../../storage";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listSessionStopActionsSync, readConversationRecoveryFactsSync, type SessionDbHandle } from "../../../../../storage";
import type { SettingsReadDTO } from "../../../../../server/settings/settingsContracts";
import { testTime } from "../../../../support/common/testTime";
import { reachReopenBoundary, reopenQuietly } from "../../../../support/fixtures/server/reopenAssertions.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";

type Epoch = { epoch_id: string; opened_event_seq: number; close_started_event_seq: number | null;
	boundary_had_work: number | null; ended_event_seq: number | null; end_kind: "closed" | "lost" | null };
function epochs(db: SessionDbHandle): Epoch[] {
	// Read absence as an observable missing lifecycle record, rather than a no-such-table fixture error.
	if (!db.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_runtime_epochs'").get()) return [];
	return db.sqlite.prepare("SELECT * FROM session_runtime_epochs ORDER BY opened_event_seq").all() as Epoch[];
}

describe("DONE-4-A: durable host boundaries are sampled before cleanup", () => {
	for (const owner of ["nimbling", "spawned-nimbling"] as const) for (const exit of ["close", "kill"] as const) for (const state of ["idle", "model"] as const) {
		it(`${owner} / ${exit} / ${state}: original host risk survives an idle reopen`, async () => {
			await withRestartHost(`reopen-${owner}-${state}-${exit}`, async run => {
				const cut = await reachReopenBoundary(run, exit);
				const host = await reopenQuietly(run);
				const [original] = epochs(host.db!);
				expect(original).toMatchObject({ end_kind: exit === "close" ? "closed" : "lost", boundary_had_work: state === "model" ? 1 : 0 });
				expect(run.model!.requests).toHaveLength(0);
				if (state === "model") expect(readConversationRecoveryFactsSync(host.db!, String(cut.conversation_id)).pending_resume).toMatchObject({ had_work: true, epoch_id: original!.epoch_id, can_resume: true, can_abandon: true });
				await host.close(); run.host = undefined;
				await reopenQuietly(run);
				expect(epochs(run.requireHost().db!)[0]).toEqual(original);
				if (state === "model") expect(readConversationRecoveryFactsSync(run.requireHost().db!, String(cut.conversation_id)).pending_resume).toMatchObject({ had_work: true, epoch_id: original!.epoch_id });
				run.assertSound();
			});
		}, testTime(60_000));
	}
	for (const exit of ["close", "kill"] as const) for (const state of ["idle", "reminder", "model", "background"] as const) {
		it(`${exit} / ${state}: exact end reason, immutable had_work and one current runtime epoch`, async () => {
			await withRestartHost(`reopen-captain-${state}-${exit}`, async (run) => {
				const cut = await reachReopenBoundary(run, exit);
				const host = await reopenQuietly(run);
				const rows = epochs(host.db!);
				const reportRead = readSessionReopenReportsSync(host.db!, {include_resolved:true});
				if (["idle","reminder"].includes(state)) expect(reportRead.reports).toEqual([]);
				if (state === "model") expect(reportRead.reports.flatMap(report=>report.sections.flatMap(section=>section.items)))
				 .toEqual(expect.arrayContaining([expect.objectContaining({kind:"interrupted_turn",object_id:String(cut.turn_id),boundary_kind:"model"})]));
				expect(rows, "a real host opens and settles its own epoch").toHaveLength(2);
				const [old, live] = rows;
				expect(old).toMatchObject({ end_kind: exit === "close" ? "closed" : "lost", boundary_had_work: ["model", "background"].includes(state) ? 1 : 0,
					ended_event_seq: expect.any(Number), close_started_event_seq: exit === "close" ? expect.any(Number) : null });
				expect(live).toMatchObject({ boundary_had_work: null, end_kind: null, ended_event_seq: null, close_started_event_seq: null });
				expect(old!.ended_event_seq!).toBeLessThan(live!.opened_event_seq);
				if (state === "model") {
					const boundary = host.db!.sqlite.prepare("SELECT payload_json,caused_by_event_seq FROM events WHERE event_type='turn.interrupted_retryable' AND subject_id=?").get(String(cut.turn_id)) as { payload_json: string; caused_by_event_seq: number };
					expect(JSON.parse(boundary.payload_json)).toMatchObject({ epoch_id: old!.epoch_id, boundary_kind: "model" });
					const snapshot = host.db!.sqlite.prepare("SELECT payload_json FROM events WHERE event_seq=?").get(boundary.caused_by_event_seq) as { payload_json: string };
					expect(snapshot.payload_json, "the cut records the exact member, not just a session boolean").toContain(String(cut.turn_id));
				}
				if (state === "model") expect(readConversationRecoveryFactsSync(host.db!, String(cut.conversation_id)).pending_resume).toMatchObject({
					source_turn_id: cut.turn_id, epoch_id: old!.epoch_id, exit_kind: old!.end_kind, had_work: true, can_resume: true, can_abandon: true, blockers: [],
				});
				const original = structuredClone(old);
				await host.close(); run.host = undefined;
				await reopenQuietly(run);
				expect(epochs(run.requireHost().db!)[0], "a later idle reopen cannot wash out the source risk").toEqual(original);
				expect(epochs(run.requireHost().db!)).toHaveLength(3);
				if (state === "model") expect(readConversationRecoveryFactsSync(run.requireHost().db!, String(cut.conversation_id)).pending_resume).toMatchObject({ epoch_id: old!.epoch_id, had_work: true });
				if (state === "reminder") expect(run.requireHost().db!.sqlite.prepare("SELECT outcome FROM reminders").all()).toEqual([{ outcome: null }]);
				run.assertSound();
			});
		}, testTime(60_000));
	}
	for (const exit of ["close", "kill"] as const) it(`${exit}: sample still-running work before recovering a persisted Kill; the Kill wins ownership`, async () => {
		await withRestartHost(`reopen-captain-kill-pending-${exit}`, async (run) => {
			await reachReopenBoundary(run, exit);
			const host = await reopenQuietly(run);
			expect.soft(epochs(host.db!)[0]).toMatchObject({ boundary_had_work: 1, end_kind: exit === "close" ? "closed" : "lost" });
			const action = listSessionStopActionsSync(host.db!)[0]!;
			expect(action.kind).toBe("kill");
			expect(action.phase).not.toBe("recorded");
			expect((await run.conversation()).retryable_interrupted_turn_id).toBeUndefined();
			expect(run.model!.requests).toHaveLength(0);
			run.assertSound();
		});
	}, testTime(60_000));

	for (const boundary of ["closing-cut", "close-failure"] as const) it(`${boundary}: failed/incomplete close never becomes closed or loses the original work sample`, async () => {
		await withRestartHost(`reopen-captain-${boundary}-kill`, async (run) => {
			run.startChild();
			await run.waitForEvent("boundary_ready");
			run.signalChild("SIGTERM");
			await run.waitForEvent("closing_cleanup_reached");
			if (boundary === "closing-cut") run.signalChild("SIGKILL");
			expect(await run.waitForChildExit()).toMatchObject(boundary === "closing-cut" ? { signal: "SIGKILL" } : { code: 1 });
			if (boundary === "close-failure") {
				expect(existsSync(join(run.taskDir, "close-failure.json"))).toBe(true);
				expect(JSON.parse(readFileSync(join(run.taskDir, "close-failure.json"), "utf8"))).toMatchObject({ dbReadable: true });
			}
			const host = await reopenQuietly(run);
			expect(epochs(host.db!)[0]).toMatchObject({ end_kind: "lost", boundary_had_work: 1, close_started_event_seq: expect.any(Number) });
			run.assertSound();
		});
	}, testTime(60_000));

	it("Settings Apply transfers runtime ownership without manufacturing another epoch or a reopen gate", async () => {
		await withRestartHost("reopen-captain-idle-close", async (run) => {
			const host = await run.startNextHost(() => ({ text: "ordinary settings work" }));
			const originalContext = host.context;
			const before = epochs(host.db!);
			const settings = await (await fetch(`${host.url}/settings`)).json() as SettingsReadDTO;
			const saved = await fetch(`${host.url}/settings/project`, { method: "PUT", headers: { "content-type": "application/json" },
				body: JSON.stringify({ revision: settings.scopes.project.revision, changes: [{ key: "runtime_limits.max_node_runs_per_flow_run", value: 17 }] }) });
			expect(saved.status).toBe(200);
			const next = await saved.json() as SettingsReadDTO;
			expect((await fetch(`${host.url}/settings/apply`, { method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ revisions: { global: next.scopes.global.revision, project: next.scopes.project.revision } }) })).status).toBe(200);
			expect(before).toHaveLength(1);
			expect(epochs(host.db!)).toEqual(before);
			expect(host.context, "Settings Apply replaces the active Session context").not.toBe(originalContext);
			const receipt = await run.sendCaptain("A real message after Settings", "settings_opening");
			expect(receipt, JSON.stringify(receipt)).toMatchObject({ http_status: 200, body: { status: "completed" } });
			expect(run.model!.requests).toHaveLength(1);
			expect((await run.turns()).map(turn => turn.status)).toEqual(["completed"]);
			run.assertSound();
		});
	}, testTime(60_000));
});
