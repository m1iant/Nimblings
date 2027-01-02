import { describe, expect, it } from "vitest";

import type {
	ElementTreeDTO,
	ElementTreeNodeDTO,
	SessionGraphSummaryDTO,
	SessionPageDTO,
	SessionBackgroundAgentDTO,
	SessionProcessDTO,
	SessionProcessesDTO,
} from "../../../../../server";
import {
	buildSessionRuntimeIndex,
	buildSessionTree,
	graphTreeItemId,
	runningGraphIdsToAutoExpand,
} from "../../../../../webUI/sessions/sessionTree";

import { mergeWebTab } from "../../../../../webUI/app";
import { openTreeItem } from "../../../../../webUI/navigation/openTreeItem";
import { type WebTab } from "../../../../../webUI/navigation/tab";
import { tabFromRuntimeRef, withPageTitle } from "../../../../../webUI/navigation/openTab";
import { graphTabTitle } from "../../../../../webUI/graphs/graphTabSync";

describe("Teammate navigation", () => {
 it("keeps a losing alarm Cancel receipt visible without counting its ended work as active", () => {
  const items = buildSessionTree(sessionPage([]), elementTree([]), undefined, { rows: [
   { id: "reminder:ended", kind: "reminder", label: "Alarm", status: "fired", history: true, reminderCancelError: "Already fired before Cancel." },
   { id: "notice:ready", kind: "notice", label: "Ready", status: "waiting", history: false },
  ] });
  const group = items.find(item => item.id === "processes");
  expect(group?.count).toBe("1");
  expect(group?.children?.map(item => item.id)).toEqual(["reminder:ended", "notice:ready"]);
 });

	it("opens an unconfirmed product Graph by exact Preview and replaces its row on confirmation", () => {
		const session = sessionPage([]);
		session.preview_graphs = [
			{
				graph_id: "draft_graph",
				graph_preview_id: "preview_2",
				name: "Draft workflow",
				revision_ordinal: 2,
				eligible_for_confirmation: true,
				created_at: "2026-09-14T00:00:00.000Z",
			},
		];
		const tree = elementTree([]);
		const entry = buildSessionTree(session, tree).find(
			(item) => item.id === "graphs",
		)?.children?.[0];
		expect(entry).toMatchObject({
			id: "graph:draft_graph",
			kind: "graph",
			label: "Draft workflow",
			pageRef: {
				page_kind: "graph",
				target_ref: {
					kind: "graph_preview",
					graph_id: "draft_graph",
					graph_preview_id: "preview_2",
				},
			},
		});
		expect(entry?.graphVersionId).toBeUndefined();
		expect(tabFromRuntimeRef(entry!.pageRef!.target_ref)).toMatchObject({
			kind: "graph",
			graphId: "draft_graph",
			graphPreviewId: "preview_2",
		});
		session.graphs = [
			graphSummary({
				graph_id: "draft_graph",
				name: "Confirmed workflow",
				selected_graph_version_id: "snapshot_2",
			}),
		];
		session.preview_graphs = [];
		const confirmed = buildSessionTree(session, tree).find(
			(item) => item.id === "graphs",
		)?.children;
		expect(confirmed).toHaveLength(1);
		expect(confirmed?.[0]).toMatchObject({
			id: entry!.id,
			graphVersionId: "snapshot_2",
		});
	});

	it("opens a revised Preview in the same Graph row while keeping exact old FlowRuns", () => {
		const session = sessionPage([graphSummary({ graph_id: "graph_alpha", name: "Original", selected_graph_version_id: "snapshot_1" })]);
		const oldFlow = node({
			element_id: "flow_old", kind: "flow_run", label: "Old run", status: "succeeded",
			target_ref: flowRef("flow_old"), related_refs: [graphRef("graph_alpha")],
			page_ref: flowPageRef("flow_old"),
		});
		const tree = elementTree([oldFlow]);
		const before = buildSessionTree(session, tree).find((item) => item.id === "graphs")?.children?.[0];
		if (!before) throw new Error("Expected the confirmed Graph row");
		session.preview_graphs = [{
			graph_id: "graph_alpha", graph_preview_id: "preview_2", name: "Revised workflow",
			revision_ordinal: 2, eligible_for_confirmation: true, created_at: "2026-09-20T00:00:00Z",
			variables: [{ name: "draft_count", type: "number" }],
		}];
		const entries = buildSessionTree(session, tree).find((item) => item.id === "graphs")?.children ?? [];
		expect(entries).toHaveLength(1);
		if (!entries[0]?.pageRef) throw new Error("Expected the revised Graph row");
		expect(entries[0]).toMatchObject({ id: before.id, label: "Revised workflow", badge: "V2 · Preview" });
		expect(entries[0].graphVersionId).toBeUndefined();
		expect(tabFromRuntimeRef(entries[0].pageRef.target_ref)).toMatchObject({
			id: "graph:graph_alpha", graphPreviewId: "preview_2",
		});
		expect(entries[0].children?.map((item) => item.kind)).toEqual(["flow", "graph_variable"]);
		expect(entries[0].children?.[0]).toEqual(before.children?.[0]);
		const previewTab = tabFromRuntimeRef(entries[0].pageRef.target_ref, { title: "Graph" });
		if (!previewTab) throw new Error("Expected an exact Preview tab");
		expect(graphTabTitle(previewTab, session)).toBe("Revised workflow");
		expect(graphTabTitle({ ...previewTab, graphPreviewId: undefined, graphVersionId: "snapshot_1" }, session)).toBe("Original");
		expect(graphTabTitle({ ...previewTab, graphPreviewId: "other_preview", title: "Historical preview" }, session)).toBe("Historical preview");
		session.graphs[0] = { ...session.graphs[0], name: "Revised workflow", selected_graph_version_id: "snapshot_2", revision_ordinal: 2 };
		session.preview_graphs = [];
		const confirmed = buildSessionTree(session, tree).find((item) => item.id === "graphs")?.children ?? [];
		expect(confirmed).toHaveLength(1);
		expect(confirmed[0]).toMatchObject({ id: before.id, graphVersionId: "snapshot_2" });
		expect(confirmed[0].children).toEqual(before.children);
	});

	it("shows revised variable declarations without presenting old confirmed nodes as Preview nodes", () => {
		const session = sessionPage([graphSummary({
			graph_id: "graph_alpha", name: "Original", selected_graph_version_id: "snapshot_1",
			variables: [{ name: "old_count", type: "number" }],
		})]);
		session.preview_graphs = [{
			graph_id: "graph_alpha", graph_preview_id: "preview_2", name: "Revised",
			revision_ordinal: 2, eligible_for_confirmation: false, created_at: "2026-09-20T00:00:00Z",
			variables: [{ name: "new_ready", type: "boolean" }],
		}];
		const tree = elementTree([
			node({ element_id: "old_graph", kind: "graph", label: "Original", target_ref: graphRef("graph_alpha") }),
			node({ element_id: "old_node", parent_element_id: "old_graph", kind: "graph_node", label: "Retired node" }),
		]);
		const row = buildSessionTree(session, tree).find((item) => item.id === "graphs")?.children?.[0];
		if (!row) throw new Error("Expected a Preview row");
		expect(row.status).toBe("invalid");
		expect(row.children).toHaveLength(1);
		expect(row.children).toEqual([expect.objectContaining({
			id: "graph:graph_alpha:variable:new_ready", graphId: "graph_alpha",
			graphPreviewId: "preview_2",
			variableName: "new_ready", variableType: "boolean",
		})]);
		expect(JSON.stringify(row)).not.toContain("old_count");
		expect(JSON.stringify(row)).not.toContain("old_node");
	});

	it("shows reusable named Teammates without exposing runtime Actor ancestry", () => {
		const child = node({
			element_id: "actor:child",
			parent_element_id: "captain",
			kind: "actor",
			label: "Research",
			page_ref: {
				element_id: "conversation:child",
				page_kind: "conversation",
				target_ref: {
					kind: "conversation",
					session_id: "session_test",
					conversation_id: "child",
				},
			},
			children: [
				node({
					element_id: "actor:grandchild",
					parent_element_id: "actor:child",
					kind: "actor",
					label: "Check sources",
				}),
			],
		});
		const reviewer = node({
			element_id: "actor:reviewer",
			parent_element_id: "captain",
			kind: "actor",
			label: "Reviewer",
			status: "completed",
			badge: { label: "Teammate" },
		});
		const definition = node({
			element_id: "teammate:reviewer",
			kind: "teammate",
			label: "Reviewer",
			page_ref: {
				element_id: "teammate:reviewer",
				page_kind: "teammate",
				target_ref: {
					kind: "teammate",
					session_id: "session_test",
					teammate_id: "reviewer",
				},
			},
		});
		const entries = buildSessionTree(
			sessionPage([]),
			elementTree([
				node({
					element_id: "captain",
					kind: "captain_agent",
					label: "Captain agent",
					children: [child, reviewer],
				}),
				definition,
				node({
					element_id: "actor:detached",
					kind: "actor",
					label: "Agent",
					badge: { label: "Teammate" },
				}),
			]),
		);
		// Teammates sit under their own "Teammates" heading.
		expect(entries.map((entry) => [entry.id, entry.kind])).toEqual([
			["captain", "captain"],
			["section:teammates", "group"],
		]);
		expect(entries[0].children).toBeUndefined();
		const teammates = entries[1].children ?? [];
		const reviewerRow = teammates.find((entry) => entry.id === "teammate:reviewer")
			?? teammates.flatMap((entry) => entry.children ?? []).find((entry) => entry.id === "teammate:reviewer");
		expect(reviewerRow).toMatchObject({
			label: "Reviewer",
			pageRef: definition.page_ref,
		});
		expect(reviewerRow?.children).toBeUndefined();
	});

	it("nests spawned Nimblings under their spawning Teammate and Captain and opens their conversations", () => {
		const captainNimbling = node({
			element_id: "actor:nimbling_cap",
			parent_element_id: "captain",
			kind: "actor",
			label: "Audit dependencies",
			status: "running",
			badge: { label: "Nimbling" },
			page_ref: {
				element_id: "conversation:conv_cap_nimbling",
				page_kind: "conversation",
				target_ref: {
					kind: "conversation",
					session_id: "session_test",
					conversation_id: "conv_cap_nimbling",
				},
			},
		});
		const teammateNimbling = node({
			element_id: "actor:nimbling_tm",
			parent_element_id: "actor:researcher",
			kind: "actor",
			label: "Check test results",
			status: "running",
			badge: { label: "Nimbling" },
			page_ref: {
				element_id: "conversation:conv_tm_nimbling",
				page_kind: "conversation",
				target_ref: {
					kind: "conversation",
					session_id: "session_test",
					conversation_id: "conv_tm_nimbling",
				},
			},
		});
		const finishedTeammateNimbling = node({
			element_id: "actor:nimbling_tm_done",
			parent_element_id: "actor:researcher",
			kind: "actor",
			label: "Old finished check",
			status: "completed",
			badge: { label: "Nimbling" },
			page_ref: {
				element_id: "conversation:conv_tm_nimbling_done",
				page_kind: "conversation",
				target_ref: {
					kind: "conversation",
					session_id: "session_test",
					conversation_id: "conv_tm_nimbling_done",
				},
			},
		});
		const researcherActor = node({
			element_id: "actor:researcher",
			parent_element_id: "captain",
			kind: "actor",
			label: "Researcher",
			status: "waiting_agent",
			badge: { label: "Teammate" },
			model_selection: {
				status: "available",
				source: "current_configuration",
				scope: "agent",
				provider_id: "openai",
				model_id: "gpt-6.3-astra",
				reasoning_effort: "medium",
				effort_source: "role_configuration",
				teammate_id: "project_researcher",
			},
			children: [teammateNimbling, finishedTeammateNimbling],
		});
		const researcherDef = node({
			element_id: "teammate:project_researcher",
			kind: "teammate",
			label: "Researcher",
			status: "waiting_agent",
			target_ref: {
				kind: "teammate",
				session_id: "session_test",
				teammate_id: "project_researcher",
			},
			page_ref: {
				element_id: "teammate:project_researcher",
				page_kind: "teammate",
				target_ref: {
					kind: "teammate",
					session_id: "session_test",
					teammate_id: "project_researcher",
				},
			},
		});
		const entries = buildSessionTree(
			sessionPage([]),
			elementTree([
				node({
					element_id: "captain",
					kind: "captain_agent",
					label: "Captain agent",
					children: [captainNimbling, researcherActor],
				}),
				researcherDef,
			]),
		);
		const captainRow = entries.find((entry) => entry.kind === "captain");
		expect(captainRow?.children).toHaveLength(1);
		expect(captainRow?.children?.[0]).toMatchObject({
			id: "actor:nimbling_cap",
			kind: "nimbling",
			label: "Audit dependencies",
			status: "running",
		});
		const teammates = entries.find((entry) => entry.id === "section:teammates")?.children ?? [];
		const researcherRow = teammates.find((entry) => entry.id === "teammate:project_researcher");
		expect(researcherRow?.children).toHaveLength(1);
		const childRow = researcherRow?.children?.[0];
		expect(childRow).toMatchObject({
			id: "actor:nimbling_tm",
			kind: "nimbling",
			label: "Check test results",
			status: "running",
			conversationId: "conv_tm_nimbling",
		});
		const opened: WebTab[] = [];
		openTreeItem(childRow!, (tab) => { opened.push(tab); }, () => undefined);
		expect(opened).toHaveLength(1);
		expect(opened[0]).toMatchObject({
			kind: "agent",
			conversationId: "conv_tm_nimbling",
			nimblingConversationId: "conv_tm_nimbling",
			title: "Check test results",
		});
	});

	it("names the node a Teammate is in, and nothing for a Teammate outside any room", () => {
		const room = { flow_run_id: "flow_1", node_run_id: "node_1", graph_node_id: "review", node_label: "Review drafts",
			graph_id: "graph_1", graph_version_id: "version_1", state: "waiting_reply" as const };
		const entries = buildSessionTree(
			sessionPage([]),
			elementTree([
				node({ element_id: "captain", kind: "captain_agent", label: "Captain agent" }),
				node({ element_id: "teammate:reviewer", kind: "teammate", label: "Reviewer", status: "waiting_input", room }),
				node({ element_id: "teammate:designer", kind: "teammate", label: "Designer", status: "idle" }),
			]),
		);
		const teammates = entries.find((entry) => entry.id === "section:teammates")?.children ?? [];
		// Both have worked in this Session (neither is "ready"), so neither folds into "+N more".
		expect(teammates.map((entry) => entry.id)).toEqual(["teammate:reviewer", "teammate:designer"]);
		expect(teammates.find((entry) => entry.id === "teammate:reviewer")).toMatchObject({ room: "Review drafts", status: "waiting_input" });
		expect(teammates.find((entry) => entry.id === "teammate:designer")?.room).toBeUndefined();
	});

	it("shows unused Teammate definitions without inventing an Agent parent", () => {
		const entries = buildSessionTree(
			sessionPage([]),
			elementTree([
				node({ element_id: "captain", kind: "captain_agent", label: "Captain agent" }),
				node({
					element_id: "teammate:designer",
					kind: "teammate",
					label: "Designer",
				}),
			]),
		);
		expect(entries.map((entry) => entry.id)).toEqual([
			"captain",
			"section:teammates",
		]);
		expect(entries[1]).toMatchObject({ kind: "group", label: "Teammates", count: "1" });
		// No status known: it stays in view (only a known "ready" folds into "+N more"), with no Agent parent.
		expect(entries[1].children?.map((entry) => entry.id)).toEqual(["teammate:designer"]);
		expect(entries[1].children?.every((entry) => !entry.children?.length)).toBe(true);
	});

	it("folds Teammates this Session has not used into one \"+N more\" line after the used ones, once there are more than three", () => {
		const unused = (id: string) => node({ element_id: `teammate:${id}`, kind: "teammate", label: id, status: "ready" });
		const tree = (spares: string[]) => buildSessionTree(
			sessionPage([]),
			elementTree([
				node({ element_id: "captain", kind: "captain_agent", label: "Captain agent" }),
				unused("idle"),
				node({ element_id: "teammate:worker", kind: "teammate", label: "Worker", status: "completed" }),
				...spares.map(unused),
			]),
		);
		const few = tree(["spare"]).find((entry) => entry.id === "section:teammates");
		expect(few?.children?.map((entry) => entry.id)).toEqual(["teammate:idle", "teammate:worker", "teammate:spare"]);
		const teammates = tree(["spare", "extra", "backup"]).find((entry) => entry.id === "section:teammates");
		expect(teammates).toMatchObject({ count: "5" });
		expect(teammates?.children?.map((entry) => entry.id)).toEqual(["teammate:worker", "section:teammates:more"]);
		expect(teammates?.children?.[1]).toMatchObject({ kind: "group", label: "+4 more", more: true });
		expect(teammates?.children?.[1]?.children?.map((entry) => entry.id)).toEqual(["teammate:idle", "teammate:spare", "teammate:extra", "teammate:backup"]);
	});

	it("names the folded Teammates plainly when this Session has used none of them", () => {
		const unused = (id: string) => node({ element_id: `teammate:${id}`, kind: "teammate", label: id, status: "ready" });
		const teammates = buildSessionTree(
			sessionPage([]),
			elementTree([node({ element_id: "captain", kind: "captain_agent", label: "Captain agent" }), ...["a", "b", "c", "d", "e"].map(unused)]),
		).find((entry) => entry.id === "section:teammates");
		expect(teammates?.children?.map((entry) => entry.id)).toEqual(["section:teammates:more"]);
		expect(teammates?.children?.[0]).toMatchObject({ label: "5 not used yet", more: true });
	});
});

