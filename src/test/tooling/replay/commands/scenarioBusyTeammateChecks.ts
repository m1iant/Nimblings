/**
 * Comparator for real Run receipts/visible refusals and read-only native facts.
 * All positions use one database's event_seq; refusal boundaries take MAX(event_seq).
 */
export type BusyTeammateFacts = {
	rejections: {
		code: string; visible_message: string; blockers: { teammate_id: string; kind: string }[];
		before_flow_ids: string[]; after_flow_ids: string[]; last_event_seq: number;
	}[];
	command: {
		process_ref: string; launch_invocation: string; owner_teammate_id: string; started_seq: number; terminal_seq: number;
		/** Normalized from actual stop diagnostics and successful end confirmation, never assistant prose. */
		stop: { source: string; by_teammate_id: string | null; status: string; requested_seq: number };
	};
	notices: {
		notice_id: string; process_ref: string; teammate_id: string; turn_id: string;
		carrier: "system" | "user_input"; delivered_seq: number; model_started_seq: number; handled_seq: number;
	}[];
	flow_runs: { flow_run_id: string; created_seq: number }[];
	interruption?: { terminal_seq: number; process_ref: string; background_status: string };
};

type Story = {
	teammate: "editor" | "stockkeeper";
	reasons: readonly (readonly string[])[];
	stop_source: "shell.stop" | "process.stop";
};
const position = (value: number) => Number.isSafeInteger(value) && value > 0;
const equalKinds = (actual: readonly string[], expected: readonly string[]) =>
	actual.length === expected.length && [...actual].sort().every((kind, index) => kind === [...expected].sort()[index]);

export function evaluateBusyTeammate(facts: BusyTeammateFacts, story: Story): string[] {
	const failures = new Set<string>();
	const { command, notices, rejections, flow_runs: flowRuns } = facts;
	if (rejections.length !== story.reasons.length) failures.add("busy_rejection");
	for (const [index, refusal] of rejections.entries()) {
		const expected = story.reasons[index] ?? [];
		if (refusal.code !== "flow_teammates_busy" || refusal.blockers.some(reason => reason.teammate_id !== story.teammate) ||
			!equalKinds(refusal.blockers.map(reason => reason.kind), expected) || expected.some(kind =>
				!(kind === "background_shell" ? /A background command is still running\..*Wait for it to finish or stop it\./s : /A reply is (?:waiting for its tool to finish|still running)/).test(refusal.visible_message)) ||
			!refusal.visible_message.includes("Open detail") || expected.includes("turn_running") && !refusal.visible_message.includes("Open conversation")) {
			failures.add("busy_rejection");
		}
		// These stories have no earlier Flow: both snapshots must be empty. Equal
		// before/after counts alone could hide an earlier Flow or a replaced id.
		if (refusal.before_flow_ids.length || refusal.after_flow_ids.length) failures.add("busy_no_flow");
	}
	if (!command.process_ref || !command.launch_invocation || command.owner_teammate_id !== story.teammate ||
		command.stop.source !== story.stop_source || command.stop.status !== "stopped" ||
		command.stop.by_teammate_id !== (story.stop_source === "shell.stop" ? story.teammate : null) ||
		![command.started_seq, command.stop.requested_seq, command.terminal_seq].every(position)) failures.add("busy_stop");
	const notice = notices[0];
	if (notices.length !== 1 || !notice || notice.notice_id !== `shell_exit_${command.launch_invocation}` ||
		notice.process_ref !== command.process_ref || notice.teammate_id !== story.teammate || !notice.turn_id ||
		!["system", "user_input"].includes(notice.carrier)) failures.add("busy_notice");
	const first = rejections[0], last = rejections.at(-1), flowRun = flowRuns[0];
	if (flowRuns.length !== 1 || !flowRun?.flow_run_id || !first || !last || !notice ||
		![...rejections.map(r => r.last_event_seq), flowRun?.created_seq ?? NaN, notice?.delivered_seq ?? NaN, notice?.model_started_seq ?? NaN, notice?.handled_seq ?? NaN].every(position) ||
		command.started_seq > first.last_event_seq || rejections.some((r, i) => i > 0 && r.last_event_seq < rejections[i - 1]!.last_event_seq) ||
		last.last_event_seq >= command.stop.requested_seq || command.stop.requested_seq >= command.terminal_seq ||
		// The notice reports the Stop request, so it may be handled before the
		// host confirms exit. Both facts must precede the successful Flow.
		command.stop.requested_seq >= notice.delivered_seq || command.terminal_seq >= flowRun.created_seq ||
		notice.delivered_seq > notice.model_started_seq || notice.model_started_seq >= notice.handled_seq || notice.handled_seq >= flowRun.created_seq) failures.add("busy_order");
	if (story.teammate === "editor") {
		const interrupted = facts.interruption, second = rejections[1];
		if (!interrupted || !position(interrupted.terminal_seq) || interrupted.process_ref !== command.process_ref ||
			interrupted.background_status !== "running" || !first || !second || first.last_event_seq >= interrupted.terminal_seq ||
			interrupted.terminal_seq > second.last_event_seq) failures.add("busy_interrupt");
	}
	return [...failures];
}
