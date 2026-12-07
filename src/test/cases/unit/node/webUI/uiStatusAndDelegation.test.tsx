import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ConversationAgentSummaryDTO, ConversationTurnSummaryDTO, ElementTreeDTO, ElementTreeNodeDTO, SessionPageDTO } from "../../../../../server";
import { agentSummaryConversationTab, agentToolCompactPresentation } from "../../../../../webUI/operations/agentToolPresentation";
import { fileReadBytesText, fileReadRangeText, fileReadRequestText } from "../../../../../webUI/operations/operationDetailContent";
import { groupConversationSegments, type ConversationTranscriptItem } from "../../../../../webUI/conversations/conversationTranscriptEntries";
import { toolRowProjectionText } from "../../../../../webUI/conversations/conversationToolRowData";
import { isUnread, readMarksFor, writeReadMark } from "../../../../../webUI/data/readMarks";
import { tabActivity, tabRuntimeStatus, treeItemForTab } from "../../../../../webUI/navigation/tabStatus";
import { buildSessionRuntimeIndex, buildSessionTree, type TreeItem } from "../../../../../webUI/sessions/sessionTree";
import type { WebTab } from "../../../../../webUI/navigation/tab";
import { isTerminalMarkerStatus, StatusMarker, statusMarkerKind } from "../../../../../webUI/components/statusMarker";
import { nodeRunDisplayStatus, runtimeDisplayStatus, turnDisplayStatus } from "../../../../../webUI/flowRuns/runStatus";
import { displayRunStatus } from "../../../../../core";
import { displayStatusText } from "../../../../../webUI/components/statusText";

