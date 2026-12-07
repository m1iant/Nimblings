import type { BusyTeammateFacts } from "../../../tooling/replay/commands/scenarioBusyTeammateChecks";

/** Handwritten offline observations, never persisted as product events or tool results. */
export function busyTeammateFacts(story: "books" | "audit"): BusyTeammateFacts {
	const teammate = story === "books" ? "editor" : "stockkeeper";
	const rejection = (kinds: string[], last: number) => ({
		code: "flow_teammates_busy", last_event_seq: last, before_flow_ids: [] as string[], after_flow_ids: [] as string[],
		blockers: kinds.map(kind => ({ teammate_id: teammate, kind })),
		visible_message: `${teammate}\n` + kinds.map(kind => kind === "background_shell" ? "A background command is still running. Wait for it to finish or stop it. Open detail" : "A reply is waiting for its tool to finish. Open conversation").join("\n"),
	});
	return {
		rejections: story === "books" ? [rejection(["turn_running", "background_shell"], 20), rejection(["background_shell"], 40)] : [rejection(["background_shell"], 20)],
		command: { process_ref: "background-process", launch_invocation: "background-launch", owner_teammate_id: teammate, started_seq: 10, terminal_seq: 60,
			stop: { source: story === "books" ? "shell.stop" : "process.stop", by_teammate_id: story === "books" ? teammate : null, status: "stopped", requested_seq: 50 } },
		notices: [{ notice_id: "shell_exit_background-launch", process_ref: "background-process", teammate_id: teammate, turn_id: "handled-turn", carrier: "user_input", delivered_seq: 70, model_started_seq: 75, handled_seq: 80 }],
		flow_runs: [{ flow_run_id: "successful-flow", created_seq: 90 }],
		...(story === "books" ? { interruption: { terminal_seq: 30, process_ref: "background-process", background_status: "running" } } : {}),
	};
}

export const busyCounterexamples: [string, (facts: BusyTeammateFacts) => void][] = [
	["busy_rejection", f => { f.rejections[0]!.code = "other_error"; }],
	["busy_rejection", f => { f.rejections[0]!.blockers[0]!.teammate_id = "someone-else"; }],
	["busy_rejection", f => { f.rejections[0]!.visible_message = ""; }],
	["busy_rejection", f => { f.rejections[0]!.visible_message = "background_shell turn_running"; }],
	["busy_rejection", f => { f.rejections[0]!.visible_message = f.rejections[0]!.visible_message.replaceAll("Open detail", ""); }],
	["busy_rejection", f => { f.rejections[0]!.blockers.push({ ...f.rejections[0]!.blockers[0]! }); }],
	["busy_no_flow", f => { f.rejections[0]!.after_flow_ids.push("rejected-ghost-flow"); }],
	["busy_no_flow", f => { f.rejections[0]!.before_flow_ids.push("unexpected-earlier-flow"); f.rejections[0]!.after_flow_ids.push("unexpected-earlier-flow"); }],
	["busy_stop", f => { f.command.stop.source = "session.kill"; }],
	["busy_stop", f => { f.command.stop.by_teammate_id = "someone-else"; }],
	["busy_stop", f => { f.command.stop.status = "already_ended"; }],
	["busy_stop", f => { f.command.terminal_seq = Number.NaN; }],
	["busy_notice", f => { f.notices.push({ ...f.notices[0]! }); }],
	["busy_notice", f => { f.notices = []; }],
	["busy_notice", f => { f.notices[0]!.notice_id = "shell_exit_different-launch"; }],
	["busy_notice", f => { f.notices[0]!.teammate_id = "someone-else"; }],
	["busy_notice", f => { f.notices[0]!.process_ref = "different-process"; }],
	["busy_order", f => { f.flow_runs[0]!.created_seq = 75; }],
	["busy_order", f => { f.command.terminal_seq = 90; }],
	["busy_order", f => { f.command.terminal_seq = 95; }],
	["busy_order", f => { f.command.stop.requested_seq = 15; }],
	["busy_order", f => { f.notices[0]!.delivered_seq = 45; }],
	["busy_order", f => { f.notices[0]!.model_started_seq = 55; }],
	["busy_order", f => { f.notices[0]!.handled_seq = 65; }],
	["busy_order", f => { f.flow_runs.push({ flow_run_id: "another-flow", created_seq: 100 }); }],
];
