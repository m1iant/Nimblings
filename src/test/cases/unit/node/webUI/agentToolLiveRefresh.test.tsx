import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ConversationAgentSummaryDTO, OperationDetailDTO, OperationDetailReadDTO } from "../../../../../server";
import { serverPushSchema } from "../../../../../core";
import { ConversationAgentToolRow } from "../../../../../webUI/conversations/conversationAgentToolRow";
import { agentDetailNeedsTerminalRefresh, agentExecutionConversationTab, agentSummaryConversationTab } from "../../../../../webUI/operations/agentToolPresentation";
import { liveReadInvalidations } from "../../../../../webUI/data/liveInvalidation";
import { qk } from "../../../../../webUI/data/queryKeys";
import { readClient } from "../../../../../webUI/data/readClient";
import { invalidateReadQueries } from "../../../../../webUI/data/readInvalidation";

const sessionId = "session_agent_live";
const operationId = "operation_agent_live";
const latestKey = qk.operation(sessionId, operationId);

describe("Agent navigation from summary and detail", () => {
	it.each([
		["  first\n\tsecond  ", "Agent:   first\n\tsecond  ", "Agent: first second"],
		["x".repeat(60), `Agent: ${"x".repeat(60)}`, `Agent: ${"x".repeat(60)}`],
		["x".repeat(61), `Agent: ${"x".repeat(59)}…`, `Agent: ${"x".repeat(59)}…`],
		["", "Agent task", "Agent task"],
		[" \n\t ", "Agent:  \n\t ", "Agent task"],
	])("preserves each source's task text: %j", (task, summaryTitle, detailTitle) => {
		const pair = navigationPair({ task_label: task });
		expect(agentSummaryConversationTab(pair.summary)?.title).toBe(summaryTitle);
		expect(agentExecutionConversationTab(pair.detail)?.title).toBe(detailTitle);
	});

	it.each([undefined, "ordinary", "nimbling", "teammate"])("keeps exact child and parent coordinates for %s", (kind) => {
		const pair = navigationPair({ child_actor_kind: kind });
		const expected = {
			id: "conversation:child:turn:child_turn", kind: "agent", title: "Agent: Task",
			conversationId: "child", conversationTurnId: "child_turn",
			parentConversationId: "parent", parentTurnId: "parent_turn",
			...(kind === "nimbling" ? { nimblingConversationId: "child" } : {}),
		};
		expect(agentSummaryConversationTab(pair.summary)).toEqual(expected);
		expect(agentExecutionConversationTab(pair.detail)).toEqual(expected);
		const withoutParent = navigationPair({ child_actor_kind: kind, parent_conversation_id: undefined, parent_turn_id: undefined });
		expect(agentSummaryConversationTab(withoutParent.summary)).toEqual({ ...expected, parentConversationId: undefined, parentTurnId: undefined });
		expect(agentExecutionConversationTab(withoutParent.detail)).toEqual({ ...expected, parentConversationId: undefined, parentTurnId: undefined });
	});

	it.each([undefined, "Ada"])("uses the Teammate page and its resolved name %s", (name) => {
		const pair = navigationPair({ child_teammate_id: "teammate_exact", child_actor_kind: "nimbling" });
		const expected = { id: "teammate:teammate_exact", kind: "teammate", title: name ?? "Teammate", teammateId: "teammate_exact", elementId: "teammate:teammate_exact" };
		expect(agentSummaryConversationTab(pair.summary, name)).toEqual(expected);
		expect(agentExecutionConversationTab(pair.detail, name)).toEqual(expected);
	});

	it.each([
		{ spawn_state: "not_created" as const },
		{ child_conversation_id: undefined }, { child_conversation_id: "" },
		{ child_turn_id: undefined }, { child_turn_id: "" },
	])("requires a created spawn and both exact child coordinates: %j", (patch) => {
		const pair = navigationPair({ ...patch, child_teammate_id: "teammate_exact" });
		expect(agentSummaryConversationTab(pair.summary)).toBeUndefined();
		expect(agentExecutionConversationTab(pair.detail)).toBeUndefined();
	});
});

function navigationPair(patch: Partial<ConversationAgentSummaryDTO> = {}) {
	const summary: ConversationAgentSummaryDTO = {
		task_label: "Task", prompt_available: true, spawn_state: "created",
		child_conversation_id: "child", child_turn_id: "child_turn",
		parent_conversation_id: "parent", parent_turn_id: "parent_turn", ...patch,
	};
	const data = detail();
	if (data.view.kind !== "agent") throw new Error("Expected Agent fixture");
	Object.assign(data.view, summary, {
		prompt_preview: { text: summary.task_label, truncated: false, omitted_chars: 0, max_chars: 16000 },
	});
	return { summary, detail: data };
}

