import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BackgroundNoticeReasonDTO, ElementTreeDTO, SessionPageDTO, SessionProcessesDTO } from "../../../../../server";
import { buildSessionTree } from "../../../../../webUI/sessions/sessionTree";
import { TreeRow } from "../../../../../webUI/sessions/sessionTreeRow";
import { buildSessionBackgroundViewModel, backgroundRowsForOwner, type BackgroundWorkRowVM } from "../../../../../webUI/sessions/sessionBackground";
import { SessionBackgroundSummary } from "../../../../../webUI/conversations/conversationView";
import { SessionBackgroundContext } from "../../../../../webUI/sessions/sessionBackgroundContext";
import { reminderStatus } from "../../../../../webUI/sessions/sessionTreeRow";
import { BackgroundWorkRow } from "../../../../../webUI/sessions/sessionTreeRow";
import { openTreeItem } from "../../../../../webUI/navigation/openTreeItem";
import type { WebTab } from "../../../../../webUI/navigation/tab";

const emptyProcesses: SessionProcessesDTO = { status: "ok", session_id: "s", processes: [], agents: [], running_count: 0, ended_total: 0, latest_event_seq: 0 };
const tree: ElementTreeDTO = { status: "ok", session_id: "s", root_element_id: "captain", updated_at: "2030-01-01T00:00:00Z", nodes: [] };
const session = { status: "ok", kind: "session", session_id: "s", session_status: "open", graphs: [], active_flow_runs: [], active_flow_run_ids: [], recovery: { needs_recovery: false, recovery_flow_run_ids: [], interrupted_flow_run_ids: [] }, background_work: { reminders: [{ reminder_id: "alarm", note: "Check the report", created_at: "2030-01-01T00:00:00Z", due_at: "2030-01-01T01:00:00Z", state: "pending", owner: { kind: "captain", conversation_id: "captain" }, origin: { operation_id: "alarm" } }], flows: [], notices: [] } } as unknown as SessionPageDTO;

