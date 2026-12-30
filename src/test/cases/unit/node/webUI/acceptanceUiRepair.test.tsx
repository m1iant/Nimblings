import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionPageDTO } from "../../../../../server";
import type { QueuePageDTO } from "../../../../../server/conversations/queueRouteContracts";
import type { TurnSteersDTO } from "../../../../../server/conversations/steerRouteContracts";
import { commandResultDTOSchema } from "../../../../../core";
import {
	InputActionFeedback,
	inputCommandReceipt,
} from "../../../../../webUI/conversations/input/conversationInputAction";
import { ConversationView } from "../../../../../webUI/conversations/conversationView";
import { qk } from "../../../../../webUI/data/queryKeys";
import { SessionExecutionControl } from "../../../../../webUI/sessions/sessionExecutionControl";
import { buildFreshConversationPageFixture } from "../../../../support/harnesses/e2e/webUI/conversationPageFixture";

const sessionId = "session_acceptance";
const conversationId = "conversation_captain";
const now = "2026-09-12T00:00:00Z";
const graphQueueKey = qk.queuePage({ sessionId, queueScope: "session:flow" });
const clients: QueryClient[] = [];
afterEach(() => {
	for (const client of clients.splice(0)) client.clear();
	vi.unstubAllGlobals();
});

function session(withGraph = false): SessionPageDTO {
	return {
		status: "ok",
		kind: "session",
		session_id: sessionId,
		session_status: "open",
		execution_control: { status: "running", control_sequence: 2 },
		graphs: withGraph
			? [
					{
						graph_id: "graph_owned",
						name: "Owned Graph",
						selected_graph_version_id: "snapshot_owned",
						revision_ordinal: 1,
						snapshot_count: 1,
						variables: [],
						execution_profile: {
							rerun: "safe",
							recovery: "resume",
							reason: "Test fixture",
						},
						created_at: now,
						updated_at: now,
					},
				]
			: [],
		active_flow_run_ids: [],
		active_flow_runs: [],
		recovery: {
			recovery_flow_run_ids: [],
			interrupted_flow_run_ids: [],
		},
	};
}
function queue(queueScope: string): QueuePageDTO {
	return {
		status: "ok",
		kind: "queue",
		session_id: sessionId,
		queue_scope: queueScope,
		snapshot_event_seq: 8,
		held: false,
		pending_count: 0,
		items: [],
		page: { limit: 30, has_more: false },
	};
}
function clientFor(
	page?: SessionPageDTO | { status: "not_found"; session_id: string },
) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { staleTime: Infinity, gcTime: Infinity, retry: false },
		},
	});
	clients.push(client);
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.reject(new Error("Unexpected SSR network request"))),
	);
	if (page) client.setQueryData(qk.session(sessionId), page);
	client.setQueryData(
		qk.queuePage({ sessionId, queueScope: `conversation:${conversationId}` }),
		queue(`conversation:${conversationId}`),
	);
	const steers: TurnSteersDTO = {
		status: "ok",
		kind: "turn_steers",
		session_id: sessionId,
		conversation_id: conversationId,
		snapshot_event_seq: 8,
		total_count: 0,
		items: [],
		page: { limit: 50, has_more: false },
		execution_target: { available: false, reason: "no_active_turn" },
	};
	client.setQueryData(qk.steerPage({ sessionId, conversationId }), steers);
	return client;
}
function root(client: QueryClient) {
	const conversation = buildFreshConversationPageFixture({
		sessionId,
		conversationId,
		title: "Captain",
		status: "open",
		owner: {
			kind: "actor",
			actor_id: "actor_captain",
			actor_kind: "captain",
			lifecycle: "active",
		},
		now,
		messages: [],
	});
	const html = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<ConversationView
				sessionId={sessionId}
				conversation={conversation}
				openTab={() => undefined}
			/>
		</QueryClientProvider>,
	);
	expect(fetch).not.toHaveBeenCalled();
	return html;
}

