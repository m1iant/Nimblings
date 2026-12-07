import { describe, expect, it } from "vitest";
import { confirmShellProcessEndedCommand } from "../../../../../server";
import { setShellProcessHostStartedAtForTests } from "../../../../../server/operations/shellProcessRuntimeState";
import { testTime } from "../../../../support/common/testTime";
import { waitUntil } from "../../../../support/common/wait";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { sendReopenedMessage } from "../../../../support/fixtures/server/reopenAssertions.support";

// DONE-4-A review repair: actual close/reopen, real shell, durable delivery, actual next ModelRequest.
describe("host-close notices require a confirmed stop of that exact command", () => {
	for (const owner of ["captain", "teammate"] as const) for (const boundary of ["failed", "pending", "natural-close", "natural-kill"] as const) {
		for (const userConfirmed of boundary === "failed" ? [false, true] : [false]) {
			it(`${owner}/${boundary}/user-confirmed=${userConfirmed}: the opening request reports only the observed ending`, async () => {
				await withRestartHost(`shell-close-notice-${owner}-${boundary}`, async run => {
					run.startChild();
					const source = await run.waitForEvent("shell_close_ready");
					run.signalChild("SIGTERM");
					if (boundary === "failed" || boundary === "pending") {
						const fenced = await run.waitForEvent("stop_fence_before_external_stop");
						expect(JSON.parse((fenced.process as { diagnostics_json: string }).diagnostics_json)).toMatchObject({ observation_kind: "stop_fence", cleanup_reason: "session_close" });
						expect(fenced.confirmations).toEqual([]);
						if (boundary === "pending") run.signalChild("SIGKILL");
					} else {
						expect((await run.waitForEvent("natural_exit_before_cleanup")).operation).toEqual({ operation_status: "running" });
						await run.waitForEvent("natural_exit_during_close");
						if (boundary === "natural-kill") run.signalChild("SIGKILL");
					}
					const exit = await run.waitForChildExit();
					expect(exit).toEqual(boundary === "failed" ? { code: 1, signal: null } : boundary === "natural-close" ? { code: 0, signal: null } : { code: null, signal: "SIGKILL" });
					// This fixture embeds the next host in its parent process; advance its documented host-start clock seam.
					setShellProcessHostStartedAtForTests(Date.now());
					const host = await run.startNextHost(() => ({ text: "Read only the actual ending facts." })), db = host.db!;
					expect(run.model!.requests).toEqual([]);
					expect(db.sqlite.prepare("SELECT event_seq FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed'").all(String(source.process_ref))).toEqual([]);
					if (userConfirmed) expect(await confirmShellProcessEndedCommand(host.context!, { operationId: String(source.origin_tool_invocation_id), clientCommandId: "confirm_close_ended",
						at: new Date().toISOString(), requestedBy: { actorId: "actor_captain", conversationId: "conversation_captain" } })).toMatchObject({ status: "completed" });
					await sendReopenedMessage(run, owner, String(source.conversation_id), "OPEN AFTER CLOSE", "close_notice_open");
					await host.context!.agentRuntime!.drainReadyTurns(); await host.context!.captainInteractionService!.waitForIdle!();
					await waitUntil(() => run.model!.requests.some(call => call.request.input.some(item => item.text === "OPEN AFTER CLOSE")), "the actual opening request reaches the provider");
					const call = run.model!.requests.find(call => call.request.input.some(item => item.text === "OPEN AFTER CLOSE"))!;
					const notices = call.request.input.filter(item => item.text.startsWith(`[Runtime notice, not a user message] Your background command ${source.process_ref} `));
					expect(notices).toHaveLength(1);
					const end = boundary.startsWith("natural") ? "ended with exit code 0." : userConfirmed ? ": The user confirmed it had ended; this does not confirm that the stop attempt succeeded." : undefined;
					if (end) expect(notices[0]!.text).toContain(end);
					else expect(notices[0]!.text).toContain("it is not confirmed that the process has exited");
					expect(notices[0]!.text).not.toContain("The runtime confirmed that the process ended");
					expect(notices[0]!.text).not.toContain("was ended because the host was shut down");
					if (boundary.startsWith("natural")) expect(notices[0]!.text).toContain("NATURAL-CLOSE-EXIT");
					const receipt = db.sqlite.prepare("SELECT d.item_id,i.text_body FROM captain_runtime_notice_deliveries d JOIN conversation_items i ON i.item_id=d.item_id ORDER BY d.delivery_id").all() as Array<{ item_id: string; text_body: string }>;
					expect(receipt).toEqual([{ item_id: notices[0]!.provenance!.ref, text_body: notices[0]!.text }]);
					run.assertSound();
				});
			}, testTime(60_000));
		}
	}
});
