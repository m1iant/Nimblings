import { basename } from "node:path";
import type { JsonValue } from "../../core";
import type { StorageTransaction, StorageReader } from "../types";
import type { ToolExecutionContext } from "../../tools";
import type {
	IntrospectionDomain,
	IntrospectionRequest,
} from "../../introspection";
import { readLatestEventSeqSync } from "./timeline";
import {
	readIntrospectionQuery,
	introspectionReadDefaults,
	syncRead,
} from "./introspectionQuery";
import { readIntrospectionFlowRun } from "./introspectionFlow";
import { readIntrospectionFlowRunSync } from "./introspectionFlowListReadPlans";
import {
	readIntrospectionAgentsExactSync,
	readIntrospectionConversationsExactSync,
	readIntrospectionConversationTurnsExactSync,
} from "./introspectionHistoryListReadPlans";
import { createStorageIntrospectionReadFacade } from "./introspectionReadFacade";
import { readGraphVersionAtEventSeqSync } from "./graphVersions";
import { asObject, json } from "../../introspection";
import { buildIntrospectionResult } from "../../introspection";
import { querySummary } from "./introspectionQuerySummary";
import { pick } from "./introspectionSummary";

/** Caller supplies one SQLite transaction. Mutable values and event facts share its snapshot. */
export function readIntrospection(
	tx: StorageReader,
	domain: Exclude<IntrospectionDomain, "graph">,
	request: IntrospectionRequest,
	context: ToolExecutionContext,
) {
	const snapshot = readLatestEventSeqSync(tx);
	const value =
		domain === "query"
			? readIntrospectionQuery(tx, snapshot, request)
			: domain === "flow"
				? readIntrospectionFlowRun(tx, snapshot, request)
				: overview(tx, snapshot, request, context);
	return buildIntrospectionResult(domain, request.view, value, snapshot, request);
}
function overview(
	tx: StorageReader,
	snapshot: number,
	request: IntrospectionRequest,
	context: ToolExecutionContext,
): JsonValue {
	const sections = (request.sections as string[] | undefined) ?? [
		"workspace",
		"session",
		"self",
		"activity",
	];
	const data: Record<string, JsonValue> = {};
	const captainActor = readIntrospectionAgentsExactSync(tx, {
		limit: 1,
		through_event_seq: snapshot,
		filter: { actor_kind: "captain" },
	})[0];
	const captainConversation = captainActor?.primary_conversation_id
		? readIntrospectionConversationsExactSync(tx, {
				limit: 1,
				through_event_seq: snapshot,
				filter: { conversation_id: captainActor.primary_conversation_id },
			})[0]
		: undefined;
	const activeFlowRuns = tx.sqlite
		.prepare(
			"SELECT flow_run_id FROM flow_runs WHERE status NOT IN ('succeeded','failed','cancelled','interrupted') ORDER BY created_at DESC",
		)
		.all() as { flow_run_id: string }[];
	const flowRuns = activeFlowRuns.flatMap((row) => {
		const flowRun = readIntrospectionFlowRunSync(tx, row.flow_run_id, snapshot);
		if (!flowRun) return [];
		const version = readGraphVersionAtEventSeqSync(
			tx,
			flowRun.graph_version_id,
			snapshot,
		);
		return [
			json({
				...pick(asObject(json(flowRun)), [
					"flow_run_id",
					"graph_id",
					"graph_version_id",
					"status",
					"started_at",
				]),
				name: version?.name,
				revision: version?.revision_ordinal,
			}),
		];
	});
	if (sections.includes("workspace"))
		data.workspace = {
			name: basename(tx.session.project_root),
			project_root: tx.session.project_root,
		};
	if (sections.includes("session"))
		data.session = json({
			session_id: tx.session.session_id,
			title: captainConversation?.title ?? `Session ${tx.session.session_id}`,
			graph_count: (
				tx.sqlite.prepare("SELECT COUNT(*) AS n FROM graphs").get() as {
					n: number;
				}
			).n,
			active_flows: flowRuns,
			root: captainActor
				? querySummary(tx, snapshot, "agents", asObject(json(captainActor)), request)
				: { work_status: "not_started" },
		});
	if (sections.includes("self")) {
		const owner = context.provenance;
		const actor = owner.actor_id
			? readIntrospectionAgentsExactSync(tx, {
					limit: 1,
					through_event_seq: snapshot,
					filter: { actor_id: owner.actor_id },
				})[0]
			: undefined;
		const turn = owner.turn_id
			? readIntrospectionConversationTurnsExactSync(tx, {
					limit: 1,
					through_event_seq: snapshot,
					filter: { turn_id: owner.turn_id },
				})[0]
			: undefined;
		const version = owner.graph_version_id
			? readGraphVersionAtEventSeqSync(tx, owner.graph_version_id, snapshot)
			: undefined;
		const nodes = asObject(version?.graph_payload_json).nodes;
		const node = Array.isArray(nodes)
			? nodes
					.map(asObject)
					.find((node) => node.graph_node_id === owner.graph_node_id)
			: undefined;
		const role =
			context.surface === "ai_node_tool_call"
				? "AINode"
				: (actor?.actor_kind ??
					(context.surface === "captain_agent_tool_call" ? "captain" : "ordinary"));
		data.self = json({
			role,
			...pick(asObject(json(owner)), [
				"actor_id",
				"conversation_id",
				"turn_id",
				"flow_run_id",
				"node_run_id",
				"graph_node_id",
			]),
			teammate_id: turn?.execution_teammate_id ?? actor?.teammate_id,
			...(turn
				? {
						task: querySummary(
							tx,
							snapshot,
							"turns",
							asObject(json(turn)),
							request,
						).task,
						work_status: turn.status,
					}
				: {}),
			...(version
				? {
						graph_name: version.name,
						graph_id: version.graph_id,
						revision: version.revision_ordinal,
						node_name: node?.label,
					}
				: {}),
		});
	}
	if (sections.includes("activity")) {
		const reader = createStorageIntrospectionReadFacade(tx, {
			snapshotEventSeq: snapshot,
		});
		const result = syncRead(
			reader.listOperations!({ ...introspectionReadDefaults, limit: 9 }),
		);
		const rows = Array.isArray(result)
			? result
			: (result as { items: readonly JsonValue[] }).items;
		const operations = rows
			.map(asObject)
			.filter(
				(row) =>
					row.operation_id !== context.operation_id &&
					row.operation_id !== context.tool_invocation_id,
			)
			.slice(0, 8)
			.map((row) => pick(querySummary(tx, snapshot, "operations", row, request), [
				"operation_id", "operation_kind", "name", "tool_id", "target", "actor_id",
				"created_at", "started_at", "operation_status", "outcome", "duration_ms",
			]));
		data.activity = {
			flow_runs: {
				items: flowRuns,
				returned: flowRuns.length,
				complete: true,
				scan_complete: true,
			},
			operations: {
				items: operations,
				returned: operations.length,
				complete: true,
				scan_complete: true,
				scope: "Latest 8 operations, excluding this Overview invocation",
			},
		};
	}
	return data;
}