describe("Session multi-Graph tree", () => {
	it("renders one stable row per Graph with selected Snapshot, nodes, variables, and Flow history", () => {
		const session = sessionPage(
			[
				graphSummary({
					graph_id: "graph_alpha",
					selected_graph_version_id: "snapshot_alpha_2",
					name: "Release pipeline",
					variables: [
						{ name: "release_count", type: "number" },
						{ name: "approved", type: "boolean" },
					],
				}),
				graphSummary({
					graph_id: "graph_beta",
					selected_graph_version_id: "snapshot_beta_1",
					name: "Incident helper",
				}),
			],
			[
				{
					flow_run_id: "flow_beta",
					graph_id: "graph_beta",
					graph_version_id: "snapshot_beta_1",
					status: "running",
				},
			],
		);
		const tree = elementTree([
			node({
				element_id: "captain",
				kind: "captain_agent",
				label: "Captain Agent",
				status: "open",
			}),
			node({
				element_id: "graph_alpha",
				kind: "graph",
				label: "Release pipeline",
				status: "ready",
				target_ref: graphRef("graph_alpha"),
				page_ref: graphPageRef("graph_alpha"),
			}),
			node({
				element_id: "node_alpha",
				parent_element_id: "graph_alpha",
				kind: "graph_node",
				label: "Ship release",
			}),
			node({
				element_id: "flow_alpha_old",
				parent_element_id: "graph_alpha",
				kind: "flow_run",
				label: "FlowRun flow_alpha_old",
				status: "succeeded",
				target_ref: flowRef("flow_alpha_old"),
				related_refs: [graphRef("graph_alpha")],
				page_ref: flowPageRef("flow_alpha_old"),
			}),
			node({
				element_id: "graph_beta",
				kind: "graph",
				label: "Incident helper",
				status: "ready",
				target_ref: graphRef("graph_beta"),
				page_ref: graphPageRef("graph_beta"),
			}),
			node({
				element_id: "flow_beta",
				parent_element_id: "graph_beta",
				kind: "flow_run",
				label: "FlowRun flow_beta",
				status: "running",
				target_ref: flowRef("flow_beta"),
				related_refs: [graphRef("graph_beta")],
				page_ref: flowPageRef("flow_beta"),
			}),
		]);

		const graphs = buildSessionTree(session, tree).find(
			(item) => item.id === "graphs",
		);
		expect(graphs?.children?.map((item) => [item.id, item.label])).toEqual([
			["graph:graph_alpha", "Release pipeline"],
			["graph:graph_beta", "Incident helper"],
		]);
		expect(graphs?.children?.[0]).toMatchObject({
			graphVersionId: "snapshot_alpha_2",
			pageRef: {
				page_kind: "graph",
				target_ref: {
					kind: "graph",
					session_id: "session_test",
					graph_id: "graph_alpha",
				},
			},
		});
		expect(graphs?.children?.[0]?.children?.map((item) => item.kind)).toEqual([
			"flow",
			"graph_node",
			"graph_variable",
			"graph_variable",
		]);
		const variables = graphs?.children?.[0]?.children?.slice(-2);
		expect(variables).toEqual([
			expect.objectContaining({
				kind: "graph_variable",
				label: "release_count",
				variableType: "number",
				graphVersionId: "snapshot_alpha_2",
			}),
			expect.objectContaining({
				kind: "graph_variable",
				label: "approved",
				variableType: "boolean",
			}),
		]);
		expect(graphs?.children?.[1]).toMatchObject({
			graphVersionId: "snapshot_beta_1",
			status: "running",
		});
		expect(graphs?.children?.[1]?.children?.map((item) => item.id)).toEqual([
			"flow_beta",
		]);
	});

	it("lists active and ended processes in separate top-level groups", () => {
		const tree = elementTree([
			node({ element_id: "captain", kind: "captain_agent", label: "Captain Agent" }),
			node({ element_id: "node_status", kind: "operation", label: "NodeRun node_run_1 status running" }),
			// The retired Background shells convention produces nothing any more.
			node({ element_id: "background-shell:process_server", kind: "operation", label: "java SimpleHttpServer", status: "running" }),
		]);
		expect(buildSessionTree(sessionPage([]), tree).some((item) => item.id === "processes" || item.id === "background-shells")).toBe(false);
		expect(buildSessionTree(sessionPage([]), tree, processesDTO([], 0, 0)).some((item) => item.id === "processes")).toBe(false);

		const items = buildSessionTree(sessionPage([]), tree, processesDTO([
			process("a", { state: "stopping", launched_by: { label: "Captain · Turn 2", target: { kind: "captain" } } }),
			process("b", { state: "stop_failed" }),
			process("c", { state: "running", command: "python3 -m http.server 8000 --bind 127.0.0.1 --directory docs" }),
			process("d", { state: "exited", end_reason: "exited", exit_code: 0, runtime_owner: "released", can_stop: false }),
			process("e", { state: "exited", end_reason: "exited", exit_code: 2, runtime_owner: "released", can_stop: false }),
			process("f", { state: "stopped", end_reason: "page_stop", runtime_owner: "released", can_stop: false }),
		], 3, 3));
		const group = items.find((item) => item.id === "processes");
		const ended = items.find((item) => item.id === "processes:ended");
		expect(group).toMatchObject({ kind: "group", label: "Background", count: "3" });
		expect(group?.children?.map(row => row.kind)).toEqual(["process", "process", "process"]);
		expect(ended).toMatchObject({ kind: "group", label: "Ended background" });
		const rows = [...group!.children!, ...ended!.children!];
		expect(rows.map((row) => row.kind)).toEqual(["process", "process", "process", "process", "process", "process"]);
		expect(rows.map((row) => row.status)).toEqual(["running", "failed", "running", "completed", "failed", "cancelled"]);
		expect(rows[0]).toMatchObject({
			id: "process:tool_a", label: "SimpleHttpServer", processOperationId: "tool_a",
			statusTitle: "Stopping…", subtitle: "Stopping…",
		});
		expect(rows[1]?.statusTitle).toBe("Stop failed");
		// One line: the program or script first, its arguments as grey detail; the whole command on hover.
		expect(rows[2]).toMatchObject({ label: "http.server", labelDetail: "8000 --bind 127.0.0.1 --directory docs", title: expect.stringContaining("--directory docs") });
		expect(rows[3]?.subtitle).toBe("Exited 0");
		expect(rows[5]?.subtitle).toBe("Stopped from the page");
		// Everything in the read is shown and nothing is left over.
		expect(rows.some((row) => row.kind === "show_more_processes")).toBe(false);
		// Ids are never shown.
		expect(JSON.stringify(rows.map((row) => [row.label, row.subtitle]))).not.toContain("process_");
	});

	it("lists active Nimblings in Background, preserves stopper facts in history, and opens the Nimbling's own page", () => {
		const tree = elementTree([node({ element_id: "captain", kind: "captain_agent", label: "Captain Agent" })]);
		const nimblings = [
			agent("run", { state: "running" }),
			agent("stopped", { state: "cancelled", can_stop: false, stopped_by: { kind: "captain", label: "Captain", at: "2030-01-01T00:00:00.000Z" } }),
			agent("old", { state: "cancelled", can_stop: false }),
		];
		// Only Nimblings exist: the group is still there, because a refused Run may name one of them.
		const items = buildSessionTree(sessionPage([]), tree, { ...processesDTO([], 0, 0), agents: nimblings });
		const group = items.find((item) => item.id === "processes");
		const ended = items.find((item) => item.id === "processes:ended");
		expect(group).toMatchObject({ kind: "group", label: "Background" });
		const rows = [...group!.children!, ...ended!.children!];
		expect(rows.map((row) => row.kind)).toEqual(["background_agent", "background_agent", "background_agent"]);
		expect(rows.map((row) => row.status)).toEqual(["running", "cancelled", "cancelled"]);
		expect(rows[0]).toMatchObject({ id: "agent_spawn:spawn_run", label: "Check the logs run", subtitle: "Running" });
		expect(rows[1]?.subtitle).toBe("Stopped by Captain");
		// Older data without a stopper shows a dash, not a guess.
		expect(rows[2]?.subtitle).toBe("Stopped by \u2014");
		expect(rows[0]?.backgroundAgent).toEqual({
			conversationId: "conversation_nimbling_run", turnId: "turn_nimbling_run", title: "Check the logs run", nimbling: true,
			parentConversationId: "conversation_tester", parentTurnId: "turn_tester_run",
			agentSpawnId: "spawn_run", canStop: true,
		});
		// Only the running one can be stopped from its row.
		expect(rows.map((row) => row.backgroundAgent?.canStop)).toEqual([true, false, false]);
		expect(JSON.stringify(rows.map((row) => [row.label, row.subtitle]))).not.toContain("spawn_");
	});

	it("offers Show more ended with the count the read states, not a guess", () => {
		const tree = elementTree([node({ element_id: "captain", kind: "captain_agent", label: "Captain Agent" })]);
		const ended = Array.from({ length: 10 }, (_, index) =>
			process(`ended_${index}`, { state: "exited", end_reason: "exited", exit_code: 0, runtime_owner: "released", can_stop: false }));
		const items = buildSessionTree(sessionPage([]), tree, processesDTO(ended, 0, 61));
		const group = items.find((item) => item.id === "processes:ended");
		const last = group?.children?.at(-1);
		expect(last).toMatchObject({ kind: "show_more_processes", label: "Show more ended (51)", remaining: 51 });
		expect(group?.children).toHaveLength(11);
		expect(items.some((item) => item.id === "processes")).toBe(false);
	});

	it("indexes only server-declared nonterminal Flow ownership", () => {
		const session = sessionPage(
			[
				graphSummary({
					graph_id: "graph_alpha",
					name: "Alpha",
					selected_graph_version_id: "snapshot_alpha",
				}),
				graphSummary({
					graph_id: "graph_beta",
					name: "Beta",
					selected_graph_version_id: "snapshot_beta",
				}),
			],
			[
				{
					flow_run_id: "flow_live",
					graph_id: "graph_beta",
					graph_version_id: "snapshot_beta",
					status: "running",
				},
			],
		);
		const tree = elementTree([
			node({
				element_id: "graph_alpha",
				kind: "graph",
				label: "Alpha",
				target_ref: graphRef("graph_alpha"),
			}),
			node({
				element_id: "flow_unowned_running",
				parent_element_id: "graph_alpha",
				kind: "flow_run",
				label: "FlowRun flow_unowned_running",
				status: "running",
				target_ref: flowRef("flow_unowned_running"),
				related_refs: [graphRef("graph_alpha")],
			}),
		]);

		const index = buildSessionRuntimeIndex(session, tree);
		expect(index.flowRunIdByGraphVersion.get("snapshot_beta")).toBe(
			"flow_live",
		);
		// A running FlowRun in the tree that the Session page does not declare active owns no Graph version.
		expect(index.flowRunIdByGraphVersion.has("snapshot_alpha")).toBe(false);
		expect(index.flowRunStatusById.get("flow_live")).toBe("running");
	});

	it("returns no Graph rows when the Session page is absent", () => {
		expect(buildSessionTree(undefined, elementTree([]))).toEqual([]);
		expect(
			buildSessionRuntimeIndex(undefined, elementTree([])),
		).toEqual({ flowRunIdByGraphVersion: new Map(), flowRunStatusById: new Map() });
	});
});