describe("acceptance UI corrections", () => {
	it("does not create a Graph queue query before any Graph exists, including after invalidation", async () => {
		const client = clientFor(session());
		expect(root(client)).not.toContain("Queued FlowRuns");
		expect(
			client.getQueryCache().find({ queryKey: graphQueueKey, exact: true }),
		).toBeUndefined();
		await client.invalidateQueries({
			queryKey: ["read", sessionId],
			refetchType: "none",
		});
		expect(root(client)).not.toContain("Queued FlowRuns");
		expect(
			client.getQueryCache().find({ queryKey: graphQueueKey, exact: true }),
		).toBeUndefined();
	});
	it.each([
		["loading", undefined],
		["not found", { status: "not_found" as const, session_id: sessionId }],
		["different Session", { ...session(true), session_id: "other_session" }],
	])("does not infer a Graph owner from %s Session data", (ignoredLabel, page) => {
		const client = clientFor(page);
		expect(root(client)).not.toContain("Queued FlowRuns");
		expect(
			client.getQueryCache().find({ queryKey: graphQueueKey, exact: true }),
		).toBeUndefined();
	});
	it("mounts the real queue from the same Session query after its first Graph appears", () => {
		const client = clientFor(session());
		root(client);
		expect(
			client.getQueryCache().find({ queryKey: graphQueueKey, exact: true }),
		).toBeUndefined();
		client.setQueryData(qk.session(sessionId), session(true));
		expect(root(client)).not.toContain("Queued FlowRuns");
		expect(
			client.getQueryCache().find({ queryKey: graphQueueKey, exact: true }),
		).toBeDefined();
		const data = queue("session:flow");
		data.pending_count = 1;
		data.items = [
			{
				kind: "graph_run",
				command_id: "queued_run",
				command_type: "graph.run",
				queue_seq: 1,
				effective_position: 1,
				created_at: now,
				updated_at: now,
				graph_id: "graph_owned",
				graph_snapshot_id: "snapshot_owned",
				can_edit: false,
			},
		];
		client.setQueryData(graphQueueKey, data);
		const html = root(client);
		expect(html).toContain("snapshot_owned");
		expect(html).toContain("Clear queue");
		expect(html).toContain('<details class="session-graph-queue">');
		client.setQueryData(graphQueueKey, queue("session:flow"));
		const drained = root(client);
		expect(drained).not.toContain("Queued FlowRuns");
		expect(drained).not.toContain("session-graph-queue");
	});
	it.each([false, true])("distinguishes initial Graph queue failures from cached refreshes (cached=%s)", (cached) => {
		const client = clientFor(session(true));
		client.setQueryDefaults(graphQueueKey, { retryOnMount: false });
		client.setQueryData(graphQueueKey, queue("session:flow"));
		root(client);
		const query = client
			.getQueryCache()
			.find({ queryKey: graphQueueKey, exact: true });
		if (!query) throw new Error("Expected the owned Graph queue to mount");
		query.setState({
			status: "error",
			fetchStatus: "idle",
			error: new Error("Queue route returned 404"),
			...(!cached ? { data: undefined } : {}),
		});
		const html = root(client);
		if (cached) return expect(html).not.toContain("The queue changed or could not be read.");
		expect(html).toContain("Queued FlowRuns");
		expect(html).toContain("The queue changed or could not be read.");
	});
	it.each(["accepted", "completed"])(
		"keeps a %s Session receipt accurate after the state changes to running",
		(status) => {
			const client = clientFor(session());
			const result = commandResultDTOSchema.parse({
				status,
				command_id: "session_control",
				command_type: "session.continue",
			});
			const feedback = {
				text: inputCommandReceipt("session_control", result),
				error: false,
				retry: false,
			};
			for (const state of ["pausing", "paused", "running"] as const) {
				const page = session();
				page.execution_control = { status: state, control_sequence: 3 };
				const html = renderToStaticMarkup(
					<QueryClientProvider client={client}>
						<SessionExecutionControl sessionId={sessionId} session={page} />
						<InputActionFeedback
							action={{
								busy: false,
								locked: false,
								feedback,
								run: () => undefined,
								retry: () => undefined,
							}}
						/>
					</QueryClientProvider>,
				);
				expect(html).toContain(state === "running" ? "Session active" : `Session ${state}`);
				expect(html).toContain("Session control accepted.");
				expect(html).not.toContain("Waiting for the current state");
			}
		},
	);
});
