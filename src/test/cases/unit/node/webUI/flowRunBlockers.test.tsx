import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { TeammateRunBlocker } from "../../../../../core";
import { FlowRunBlockers, blockerMessage } from "../../../../../webUI/flowRuns/flowRunBlockers";
import { commandRefusal, CommandRequestRejectedError } from "../../../../../webUI/data/commandErrors";
import { qk } from "../../../../../webUI/data/queryKeys";

const reason=(patch:Partial<TeammateRunBlocker>):TeammateRunBlocker=>({teammate_id:"worker",kind:"notice_owed",object_id:"source",conversation_id:"chat",...patch});
function render(blockers:TeammateRunBlocker[], options: { teammates?: { teammate_id: string; name: string }[]; tree?: unknown } = {}){
	const client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:Infinity,staleTime:Infinity}}});
	client.setQueryData(qk.teammates("session"),{status:"ok",teammates:options.teammates ?? [{teammate_id:"worker",name:"Researcher"}]});
	if (options.tree) client.setQueryData(qk.tree("session"), options.tree);
	try{return renderToStaticMarkup(<QueryClientProvider client={client}><FlowRunBlockers sessionId="session" refusal={{message:"unchanged model text",details:{blockers}}} /></QueryClientProvider>);}
	finally{client.clear();}
}
describe("Run blockers describe the stored refusal",()=>{
	it("groups by Teammate and opens processes by their launching call",()=>{
		const html=render([reason({kind:"background_shell",object_id:"process",operation_id:"launch"}),reason({kind:"process_unsettled",object_id:"held-process",operation_id:"held-launch",state:"stop_failed"})]);
		expect(html.match(/Researcher/g)).toHaveLength(1);
		expect(html.match(/<li>/g)).toHaveLength(2);
		expect(html.match(/Open detail/g)).toHaveLength(2);
		expect(html).toContain("still held after Stop failed");
		expect(html).toContain("another Teammate");
	});
	it("does not attribute another conversation's exhausted budget to an ordinary notice",()=>{
		const html=render([reason({}),reason({kind:"notice_turn_limit",object_id:"other",conversation_id:"other",notice_budget:{used:24,limit:24}})]);
		expect(html).toContain("result source is undelivered");
		expect(html).toContain("Message this Teammate");
		expect(html).not.toContain("A notification is waiting because");
	});
	it("an exhausted budget requires a new message instead of promising automatic delivery",()=>{
		const html=render([reason({}),reason({kind:"notice_turn_limit",object_id:"chat",notice_budget:{used:24,limit:24}})]);
		expect(html).toContain("Send this Teammate a new message");
		expect(html).toContain("24/24");
		expect(html).not.toContain("Try Run again after delivery");
	});
	it("keeps distinct waiting and paused states, plus queue and Resume destinations",()=>{
		expect(blockerMessage(reason({kind:"turn_running",state:"waiting_agent"}))).toContain("waiting for its agent");
		expect(blockerMessage(reason({kind:"turn_running",state:"pausing"}))).toContain("pausing");
		expect(blockerMessage(reason({kind:"turn_paused"}))).toContain("paused");
		expect(blockerMessage(reason({kind:"turn_waiting_input"}))).toContain("your answer");
		const html=render([reason({kind:"queued_command",object_id:"queued"}),reason({kind:"resume_pending",object_id:"retryable"}),reason({kind:"background_agent",object_id:"spawn"})]);
		for(const label of ["Open queue","Show Resume","Show in sidebar"]) expect(html).toContain(label);
	});
	it("offers sidebar selection for a background Agent independently of a process detail page",()=>{
		const html=render([reason({kind:"background_agent",object_id:"spawn"})]);
		expect(html.match(/>Show in sidebar<\/button>/g)).toHaveLength(1);
		expect(html).not.toContain("Open detail");
	});
	it("preserves the complete refusal receipt and falls back for other errors",()=>{
		const details={blockers:[reason({kind:"background_shell",operation_id:"launch"})]};
		expect(commandRefusal(new CommandRequestRejectedError({status:"failed",command_id:"failed",command_type:"graph.run",error:{code:"flow_teammates_busy",message:"old message",details}}))).toEqual({message:"old message",commandId:"failed",details});
		expect(commandRefusal(new Error("network failed"))).toEqual({message:"network failed"});
	});
});


describe("Run blocker Teammate display names", () => {
	const tree = (label: string, sessionId = "session") => ({ status: "ok", session_id: sessionId, nodes: [
		{ kind: "teammate", label, target_ref: { kind: "teammate", session_id: sessionId, teammate_id: "worker" } },
	] });
	it("uses the same Teammate display name as the sidebar, ahead of a stale list name", () => {
		const html = render([reason({ kind: "turn_running" })], { tree: tree("Book editor") });
		expect(html).toContain("<strong>Book editor</strong>");
		expect(html).not.toContain("Researcher");
	});
	it.each([{ teammates: [] }, { teammates: [{ teammate_id: "worker", name: "  " }] }])("uses readable fallback for missing or blank names (%j)", ({ teammates: teammates }) => {
		const html = render([reason({ kind: "turn_running" })], { teammates: teammates });
		expect(html).toContain("<strong>A Teammate</strong>");
		expect(html).not.toContain("<strong>worker</strong>");
	});
	it("does not borrow another Session's cached name", () => {
		const html = render([reason({})], { teammates: [], tree: tree("Someone else", "other-session") });
		expect(html).toContain("<strong>A Teammate</strong>");
		expect(html).not.toContain("Someone else");
	});
	it("keeps unknown Teammates in distinct groups even when their fallback names match", () => {
		const html = render([reason({ teammate_id: "first" }), reason({ teammate_id: "second" })], { teammates: [] });
		expect(html.match(/<strong>A Teammate<\/strong>/g)).toHaveLength(2);
		expect(html.match(/class="run-blockers-teammate"/g)).toHaveLength(2);
	});
});