describe("shared background rows", () => {
 it("exposes exact background task selection to keyboard and assistive technology",()=>{
  const row: BackgroundWorkRowVM={id:"process:exact",kind:"shell",label:"Audit",status:"Running",history:false};
  const render=(selected:boolean)=>renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><BackgroundWorkRow row={row} sessionId="s" selected={selected} onOpen={()=>{}}/></QueryClientProvider>);
  expect(render(true)).toContain('aria-pressed="true"');expect(render(false)).toContain('aria-pressed="false"');expect(render(true)).toContain('data-background-id="process:exact"');
 });
	it("names exec scripts, retains arguments and displays only the truthful owner", () => {
		const command = "cd app && TOKEN=value exec node tools/checkpoint.mjs --checkpoint 8 --server server-3";
		const processes: SessionProcessesDTO = { ...emptyProcesses, processes: [
			{ kind: "captain" as const, label: "Captain" }, { kind: "teammate" as const, label: "Guide Reviewer", teammate_id: "reviewer" }, { kind: "nimbling" as const, label: "actor_opaque" },
		].map((owner, index) => ({ command, process_ref: `p${index}`, operation_id: `p${index}`, state: "running", runtime_owner: "held",
			can_stop: false, stops_with: "session", started_at: "2030-01-01T00:00:00Z", owner })) };
		const rows = buildSessionBackgroundViewModel(undefined, processes).rows;
		expect(rows.map(row => row.label)).toEqual(["checkpoint.mjs", "checkpoint.mjs", "checkpoint.mjs"]);
		expect(rows).toMatchObject([ { detail: "--checkpoint 8 --server server-3", ownerLabel: "Captain" }, { ownerLabel: "Guide Reviewer" }, { ownerLabel: "Nimbling" } ]);
		const html = renderToStaticMarkup(<BackgroundWorkRow row={rows[1]} sessionId="s" onOpen={() => undefined} />);
		expect(html).toContain("By Guide Reviewer");
		expect(html).toContain("--checkpoint 8 --server server-3");
		expect(html).toContain(`title="${command.replaceAll("&", "&amp;")}"`);
	});
	it.each(["classic", "notebook"])("uses stored reply and Resume facts in %s notice reasons", theme => {
		const render = (reason: BackgroundNoticeReasonDTO) => {
			const reminder = session.background_work!.reminders[0];
			const page = { ...session, background_work: { reminders: [], flows: [], notices: [{ id: "owed", source_kind: "reminder" as const, source_id: "alarm", title: "Report ready", created_at: reminder.created_at, recipient: reminder.owner, origin: reminder.origin, state: "owed" as const, reasons: [reason], delivery_attempts: 0 }] } };
			const row = buildSessionBackgroundViewModel(page, emptyProcesses).rows[0];
			return renderToStaticMarkup(<div data-theme={theme}><BackgroundWorkRow row={row} sessionId="s" onOpen={() => undefined} /></div>);
		};
		const interrupted = render({ kind: "interrupt" });
		expect(interrupted).toContain("Send a new message here"); expect(interrupted).not.toContain("Resume");
		expect(render({ kind: "interrupt", resume_turn_id: "retry-this-conversation" })).toContain("Resume");
		const inNode = render({ kind: "node_room", room_state: "waiting_reply" });
		expect(inNode).toContain("waiting for your reply"); expect(inNode).not.toContain("leave its graph node"); expect(inNode).not.toContain("Resume");
		expect(render({ kind: "node_room", room_state: "questionnaire" })).toContain("waiting for your answer");
		expect(render({ kind: "node_room", room_state: "interrupting" })).toContain("finish cleanup");
		expect(render({ kind: "node_room", room_state: "working" })).toContain("working in its graph node");
		expect(render({ kind: "node_room" })).not.toContain("working in its graph node");
	});
	it.each(["classic", "notebook"])("shows a reminder-only Background section without launcher prose in %s", theme => {
		const items = buildSessionTree(session, tree, emptyProcesses);
		const group = items.find(item => item.id === "processes");
		expect(group).toMatchObject({ label: "Background" });
		expect(group?.children).toEqual(expect.arrayContaining([expect.objectContaining({ id: "reminder:alarm", label: "Check the report" })]));
		const client = new QueryClient();
		try {
			const html = renderToStaticMarkup(<QueryClientProvider client={client}><div data-theme={theme}>{items.map(item => <TreeRow key={item.id} item={item} depth={0} sessionId="s" expanded={new Set(["processes"])} onToggle={() => undefined} onOpen={() => undefined} onEditDefinition={() => undefined} />)}</div></QueryClientProvider>);
			expect(html).toContain("Check the report"); expect(html).toContain("Due"); expect(html).not.toContain("launched by"); expect(html).not.toContain("Cancel reminder");
			expect(html).toMatch(/<button[^>]*data-tree-item-id="reminder:alarm"/);
		} finally { client.clear(); }
	});
	it("keeps a fired reminder in ended history while its separate owed result is counted only once", () => {
		const reminder = session.background_work!.reminders[0];
		const page = { ...session, background_work: { reminders: [{ ...reminder, state: "fired" as const }], flows: [], notices: [{ id: "reminder:alarm", source_kind: "reminder" as const, source_id: "alarm", title: reminder.note, created_at: reminder.created_at, recipient: reminder.owner, origin: reminder.origin, state: "owed" as const, reasons: [{ kind: "interrupt" as const }], delivery_attempts: 0 }] } };
		const model = buildSessionBackgroundViewModel(page, emptyProcesses);
		expect(backgroundRowsForOwner(model, "captain").map(row => row.kind)).toEqual(["notice"]);
		const items = buildSessionTree(page, tree, emptyProcesses, model);
		const group = items.find(item => item.id === "processes")!;
		const ended = items.find(item => item.id === "processes:ended");
		expect(group.children?.map(item => item.id)).toEqual(["notice:reminder:alarm"]);
		expect(ended?.children?.map(item => item.id)).toEqual(["reminder:alarm"]);
		const opened: WebTab[] = [];
		openTreeItem(group.children![0], tab => opened.push(tab), () => undefined);
		expect(opened).toMatchObject([{ kind: "captain" }]);
	});
	it("shows a due reminder as waiting to fire without changing its persisted state", () => {
		const reminder = session.background_work!.reminders[0];
		expect(reminderStatus(reminder, Date.parse(reminder.due_at))).toContain("Due now; waiting to fire");
		expect(reminder.state).toBe("pending");
	});
	it.each(["classic", "notebook"])("separates the delegated executor from the recipient and omits ended work in the %s summary", theme => {
		const rows: BackgroundWorkRowVM[] = [
			{ id: "spawn", kind: "spawn", label: "Delegated audit", status: "Running", history: false, fromCaptain: true, executorTeammateId: "worker", recipient: { kind: "captain", conversation_id: "captain" } },
			{ id: "old", kind: "spawn", label: "Old task", status: "Completed", history: true, recipient: { kind: "teammate", conversation_id: "worker-conv", teammate_id: "worker" } },
			{ id: "owed", kind: "notice", label: "Report", status: "Delivery stopped after three attempts that were not retained.", history: false, recipient: { kind: "teammate", conversation_id: "worker-conv", teammate_id: "worker" }, notice: { id: "owed", source_kind: "reminder", source_id: "old-reminder", title: "Report", created_at: "2030-01-01T00:00:00Z", recipient: { kind: "teammate", conversation_id: "worker-conv", teammate_id: "worker" }, origin: {}, state: "exhausted", reasons: [{ kind: "delivery_exhausted" }], delivery_attempts: 3 } },
		];
		const render = (conversationId: string, teammateId?: string) => renderToStaticMarkup(<SessionBackgroundContext.Provider value={{ model: { rows }, revealBackgroundItem: () => undefined }}><div data-theme={theme}><SessionBackgroundSummary conversationId={conversationId} teammateId={teammateId} /></div></SessionBackgroundContext.Provider>);
		const teammate = render("worker-conv", "worker");
		expect(teammate).toContain("1 task from Captain"); expect(teammate).toContain("1 result needs attention");
		expect(teammate).not.toContain("2 results"); expect(teammate).not.toContain("Old task");
		expect(render("captain")).toContain("1 background task"); expect(render("captain")).not.toContain("1 result");
		expect(render("other")).not.toContain("session-background-summary");
	});
	it("renders ended background rows compactly without raw command detail while preserving full hover tooltips", () => {
		const endedShell: BackgroundWorkRowVM = {
			id: "process:ended-1",
			kind: "shell",
			label: "sed",
			detail: "-E 's/x in [2941404]/y/' very-long-file.txt",
			status: "Exited 0",
			ownerLabel: "Planner",
			history: true,
			process: {
				operation_id: "ended-1",
				command: "sed -E 's/x in [2941404]/y/' very-long-file.txt",
				state: "exited",
				can_stop: false,
				origin: { conversation_id: "captain" },
			} as never,
		};
		const activeShell: BackgroundWorkRowVM = { ...endedShell, id: "process:active-1", history: false, status: "Running" };
		const renderRow = (row: BackgroundWorkRowVM) =>
			renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><BackgroundWorkRow row={row} sessionId="s" onOpen={() => undefined} /></QueryClientProvider>);
		const endedHtml = renderRow(endedShell);
		expect(endedHtml).toContain("background-work-history");
		expect(endedHtml).not.toContain("background-work-detail");
		expect(endedHtml).toContain("title=\"sed -E &#x27;s/x in [2941404]/y/&#x27; very-long-file.txt\"");
		const activeHtml = renderRow(activeShell);
		expect(activeHtml).not.toContain("background-work-history");
		expect(activeHtml).toContain("background-work-detail");
	});
});
