import { expect } from "vitest";
import { readFlowRunPage, type AppServerContext } from "../../../../server";
import { readFlowRunSummary } from "../../../../server/flowRuns/flowRunSummary";

/** Shared behavioral check over real fixtures: full-page contents remain the card authority. */
export async function readFlowRunPageWithSummaryParity(
	context: AppServerContext,
	flowRunId: string,
) {
	const full = await readFlowRunPage(context, flowRunId);
	const summary = await readFlowRunSummary(context, flowRunId);
	if (!full) {
		expect(summary).toBeNull();
		return full;
	}
	expect(summary).not.toBeNull();
	if (!summary || !full.presentation)
		throw new Error("Expected both Flow projections");
	for (const key of [
		"session_id",
		"flow_run_id",
		"graph_id",
		"graph_version_id",
		"flow_status",
		"control_state",
		"created_at",
		"started_at",
		"updated_at",
		"terminal_at",
		"latest_error",
		"recovery",
		"actions",
		"work_protection",
		"pause_facts",
		"reopen_retry_facts",
		"interrupted_reply_nodes",
		"captain_notice_delivery_exhausted",
	] as const)
		expect(summary[key], key).toEqual(full[key]);
	const presentation = full.presentation;
	const inputs = presentation.input_requests;
	const settled = inputs.filter((input) => input.status !== "pending").at(-1);
	expect(summary.presentation).toEqual({
		graph_name: presentation.graph_name,
		graph_revision_no: presentation.graph_revision_no,
		run_index: presentation.run_index,
		outputs: presentation.outputs,
		input_requests: inputs.filter(
			(input) => input.status === "pending" || input === settled,
		),
		// The card and the page list the same waiting AINodes.
		...(presentation.blocked_ai_nodes ? { blocked_ai_nodes: presentation.blocked_ai_nodes } : {}),
	});
	const current = ["succeeded", "failed", "cancelled", "interrupted"].includes(
		full.flow_status,
	)
		? []
		: presentation.visits.filter((visit) =>
				[
					"ready",
					"running",
					"waiting_input",
					"waiting_agent",
					"waiting_tool",
					"waiting_interaction",
					"pausing",
					"paused",
					"needs_recovery",
				].includes(visit.status),
			);
	expect(summary.current_work).toEqual(
		current.map((visit) => ({
			visit_id: visit.visit_id,
			label: visit.label,
			summary: visit.summary,
			symbol: visit.attempts.at(-1)?.symbol,
		})),
	);
	const latest = presentation.visits
		.filter(
			(visit) =>
				visit.node_kind === "AINode" &&
				visit.status === "succeeded" &&
				visit.summary,
		)
		.at(-1);
	expect(summary.latest_ai_node_result).toEqual(
		latest ? { label: latest.label, summary: latest.summary } : undefined,
	);
	return full;
}
