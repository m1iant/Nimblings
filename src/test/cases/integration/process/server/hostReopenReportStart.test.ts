import { describe, expect, it } from "vitest";
import { readAcceptedInputContentSync, readSessionReopenReportsSync } from "../../../../../storage";
import { testTime } from "../../../../support/common/testTime";
import { keepRequestText } from "../../../../support/fixtures/server/asyncKeepWorld.support";
import { REOPEN_INPUT } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";

// REFACTOR-ASYNC-20261113 / WP11 task72. No copied DB, direct runner or manual drain:
// the old tool really runs in a child host, and the new host owns startup and dispatch.
describe("report Resume starts through the reopened product host", () => {
	it("starts Captain's retry with the original input, frozen report and surrounding user notes after SIGKILL", async () => {
		await withRestartHost("reopen-captain-shell-kill", async run => {
			run.startChild();
			const boundary = await run.waitForEvent("boundary_ready");
			run.signalChild("SIGKILL");
			expect(await run.waitForChildExit()).toEqual({ code: null, signal: "SIGKILL" });
			const host = await run.startNextHost(() => ({ text: "Resumed with the report." }), { workspaceHost: true });
			const page = await run.conversation();
			expect(page.pending_resume).toMatchObject({ source_turn_id: boundary.turn_id, can_resume: true, exit_kind: "lost", had_work: true });
			const reports = readSessionReopenReportsSync(host.db!, { include_resolved: true });
			expect(reports.reports).toHaveLength(1);
			expect(run.model!.requests).toHaveLength(0);
			const response = await fetch(`${host.url}/sessions/${host.sessionId}/captain-turns`, {
				method: "POST", headers: { "content-type": "application/json" },
				body: JSON.stringify({ client_command_id: "resume_report_real_host", payload: {
					conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
					input_content: { parts: [
						{ type: "text", text: "BEFORE-REPORT-NOTE" },
						{ type: "restart_report", report_ids: reports.reports.map(report => report.report_id) },
						{ type: "text", text: "AFTER-REPORT-NOTE" },
					] },
					captain_pending_turn: { turn_id: boundary.turn_id, expected_retryable_event_seq: page.pending_resume!.retryable_event_seq, choice: "resume_with_report" },
				} }),
			});
			const receipt = await response.text();
			expect(response.status, receipt).toBe(200);
			expect(JSON.parse(receipt)).toMatchObject({ status: "accepted", read_model_hint: { kind: "conversation_page" } });
			await expect.poll(() => ({
				requests: run.model!.requests.length,
				commands: host.db!.sqlite.prepare("SELECT status FROM commands WHERE client_command_id='resume_report_real_host'").all(),
				turns: host.db!.sqlite.prepare("SELECT status FROM turns WHERE retry_of_turn_id=?").all(String(boundary.turn_id)),
			}), { timeout: testTime(2_000), interval: 20 }).toEqual({ requests: 1, commands: [{ status: "applied" }], turns: [{ status: "completed" }] });
			const first = run.model!.requests[0]!;
			const text = keepRequestText(first);
			expect(text).toContain(REOPEN_INPUT);
			expect(text).toContain("BEFORE-REPORT-NOTE");
			expect(text).toContain("AFTER-REPORT-NOTE");
			expect(text).toContain(String(boundary.turn_id));
			const command = host.db!.sqlite.prepare("SELECT input_item_id FROM commands WHERE client_command_id='resume_report_real_host'").get() as { input_item_id: string };
			const frozen = readAcceptedInputContentSync(host.db!, command.input_item_id)!.stored_parts?.find(part => part.type === "restart_report");
			if (frozen?.type !== "restart_report") throw new Error("Missing frozen report in accepted input");
			expect(text).toContain(frozen.text);
			expect(text.indexOf("BEFORE-REPORT-NOTE")).toBeLessThan(text.indexOf(frozen.text));
			expect(text.indexOf(frozen.text)).toBeLessThan(text.indexOf("AFTER-REPORT-NOTE"));
			expect(host.db!.sqlite.prepare("SELECT retry_of_turn_id FROM turns WHERE turn_id=?").get(first.turnId!)).toEqual({ retry_of_turn_id: boundary.turn_id });
			run.assertSound();
		});
	}, testTime(90_000));

	for (const mode of ["abandon_and_send", "captain_resume", "captain_handback", "teammate_resume", "teammate_handback"] as const) {
		it(`${mode} really starts its first request through the Workspace host after SIGKILL`, async () => {
			const teammate = mode.startsWith("teammate");
			await withRestartHost(`reopen-${teammate ? "teammate" : "captain"}-shell-kill`, async run => {
				run.startChild();
				const boundary = await run.waitForEvent("boundary_ready");
				run.signalChild("SIGKILL");
				expect(await run.waitForChildExit()).toEqual({ code: null, signal: "SIGKILL" });
				const host = await run.startNextHost(() => ({ text: "The selected continuation started." }), { workspaceHost: true });
				const conversationId = String(boundary.conversation_id);
				const page = await run.conversation(conversationId);
				expect(page.pending_resume).toMatchObject({ source_turn_id: boundary.turn_id, can_resume: true });
				expect(run.model!.requests).toHaveLength(0);
				const reportIds = readSessionReopenReportsSync(host.db!, { include_resolved: true }).reports.map(report => report.report_id);
				const handback = mode.endsWith("handback");
				const path = handback ? "reopen-reports/hand-back" : mode === "abandon_and_send" ? "captain-turns"
					: `${teammate ? "agent-turns" : "captain-turns"}/${boundary.turn_id}/resume`;
				const payload = handback ? { report_ids: reportIds, requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } }
					: { conversation_id: conversationId, requested_by: { actor_id: boundary.actor_id, conversation_id: conversationId },
						...(mode === "abandon_and_send" ? {
							input_content: { parts: [{ type: "text", text: "ABANDON-NEW-REPORT-INPUT" }, { type: "restart_report", report_ids: reportIds }] },
							captain_pending_turn: { turn_id: boundary.turn_id, expected_retryable_event_seq: page.pending_resume!.retryable_event_seq, choice: "abandon_and_send" },
						} : { expected_retryable_event_seq: page.pending_resume!.retryable_event_seq }) };
				const response = await fetch(`${host.url}/sessions/${host.sessionId}/${path}`, {
					method: "POST", headers: { "content-type": "application/json" },
					body: JSON.stringify({ client_command_id: `real_host_${mode}`, payload }),
				});
				const receipt = await response.text();
				expect(response.status, receipt).toBe(200);
				await expect.poll(() => run.model!.requests.filter(call => call.actorId === boundary.actor_id).length,
					{ timeout: testTime(2_000), interval: 20 }).toBe(1);
				const first = run.model!.requests.find(call => call.actorId === boundary.actor_id)!;
				const text = keepRequestText(first);
				expect(text).toContain(mode === "abandon_and_send" ? "ABANDON-NEW-REPORT-INPUT" : REOPEN_INPUT);
				expect(host.db!.sqlite.prepare("SELECT input_item_id,retry_of_turn_id FROM turns WHERE turn_id=?").get(first.turnId!)).toMatchObject({
					retry_of_turn_id: mode === "abandon_and_send" ? null : boundary.turn_id,
				});
				if (handback || mode === "abandon_and_send") expect(text).toContain(String(boundary.turn_id));
				await expect.poll(async () => (await run.turns(conversationId)).find(turn => turn.turn_id === first.turnId)?.status,
					{ timeout: testTime(2_000), interval: 20 }).toBe("completed");
				run.assertSound();
			});
		}, testTime(90_000));
	}
});
