import { describe, expect, it, vi } from "vitest";
import {
	type AppServerContext,
	getConversationPageRoute,
	readSessionTimeline,
} from "../../../../../server";
import { createLiveModelCallPersistenceDecorator } from "../../../../../server/live/modelCallUpdates";
import { createInMemoryServerPushBus } from "../../../../../server/live/serverPushBus";
import type { HostedSearchActivity } from "../../../../../core";
import type {
	ModelCallPersistence,
	ModelRequest,
	ModelRequestProvenance,
} from "../../../../../model";
import {
	createActorConversation,
	createStorageModelCallPersistence,
	HOSTED_SEARCH_KIND,
	hostedSearchItemText,
	readTurnHostedSearchesSync,
	startTurn,
	terminalizeTurn,
	type SessionDbHandle,
} from "../../../../../storage";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";

describe("durable hosted search Conversation and live projection", () => {
	it("publishes distinct committed revisions, deduplicates unchanged updates and restores completed history", async () => {
		const fixture = await setup();
		const call = await startCall(fixture.persistence, fixture.owner, "captain");
		await activity(fixture.persistence, call, {
			provider_tool_call_id: "search_1",
			tool_id: "tool:web.search",
			status: "in_progress",
		});
		const initial = await page(fixture.context, fixture.owner.conversation_id);
		expect(initial.recent_turns[0]?.hosted_searches?.[0]).toMatchObject({
			model_call_id: call.model_call_id,
			model_status: "running",
		});
		expect(
			initial.recent_turns[0]?.hosted_searches?.[0]?.activity.action,
		).toBeUndefined();
		const query: HostedSearchActivity = {
			provider_tool_call_id: "search_1",
			tool_id: "tool:web.search",
			action: { query: "actual query", sources: [] },
		};
		await activity(fixture.persistence, call, query);
		const pushCount = fixture.published.mock.calls.length;
		await activity(fixture.persistence, call, query);
		expect(fixture.published.mock.calls).toHaveLength(pushCount);
		const pushes = fixture.published.mock.calls.map(([push]) => push);
		expect(new Set(pushes.map((push) => push.server_message_id)).size).toBe(
			pushes.length,
		);
		const last = pushes.at(-1);
		expect(last).toMatchObject({
			kind: "target_updated",
			read_model_hints: expect.arrayContaining([
				{
					kind: "conversation_page",
					session_id: fixture.context.sessionId,
					conversation_id: fixture.owner.conversation_id,
				},
			]),
		});
		const stored = readTurnHostedSearchesSync(fixture.db, [
			fixture.owner.turn_id,
		])[0];
		expect(last?.kind === "target_updated" ? last.latest_event_seq : 0).toBe(
			stored?.latest_event_seq,
		);
		await fixture.persistence.appendEvent({
			...call,
			event_type: "model.model_call.completed",
			payload: { outcome: "success", operation_status: "finished" },
			response: {
				status: "completed",
				assistant_text: "Actual final answer",
				hosted_tool_calls: [
					{
						...query,
						status: "completed",
						action: {
							sources: [
								{ url: "https://example.com/source", title: "Actual source" },
							],
						},
					},
				],
			},
		});
		terminalizeTurn(fixture.db, {
			turn_id: fixture.owner.turn_id,
			status: "completed",
		});
		const afterTerminal = fixture.published.mock.calls.length;
		await activity(fixture.persistence, call, {
			...query,
			action: { query: "too late" },
		});
		expect(fixture.published.mock.calls).toHaveLength(afterTerminal);
		const reopened = await reopenTempSessionDb(fixture.db);
		const history = await page(
			{ ...fixture.context, db: reopened },
			fixture.owner.conversation_id,
		);
		const turn = history.recent_turns[0];
		expect(turn?.hosted_searches).toHaveLength(1);
		expect(turn?.hosted_searches?.[0]).toMatchObject({
			model_status: "finished",
			model_outcome: "success",
			response_first_item_ordinal: turn?.items[0]?.item_ordinal,
			activity: {
				status: "completed",
				action: {
					query: "actual query",
					sources: [
						{ url: "https://example.com/source", title: "Actual source" },
					],
				},
			},
		});
		expect(
			turn?.items.some((item) => item.item_kind === "tool_call" || item.tool),
		).toBe(false);
		expect(JSON.stringify(history)).not.toContain("too late");
		// Later requests read the search as history, placed before the answer that used it; the page does not list it twice.
		const searchItems = reopened.sqlite.prepare(`SELECT item_ordinal, json_body FROM conversation_items
			WHERE producer_turn_id=? AND item_kind='system' AND json_extract(json_body,'$.context_kind')=?`)
			.all(fixture.owner.turn_id, HOSTED_SEARCH_KIND) as Array<{ item_ordinal: number; json_body: string }>;
		expect(searchItems.map((item) => hostedSearchItemText(item.json_body))).toEqual([
			"Web search (web_search, which is tool:web.search) for \"actual query\".\nSources it returned:\n- Actual source — https://example.com/source\nOpen one with tool:web.fetch by its exact URL.",
		]);
		expect(searchItems[0]?.item_ordinal).toBeLessThan(turn?.items[0]?.item_ordinal ?? 0);
		expect(turn?.items.some((item) => item.item_kind === "system")).toBe(false);
		const timeline = await readSessionTimeline({
			...fixture.context,
			db: reopened,
		});
		expect(JSON.stringify(timeline)).toContain("Web search");
	});

	it("keeps Captain and Teammate search ownership separate on actual Conversation routes", async () => {
		const fixture = await setup();
		const captainCall = await startCall(
			fixture.persistence,
			fixture.owner,
			"captain",
		);
		await activity(fixture.persistence, captainCall, {
			provider_tool_call_id: "same_provider_id",
			tool_id: "tool:web.search",
			action: { query: "Captain query" },
		});
		const teammate = teammateOwner(fixture.db);
		const childCall = await startCall(
			fixture.persistence,
			teammate,
			"teammate",
		);
		await activity(fixture.persistence, childCall, {
			provider_tool_call_id: "same_provider_id",
			tool_id: "tool:web.search",
			action: { query: "Teammate query" },
		});
		const captainPage = await page(fixture.context, fixture.owner.conversation_id);
		const child = await page(fixture.context, teammate.conversation_id);
		expect(JSON.stringify(captainPage)).toContain("Captain query");
		expect(JSON.stringify(captainPage)).not.toContain("Teammate query");
		expect(JSON.stringify(child)).toContain("Teammate query");
		expect(JSON.stringify(child)).not.toContain("Captain query");
	});

	it("preserves partial search facts after parent failure and publishes final-only search metadata", async () => {
		const fixture = await setup();
		const call = await startCall(fixture.persistence, fixture.owner, "failed");
		await activity(fixture.persistence, call, {
			provider_tool_call_id: "partial",
			tool_id: "tool:web.search",
			action: { query: "partial query" },
		});
		await fixture.persistence.appendEvent({
			...call,
			event_type: "model.model_call.failed",
			payload: { outcome: "failure", operation_status: "finished" },
			response: {
				status: "failed",
				error: {
					code: "provider_unavailable",
					message: "Provider stopped",
					retryable: true,
				},
			},
		});
		const failed = await page(fixture.context, fixture.owner.conversation_id);
		expect(failed.recent_turns[0]?.hosted_searches?.[0]).toMatchObject({
			model_status: "finished",
			model_outcome: "failure",
			activity: { action: { query: "partial query" } },
		});
		const teammate = teammateOwner(fixture.db);
		const finalCall = await startCall(
			fixture.persistence,
			teammate,
			"final_only",
		);
		const before = fixture.published.mock.calls.length;
		await fixture.persistence.appendEvent({
			...finalCall,
			event_type: "model.model_call.completed",
			payload: { outcome: "success", operation_status: "finished" },
			response: {
				status: "completed",
				assistant_text: "Done",
				hosted_tool_calls: [
					{
						provider_tool_call_id: "final_only_search",
						tool_id: "tool:web.search",
						status: "completed",
						action: { query: "final query" },
					},
				],
			},
		});
		expect(fixture.published.mock.calls.length).toBe(before + 1);
		expect(
			(await page(fixture.context, teammate.conversation_id)).recent_turns[0]
				?.hosted_searches?.[0]?.activity.action?.query,
		).toBe("final query");
	});
});