describe("Reopening a FlowRun from the Session tree", () => {
	// The tree names FlowRun rows "Run N"; reopening one must not replace the title the open tab already has.
	function openedFromTree(): WebTab {
		const session = sessionPage([graphSummary({ graph_id: "graph_alpha", name: "Build", selected_graph_version_id: "snapshot_1" })]);
		const flowRun = node({
			element_id: "flow_2", kind: "flow_run", label: "FlowRun flow_2", status: "succeeded",
			target_ref: flowRef("flow_2"), related_refs: [graphRef("graph_alpha")],
			page_ref: flowPageRef("flow_2"),
		});
		const row = buildSessionTree(session, elementTree([flowRun])).find((item) => item.id === "graphs")?.children?.[0]?.children?.find((item) => item.kind === "flow");
		if (!row) throw new Error("Expected the FlowRun row");
		const opened: WebTab[] = [];
		openTreeItem(row, (tab) => { opened.push(tab); }, () => undefined);
		if (opened.length !== 1 || !opened[0]) throw new Error("Expected one tab from the FlowRun row");
		return opened[0];
	}

	it("keeps the open tab's title when the same Run is clicked again in the tree", () => {
		const fromTree = openedFromTree();
		expect(fromTree).toMatchObject({ id: "flow:flow_2", kind: "flowrun", title: "FlowRun 1" });
		const named: WebTab = { ...fromTree, title: "Build · FlowRun 1", titleIsDefault: undefined };
		expect(mergeWebTab(named, fromTree).title).toBe("Build · FlowRun 1");
		expect(mergeWebTab(mergeWebTab(named, fromTree), openedFromTree()).title).toBe("Build · FlowRun 1");
	});

	it("keeps the generic mark only while the tab still shows the tree's name", () => {
		const fromTree = openedFromTree();
		expect(fromTree.titleIsDefault).toBe(true);
		const named: WebTab = { ...fromTree, title: "Build · FlowRun 1", titleIsDefault: undefined };
		const kept = mergeWebTab(named, fromTree);
		expect(kept.title).toBe("Build · FlowRun 1");
		expect("titleIsDefault" in kept).toBe(false);
		// A tab first opened from the tree carries the tree's name until its page supplies one.
		expect(mergeWebTab(fromTree, openedFromTree())).toMatchObject({ title: "FlowRun 1", titleIsDefault: true });
	});

	it("keeps the page's title when the page names the tab and the tree opens it again", () => {
		const fromTree = openedFromTree();
		const named = withPageTitle(fromTree, "Build · FlowRun 1");
		expect("titleIsDefault" in named).toBe(false);
		expect(mergeWebTab(named, openedFromTree()).title).toBe("Build · FlowRun 1");
	});

	it("clears the generic mark when the page confirms the same text", () => {
		const fromTree = openedFromTree();
		const confirmed = withPageTitle(fromTree, fromTree.title);
		expect(confirmed.title).toBe("FlowRun 1");
		expect("titleIsDefault" in confirmed).toBe(false);
		// Reopening it from the tree keeps the confirmed title, and it stays a real title, not a generic one again.
		const reopened = mergeWebTab(confirmed, openedFromTree());
		expect(reopened.title).toBe("FlowRun 1");
		expect("titleIsDefault" in reopened).toBe(false);
		expect(mergeWebTab({ ...confirmed, title: "Build · FlowRun 1" }, openedFromTree()).title).toBe("Build · FlowRun 1");
	});
});

