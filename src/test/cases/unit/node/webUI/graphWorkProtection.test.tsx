import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FlowRunPageDTO, GraphVersionPageDTO, PageActionDTO, SessionPageDTO } from "../../../../../server";
import { GraphPanel } from "../../../../../webUI/graphs/pageGraph";
import { FlowRunPanel } from "../../../../../webUI/flowRuns/pageFlowRun";
import { qk } from "../../../../../webUI/data/queryKeys";
import type { FlowRunFailure } from "../../../../../core";

const sessionId = "session_protection", flowRunId = "flow_protected", graphId = "graph_protected", versionId = "snapshot_protected";
const now = "2026-09-23T00:00:00Z";
const executionProfile = { rerun: "safe", recovery: "resume", reason: "Fixture" } as const;
const noNavigation = () => undefined;

describe("Graph work protection controls", () => {
	it.each(["classic", "notebook"])("shows the durable refusal on the Graph in %s", (theme) => {
		const html = render(fixture(), false, {command_id:"refused",failure_code:"flow_teammates_busy",message:"Old model text stays here",terminal_at:now,details:{blockers:[{teammate_id:"tester",kind:"background_shell",object_id:"process_1",state:"running",operation_id:"launch_1"}]}});
		expect(html,theme).toContain("The last FlowRun could not start. Handle these items, then Run again.");
		expect(html,theme).toContain("A background command is still running");
		expect(html,theme).toContain("Dismiss");
	});
	it.each(["classic", "notebook"])("shows only the neutral heading and original message without blockers in %s", theme => {
		const html = render(fixture(), false, {command_id:"legacy-refusal",failure_code:"other_refusal",message:"Original admission reason",terminal_at:now});
		expect(html,theme).toContain("The last FlowRun could not start.</strong>");
		expect(html,theme).toContain("Original admission reason");
		expect(html,theme).not.toContain("Handle these items");
		expect(html,theme).not.toContain("queued Run");
	});
	it("offers Continue for a paused Flow without a work-count protection", () => {
		const flowRun = fixture();
		flowRun.work_protection = undefined;
		const html = render(flowRun, true);
		expect(button(html, "Continue")).toBeDefined();
		expect(button(html, "Continue")).not.toContain("disabled");
		expect(button(html, "Retry once")).toBeUndefined();
		expect(button(html, "Restart")).toBeUndefined();
	});

	it.each(["failed", "interrupted"])("offers only a new Run Restart for a %s Flow without recovery metadata", (status) => {
		const flowRun = fixture();
		flowRun.flow_status = status;
		flowRun.work_protection = undefined;
		flowRun.actions = [{ action_id: "flow_run.restart", label: "Restart", kind: "command",
			target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: flowRunId } }];
		const html = render(flowRun, true);
		expect(button(html, "Restart")).toBeDefined();
		expect(button(html, "Restart")).not.toContain("disabled");
		for (const label of ["Continue", "Resume", "Retry once", "Cancel", "Stop FlowRun"])
			expect(button(html, label)).toBeUndefined();
		expect(html).not.toContain("Choose a recovery action");
	});

	it("shows the exact node and hard500 reason with enabled Stop and no ineffective retry", () => {
		const html = render(fixture());
		expect(html).toContain("Write report · 500/500");
		expect(html).toContain("Stop this Flow and start a new Run.");
		expect(button(html, "Stop FlowRun")).toBeUndefined();
		expect(button(html, "Run")).toContain("disabled");
		expect(button(html, "Retry once")).toBeUndefined();
		expect(button(html, "Continue")).toBeUndefined();
	});

	it("offers one retry for the authoritative consecutive failure protection", () => {
		const flowRun = fixture({ reason: "node_failure_limit", count: 10, limit: 10, can_resume: true,
			message: "Write report has 10 consecutive failures. Continue permits one attempt." });
		const html = render(flowRun);
		expect(html).toContain("Write report · 10/10");
		expect(html).toContain("Continue permits one attempt.");
		expect(button(html, "Retry once")).not.toContain("disabled");
		expect(button(html, "Continue")).toBeUndefined();
		expect(button(html, "Stop FlowRun")).toBeUndefined();
	});

	it.each([false, true])("allows Continue only when the explicit cap now permits it: %s", (canResume) => {
		const html = render(fixture({ reason: "flow_execution_limit", count: 20, limit: 20, can_resume: canResume,
			message: canResume ? "The configured execution limit now permits this step." : "Flow execution limit reached. Stop this Flow and start a new Run." }));
		if (canResume) expect(button(html, "Continue")).not.toContain("disabled");
		else expect(button(html, "Continue")).toBeUndefined();
		expect(button(html, "Retry once")).toBeUndefined();
		expect(button(html, "Stop FlowRun")).toBeUndefined();
	});

	it.each(["disabled", "foreign_flow", "foreign_session", "navigation"] as const)("does not execute %s actions even when a protection allows resume", (invalid) => {
		const flowRun = fixture({ reason: "node_failure_limit", can_resume: true });
		flowRun.actions = flowRun.actions.map((action) => ({ ...action,
			...(invalid === "disabled" ? { disabled: true } : {}),
			...(invalid === "navigation" ? { kind: "navigate" as const } : {}),
			target_ref: { kind: "flow_run", session_id: invalid === "foreign_session" ? "another_session" : sessionId,
				flow_run_id: invalid === "foreign_flow" ? "another_flow" : flowRunId },
		}));
		const html = render(flowRun);
		expect(html).toContain("Write report · 500/500");
		expect(button(html, "Retry once")).toBeUndefined();
		expect(button(html, "Stop FlowRun")).toBeUndefined();
	});

	it.each(["graph", "version", "run"])("does not borrow protection from a different %s coordinate", (coordinate) => {
		const flowRun = fixture();
		if (coordinate === "graph") flowRun.graph_id = "another_graph";
		if (coordinate === "version") flowRun.graph_version_id = "another_version";
		if (coordinate === "run") flowRun.flow_run_id = "another_flow";
		const html = render(flowRun);
		expect(html).not.toContain("Write report · 500/500");
		expect(button(html, "Stop FlowRun")).toBeUndefined();
	});

	it("keeps the Flow page on the same shared notice and action contract", () => {
		const html = render(fixture({ reason: "node_failure_limit", count: 10, limit: 10, can_resume: true }), true);
		expect(html).toContain("Write report · 10/10");
		expect(button(html, "Retry once")).not.toContain("disabled");
		expect(button(html, "Stop FlowRun")).toBeUndefined();
		expect(button(html, "Open in Graph")).toBeDefined();
	});
});