async function setup() {
	const db = await openTempSessionDb();
	const owner = createRunningTestTurnOwner(db, "hosted_captain");
	const context = {
		db,
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
	} as AppServerContext;
	const bus = createInMemoryServerPushBus();
	const published = vi.spyOn(bus, "publish");
	const persistence = createLiveModelCallPersistenceDecorator({
		sessionId: context.sessionId,
		db,
		bus,
	})(createStorageModelCallPersistence({ db }));
	return { db, owner, context, persistence, published };
}
async function startCall(
	persistence: ModelCallPersistence,
	owner: ModelRequestProvenance,
	suffix: string,
) {
	const call = {
		model_call_id: `model_hosted_${suffix}`,
		operation_id: `model_hosted_${suffix}`,
		provenance: owner,
	};
	const request: ModelRequest = {
		model: { provider_id: "fixture", model_id: "deterministic" },
		input: [],
		provenance: owner,
	};
	await persistence.appendEvent({
		...call,
		event_type: "model.model_call.started",
		payload: {},
		request,
	});
	return call;
}
async function activity(
	persistence: ModelCallPersistence,
	call: Awaited<ReturnType<typeof startCall>>,
	value: HostedSearchActivity,
) {
	await persistence.appendEvent({
		...call,
		event_type: "model.model_call.hosted_activity",
		payload: { activity: value },
	});
}
async function page(context: AppServerContext, conversationId: string) {
	const response = await getConversationPageRoute(context, {
		sessionId: context.sessionId,
		conversationId,
	});
	expect(response.http_status).toBe(200);
	if (response.body.status !== "ok") throw new Error("Missing Conversation");
	return response.body;
}
function teammateOwner(db: SessionDbHandle) {
	const owner = {
		session_id: db.session.session_id,
		actor_id: "actor_hosted_teammate",
		conversation_id: "conversation_hosted_teammate",
		turn_id: "turn_hosted_teammate",
	};
	createActorConversation(db, {
		...owner,
		actor_kind: "teammate",
		teammate_id: "teammate_hosted",
		parent_actor_id: "actor_hosted_captain",
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: "input_hosted_teammate",
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "Search as Teammate",
		});
		createTurnInTx(tx, { ...owner, input_item_id: input.item_id, execution_teammate_id: "teammate_hosted" });
	});
	startTurn(db, owner.turn_id);
	return owner;
}