function sessionPage(
	graphs: SessionGraphSummaryDTO[],
	activeFlowRuns: Array<{
		flow_run_id: string;
		graph_id: string;
		graph_version_id: string;
		status: string;
	}> = [],
): SessionPageDTO {
	return {
		status: "ok",
		kind: "session",
		session_id: "session_test",
		session_status: activeFlowRuns.some((flowRun) => flowRun.status === "needs_recovery")
			? "open"
			: "open",
		graphs,
		active_flow_run_ids: activeFlowRuns.map((flowRun) => flowRun.flow_run_id),
		active_flow_runs: activeFlowRuns.map((flowRun, index) => ({
			...flowRun,
			created_at: `2026-08-14T00:00:0${index}.000Z`,
		})),
		recovery: {
			recovery_flow_run_ids: [],
			interrupted_flow_run_ids: [],
		},
	};
}

function graphSummary(
	input: Partial<SessionGraphSummaryDTO> & {
		graph_id: string;
		name: string;
		selected_graph_version_id: string;
	},
): SessionGraphSummaryDTO {
	return {
		revision_ordinal: 1,
		snapshot_count: 1,
		execution_profile: {
			rerun: "safe",
			recovery: "resume",
			reason: "The fixture is deterministic.",
		},
		created_at: "2026-08-14T00:00:00.000Z",
		updated_at: "2026-08-14T00:00:00.000Z",
		...input,
		variables: input.variables ?? [],
	};
}

