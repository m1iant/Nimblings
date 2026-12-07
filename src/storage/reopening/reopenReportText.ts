import type { SessionReopenReport } from "./reopenReportReader";

/** Shared, plain text projection; never interpreted as authority or sent by this reader. */
export function renderReopenReportText(report: SessionReopenReport): string {
	const count = report.sections.reduce((total, section) => total + section.items.filter(item => item.current.state === "open").length, 0);
	const actions = count === 0 ? "No actions required in this report." : count === 1 ? "1 report item needs your action." : `${count} report items need your action.`;
	const lines = ["Generating, viewing or copying this report does not rerun anything.", `Reopen report ${report.report_id} — ${report.reopened_at}`, `Previous host: ${report.exit_kind}. ${actions}`];
	for (const section of report.sections) {
		lines.push("", `${section.actor.actor_kind} ${section.conversation_id}`);
		for (const item of section.items) {
			const external = item.at_generation.external_outcome;
			lines.push(`- ${item.kind} ${item.object_id}`, `  Started by ${item.initiator.actor_id ?? "unknown"}: ${item.initiator.first_line}${item.initiator.truncated ? "…" : ""}`,
				`  At generation: ${item.at_generation.runtime_fact}; boundary ${item.boundary_kind ?? "not applicable"}; external outcome ${external}.`,
				item.kind === "unknown_operation" && item.current.code === "process_outcome_unknown"
					? "  Now: No end confirmation recorded." : `  Now: ${item.current.state} (${item.current.code}).`);
			if (item.kind === "unknown_operation") lines.push("  Information only; no confirmation required. At reopening, the outcome was unknown; check effects before rerunning.");
			if (item.kind === "interrupted_background_turn") lines.push("  Interrupted by host restart; not rerun.");
			if (item.at_generation.due_at) lines.push(`  Due: ${item.at_generation.due_at}; fired: ${item.at_generation.fired_at}.`);
			if (item.current.resolved_by?.action) lines.push(`  Handled by ${item.current.resolved_by.actor ?? "unknown"}: ${item.current.resolved_by.action} at ${item.current.resolved_by.at}.`);
			lines.push(`  Existing actions: ${item.actions.map(action => `${action.action}${action.available ? "" : ` [${action.reason}]`}`).join(", ")}.`);
		}
	}
	return lines.join("\n");
}
