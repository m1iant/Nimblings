import { readSessionReopenReportsSync } from "../../../../../storage";
import { expect, it } from "vitest";
import type { FlowRunPageDTO, FlowRunSummaryDTO } from "../../../../../server";
import { readFlowRunPauseFactsSync, readFlowRunReopenRetryFactsSync, readWaitingReplyNodeRunsIncludingPausedSync } from "../../../../../storage";
import { withRestartHost } from "../../../../support/fixtures/server/restartHost.support";
import { cancelledReply } from "../../../../support/fixtures/server/reopenBoundaries.support";
import { testTime } from "../../../../support/common/testTime";

// Read actual host cut facts; never forge a pause, retry member or waiting node.
for (const mode of ["model", "mixed", "user-paused", "protected"] as const) for (const signal of ["SIGTERM", "SIGKILL"] as const) {
 it(`${mode}/${signal}: HTTP full page and summary share public Flow control facts without writes or automatic retries`, async () => {
  await withRestartHost(`flow-retry-${mode}-${signal === "SIGTERM" ? "close" : "kill"}`, async run => {
   run.startChild(); const cut = await run.waitForEvent("flow_cut_ready");
   run.signalChild(signal); await run.waitForChildExit();
   const host = await run.startNextHost(cancelledReply);
   const flowRunId = String(cut.flow_run_id), db = host.db!;
   const pause = readFlowRunPauseFactsSync(db, flowRunId)!;
   const retries = readFlowRunReopenRetryFactsSync(db, flowRunId);
   const reportItems = readSessionReopenReportsSync(db,{include_resolved:true}).reports.flatMap(report=>report.sections.flatMap(section=>section.items));
   expect(reportItems.filter(item=>item.kind==="paused_flow").map(item=>item.object_id)).toEqual(["model","mixed"].includes(mode) ? [flowRunId] : []);
   expect(reportItems.filter(item=>item.kind==="interrupted_node").map(item=>item.object_id)).toEqual(retries.map(item=>item.old_node_run_id));
   const waiting = readWaitingReplyNodeRunsIncludingPausedSync(db, flowRunId);
   expect(pause.reason).toBe(mode === "user-paused" ? "user_pause" : mode === "protected" ? "flow_execution_limit" : "host_reopen");
   const before = db.sqlite.prepare("SELECT total_changes() AS n").get();
   const read = async (suffix: string) => {
    const response = await fetch(`${host.url}/sessions/${host.sessionId}/flow-runs/${flowRunId}${suffix}`);
    expect(response.status).toBe(200); return response.json();
   };
   const full = await read("") as FlowRunPageDTO;
   const summary = await read("/summary") as FlowRunSummaryDTO;
   expect(full.pause_facts).toEqual(pause);
   expect(full.reopen_retry_facts!.map((row: Record<string, unknown>) => { const { label: _, ...fact } = row; return fact; })).toEqual(retries);
   expect(full.interrupted_reply_nodes!.map((row: Record<string, unknown>) => { const { label: _, ...fact } = row; return fact; })).toEqual(waiting);
   for (const key of ["flow_status", "control_state", "pause_facts", "reopen_retry_facts", "interrupted_reply_nodes", "actions", "work_protection"] as const)
    expect(summary[key], key).toEqual(full[key]);
   expect(full.flow_status).toBe("paused");
   expect(db.sqlite.prepare("SELECT total_changes() AS n").get()).toEqual(before);
   expect(run.model!.requests).toHaveLength(0);
   if (mode === "user-paused") expect(full.interrupted_reply_nodes!.map(row => row.graph_node_id)).toEqual(["work"]);
   if (mode === "mixed") {
    const old = cut.nodes as Array<{ node_run_id: string; graph_node_id: string }>;
    expect(full.reopen_retry_facts!.map((row: { graph_node_id: string }) => row.graph_node_id)).toEqual(["work"]);
    expect(full.interrupted_reply_nodes!.map((row: { graph_node_id: string }) => row.graph_node_id)).toEqual(["user"]);
    expect(full.reopen_retry_facts![0]!.old_node_run_id).toBe(old.find(row => row.graph_node_id === "work")!.node_run_id);
   }
  });
 }, testTime(60_000));
}