function elementTree(nodes: ElementTreeNodeDTO[]): ElementTreeDTO {
	return {
		status: "ok",
		session_id: "session_test",
		root_element_id: "captain",
		nodes,
		updated_at: "2026-08-14T00:00:00.000Z",
	};
}

function node(
	input: Partial<ElementTreeNodeDTO> & {
		element_id: string;
		kind: ElementTreeNodeDTO["kind"];
		label: string;
	},
): ElementTreeNodeDTO {
	return {
		target_ref: {
			kind: "operation",
			session_id: "session_test",
			operation_id: input.element_id,
		},
		...input,
	} as ElementTreeNodeDTO;
}

function graphRef(graphId: string) {
	return {
		kind: "graph" as const,
		session_id: "session_test",
		graph_id: graphId,
	};
}

function graphPageRef(graphId: string) {
	return {
		element_id: graphId,
		page_kind: "graph" as const,
		target_ref: graphRef(graphId),
	};
}

function flowRef(flowRunId: string) {
	return {
		kind: "flow_run" as const,
		session_id: "session_test",
		flow_run_id: flowRunId,
	};
}

function flowPageRef(flowRunId: string) {
	return {
		element_id: flowRunId,
		page_kind: "flow_run" as const,
		target_ref: flowRef(flowRunId),
	};
}