describe("status markers (2026-10-19 user design)", () => {
	it("maps runtime statuses to the agreed shapes, tones and motion", () => {
		expect(statusMarkerKind("running")).toMatchObject({ shape: "ring", tone: "success", animated: true });
		expect(statusMarkerKind("waiting_tool")).toMatchObject({ shape: "ring", tone: "success", animated: true });
		// Waiting on a FlowRun is running too; a raw waiting_agent reaches the marker only for Captain, which keeps its yellow spinner.
		expect(statusMarkerKind("waiting_agent")).toMatchObject({ shape: "ring", tone: "warning", animated: true, label: "Waiting for an Agent" });
		expect(statusMarkerKind("waiting_graph")).toMatchObject({ shape: "ring", tone: "success", animated: true, label: "Running" });
		expect(statusMarkerKind("waiting_input")).toMatchObject({ shape: "bang", tone: "warning", animated: true, label: "Waiting for your answer" });
		expect(statusMarkerKind("paused")).toMatchObject({ shape: "ring", tone: "warning", animated: false });
		expect(statusMarkerKind("interrupted")).toMatchObject({ shape: "ring", tone: "purple", animated: false });
		expect(statusMarkerKind("cancelled")).toMatchObject({ shape: "ring", tone: "purple", animated: false });
		expect(statusMarkerKind("failed")).toMatchObject({ shape: "dot", tone: "danger", animated: false });
		expect(statusMarkerKind("completed")).toMatchObject({ shape: "dot", tone: "neutral", label: "Finished" });
		expect(statusMarkerKind("completed", true)).toMatchObject({ shape: "dot", tone: "success", label: "Finished · not viewed yet" });
		expect(statusMarkerKind("idle")).toMatchObject({ shape: "dot", tone: "neutral" });
		expect(["completed", "failed", "interrupted", "cancelled"].every(isTerminalMarkerStatus)).toBe(true);
		expect(["running", "waiting_agent", "idle", "ready"].some(isTerminalMarkerStatus)).toBe(false);
		// Every user-facing status text reads waiting on a tool, an Agent or a FlowRun as running, except Captain waiting for its Agent.
		for (const status of ["waiting_tool", "waiting_agent", "waiting_graph"]) {
			expect(displayRunStatus(status)).toBe("running");
			expect(displayStatusText(status)).toBe("running");
		}
		expect(displayRunStatus("waiting_agent", { isCaptain: true })).toBe("waiting_agent");
		expect(displayStatusText("waiting_agent", { isCaptain: true })).toBe("waiting agent");
		expect(displayRunStatus("waiting_tool", { isCaptain: true })).toBe("running");
		expect(displayRunStatus("waiting_graph", { isCaptain: true })).toBe("running");
		expect(displayRunStatus("waiting_input")).toBe("waiting_input");
	});
	it("keeps started, unfinished work running through every internal step", () => {
		const startedAt = "2026-10-29T00:00:00.000Z";
		const order = ["running", "waiting_agent", "ready", "running", "waiting_tool", "ready", "running", "waiting_graph", "ready", "running"];
		expect(order.map(status => nodeRunDisplayStatus({ status, started_at: startedAt }))).toEqual(order.map(() => "running"));
		expect(order.map(status => runtimeDisplayStatus({ status, started: true }))).toEqual(order.map(() => "running"));
		expect(nodeRunDisplayStatus({ status: "succeeded", started_at: startedAt })).toBe("succeeded");
		// Waiting for the user is the one stretch that shows as waiting.
		expect(nodeRunDisplayStatus({ status: "waiting_input", started_at: startedAt })).toBe("waiting_input");
		expect(nodeRunDisplayStatus({ status: "waiting_interaction", started_at: startedAt })).toBe("waiting_interaction");
		// Work that has not started yet still waits to start.
		expect(nodeRunDisplayStatus({ status: "ready" })).toBe("ready");
		expect(runtimeDisplayStatus({ status: "ready" })).toBe("ready");
		// An AINode waiting for a reply in its room keeps a running NodeRun but shows waiting for the user.
		expect(runtimeDisplayStatus({ status: "running", started: true, needs_user_input: true })).toBe("waiting_input");
		expect(nodeRunDisplayStatus({ status: "paused", started_at: startedAt })).toBe("paused");
		// Captain waiting for its spawned Agent keeps waiting; a node's Turn does not.
		const captain = { kind: "actor", actor_kind: "captain" };
		const teammate = { kind: "actor", actor_kind: "teammate" };
		expect(turnDisplayStatus({ status: "waiting_agent", started_at: startedAt, actor: captain })).toBe("waiting_agent");
		expect(turnDisplayStatus({ status: "waiting_agent", started_at: startedAt, actor: teammate })).toBe("running");
		expect(turnDisplayStatus({ status: "waiting_tool", started_at: startedAt, actor: captain })).toBe("running");
		expect(turnDisplayStatus({ status: "queued", actor: teammate })).toBe("queued");
	});
	it("renders the marker with its data attributes and an accessible label", () => {
		const html = renderToStaticMarkup(createElement(StatusMarker, { status: "waiting_input", className: "tree-status-marker" }));
		expect(html).toContain('class="status-marker shape-bang tone-warning is-animated tree-status-marker"');
		expect(html).toContain('data-status="waiting_input"');
		expect(html).toContain('aria-label="Waiting for your answer"');
		expect(html).toContain(">!<");
		// No native title: the product tooltip shows the label sooner.
		expect(html).not.toContain("title=");
		const unread = renderToStaticMarkup(createElement(StatusMarker, { status: "completed", unread: true }));
		expect(unread).toContain("shape-dot tone-success");
		expect(unread).toContain('data-unread="true"');
	});
	it("keeps read marks per session in browser storage and flips unread when a newer result arrives", () => {
		const store = new Map<string, string>();
		const storage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => { store.set(key, value); } } as unknown as Storage;
		expect(readMarksFor("session_a", storage)).toEqual({});
		expect(isUnread({}, "captain", "turn_1")).toBe(true);
		expect(isUnread({}, "captain", undefined)).toBe(false);
		const marks = writeReadMark("session_a", "captain", "turn_1", storage);
		expect(marks).toEqual({ captain: "turn_1" });
		expect(readMarksFor("session_a", storage)).toEqual({ captain: "turn_1" });
		expect(isUnread(marks, "captain", "turn_1")).toBe(false);
		expect(isUnread(marks, "captain", "turn_2")).toBe(true);
		expect(readMarksFor("session_b", storage)).toEqual({});
		expect([...store.keys()]).toEqual(["nimblings:readMarks:session_a"]);
	});
	it("gives sidebar items the latest Turn as their terminal key", () => {
		const captain: ElementTreeNodeDTO = {
			element_id: "captain", kind: "captain_agent", label: "Captain Agent", status: "completed",
			target_ref: { kind: "conversation", session_id: "s", conversation_id: "conversation_captain" },
			page_ref: { element_id: "captain", page_kind: "conversation", target_ref: { kind: "conversation", session_id: "s", conversation_id: "conversation_captain" } },
			related_refs: [{ kind: "session", session_id: "s" }, { kind: "conversation_turn", session_id: "s", conversation_id: "conversation_captain", turn_id: "turn_9" }],
			children: [],
		} as ElementTreeNodeDTO;
		const teammate: ElementTreeNodeDTO = {
			element_id: "teammate:reviewer", kind: "teammate", label: "Reviewer", status: "failed",
			target_ref: { kind: "teammate", session_id: "s", teammate_id: "reviewer" },
			page_ref: { element_id: "teammate:reviewer", page_kind: "teammate", target_ref: { kind: "teammate", session_id: "s", teammate_id: "reviewer" } },
			related_refs: [{ kind: "conversation_turn", session_id: "s", conversation_id: "conversation_r", turn_id: "turn_r5" }],
			children: [],
		} as ElementTreeNodeDTO;
		const session = { status: "ok", kind: "session", session_id: "s", session_status: "open", graphs: [], preview_graphs: [], active_flow_run_ids: [], active_flow_runs: [] } as unknown as SessionPageDTO;
		const tree = { status: "ok", session_id: "s", root_element_id: "captain", nodes: [captain, teammate], updated_at: "2026-10-19T00:00:00Z" } as unknown as ElementTreeDTO;
		const items = buildSessionTree(session, tree);
		expect(items.find((item) => item.kind === "captain")).toMatchObject({ status: "completed", terminalKey: "turn_9" });
		const teammates = items.find((item) => item.id === "section:teammates")?.children ?? [];
		expect(teammates.find((item) => item.kind === "teammate")).toMatchObject({ label: "Reviewer", status: "failed", terminalKey: "turn_r5" });
	});
	it("keeps a Graph's finished Run as its status and identity, and gives each Flow run its own", () => {
		const graphRef = { kind: "graph", session_id: "s", graph_id: "graph_1" };
		const graphNode = { element_id: "graph:graph_1", kind: "graph", label: "Plan", status: "ready", target_ref: graphRef,
			page_ref: { element_id: "graph:graph_1", page_kind: "graph", target_ref: graphRef }, related_refs: [], children: [] } as unknown as ElementTreeNodeDTO;
		const flowRef = { kind: "flow_run", session_id: "s", flow_run_id: "flow_1" };
		const flowNode = { element_id: "flow:flow_1", parent_element_id: "graph:graph_1", kind: "flow_run", label: "FlowRun flow_1", status: "succeeded", target_ref: flowRef,
			page_ref: { element_id: "flow:flow_1", page_kind: "flow_run", target_ref: flowRef }, related_refs: [graphRef, { kind: "graph_version", session_id: "s", graph_version_id: "v1" }], children: [] } as unknown as ElementTreeNodeDTO;
		const run = { flow_run_id: "flow_1", graph_id: "graph_1", graph_version_id: "v1", status: "succeeded", needs_recovery: false, created_at: "2026-10-19T00:00:00Z" };
		const graph = { graph_id: "graph_1", name: "Plan", selected_graph_version_id: "v1", revision_ordinal: 2, execution_profile: "standard", variables: [], latest_flow_run: run };
		const finished = { status: "ok", kind: "session", session_id: "s", session_status: "open", graphs: [graph], preview_graphs: [], active_flow_run_ids: [], active_flow_runs: [] } as unknown as SessionPageDTO;
		const tree = { status: "ok", session_id: "s", root_element_id: "captain", nodes: [graphNode, flowNode], updated_at: "2026-10-19T00:00:00Z" } as unknown as ElementTreeDTO;
		const graphItem = buildSessionTree(finished, tree).find((item) => item.kind === "group")?.children?.[0];
		// active_flow_runs forgets a Run the moment it ends; the Graph keeps the latest Run so "finished, not viewed" can show.
		expect(graphItem).toMatchObject({ kind: "graph", status: "succeeded", terminalKey: "flow_1:succeeded" });
		expect(graphItem?.children?.find((child) => child.kind === "flow")).toMatchObject({ terminalKey: "flow_1:succeeded", status: "succeeded" });
		const running = { ...finished, active_flow_runs: [{ ...run, flow_run_id: "flow_2", status: "running" }], graphs: [{ ...graph, latest_flow_run: { ...run, flow_run_id: "flow_2", status: "running" } }] } as unknown as SessionPageDTO;
		expect(buildSessionTree(running, tree).find((item) => item.kind === "group")?.children?.[0]).toMatchObject({ status: "running", terminalKey: "flow_2:running" });
		// A newer version that has not run yet: the latest Graph page shows V2 with no Run, so the Graph item carries no Run
		// identity and the latest tab cannot mark V1's unread Run A as seen; A keeps its own Flow run item.
		const newerVersion = { ...finished, graphs: [{ ...graph, selected_graph_version_id: "v2", revision_ordinal: 3 }] } as unknown as SessionPageDTO;
		const v2Graph = buildSessionTree(newerVersion, tree).find((item) => item.kind === "group")?.children?.[0];
		expect(v2Graph).toMatchObject({ kind: "graph", status: "ready" });
		expect(v2Graph?.terminalKey).toBeUndefined();
		expect(v2Graph?.children?.find((child) => child.kind === "flow")).toMatchObject({ terminalKey: "flow_1:succeeded" });
		const v2Tab = treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1", graphMode: "latest", graphVersionId: "v2" } as WebTab, buildSessionTree(newerVersion, tree));
		expect(v2Tab?.terminalKey).toBeUndefined();
		expect(isTerminalMarkerStatus("running")).toBe(false);
		// Tabs resolve to the same sidebar item (same read mark, same unread value); a tab pinned to an older Turn resolves to nothing.
		const items = buildSessionTree(finished, tree);
		const agentRef = { kind: "conversation", session_id: "s", conversation_id: "conversation_a" };
		const agent: TreeItem = { id: "actor:a", kind: "agent", label: "Agent", status: "completed", terminalKey: "turn_a9", pageRef: { element_id: "actor:a", page_kind: "conversation", target_ref: agentRef } as TreeItem["pageRef"] };
		const all = [...items, agent];
		expect(treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1" } as WebTab, all)?.id).toBe("graph:graph_1");
		// A Graph tab fixed to the latest Run is that result; fixed to an older Run it is that Run's item (never the newer result); a fixed revision or Preview is no Run result.
		expect(treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1", graphMode: "run", graphFlowRunId: "flow_1" } as WebTab, all)?.id).toBe("graph:graph_1");
		expect(treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1", graphMode: "run", graphFlowRunId: "flow_0" } as WebTab, all)).toBeUndefined();
		const olderRun = { ...flowNode, element_id: "flow:flow_0", target_ref: { ...flowRef, flow_run_id: "flow_0" }, page_ref: { element_id: "flow:flow_0", page_kind: "flow_run", target_ref: { ...flowRef, flow_run_id: "flow_0" } } } as unknown as ElementTreeNodeDTO;
		const withOlder = buildSessionTree(finished, { ...tree, nodes: [graphNode, olderRun, flowNode] } as unknown as ElementTreeDTO);
		expect(treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1", graphMode: "run", graphFlowRunId: "flow_0" } as WebTab, withOlder)?.id).toBe("flow:flow_0");
		expect(treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1", graphMode: "version", graphVersionId: "v0" } as WebTab, all)).toBeUndefined();
		expect(treeItemForTab({ id: "graph:graph_1", kind: "graph", title: "Plan", graphId: "graph_1", graphPreviewId: "preview_9" } as WebTab, all)).toBeUndefined();
		expect(treeItemForTab({ id: "flow:flow_1", kind: "flowrun", title: "Plan · FlowRun 1", graphId: "graph_1", flowRunId: "flow_1" } as WebTab, all)?.id).toBe("flow:flow_1");
		expect(treeItemForTab({ id: "agent:a", kind: "agent", title: "Agent", conversationId: "conversation_a" } as WebTab, all)?.id).toBe("actor:a");
		expect(treeItemForTab({ id: "agent:a", kind: "agent", title: "Agent", conversationId: "conversation_a", conversationTurnId: "turn_a9" } as WebTab, all)?.id).toBe("actor:a");
		expect(treeItemForTab({ id: "agent:a:old", kind: "agent", title: "Agent", conversationId: "conversation_a", conversationTurnId: "turn_a3" } as WebTab, all)).toBeUndefined();
		expect(treeItemForTab(undefined, all)).toBeUndefined();
		// A tab pinned to an earlier delegated Turn does not borrow the Conversation's newer running status.
		const actorNode = { element_id: "actor:a", kind: "actor", label: "Agent", status: "running", target_ref: agentRef, page_ref: { element_id: "actor:a", page_kind: "conversation", target_ref: agentRef },
			related_refs: [{ kind: "conversation_turn", session_id: "s", conversation_id: "conversation_a", turn_id: "turn_a9" }], children: [] } as unknown as ElementTreeNodeDTO;
		const index = buildSessionRuntimeIndex(finished, tree);
		expect(tabRuntimeStatus({ id: "agent:a", kind: "agent", title: "Agent", conversationId: "conversation_a", conversationTurnId: "turn_a9" } as WebTab, [actorNode], index)).toBe("running");
		expect(tabRuntimeStatus({ id: "agent:a:old", kind: "agent", title: "Agent", conversationId: "conversation_a", conversationTurnId: "turn_a3" } as WebTab, [actorNode], index)).toBeUndefined();
		expect(tabActivity({ id: "agent:a:old", kind: "agent", title: "Agent", conversationId: "conversation_a", conversationTurnId: "turn_a3" } as WebTab, [actorNode], index)).toBe("ended");
		expect(tabRuntimeStatus({ id: "flow:flow_1", kind: "flowrun", title: "Plan · FlowRun 1", graphId: "graph_1", flowRunId: "flow_1" } as WebTab, [graphNode, flowNode], index)).toBe("succeeded");
		// A sidebar nimbling is a `nimbling` node, not an `actor`: its tab carries the same status and activity.
		const nimblingRef = { kind: "conversation", session_id: "s", conversation_id: "conversation_m" };
		const nimblingNode = { element_id: "nimbling:m", kind: "nimbling", label: "nimbling 1", status: "completed", target_ref: nimblingRef, page_ref: { element_id: "nimbling:m", page_kind: "conversation", target_ref: nimblingRef },
			related_refs: [{ kind: "conversation_turn", session_id: "s", conversation_id: "conversation_m", turn_id: "turn_m2" }], children: [] } as unknown as ElementTreeNodeDTO;
		const nimblingTab = { id: "agent:m", kind: "agent", title: "nimbling 1", conversationId: "conversation_m" } as WebTab;
		expect(tabRuntimeStatus(nimblingTab, [nimblingNode], index)).toBe("completed");
		expect(tabActivity(nimblingTab, [nimblingNode], index)).toBe("ended");
		expect(tabRuntimeStatus({ ...nimblingTab, conversationTurnId: "turn_m1" }, [nimblingNode], index)).toBeUndefined();
		// Captain waiting for its spawned Agent keeps the yellow waiting spinner; a Teammate waiting for one is running.
		const captainConversationRef = { kind: "conversation", session_id: "s", conversation_id: "conversation_captain" };
		const rootNode = { element_id: "captain", kind: "captain_agent", label: "Captain", status: "waiting_agent", target_ref: captainConversationRef, related_refs: [], children: [] } as unknown as ElementTreeNodeDTO;
		const captainTab = { id: "captain", kind: "captain", title: "Captain" } as WebTab;
		expect(tabRuntimeStatus(captainTab, [rootNode], index)).toBe("waiting_agent");
		expect(tabActivity(captainTab, [rootNode], index)).toBe("waiting");
		expect(tabRuntimeStatus(captainTab, [{ ...rootNode, status: "waiting_graph" } as ElementTreeNodeDTO], index)).toBe("running");
		const teammateNode = { element_id: "teammate:c", kind: "teammate", label: "builder", status: "waiting_agent", target_ref: { kind: "teammate", session_id: "s", teammate_id: "c" }, related_refs: [], children: [] } as unknown as ElementTreeNodeDTO;
		const teammateTab = { id: "teammate:c", kind: "teammate", title: "builder", teammateId: "c" } as WebTab;
		expect(tabRuntimeStatus(teammateTab, [teammateNode], index)).toBe("running");
		expect(tabActivity(teammateTab, [teammateNode], index)).toBe("working");
	});
});

describe("tool rows say what came back (2026-10-19)", () => {
	it("formats the file lines actually read and search counts", () => {
		expect(toolRowProjectionText({ file_read: { start_line: 1, end_line: 185, line_count: 185, total_lines: 506, truncated: true } })).toBe("L1-185 of 506");
		expect(toolRowProjectionText({ file_read: { start_line: 1, end_line: 506, line_count: 506, total_lines: 506, truncated: false } })).toBe("L1-506");
		expect(toolRowProjectionText({ file_read: { start_line: 40, end_line: 40, line_count: 1, total_lines: 80, truncated: true } })).toBe("L40-40 of 80");
		expect(toolRowProjectionText({ search: { search_kind: "grep", match_count: 12, file_count: 3 } })).toBe("12 matches · 3 files");
		expect(toolRowProjectionText({ search: { search_kind: "grep", match_count: 1, file_count: 1, truncated: true } })).toBe("1 match · 1 file · truncated");
		expect(toolRowProjectionText({ search: { search_kind: "glob", match_count: 4 } })).toBe("4 paths");
		expect(toolRowProjectionText({})).toBeUndefined();
	});
	it("labels the detail range, bytes and request", () => {
		const view = { range: { start_line: 1, line_count: 185, start_byte: 0, end_byte: 19209 }, line_count: 506, size_bytes: 25478, truncated: true, request: { start_line: 1, max_lines: 185, max_bytes: 20000 } };
		expect(fileReadRangeText(view)).toBe("L1-185 of 506 lines");
		expect(fileReadBytesText(view)).toBe("bytes 0-19209 of 25478");
		expect(fileReadRequestText(view)).toBe("start_line 1 · max_lines 185 · max_bytes 20000");
		expect(fileReadRangeText({ range: { start_line: 1, line_count: 506 }, line_count: 506, truncated: false })).toBe("L1-506");
		expect(fileReadRangeText({ line_count: 12 })).toBe("12 lines");
		expect(fileReadRequestText({})).toBeUndefined();
		// A call with only `path` ran under the Tool defaults; the label says so instead of claiming a whole-file request.
		expect(fileReadRequestText({ request: { start_line: 1, max_lines: 2000, max_bytes: 65536, defaults_applied: ["start_line", "max_lines", "max_bytes"] } }))
			.toBe("start_line 1 (default) · max_lines 2000 (default) · max_bytes 65536 (default)");
		expect(fileReadRequestText({ request: { start_line: 40, max_lines: 2000, max_bytes: 65536, defaults_applied: ["max_lines", "max_bytes"] } }))
			.toBe("start_line 40 · max_lines 2000 (default) · max_bytes 65536 (default)");
	});
});

describe("delegated Turns and Teammate children (2026-10-19)", () => {
	const turn = (overrides: Partial<ConversationTurnSummaryDTO>): ConversationTurnSummaryDTO => ({
		turn_id: "turn_x", conversation_id: "conversation_c", turn_ordinal: 1, status: "completed",
		actor: { kind: "actor", actor_id: "actor_c", actor_kind: "teammate", teammate_id: "reviewer", lifecycle: "active" },
		input_item_id: "item_in", retry_captain_turn_id: "turn_x", retry_ordinal: 0, ready_event_seq: 1, items: [], dependencies: [],
		target_ref: { kind: "conversation_turn", session_id: "s", conversation_id: "conversation_c", turn_id: "turn_x" }, created_at: "2026-10-19T00:00:00Z",
		...overrides,
	} as ConversationTurnSummaryDTO);
	const entry = (id: string, t: ConversationTurnSummaryDTO): ConversationTranscriptItem => ({ kind: "turn_lifecycle", id, turn: t } as ConversationTranscriptItem);
	it("groups a delegated Turn into one segment and leaves direct chat plain", () => {
		const delegated = turn({ turn_id: "turn_d", parent_turn_id: "turn_captain_3", delegation: { parent_turn_id: "turn_captain_3", parent_conversation_id: "conversation_captain", parent_actor_kind: "captain", parent_label: "Captain agent", spawn_operation_id: "tool_invocation_spawn_3", result_returned_at: "2026-10-19T00:00:05Z" } });
		const direct = turn({ turn_id: "turn_direct" });
		const segments = groupConversationSegments([entry("a", delegated), entry("b", delegated), entry("c", direct)]);
		expect(segments).toHaveLength(2);
		expect(segments[0]?.delegation).toMatchObject({ turn: { turn_id: "turn_d" }, parent: { parent_label: "Captain agent" } });
		expect(segments[0]?.entries.map((item) => item.id)).toEqual(["a", "b"]);
		expect(segments[1]?.delegation).toBeUndefined();
		// The exact spawn child is a task even when its Turn carries inherited node context.
		const visit = turn({ turn_id: "turn_node", node_run_id: "node_run_1", parent_turn_id: "turn_captain_3", delegation: { parent_turn_id: "turn_captain_3", parent_conversation_id: "conversation_captain", parent_actor_kind: "captain", parent_label: "Captain agent", spawn_operation_id: "tool_invocation_spawn_3", result_returned_at: "2026-10-19T00:00:05Z" } });
		expect(groupConversationSegments([entry("n", visit)])[0]?.nodeRunId).toBeUndefined();
		expect(groupConversationSegments([entry("n", visit)])[0]?.delegation?.turn.turn_id).toBe("turn_node");
		const actualNode = turn({ turn_id: "actual_node", node_run_id: "node_run_1", parent_turn_id: "turn_captain_3" });
		expect(groupConversationSegments([entry("actual", actualNode)])[0]).toMatchObject({ nodeRunId: "node_run_1" });
	});
	it("names a Teammate child on the Agent row and opens the Teammate tab the sidebar opens", () => {
		const summary: ConversationAgentSummaryDTO = {
			task_label: "Perform a read-only review", prompt_available: true, spawn_state: "created",
			parent_conversation_id: "conversation_captain", parent_turn_id: "turn_captain_3",
			child_actor_id: "actor_c", child_actor_kind: "teammate", child_teammate_id: "reviewer",
			child_conversation_id: "conversation_c", child_turn_id: "turn_d", child_turn_status: "completed",
		};
		const presentation = agentToolCompactPresentation({ summary, status: "success", teammateName: "Independent scope reviewer" });
		expect(presentation).toMatchObject({ title: "Teammate", teammateId: "reviewer", task: "Independent scope reviewer · Perform a read-only review" });
		expect(agentSummaryConversationTab(summary, "Independent scope reviewer")).toMatchObject({ id: "teammate:reviewer", kind: "teammate", title: "Independent scope reviewer", teammateId: "reviewer" });
		const ordinary: ConversationAgentSummaryDTO = { ...summary, child_actor_kind: "ordinary", child_teammate_id: undefined };
		expect(agentToolCompactPresentation({ summary: ordinary, status: "success" })).toMatchObject({ title: "Agent", task: "Perform a read-only review" });
		expect(agentSummaryConversationTab(ordinary)).toMatchObject({ kind: "agent", conversationId: "conversation_c", conversationTurnId: "turn_d" });
	});
	it("shows a notify spawn as sent while its child runs, then its outcome and whether the result was delivered", () => {
		const running: ConversationAgentSummaryDTO = {
			task_label: "Scan the logs", prompt_available: true, spawn_state: "created",
			parent_conversation_id: "conversation_captain", parent_turn_id: "turn_captain",
			child_actor_id: "actor_m", child_actor_kind: "nimbling", child_conversation_id: "conversation_m",
			child_turn_id: "turn_m", child_turn_status: "running", mode: "background",
		};
		// The parent does not wait for it: never shown as running or waiting.
		expect(agentToolCompactPresentation({ summary: running, status: "success" })).toMatchObject({ status: "sent", statusText: "Sent · result comes later" });
		expect(agentToolCompactPresentation({ summary: { ...running, child_turn_status: "completed" }, status: "success" }))
			.toMatchObject({ status: "completed", statusText: "completed · result not delivered yet" });
		expect(agentToolCompactPresentation({ summary: { ...running, child_turn_status: "completed", result_delivered: true }, status: "success" }))
			.toMatchObject({ statusText: "completed · result delivered" });
		// A wait spawn keeps the child's own status.
		const wait: ConversationAgentSummaryDTO = { ...running, mode: undefined };
		expect(agentToolCompactPresentation({ summary: wait, status: "running" })).toMatchObject({ status: "running" });
		expect(agentToolCompactPresentation({ summary: wait, status: "running" })).not.toHaveProperty("statusText");
	});
});