function button(html: string, label: string): string | undefined {
	return html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find((markup) =>
		markup.replace(/<[^>]*>/g, "").trim() === label);
}

function fixture(protection: Partial<NonNullable<FlowRunPageDTO["work_protection"]>> = {}): FlowRunPageDTO {
	return {
		status: "ok", kind: "flow_run", session_id: sessionId, flow_run_id: flowRunId, graph_id: graphId,
		graph_version_id: versionId, flow_status: "paused", created_at: now, updated_at: now,
		graph: { view: "flow_run", graph_version_id: versionId, flow_run_id: flowRunId, nodes: [], edges: [], variables: [],
			layout: { engine: "deterministic_layered", direction: "right", graph_hash: "fixture", cache_key: "fixture", nodes: [], edges: [] } },
		nodes: [], outputs: [], pending_ai_node_user_messages: [], variables: [], guard_checks: [], guard_policy_decisions: [],
		active_operations: [], recent_operations: [], active_search_exhausted: true, recent_search_exhausted: true,
		node_results: [], output_node_emissions: [],
		work_protection: { graph_node_id: "writer", node_run_id: "node_writer", node_label: "Write report",
			reason: "node_execution_limit", count: 500, limit: 500, can_resume: false,
			message: "Write report reached its per-Flow execution limit (500/500). Stop this Flow and start a new Run.", ...protection },
		actions: ["flow_run.cancel", "flow_run.resume"].map((actionId): PageActionDTO => ({ action_id: actionId, label: actionId,
			kind: "command", target_ref: { kind: "flow_run", session_id: sessionId, flow_run_id: flowRunId } })),
	};
}

function render(flowRun: FlowRunPageDTO, flowPage = false, failure?: FlowRunFailure): string {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
	const summary = { graph_id: graphId, graph_version_id: versionId, flow_run_id: flowRunId, status: "paused", created_at: now };
	const session: SessionPageDTO = { status: "ok", kind: "session", session_id: sessionId, session_status: "open",
		graphs: [{ graph_id: graphId, selected_graph_version_id: versionId, revision_ordinal: 1, snapshot_count: 1,
			name: "Protected Graph", execution_profile: executionProfile, variables: [], created_at: now, updated_at: now, latest_flow_run: summary, ...(failure ? {latest_failed_queued_run:failure}: {}) }],
		active_flow_run_ids: [flowRunId], active_flow_runs: [summary],
		recovery: { recovery_flow_run_ids: [], interrupted_flow_run_ids: [] } };
	const version: GraphVersionPageDTO = { status: "ok", session_id: sessionId, graph_id: graphId, graph_version_id: versionId,
		revision_ordinal: 1, name: "Protected Graph", execution_profile: executionProfile, created_at: now,
		graph_payload: { contract: { variables: [], teammate_refs: [] }, nodes: [], edges: [] },
		graph: { ...flowRun.graph, graph_version_id: versionId }, actions: [] };
	client.setQueryData(qk.session(sessionId), session);
	client.setQueryData(qk.graphVersion(sessionId, versionId), version);
	client.setQueryData(qk.flowRun(sessionId, flowRunId), flowRun);
	try {
		return renderToStaticMarkup(<QueryClientProvider client={client}>{flowPage
			? <FlowRunPanel sessionId={sessionId} flowRunId={flowRunId} openTab={noNavigation} />
			: <GraphPanel sessionId={sessionId} session={session} graphId={graphId} graphVersionId={versionId} mode="latest" openTab={noNavigation} />}
		</QueryClientProvider>);
	} finally { client.clear(); }
}