function process(id: string, overrides: Partial<SessionProcessDTO>): SessionProcessDTO {
	return {
		process_ref: `process_tool_${id}`,
		operation_id: `tool_${id}`,
		command: "java SimpleHttpServer",
		state: "running",
		runtime_owner: "held",
		can_stop: true,
		stops_with: "session",
		started_at: "2026-11-07T00:00:00.000Z",
		...overrides,
	};
}

function processesDTO(processes: SessionProcessDTO[], runningCount: number, endedTotal: number): SessionProcessesDTO {
	return { status: "ok", session_id: "session_test", processes, agents: [], running_count: runningCount, ended_total: endedTotal, latest_event_seq: 1 };
}

function agent(id: string, overrides: Partial<SessionBackgroundAgentDTO>): SessionBackgroundAgentDTO {
	return {
		agent_spawn_id: `spawn_${id}`,
		child_turn_id: `turn_nimbling_${id}`,
		child_conversation_id: `conversation_nimbling_${id}`,
		child_actor_id: `actor_nimbling_${id}`,
		kind: "nimbling",
		title: `Check the logs ${id}`,
		state: "running",
		can_stop: true,
		owner: { kind: "teammate", teammate_id: "tester", label: "tester" },
		origin: { operation_id: `spawn_${id}`, turn_id: `turn_tester_${id}`, conversation_id: "conversation_tester" },
		started_at: "2030-01-01T00:00:00.000Z",
		...overrides,
	};
}


describe("precise Run navigation state", () => {
 it.each(["running", "paused", "waiting_input"])("keeps %s without a second active badge", status => {
  const graph = graphSummary({ graph_id: "graph_alpha", name: "Work", selected_graph_version_id: "snapshot_1" });
  const run = node({ element_id: "flow_now", kind: "flow_run", label: "Run", status,
   target_ref: flowRef("flow_now"), related_refs: [graphRef("graph_alpha")], page_ref: flowPageRef("flow_now") });
  expect(run).not.toHaveProperty("badge");
  const page = sessionPage([graph]);
  const items = buildSessionTree(page, elementTree([run]), undefined, { rows: [
   { id: "background_flow:flow_now", kind: "flow", label: "Work", status, history: false },
  ] });
  const row = items.find(item => item.id === "graphs")?.children?.[0]?.children?.find(item => item.kind === "flow");
  expect(row?.status).toBe(status);
  expect(row?.badge).toBeUndefined();
  expect(items.find(item => item.id === "processes")?.count).toBe("1");
 });
});