describe("Agent current-detail live convergence", () => {
	it.each(["ordinary", "teammate", "nimbling"])("opens the exact %s Agent Turn directly from its compact row", (kind) => {
		const data = detail();
		if (data.view.kind !== "agent") throw new Error("Expected Agent fixture");
		Object.assign(data.view, {
			child_actor_kind: kind, child_conversation_id: "reused_conversation", child_turn_id: "historical_turn",
			parent_conversation_id: "conversation_parent", parent_turn_id: "parent_turn",
			has_prompt: false, prompt_preview: undefined,
		});
		const target = agentExecutionConversationTab(data);
		expect(target).toMatchObject({
			kind: "agent", title: "Agent task", conversationId: "reused_conversation", conversationTurnId: "historical_turn",
			parentConversationId: "conversation_parent", parentTurnId: "parent_turn",
		});
		expect(target).not.toHaveProperty("teammateId");
		expect(agentExecutionConversationTab({ ...data, view: { ...data.view, child_turn_id: "later_turn" } })?.id).not.toBe(target?.id);
		const client = new QueryClient();
		client.setQueryData(latestKey, data);
		try {
			const html = renderRow(client, true);
			expect(html).toContain("Open detail");
			expect(html).not.toContain('disabled=""');
			expect(html).not.toContain("aria-expanded");
			expect(html).not.toContain("Open full prompt");
		} finally { client.clear(); }
	});

	it("does not borrow related refs when this spawn has no child Turn", () => {
		const data = detail();
		expect(agentExecutionConversationTab(data)).toBeUndefined();
		const client = new QueryClient();
		client.setQueryData(latestKey, data);
		try {
			const html = renderRow(client, true);
			expect(html).toContain("Open detail");
			expect(html).not.toContain('disabled=""');
			expect(html).not.toContain("conversation_child");
			expect(html).not.toContain("Open full prompt");
		} finally { client.clear(); }
	});
	it.each([
		{ kind: "conversation_page", session_id: sessionId, conversation_id: "conversation_parent" },
		{ kind: "conversation_page", session_id: sessionId, conversation_id: "conversation_child" },
		{ kind: "conversation_turn", session_id: sessionId, conversation_id: "conversation_child", turn_id: "turn_child" },
	])("refreshes the same observed query from $kind without clearing or reloading", async (hint) => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		let serverData = detail();
		let requests = 0;
		const read = vi.spyOn(readClient, "operation").mockImplementation(async () => { requests++; return serverData; });
		const observer = new QueryObserver(client, {
			queryKey: latestKey,
			queryFn: () => readClient.operation(sessionId, operationId),
			staleTime: Infinity,
		});
		const states: string[] = [];
		const unsubscribe = observer.subscribe((result) => {
			if (result.data?.status === "ok" && result.data.view.kind === "agent") states.push(result.data.view.child_turn_status ?? "unknown");
		});
		try {
			await observer.refetch();
			const cachedQuery = client.getQueryCache().find({ queryKey: latestKey, exact: true });
			expect(renderRow(client)).toContain('data-tool-outcome="running"');
			expect(renderRow(client)).not.toContain("tool-duration");
			const before = requests;
			serverData = detail("completed");
			const invalidations = liveReadInvalidations(push([hint]), sessionId,
				client.getQueriesData<OperationDetailReadDTO>({ queryKey: ["read", sessionId, "operation"] }));
			expect(invalidations).toContainEqual({ queryKey: latestKey, exact: true });
			await invalidateReadQueries(client, invalidations);
			expect(requests).toBe(before + 1);
			expect(client.getQueryCache().find({ queryKey: latestKey, exact: true })).toBe(cachedQuery);
			expect(observer.getCurrentResult().data).toEqual(serverData);
			expect(states).toContain("running");
			expect(states.at(-1)).toBe("completed");
			const html = renderRow(client);
			expect(html).toContain('data-tool-outcome="completed"');
			expect(html).toContain('class="tool-duration">13s');
			expect(html).toContain("Actual delegated task");
		} finally {
			unsubscribe();
			client.clear();
			read.mockRestore();
		}
	});

	it("uses exact parent/child relations, excluding snapshots, other operations and Sessions", async () => {
		const client = new QueryClient();
		const historicalKey = qk.operation(sessionId, operationId, 10);
		const unrelatedKey = qk.operation(sessionId, "operation_unrelated");
		const foreignKey = qk.operation("session_foreign", operationId);
		const historical = { ...detail(), view_boundary: { kind: "event_snapshot", event_seq: 10 } };
		client.setQueryData(latestKey, detail());
		client.setQueryData(historicalKey, historical);
		client.setQueryData(unrelatedKey, detail("running", "operation_unrelated", []));
		client.setQueryData(foreignKey, { ...detail(), session_id: "session_foreign" });
		try {
			const reads = client.getQueriesData<OperationDetailReadDTO>({ queryKey: ["read"] });
			const unrelatedTurn = push([{ kind: "conversation_turn", session_id: sessionId, conversation_id: "conversation_child", turn_id: "turn_later" }]);
			expect(liveReadInvalidations(unrelatedTurn, sessionId, reads)).not.toContainEqual({ queryKey: latestKey, exact: true });
			const target = push([{ kind: "conversation_page", session_id: sessionId, conversation_id: "conversation_child" }]);
			const invalidations = liveReadInvalidations(target, sessionId, reads);
			await invalidateReadQueries(client, invalidations);
			expect(client.getQueryState(latestKey)?.isInvalidated).toBe(true);
			for (const key of [historicalKey, unrelatedKey, foreignKey]) expect(client.getQueryState(key)?.isInvalidated).toBe(false);
			expect(client.getQueryData(historicalKey)).toBe(historical);
			expect(liveReadInvalidations(target, "session_foreign", reads)).toEqual([]);
		} finally { client.clear(); }
	});

	it("refreshes from actual affected refs without borrowing an unrelated tree update", () => {
		const data = detail();
		const reads = [[latestKey, data]] as const;
		const target = push([{ kind: "element_tree", session_id: sessionId }]);
		expect(liveReadInvalidations(target, sessionId, reads)).not.toContainEqual({ queryKey: latestKey, exact: true });
		target.affected_refs = pushWithActor().affected_refs;
		expect(liveReadInvalidations(target, sessionId, reads)).toContainEqual({ queryKey: latestKey, exact: true });
		const inconsistent = { ...data, operation: { ...data.operation, operation_id: "operation_other" } };
		expect(liveReadInvalidations(target, sessionId, [[latestKey, inconsistent]])).not.toContainEqual({ queryKey: latestKey, exact: true });
	});

	it("rereads the same query when a stale first response arrives after terminal transcript metadata", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		let release: (value: OperationDetailDTO) => void = () => { throw new Error("First read not started"); };
		let requests = 0;
		const observer = new QueryObserver(client, {
			queryKey: latestKey,
			queryFn: () => ++requests === 1
				? new Promise<OperationDetailDTO>((resolve) => { release = resolve; })
				: Promise.resolve(detail("completed")),
		});
		const unsubscribe = observer.subscribe(() => undefined);
		try {
			const first = observer.refetch();
			const inv = liveReadInvalidations(push([{ kind: "conversation_page", session_id: sessionId, conversation_id: "conversation_parent" }]), sessionId,
				client.getQueriesData<OperationDetailReadDTO>({ queryKey: ["read", sessionId, "operation"] }));
			expect(inv).not.toContainEqual({ queryKey: latestKey, exact: true });
			release(detail());
			await first;
			const stale = observer.getCurrentResult().data;
			expect(agentDetailNeedsTerminalRefresh({ detail: stale, status: "success" })).toBe(true);
			// The row's bounded terminal effect invokes this same observed query's refetch.
			await observer.refetch();
			expect(requests).toBe(2);
			expect(renderRow(client)).toContain('data-tool-outcome="completed"');
			expect(renderRow(client)).toContain('class="tool-duration">13s');
			expect(agentDetailNeedsTerminalRefresh({ detail: observer.getCurrentResult().data, status: "success" })).toBe(false);
			expect(agentDetailNeedsTerminalRefresh({ detail: stale, status: "running" })).toBe(false);
			const admissionFinished = { ...detail(), operation: detail("completed").operation };
			expect(agentDetailNeedsTerminalRefresh({ detail: admissionFinished, status: "success" })).toBe(false);
			expect(agentDetailNeedsTerminalRefresh({ detail: { ...detail(), view_boundary: { kind: "event_snapshot", event_seq: 10 } }, status: "success" })).toBe(false);
		} finally { unsubscribe(); client.clear(); }
	});

	it("keeps the actual prompt on refresh failure and converges on the next matching update", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		let next: OperationDetailDTO | Error = detail();
		const read = vi.spyOn(readClient, "operation").mockImplementation(async () => {
			if (next instanceof Error) throw next;
			return next;
		});
		const observer = new QueryObserver(client, { queryKey: latestKey, queryFn: () => readClient.operation(sessionId, operationId) });
		const unsubscribe = observer.subscribe(() => undefined);
		const update = async () => {
			const entries = liveReadInvalidations(push([{ kind: "conversation_page", session_id: sessionId, conversation_id: "conversation_child" }]), sessionId,
				client.getQueriesData<OperationDetailReadDTO>({ queryKey: ["read", sessionId, "operation"] }));
			await invalidateReadQueries(client, entries);
		};
		try {
			await observer.refetch();
			next = new Error("Temporary read failure");
			await update();
			expect(renderRow(client)).toContain("Actual delegated task");
			expect(renderRow(client)).toContain("The detail request failed.");
			expect(renderRow(client)).toContain("Retry");
			next = detail("completed");
			await update();
			expect(renderRow(client)).toContain('data-tool-outcome="completed"');
			expect(renderRow(client)).not.toContain("The detail request failed.");
		} finally { unsubscribe(); client.clear(); read.mockRestore(); }
	});

	it("skips stable historical Agents on parent activity and still refreshes a finished admission's live child", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
		const stable = (id: string, state: string) => {
			const data = detail(state, id);
			if (data.view.kind !== "agent") throw new Error("Expected Agent fixture");
			Object.assign(data.view, { parent_conversation_id: "conversation_parent", parent_turn_id: "turn_parent",
				child_conversation_id: `child_${id}`, child_turn_id: `turn_${id}`, child_actor_id: `actor_${id}` });
			return { ...data, operation: { ...data.operation, operation_status: "finished" as const, outcome: "success" as const } };
		};
		const failed = detail("completed", "failed");
		if (failed.view.kind !== "agent") throw new Error("Expected Agent fixture");
		failed.operation.outcome = "failure";
		failed.view.spawn_state = "not_created";
		delete failed.view.child_turn_status;
		delete failed.view.child_started_at;
		delete failed.view.child_terminal_at;
		const data = new Map([
			["old_1", stable("old_1", "completed")],
			["old_2", stable("old_2", "completed")],
			["live", stable("live", "running")],
			["failed", failed],
		]);
		const requests = new Map<string, number>();
		const read = vi.spyOn(readClient, "operation").mockImplementation(async (ignoredSession, id) => {
			requests.set(id, (requests.get(id) ?? 0) + 1);
			const result = data.get(id);
			if (!result) throw new Error(`Missing Agent fixture ${id}`);
			return result;
		});
		const unsubscribes: Array<() => void> = [];
		for (const [id, item] of data) {
			client.setQueryData(qk.operation(sessionId, id), item);
			const observer = new QueryObserver(client, { queryKey: qk.operation(sessionId, id), queryFn: () => readClient.operation(sessionId, id) });
			unsubscribes.push(observer.subscribe(() => undefined));
		}
		const update = async (hints: unknown[]) => invalidateReadQueries(client, liveReadInvalidations(push(hints), sessionId,
			client.getQueriesData<OperationDetailReadDTO>({ queryKey: ["read", sessionId, "operation"] })));
		try {
			await update([{ kind: "conversation_page", session_id: sessionId, conversation_id: "conversation_parent" }]);
			expect([...requests]).toEqual([]);
			const live = data.get("live");
			expect(live && agentExecutionConversationTab(live)).toMatchObject({ conversationId: "child_live", conversationTurnId: "turn_live" });
			expect(agentDetailNeedsTerminalRefresh({ detail: live, status: "success" })).toBe(false);
			const compactRows = renderToStaticMarkup(createElement(QueryClientProvider, { client },
				[...data.keys()].map((id) => createElement(ConversationAgentToolRow, {
					key: id, sessionId, operationId: id, status: "success", summaryOnly: true, openTab: () => undefined,
					tool: { tool_invocation_id: id, tool_id: "tool:agent.spawn", operation_status: "finished",
						operation_ref: { kind: "operation", session_id: sessionId, operation_id: id } },
				}))));
			expect(compactRows).toContain('data-tool-invocation-id="live" data-tool-outcome="running"');
			expect(compactRows).not.toContain("aria-expanded");
			expect(compactRows).toContain('data-tool-invocation-id="failed" data-tool-outcome="success"');
			expect(compactRows.match(/Open detail<\/button>/g)).toHaveLength(4);
			data.set("live", stable("live", "completed"));
			await update([{ kind: "conversation_turn", session_id: sessionId, conversation_id: "child_live", turn_id: "turn_live" }]);
			expect([...requests]).toEqual([["live", 1]]);
			expect(client.getQueryData(qk.operation(sessionId, "live"))).toMatchObject({ view: { child_turn_status: "completed" } });
			await update([{ kind: "operation_detail", session_id: sessionId, operation_id: "failed" }]);
			expect([...requests]).toEqual([["live", 1], ["failed", 1]]);
			await update([
				{ kind: "conversation_page", session_id: sessionId, conversation_id: "child_old_1" },
				{ kind: "conversation_turn", session_id: sessionId, conversation_id: "child_old_1", turn_id: "later_reused_turn" },
			]);
			expect(requests.has("old_1")).toBe(false);
			await update([{ kind: "conversation_turn", session_id: sessionId, conversation_id: "child_old_1", turn_id: "turn_old_1" }]);
			expect(requests.get("old_1")).toBe(1);
		} finally { for (const unsubscribe of unsubscribes) unsubscribe(); client.clear(); read.mockRestore(); }
	});
});

