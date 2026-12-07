import { handleAppServerHttpMutationRequest } from "../../../../server/http/mutationRouter";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureTeammateConversation } from "../../../../storage";
import { waitUntil } from "../../common/wait";
import { boundedGate, pidFileCommand, waitForPidFile, type RestartScenario } from "./restartHostScenarios.support";
/** A real close writes the fence; only the external stop outcome/wait is controlled. No stored facts are injected. */
export function shellCloseNoticeScenario(name: string): RestartScenario | undefined {
	const match = /^shell-close-notice-(captain|teammate)-(failed|pending|natural-close|natural-kill)$/.exec(name);
	if (!match) return;
	const [, owner, boundary] = match;
	return {
		teammates: [{ id: "close_worker", name: "Close Worker", prompt: "Run the requested background command." }],
		script: call => call.turnRequest === 1 ? { tools: [{ tool_call_id: "closing_background", tool_id: "tool:shell.exec",
			arguments_json: { command: pidFileCommand("close-notice", `${boundedGate("close-natural-release")}; printf NATURAL-CLOSE-EXIT`), mode: "background" } }] }
			: { text: "Background work started." },
		async run(host) {
			const context = host.server.context!, db = host.server.db!;
			const conversation = owner === "captain" ? "conversation_captain" : ensureTeammateConversation(db, { teammate_id: "close_worker", name: "Close Worker" }).conversation_id;
			if (owner === "captain") await host.sendCaptain("START CLOSE TEST", "close_notice_start");
			else {
				const response = await handleAppServerHttpMutationRequest(context, { method: "POST", path: `/sessions/${host.server.sessionId}/conversations/${conversation}/agent-messages`,
					body: JSON.stringify({ client_command_id: "close_notice_start", payload: { message: "START CLOSE TEST" } }) });
				if (response.statusCode !== 200) throw new Error(JSON.stringify(response));
				await context.agentRuntime!.drainReadyTurns();
			}
			await waitForPidFile(host.workspaceRoot, "close-notice");
			await waitUntil(() => !!db.sqlite.prepare("SELECT 1 FROM turns WHERE conversation_id=? AND status='completed'").get(conversation), "the actual background-launch Turn finishes");
			const shell = db.sqlite.prepare("SELECT process_ref,origin_tool_invocation_id,command FROM shell_processes").get() as { process_ref: string; origin_tool_invocation_id: string; command: string };
			if (boundary!.startsWith("natural")) {
				const cleanup = context.shellProcessCleanupService!, actual = cleanup.cleanupManagedProcesses.bind(cleanup);
				let first = true;
				cleanup.cleanupManagedProcesses = async input => {
					if (first && input.reason === "session_close") {
						first = false;
						// Hold only the asynchronous observation, so cleanup sees a real exited snapshot
						// while the durable Operation is still running. No result/status is manufactured.
						await context.shellProcessExitObserver!.close();
						writeFileSync(join(host.workspaceRoot, "close-natural-release"), "");
						await waitUntil(() => context.shellProcessController!.snapshot?.(shell.process_ref)?.status === "exited", "the real command exits during close before the stop fence");
						host.emit("natural_exit_before_cleanup", { operation: db.sqlite.prepare("SELECT operation_status FROM operations WHERE operation_id=?").get(shell.process_ref) });
						const result = await actual(input);
						host.emit("natural_exit_during_close");
						if (boundary === "natural-kill") await host.waitForParent();
						return result;
					}
					return actual(input);
				};
			} else {
				const controller = context.shellProcessController!;
				controller.stop = async input => {
					const snapshot = controller.snapshot?.(input.processRef);
					if (!snapshot) throw new Error("The controlled stop needs the real held process");
					host.emit("stop_fence_before_external_stop", { process: db.sqlite.prepare("SELECT diagnostics_json FROM shell_processes WHERE process_ref=?").get(input.processRef),
						confirmations: db.sqlite.prepare("SELECT event_seq FROM events WHERE operation_id=? AND event_type='shell_process.end_confirmed'").all(input.processRef) });
					if (boundary === "pending") await host.waitForParent();
					return { ...snapshot, found: true, status: "kill_failed", stop_signal: input.signal ?? "SIGTERM", escalated: false };
				};
			}
			host.emit("shell_close_ready", { conversation_id: conversation, ...shell });
			await host.waitForParent();
		},
	};
}