describe("spawned Nimbling sidebar visibility and naming", () => {
	it("shows only working spawned Nimblings, numbers untitled active ones, preserves duplicate custom titles, and keeps direct sidebar Nimblings", () => {
		const teammateDef = node({
			element_id: "teammate:researcher",
			kind: "teammate",
			label: "Data Collector",
			status: "running",
			target_ref: { kind: "teammate", session_id: "session_test", teammate_id: "researcher" },
			page_ref: { element_id: "teammate:researcher", page_kind: "teammate", target_ref: { kind: "teammate", session_id: "session_test", teammate_id: "researcher" } },
		});
		const spawnChild = (id: string, label: string, status: string) =>
			node({
				element_id: `actor:${id}`,
				kind: "actor",
				label,
				status,
				badge: { label: "Nimbling", tone: "neutral" },
				target_ref: { kind: "actor", session_id: "session_test", actor_id: `actor_${id}` },
				page_ref: { element_id: `conversation:${id}`, page_kind: "conversation", target_ref: { kind: "conversation", session_id: "session_test", conversation_id: `conversation_${id}` } },
			});
		const parentActor = node({
			element_id: "actor:researcher",
			kind: "actor",
			label: "Data Collector",
			status: "running",
			badge: { label: "Teammate", tone: "neutral" },
			target_ref: { kind: "actor", session_id: "session_test", actor_id: "actor_researcher" },
			page_ref: { element_id: "conversation:researcher", page_kind: "conversation", target_ref: { kind: "conversation", session_id: "session_test", conversation_id: "conversation_researcher" } },
			children: [
				spawnChild("done", "Finished task", "completed"),
				spawnChild("failed", "Failed task", "failed"),
				spawnChild("cancelled", "Cancelled task", "cancelled"),
				spawnChild("idle", "Idle task", "idle"),
				spawnChild("closed", "Closed task", "closed"),
				spawnChild("u1", "Agent", "running"),
				spawnChild("named1", "Review test results", "waiting_tool"),
				spawnChild("named2", "Review test results", "queued"),
				spawnChild("u2", "Nimbling", "paused"),
			],
		});
		const directNimbling = node({
			element_id: "actor:direct_1",
			kind: "nimbling",
			label: "My scratch chat",
			status: "completed",
			target_ref: { kind: "actor", session_id: "session_test", actor_id: "actor_direct_1" },
			page_ref: { element_id: "conversation:direct_1", page_kind: "conversation", target_ref: { kind: "conversation", session_id: "session_test", conversation_id: "conversation_direct_1" } },
		});
		const items = buildSessionTree(sessionPage([]), elementTree([teammateDef, parentActor, directNimbling]));
		const teammates = items.find(item => item.id === "section:teammates");
		const researcher = teammates?.children?.find(item => item.id === "teammate:researcher");
		expect(researcher?.children?.map(child => child.label)).toEqual([
			"Nimbling 1",
			"Review test results",
			"Review test results",
			"Nimbling 2",
		]);
		expect(teammates?.children?.some(item => item.id === "actor:direct_1")).toBe(true);
	});

	it("auto-expands only graphs with active running flow runs and does not re-expand them on subsequent polls", () => {
		const seen = new Set<string>();
		expect(runningGraphIdsToAutoExpand([], seen)).toEqual([]);
		expect(
			runningGraphIdsToAutoExpand(
				[
					{ flow_run_id: "flow_running", graph_id: "graph_running", status: "running" },
					{ flow_run_id: "flow_done", graph_id: "graph_done", status: "succeeded" },
				],
				seen,
			),
		).toEqual([graphTreeItemId("graph_running")]);
		expect(
			runningGraphIdsToAutoExpand(
				[
					{ flow_run_id: "flow_running", graph_id: "graph_running", status: "running" },
				],
				seen,
			),
		).toEqual([]);
		expect(
			runningGraphIdsToAutoExpand(
				[
					{ flow_run_id: "flow_next", graph_id: "graph_running", status: "waiting_input" },
				],
				seen,
			),
		).toEqual([graphTreeItemId("graph_running")]);
	});

	it("highlights a first-level subgraph in Subgraph state and restores its live scoped variables while hiding sg__ from parent", () => {
		const watch = (text: string, state: "current" | "initial" = "current") => ({
			state,
			preview: { text, truncated: false, total_chars: text.length, total_lines: 1, omitted_chars: 0, max_chars: 100 },
		});
		const session = sessionPage([
			{
				...graphSummary({ graph_id: "graph_parent", name: "ReleasePipeline", selected_graph_version_id: "snap_parent" }),
				variables: [
					{ name: "round", type: "number", watch_value: watch("2") },
					{ name: "sg__be_audit_1__sg__run_check_1__attempt", type: "number", watch_value: watch("2") },
					{ name: "sg__be_audit_1__sg__run_check_1__service", type: "string", watch_value: watch("\"backend\"") },
					{ name: "sg__fe_audit_1__sg__run_check_1__attempt", type: "number", watch_value: watch("1") },
				],
			},
			{
				...graphSummary({ graph_id: "graph_flaky", name: "FlakyCheck", selected_graph_version_id: "snap_flaky" }),
				variables: [
					{ name: "attempt", type: "number", watch_value: watch("0", "initial") },
					{ name: "service", type: "string" },
				],
			},
		]);
		const tree = elementTree([]);
		const graphsSection = buildSessionTree(session, tree, undefined, undefined, {
			parentGraphId: "graph_parent",
			targetGraphId: "graph_flaky",
			targetGraphName: "FlakyCheck",
			callPath: ["be_audit_1", "run_check_1"],
			callPathKey: "be_audit_1/run_check_1",
			mode: "drilled",
		}).find((item) => item.id === "graphs");
		const parentItem = graphsSection?.children?.find((item) => item.id === "graph:graph_parent");
		const flakyItem = graphsSection?.children?.find((item) => item.id === "graph:graph_flaky");

		// Parent graph never leaks sg__* internal variables
		expect(parentItem?.children?.map((c) => c.label)).toEqual(["round"]);
		// Subgraph stays at first level, marked Subgraph with call path subtitle & restored live scoped values!
		expect(flakyItem).toMatchObject({
			id: "graph:graph_flaky",
			subgraphActive: true,
			badge: "Subgraph",
			subtitle: "via be_audit_1 › run_check_1",
		});
		expect(flakyItem?.children?.map((c) => [c.label, c.variableWatchValue?.preview?.text])).toEqual([
			["attempt", "2"],
			["service", "\"backend\""],
		]);

		// Without activeSubgraph, FlakyCheck reverts cleanly to its own static graph definition
		const plain = buildSessionTree(session, tree).find((item) => item.id === "graphs");
		const plainFlaky = plain?.children?.find((item) => item.id === "graph:graph_flaky");
		expect(plainFlaky?.subgraphActive).toBeUndefined();
		expect(plainFlaky?.badge).not.toBe("Subgraph");
		expect(plainFlaky?.children?.map((c) => [c.label, c.variableWatchValue?.preview?.text])).toEqual([
			["attempt", "0"],
			["service", undefined],
		]);
	});

	it("uses authoritative compiler variableBindings and exact open FlowRun liveVariables without prefix collisions or stale fallback", () => {
		const watch = (text: string, state: "current" | "initial" = "current") => ({
			state,
			preview: { text, truncated: false, total_chars: text.length, total_lines: 1, omitted_chars: 0, max_chars: 100 },
		});
		const preview = (text: string) => ({
			text,
			truncated: false,
			total_chars: text.length,
			total_lines: 1,
			omitted_chars: 0,
			max_chars: 100,
		});
		const session = sessionPage([
			{
				...graphSummary({ graph_id: "graph_parent", name: "Parent", selected_graph_version_id: "snap_v2" }),
				variables: [
					{ name: "sg__audit_backend__h8f2a1c0b__token", type: "string", watch_value: watch("\"LATEST_V2_VALUE\"") },
					{ name: "sg__audit_backend__other", type: "string", watch_value: watch("\"UNDERSCORE_SIBLING\"") },
				],
			},
			{
				...graphSummary({ graph_id: "graph_target", name: "Target", selected_graph_version_id: "snap_t1" }),
				variables: [
					{ name: "token", type: "string", watch_value: watch("\"UNRELATED_STANDALONE_RUN\"") },
				],
			},
		]);
		const tree = elementTree([]);

		// 1. Hashed >120-char storage name + historical V1 FlowRun liveVariables (must NOT read V2 latest or sibling underscore call!)
		const withBindings = buildSessionTree(session, tree, undefined, undefined, {
			parentGraphId: "graph_parent",
			parentGraphVersionId: "snap_v1",
			parentFlowRunId: "flow_v1_old",
			targetGraphId: "graph_target",
			targetGraphName: "Target",
			callPath: ["audit-backend"],
			callPathKey: "audit-backend",
			mode: "selected",
			variableBindings: [
				{ local_name: "token", storage_name: "sg__audit_backend__h8f2a1c0b__token", type: "string" },
			],
			liveVariables: [
				{
					flow_run_id: "flow_v1_old",
					graph_version_id: "snap_v1",
					variable_name: "sg__audit_backend__h8f2a1c0b__token",
					variable_type: "string",
					has_initial: false,
					is_set: true,
					has_value: true,
					value_kind: "string",
					value_preview: preview("\"HISTORICAL_V1_VALUE\""),
				},
			],
		}).find((item) => item.id === "graphs");
		const target = withBindings?.children?.find((item) => item.id === "graph:graph_target");
		expect(target?.children?.map((c) => [c.label, c.variableName, c.flowRunId, c.subgraphScoped, c.variableWatchValue?.preview?.text])).toEqual([
			["token", "sg__audit_backend__h8f2a1c0b__token", "flow_v1_old", true, "\"HISTORICAL_V1_VALUE\""],
		]);

		// 2. Historical FlowRun on the SAME version with liveVariables=[] fails closed (never leaks latest-run session values!)
		const withHistoricalEmptyLive = buildSessionTree(session, tree, undefined, undefined, {
			parentGraphId: "graph_parent",
			parentGraphVersionId: "snap_v2",
			parentFlowRunId: "flow_v2_older",
			targetGraphId: "graph_target",
			targetGraphName: "Target",
			callPath: ["audit-backend"],
			callPathKey: "audit-backend",
			mode: "selected",
			variableBindings: [
				{ local_name: "token", storage_name: "sg__audit_backend__h8f2a1c0b__token", type: "string" },
			],
			liveVariables: [],
		}).find((item) => item.id === "graphs");
		const histTarget = withHistoricalEmptyLive?.children?.find((item) => item.id === "graph:graph_target");
		expect(histTarget?.children?.map((c) => [c.label, c.variableWatchValue])).toEqual([
			["token", { state: "unset" }],
		]);

		// 3. Authoritative empty bindings must NOT leak target graph's unrelated standalone run variables
		const withEmptyBindings = buildSessionTree(session, tree, undefined, undefined, {
			parentGraphId: "graph_parent",
			parentGraphVersionId: "snap_v2",
			targetGraphId: "graph_target",
			targetGraphName: "Target",
			callPath: ["empty_call"],
			callPathKey: "empty_call",
			mode: "selected",
			variableBindings: [],
		}).find((item) => item.id === "graphs");
		const emptyTarget = withEmptyBindings?.children?.find((item) => item.id === "graph:graph_target");
		expect(emptyTarget?.children?.filter((c) => c.kind === "graph_variable")).toEqual([]);
	});
});