function pushWithActor() {
	return serverPushSchema.parse({ ...push([{ kind: "element_tree", session_id: sessionId }]),
		affected_refs: [{ kind: "actor", session_id: sessionId, actor_id: "actor_child" }],
	}) as Extract<ReturnType<typeof serverPushSchema.parse>, { kind: "target_updated" }>;
}

function push(hints: unknown[]) {
	return serverPushSchema.parse({
		kind: "target_updated", session_id: sessionId, server_message_id: "push_agent_live",
		sent_at: "2026-09-12T00:00:13.000Z", latest_event_seq: 42,
		affected_targets: [], read_model_hints: hints,
	}) as Extract<ReturnType<typeof serverPushSchema.parse>, { kind: "target_updated" }>;
}

function detail(status = "running", id = operationId, refs?: OperationDetailDTO["related_refs"]): OperationDetailDTO {
	const terminal = status === "completed";
	return {
		status: "ok", session_id: sessionId, view_boundary: { kind: "current_latest" },
		title: "Agent task", summary: "Delegated", detail_kind: "agent", actions: [], evidence_refs: [], content_refs: [],
		operation: {
			view_boundary: { kind: "current_latest" }, operation_id: id, operation_kind: "tool", tool_id: "tool:agent.spawn",
			operation_status: terminal ? "finished" : "started", ...(terminal ? { outcome: "success" as const } : {}),
			title: "Agent task", summary: "Delegated", provenance_refs: [],
			target_ref: { kind: "operation", session_id: sessionId, operation_id: id },
			created_at: "2026-09-12T00:00:00.000Z", started_at: "2026-09-12T00:00:00.000Z", updated_at: "2026-09-12T00:00:13.000Z",
			...(terminal ? { terminal_at: "2026-09-12T00:00:13.000Z" } : {}),
		},
		view: {
			kind: "agent", tool_invocation_id: id, tool_id: "tool:agent.spawn", invocation_surface: "captain_agent_tool_call",
			operation_status: terminal ? "finished" : "started", spawn_state: "created", has_prompt: true, prompt_chars: 21,
			prompt_preview: { text: "Actual delegated task", truncated: false, omitted_chars: 0, max_chars: 16000 },
			child_turn_status: status, child_started_at: "2026-09-12T00:00:00.000Z",
			...(terminal ? { child_terminal_at: "2026-09-12T00:00:13.000Z" } : {}),
		},
		related_refs: refs ?? [
			{ kind: "conversation", session_id: sessionId, conversation_id: "conversation_parent" },
			{ kind: "conversation_turn", session_id: sessionId, conversation_id: "conversation_parent", turn_id: "turn_parent" },
			{ kind: "conversation", session_id: sessionId, conversation_id: "conversation_child" },
			{ kind: "conversation_turn", session_id: sessionId, conversation_id: "conversation_child", turn_id: "turn_child" },
			{ kind: "actor", session_id: sessionId, actor_id: "actor_child" },
		],
	};
}

function renderRow(client: QueryClient, navigation = false) {
	return renderToStaticMarkup(createElement(QueryClientProvider, { client },
		createElement(ConversationAgentToolRow, {
			sessionId, operationId, status: "running",
			...(navigation ? { summaryOnly: true, openTab: () => undefined } : {}),
			tool: { tool_invocation_id: operationId, tool_id: "tool:agent.spawn", operation_status: "running",
				operation_ref: { kind: "operation", session_id: sessionId, operation_id: operationId } },
		})));
}
