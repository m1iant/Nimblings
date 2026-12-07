import { describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { inspectorWidth, revealActiveTab } from "../../../../../webUI/components/detailLayout";
import { GraphVariablePanel } from "../../../../../webUI/graphs/pageGraphDetails";
import { FlowRunAttention } from "../../../../../webUI/flowRuns/flowRunPresentation";
import type { FlowRunPageDTO } from "../../../../../server";
import { qk } from "../../../../../webUI/data/queryKeys";

describe("detail layout navigation and evidence", () => {
	it("reveals a clipped tab without scrolling another surface or moving an already visible tab", () => {
		const strip = { scrollLeft: 300, getBoundingClientRect: () => ({left:320,right:882,width:562}) } as HTMLElement;
		const tab = (left:number,right:number) => ({getBoundingClientRect:()=>({left,right,width:right-left})}) as HTMLElement;
		revealActiveTab(strip, tab(1131,1288)); expect(strip.scrollLeft).toBe(720);
		revealActiveTab(strip, tab(340,540)); expect(strip.scrollLeft).toBe(720);
		revealActiveTab(strip, tab(260,460)); expect(strip.scrollLeft).toBe(646);
		revealActiveTab(strip, tab(300,1000)); expect(strip.scrollLeft).toBe(612);
	});
	it("keeps the active tab and its close button outside the faded strip edges", () => {
		const strip = { scrollLeft: 100, getBoundingClientRect: () => ({ left: 0, right: 300, width: 300 }) } as HTMLElement;
		const active = { getBoundingClientRect: () => ({ left: 180, right: 300, width: 120 }) } as HTMLElement;
		revealActiveTab(strip, active);
		expect(strip.scrollLeft).toBeGreaterThanOrEqual(114);
	});

	it("keeps a usable canvas when preferred inspector width exceeds a smaller window", () => {
		expect(inspectorWidth(704)).toBe(240);
		expect(inspectorWidth(704,600)).toBe(384);
		expect(inspectorWidth(1142,600)).toBe(600);
		expect(inspectorWidth(1142,0)).toBe(240);
	});
	it("keeps variable value and exact run identity, with provenance folded and status explicitly belonging to the run", () => {
		const client = new QueryClient({ defaultOptions:{queries:{retry:false}} });
		client.setQueryData(qk.graphVariable("s","g","quantity",undefined), {
			status:"ok",graph_name:"Inventory",variable_name:"quantity",
			declaration:{type:"number",revision_ordinal:3,graph_version_id:"version_exact",has_initial:true,initial_value_preview:{text:"0",truncated:false}},
			current_value:{flow_run_id:"run_exact",graph_version_id:"version_exact",flow_status:"failed",is_set:true,value_kind:"number",value_preview:{text:"75",truncated:false}},
		});
		client.setQueryData(qk.flowRun("s","run_exact"),{status:"ok",presentation:{run_index:4}});
		const html=renderToStaticMarkup(<QueryClientProvider client={client}><GraphVariablePanel sessionId="s" graphId="g" variableName="quantity" openTab={()=>{}} /></QueryClientProvider>);
		expect(html).toContain(">75</pre>"); expect(html).toContain(">FlowRun 4</button>");expect(html).toContain("Run failed");
		expect(html).toContain('<details class="variable-provenance"><summary>Provenance</summary>');
		expect(html.indexOf("run_exact")).toBeGreaterThan(html.indexOf("<summary>Provenance"));
		expect(html).toContain(">0</pre>");expect(html).not.toContain("Bound Snapshot"); client.clear();
	});
	it("shows interrupted Restart guidance once and disables the current Restart action", () => {
		const client=new QueryClient();
		const reason = "Another FlowRun is active";
		const flowRun={session_id:"s",flow_run_id:"f",graph_id:"g",graph_version_id:"v",flow_status:"interrupted",
			actions:[{action_id:"flow_run.restart",label:"Restart",kind:"command",target_ref:{kind:"flow_run",session_id:"s",flow_run_id:"f"},disabled:true,blocked_reason:reason}],
			latest_error:undefined,
			presentation:{input_requests:[]}} as unknown as FlowRunPageDTO;
		const html=renderToStaticMarkup(<QueryClientProvider client={client}><FlowRunAttention flow={flowRun} openTab={()=>{}} /></QueryClientProvider>);
		const copy = html.match(/<div class="command-card-actions failed-flow-restart"[^>]*>([\s\S]*?)<\/div>/)?.[1];
		expect(html.match(/Another FlowRun is active/g)).toHaveLength(1);
		expect(copy).toContain('<p class="muted">Another FlowRun is active</p>');
		const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
		expect(html).not.toContain("Inspect");
		const restart = buttons.find(button => button.includes(" Restart"));
		expect(restart).toContain('disabled=""');
		expect(restart).toContain('title="Start a new run of the same Graph revision; this run stays in history."');
		expect(html).not.toContain('class="flow-failure"');client.clear();
	});
});
