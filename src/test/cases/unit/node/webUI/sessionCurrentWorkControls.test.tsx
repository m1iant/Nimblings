import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FlowRunPageDTO, SessionPageDTO } from "../../../../../server";
import { TreeRow } from "../../../../../webUI/sessions/sessionTreeRow";
import { sessionCurrentFlowRunId, SessionFlowRunStopControl, treeItemFlowRunId } from "../../../../../webUI/sessions/sessionCurrentWorkControls";
import { qk } from "../../../../../webUI/data/queryKeys";
import type { TreeItem } from "../../../../../webUI/sessions/sessionTree";

// The Stop FlowRun control moved from the left shell to the Flow row of the Session tree.
// The judgement of which Flow it targets and when it may act is unchanged.
const session: SessionPageDTO = { status: "ok", kind: "session", session_id: "s", session_status: "open", graphs: [], active_flow_run_ids: ["current"], active_flow_runs: [], recovery: { recovery_flow_run_ids: [], interrupted_flow_run_ids: [] } };
const action = (id = "flow_run.cancel", flowRunId = "current") => ({ action_id: id, label: "Stop", kind: "command" as const, target_ref: { kind: "flow_run" as const, session_id: "s", flow_run_id: flowRunId } });
function clientWith(flowRuns: Record<string, Partial<FlowRunPageDTO>>) {
	const client = new QueryClient();
	for (const [id, flowRun] of Object.entries(flowRuns)) client.setQueryData(qk.flowRun("s", id), { status: "ok", session_id: "s", flow_run_id: id, flow_status: "running", actions: [action("flow_run.cancel", id)], ...flowRun });
	return client;
}
function render(flowRun: Partial<FlowRunPageDTO>) {
	const client = clientWith({ current: flowRun });
	try { return renderToStaticMarkup(<QueryClientProvider client={client}><SessionFlowRunStopControl sessionId="s" flowRunId="current" /></QueryClientProvider>); } finally { client.clear(); }
}
const stop = (html: string) => html.match(/<button[^>]*>[\s\S]*?<\/button>/)?.[0];

const flowRunItem = (flowRunId: string): TreeItem => ({
	id: `flow:${flowRunId}`, kind: "flow", label: `Flow ${flowRunId}`, status: "running", graphId: "graph_1",
	pageRef: { target_ref: { kind: "flow_run", session_id: "s", flow_run_id: flowRunId } } as TreeItem["pageRef"],
});
function renderRow(item: TreeItem, currentFlowRunId: string | undefined, flowRuns: Record<string, Partial<FlowRunPageDTO>>) {
	const client = clientWith(flowRuns);
	try {
		return renderToStaticMarkup(<QueryClientProvider client={client}>
			<TreeRow item={item} depth={1} sessionId="s" expanded={new Set()} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} currentFlowRunId={currentFlowRunId} />
		</QueryClientProvider>);
	} finally { client.clear(); }
}

describe("Session current Flow control authority", () => {
	it("uses current Flow before historical recovery and never guesses among concurrent candidates", () => {
		expect(sessionCurrentFlowRunId({ ...session, recovery: { ...session.recovery, interrupted_flow_run_ids: ["older"] } })).toBe("current");
		expect(sessionCurrentFlowRunId({ ...session, active_flow_run_ids: ["one", "two"] })).toBeUndefined();
		const historicalOnly: SessionPageDTO = {
			...session, session_status: "open", active_flow_run_ids: [],
			recovery: { ...session.recovery, interrupted_flow_run_ids: ["older"] },
		};
		const current = sessionCurrentFlowRunId(historicalOnly);
		expect(current).toBeUndefined();
		expect(renderRow({ ...flowRunItem("older"), status: "interrupted" }, current, { older: { flow_status: "interrupted" } }))
			.not.toContain("tree-flow-stop");
	});
	it("allows only the exact enabled command and retains an unavailable disabled control", () => {
		expect(stop(render({}))).not.toContain("disabled");
		for (const actions of [[], [{ ...action(), disabled: true }], [action("flow_run.cancel", "old")], [{ ...action(), kind: "navigate" as const }]]) expect(stop(render({ actions }))).toContain("disabled");
		for (const flowStatus of ["succeeded", "failed", "cancelled"]) expect(stop(render({ flow_status: flowStatus }))).toBeUndefined();
		expect(stop(render({ session_id: "other" }))).toContain("disabled");
	});
	it("keeps an interrupted Flow's Stop visible and disabled while Restart is available", () => {
		const recovery: NonNullable<FlowRunPageDTO["recovery"]> = {
			needed: true, status: "interrupted", description: undefined,
			can_resume: false, can_restart: true, can_cancel: false, recommended_actions: ["recovery.restart"],
		};
		const button = stop(render({ flow_status: "interrupted", recovery,
			actions: [{ ...action("recovery.restart"), label: "Restart", disabled: false }],
		}));
		expect(button).toContain('aria-label="Stop FlowRun"');
		expect(button).toContain('data-testid="tree-flow-stop"');
		expect(button).toContain('disabled=""');
	});
	it("is an icon button next to the Flow's own icon, named for assistive tech and stopping only that Flow", () => {
		const html = render({});
		expect(stop(html)).toContain('aria-label="Stop FlowRun"');
		expect(stop(html)).toContain('data-testid="tree-flow-stop"');
		expect(html).toContain('data-flow-run-id="current"');
		expect(html).not.toContain(">Stop FlowRun<");
	});
});

describe("Stop FlowRun on the Flow row of the Session tree", () => {
	it("names the FlowRun a tree row stands for, and nothing for other rows", () => {
		expect(treeItemFlowRunId(flowRunItem("run_7"))).toBe("run_7");
		expect(treeItemFlowRunId({ id: "g", kind: "graph", label: "G" })).toBeUndefined();
		expect(treeItemFlowRunId({ ...flowRunItem("run_7"), pageRef: undefined })).toBeUndefined();
	});
	it("draws the control on the Flow row of the Session's current Flow", () => {
		const html = renderRow(flowRunItem("current"), "current", { current: {} });
		expect(html).toContain('data-testid="tree-flow-stop"');
		expect(html).toContain('data-flow-run-id="current"');
	});
	it("never draws it on a historical Flow row: viewing history cannot change the target", () => {
		const html = renderRow(flowRunItem("older"), "current", { older: {}, current: {} });
		expect(html).not.toContain("tree-flow-stop");
		expect(renderRow(flowRunItem("current"), undefined, { current: {} })).not.toContain("tree-flow-stop");
	});
	it("draws nothing on other rows", () => {
		expect(renderRow({ id: "graph:g", kind: "graph", label: "G", graphId: "g" }, "current", { current: {} })).not.toContain("tree-flow-stop");
	});
});