it("moves idle entries into a single browsable archive and restores their original sections", () => {
	const graph = graphSummary({ graph_id: "g", name: "Plan", selected_graph_version_id: "v" });
	const tree = elementTree([
		node({ element_id: "teammate:t", kind: "teammate", label: "Reader", status: "completed",
			related_refs: [{ kind: "conversation", session_id: "session_test", conversation_id: "c" }] }),
		node({ element_id: "actor:n", kind: "nimbling", label: "Scout", status: "idle",
			page_ref: { element_id: "conversation:n", page_kind: "conversation", target_ref: { kind: "conversation", session_id: "session_test", conversation_id: "n" } } }),
	]);
	const processes = { ...processesDTO([], 0, 0), agents: [agent("old", { state: "completed", can_stop: false })] };
	const archived = { nimblings: ["n", "spawn_old"], conversations: ["c"], graphs: ["g"] };
	const items = buildSessionTree(sessionPage([graph]), tree, processes, undefined, undefined, archived);
	expect(items.map(item => item.id)).toEqual(["section:archived"]);
	const groups = items[0]!.children!;
	expect(groups.map(group => group.id)).toEqual(["section:archived:nimblings", "section:archived:conversations", "section:archived:graphs"]);
	expect(groups.map(group => group.children!.map(item => item.id))).toEqual([["actor:n", "agent_spawn:spawn_old"], ["teammate:t"], ["graph:g"]]);
	expect(groups.flatMap(group => group.children!).every(item => item.archiveAction?.archived === false)).toBe(true);
	const opened: WebTab[] = [];
	for (const group of [groups[0]!, groups[2]!]) openTreeItem(group.children![0]!, tab => opened.push(tab), () => {});
	expect(opened).toMatchObject([{ conversationId: "n" }, { graphId: "g" }]);
	const restored = buildSessionTree(sessionPage([graph]), tree, processes, undefined, undefined, { nimblings: [], conversations: [], graphs: [] });
	expect(restored).toEqual(buildSessionTree(sessionPage([graph]), tree, processes));
	expect(restored.map(item => item.id)).toEqual(["section:teammates", "graphs", "processes:ended"]);
	const queued = buildSessionTree(sessionPage([]), { ...tree, active_conversation_ids: ["c"] }, undefined, undefined, undefined, archived);
	expect(queued[0]?.children?.[0]?.id).toBe("teammate:t");
	expect(queued[0]?.children?.[0]?.archiveAction).toBeUndefined();
	expect(queued[1]?.children?.map(group => group.id)).toEqual(["section:archived:nimblings"]);
	const active = sessionPage([graph], [{ graph_id: "g", graph_version_id: "v", flow_run_id: "f", status: "running" }]);
	const running = buildSessionTree(active, elementTree([]), { ...processes, agents: [agent("old", {})] }, undefined, undefined, archived);
	expect(running.map(item => item.id)).toEqual(["graphs", "processes"]);
	expect(running.every(group => !group.children![0]!.archiveAction)).toBe(true);
});
