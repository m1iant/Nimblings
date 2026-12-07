import { describe, expect, it } from "vitest";

import type { ReadModelHint, ServerPush } from "../../../../../core";
import { readModelHintSchema } from "../../../../../core";
import {
	liveReadInvalidations,
	queryKeysForReadModelHint,
	queryKeysForTargetUpdated,
} from "../../../../../webUI/data/liveInvalidation";

describe("live invalidation query-key mapping", () => {
	it("refreshes every Processes read (any ended-count) and the launching call's detail from the two process hints", () => {
		const hints = [
			{ kind: "session_processes", session_id: "session_live" },
			{ kind: "operation_detail", session_id: "session_live", operation_id: "tool_launch" },
		];
		for (const hint of hints) expect(readModelHintSchema.parse(hint)).toEqual(hint);
		expect(queryKeysForReadModelHint(readModelHintSchema.parse(hints[0]))).toEqual([["read", "session_live", "processes"]]);
		const invalidations = liveReadInvalidations(targetUpdated(hints), "session_live");
		// Prefix match: the key also carries how many ended processes were asked for.
		expect(invalidations).toContainEqual({ queryKey: ["read", "session_live", "processes"], exact: false });
		expect(invalidations).toContainEqual({ queryKey: ["read", "session_live", "operation", "tool_launch"], exact: false });
		expect(readModelHintSchema.safeParse({ kind: "session_processes", session_id: "session_live", extra: 1 }).success).toBe(false);
	});

	it("refreshes the Session Graph entry when a standalone Preview changes", () => {
		expect(
			queryKeysForReadModelHint({
				kind: "graph_preview_page",
				session_id: "session_live",
				graph_preview_id: "preview_new",
			} as unknown as ReadModelHint),
		).toEqual([
			["read", "session_live", "graph-preview", "preview_new"],
			["read", "session_live", "session"],
		]);
	});

	it("maps complete live hints to exact owning reads with stable deduplication", () => {
		const keys = queryKeysForTargetUpdated(
			targetUpdated([
				{ kind: "session_timeline", session_id: "session_live" },
				{ kind: "session_page", session_id: "session_live" },
				{ kind: "element_tree", session_id: "session_live" },
				{
					kind: "conversation_turn",
					session_id: "session_live",
					conversation_id: "conversation_child",
					turn_id: "turn_child",
				},
				{
					kind: "message",
					session_id: "session_live",
					conversation_id: "conversation_child",
					message_id: "message_child",
				},
				{
					kind: "graph_preview_page",
					session_id: "session_live",
					graph_preview_id: "graph_preview_live",
				},
				{
					kind: "graph_version_page",
					session_id: "session_live",
					graph_version_id: "graph_version_live",
				},
				{
					kind: "flow_run_page",
					session_id: "session_live",
					flow_run_id: "flow_run_live",
				},
				{
					kind: "input_request",
					session_id: "session_live",
					input_request_id: "input_request_live",
					flow_run_id: "flow_run_live",
				},
				{
					kind: "flow_run_timeline",
					session_id: "session_live",
					flow_run_id: "flow_run_live",
				},
				{
					kind: "operation_detail",
					session_id: "session_live",
					operation_id: "operation_live",
				},
				{ kind: "teammate_list", session_id: "session_live" },
				{
					kind: "teammate_detail",
					session_id: "session_live",
					teammate_id: "teammate_live",
				},
				{ kind: "session_page", session_id: "session_foreign" },
			]),
			"session_live",
		);

		expect(keys).toEqual([
			["read", "session_live", "session"],
			["read", "session_live", "tree"],
			["read", "session_live", "element"],
			["read", "session_live", "conversation", "conversation_child"],
			["read", "session_live", "graph-preview", "graph_preview_live"],
			["read", "session_live", "graph-version", "graph_version_live"],
			["read", "session_live", "flow-run", "flow_run_live"],
			["read", "session_live", "graph-variable"],
			["read", "session_live", "flow-run", "flow_run_live", "timeline"],
			["read", "session_live", "operation", "operation_live"],
			["read", "session_live", "teammates"],
			["read", "session_live", "teammate", "teammate_live"],
		]);
	});

	it("falls back only to the session read prefix for empty or unknown hints", () => {
		expect(
			queryKeysForTargetUpdated(targetUpdated([]), "session_live"),
		).toEqual([["read", "session_live"]]);
		expect(
			queryKeysForTargetUpdated(
				targetUpdated([
					{
						kind: "future_hint",
						session_id: "session_live",
					} as unknown as ReadModelHint,
				]),
				"session_live",
			),
		).toEqual([["read", "session_live"]]);
		expect(
			queryKeysForReadModelHint({
				kind: "message",
				session_id: "session_live",
				message_id: "message_without_owner",
			} as unknown as ReadModelHint),
		).toEqual([]);
	});
});

function targetUpdated(
	readModelHints: unknown[],
): Extract<ServerPush, { kind: "target_updated" }> {
	return {
		kind: "target_updated",
		session_id: "session_live",
		server_message_id: "server_push_live",
		sent_at: "2026-07-05T00:00:00.000Z",
		latest_event_seq: 42,
		affected_targets: [],
		read_model_hints: readModelHints,
	} as unknown as Extract<ServerPush, { kind: "target_updated" }>;
}
