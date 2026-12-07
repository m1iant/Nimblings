import { type ServerPush, agentSpawnBackgroundSql } from "../../core";
import { type ExecutionControlCommandResult, shellStopFacts } from "../../execution";
import { readLatestFlowRunEventSeq } from "../../storage";
import { type AppServerContext, type ServerPushReadModelHint, type ServerPushRuntimeRef } from "../bootstrap/contextTypes";
import {
	createTargetUpdatedPush,
	runtimeRefsFromReadModelHint,
	uniqueReadModelHints,
	uniqueServerPushRuntimeRefs,
} from "./pushEvents";
import { shellProcessLaunchingOperationId } from "../readModel/detailDtos";


type Row = { process_ref: string; origin: string; status: string; updated_at: string };
type AgentRow = { agent_spawn_id: string; status: string; terminal_at: string | null };
const lastSeen = new WeakMap<object, Map<string, string>>();
const lastSeenAgents = new WeakMap<object, Map<string, string>>();

/**
 * Fallback for writers this module cannot reach (a launch inside a Tool call, a Flow's own cleanup): the
 * processes that started or changed since the last push that asked, plus those whose stop facts this
 * host remembers changed. Writers that can announce themselves do (Stop route, session cleanup, exit
 * observer); this only catches what they leave. A background Agent round counts the same way: its child Turn's status
 * and end time, so a natural end, agent.stop, a page Stop and a restart interruption all reach open Processes pages. Returns the launching Tool call ids to announce.
 */
export function changedProcessOperations(
	context: Pick<AppServerContext, "db"> & Partial<Pick<AppServerContext, "sessionId">>,
	max = Number.POSITIVE_INFINITY,
): string[] {
	const changed = new Set<string>();
	try {
		const rows = context.db.sqlite
			.prepare(
				`SELECT sp.process_ref AS process_ref, sp.origin_tool_invocation_id AS origin,
				        o.operation_status AS status, o.updated_at AS updated_at
				 FROM shell_processes sp JOIN operations o ON o.operation_id=sp.process_ref`,
			)
			.all() as Row[] | undefined;
		if (!Array.isArray(rows)) return [];
		const previous = lastSeen.get(context.db) ?? new Map<string, string>();
		const next = new Map<string, string>();
		for (const row of rows) {
			const fingerprint = `${row.status}|${row.updated_at}`;
			next.set(row.process_ref, fingerprint);
			if (previous.get(row.process_ref) !== fingerprint) {
				changed.add(row.origin);
				// Past the cap the process stays "unseen" and comes with a later push; nothing is dropped.
				if (changed.size > max) {
					changed.delete(row.origin);
					next.set(row.process_ref, previous.get(row.process_ref) ?? "");
				}
			}
		}
		lastSeen.set(context.db, next);
		const agentRows = context.db.sqlite
			.prepare(
				`SELECT spawn.agent_spawn_id AS agent_spawn_id, child.status AS status, child.terminal_at AS terminal_at
				 FROM agent_spawns spawn JOIN turns child ON child.turn_id=spawn.child_turn_id
				 WHERE ${agentSpawnBackgroundSql("spawn")}`,
			)
			.all() as AgentRow[] | undefined;
		if (Array.isArray(agentRows)) {
			const previousAgents = lastSeenAgents.get(context.db) ?? new Map<string, string>();
			const nextAgents = new Map<string, string>();
			for (const row of agentRows) {
				const fingerprint = `${row.status}|${row.terminal_at ?? ""}`;
				nextAgents.set(row.agent_spawn_id, fingerprint);
				if (previousAgents.get(row.agent_spawn_id) === fingerprint) continue;
				changed.add(row.agent_spawn_id);
				if (changed.size > max) {
					changed.delete(row.agent_spawn_id);
					nextAgents.set(row.agent_spawn_id, previousAgents.get(row.agent_spawn_id) ?? "");
				}
			}
			lastSeenAgents.set(context.db, nextAgents);
		}
		for (const ref of shellStopFacts.drainChanged()) {
			const origin = shellProcessLaunchingOperationId(context as AppServerContext, ref);
			if (!origin) continue;
			if (changed.has(origin) || changed.size < max) changed.add(origin);
			else shellStopFacts.requeue(ref);
		}
	} catch {
		return [];
	}
	return [...changed];
}


export function publishTargetUpdatedFromFlowRunControlResult(
	context: AppServerContext,
	result: ExecutionControlCommandResult,
): ServerPush | undefined {
	if (
		!context.serverPushBus ||
		result.status !== "completed" ||
		result.targetUpdatePublicationEligible === false ||
		!result.flowRunId
	) {
		return undefined;
	}
	// Publication is a post-commit read boundary. The Command result is useful
	// for routing, but its sequence may be stale by the time delivery runs.
	// Re-read the normalized Flow-owned Event boundary instead of trusting
	// caller-supplied projection metadata.
	const latestEventSeq = readLatestFlowRunEventSeq(context.db, result.flowRunId);
	if (latestEventSeq === undefined) return undefined;
	return publishFlowRunTargetUpdated(context, {
		flowRunId: result.flowRunId,
		latestEventSeq,
		serverMessageId: `server_push_${result.commandId}`,
	});
}

export function publishFlowRunTargetUpdated(
	context: AppServerContext,
	input: {
		flowRunId: string;
		latestEventSeq: number;
		serverMessageId: string;
		sentAt?: string;
		extraReadModelHints?: ServerPushReadModelHint[];
	},
): ServerPush | undefined {
	const push = createFlowRunTargetUpdatedPush(context, input);
	if (!push || !context.serverPushBus) return undefined;
	return publishServerPushBestEffort(context.serverPushBus, push);
}

export function publishConversationTargetUpdated(
	context: Pick<AppServerContext, "db" | "serverPushBus" | "sessionId">,
	input: {
		conversationId: string;
		serverMessageId: string;
		sentAt?: string;
		extraAffectedTargets?: ServerPushRuntimeRef[];
		extraReadModelHints?: ServerPushReadModelHint[];
	},
): ServerPush | undefined {
	if (!context.serverPushBus) return undefined;
	const readModelHints = uniqueReadModelHints([
		{ kind: "session_page", session_id: context.sessionId },
		{ kind: "element_tree", session_id: context.sessionId },
		{
			kind: "conversation_page",
			session_id: context.sessionId,
			conversation_id: input.conversationId,
		},
		...processHints(context),
		...(input.extraReadModelHints ?? []),
	]);
	const push = createTargetUpdatedPush({
		sessionId: context.sessionId,
		serverMessageId: input.serverMessageId,
		sentAt: input.sentAt,
		latestEventSeq: readLatestCommittedEventSeq(context),
		affectedTargets: uniqueServerPushRuntimeRefs([
			{
				kind: "conversation",
				session_id: context.sessionId,
				conversation_id: input.conversationId,
			},
			...(input.extraAffectedTargets ?? []),
		]),
		readModelHints,
	});
	return publishServerPushBestEffort(context.serverPushBus, push);
}

/** Queue commands change page facts even when no work can start after the commit. */
export function publishQueueTargetUpdated(
	context: AppServerContext,
	input: { queueScope: string; serverMessageId: string },
): ServerPush | undefined {
	if (input.queueScope.startsWith("conversation:")) {
		return publishConversationTargetUpdated(context, {
			conversationId: input.queueScope.slice("conversation:".length),
			serverMessageId: input.serverMessageId,
		});
	}
	if (!context.serverPushBus) return undefined;
	return publishServerPushBestEffort(context.serverPushBus, createTargetUpdatedPush({
		sessionId: context.sessionId,
		serverMessageId: input.serverMessageId,
		latestEventSeq: readLatestCommittedEventSeq(context),
		affectedTargets: [{ kind: "session", session_id: context.sessionId }],
		readModelHints: [
			{ kind: "session_page", session_id: context.sessionId },
			{ kind: "element_tree", session_id: context.sessionId },
		],
	}));
}

function createFlowRunTargetUpdatedPush(
	context: AppServerContext,
	input: {
		flowRunId: string;
		latestEventSeq: number;
		serverMessageId: string;
		sentAt?: string;
		extraReadModelHints?: ServerPushReadModelHint[];
	},
): ServerPush | undefined {
	if (!context.serverPushBus) return undefined;
	const readModelHints = uniqueReadModelHints([
		{
			kind: "session_page" as const,
			session_id: context.sessionId,
		},
		{
			kind: "element_tree" as const,
			session_id: context.sessionId,
		},
		{
			kind: "flow_run_page" as const,
			session_id: context.sessionId,
			flow_run_id: input.flowRunId,
		},
		{
			kind: "flow_run_timeline" as const,
			session_id: context.sessionId,
			flow_run_id: input.flowRunId,
		},
		...processHints(context),
		...(input.extraReadModelHints ?? []),
	]);
	const affectedTargets = uniqueServerPushRuntimeRefs([
		{
			kind: "flow_run" as const,
			session_id: context.sessionId,
			flow_run_id: input.flowRunId,
		},
		...readModelHints.flatMap(runtimeRefsFromReadModelHint),
	]);
	return createTargetUpdatedPush({
		sessionId: context.sessionId,
		serverMessageId: input.serverMessageId,
		sentAt: input.sentAt,
		latestEventSeq: input.latestEventSeq,
		affectedTargets,
		affectedRefs: affectedTargets,
		readModelHints,
	});
}

function publishServerPushBestEffort(
	bus: NonNullable<AppServerContext["serverPushBus"]>,
	push: ServerPush,
): ServerPush | undefined {
	try {
		bus.publish(push);
		return push;
	} catch {
		return undefined;
	}
}

function readLatestCommittedEventSeq(
	context: Pick<AppServerContext, "db">,
): number {
	const row = context.db.sqlite
		.prepare(
			"SELECT COALESCE(MAX(event_seq), 0) AS latest_event_seq FROM events",
		)
		.get() as { latest_event_seq: number };
	return Number(row.latest_event_seq);
}

/** Both hints for every background process that started or changed since the last push (see changedProcessOperations). */
function processHints(
	context: Pick<AppServerContext, "db" | "sessionId">,
): ServerPushReadModelHint[] {
	const operations = changedProcessOperations(context, 200);
	if (operations.length === 0) return [];
	return [
		{ kind: "session_processes", session_id: context.sessionId },
		...operations.map((operationId) => ({
			kind: "operation_detail" as const,
			session_id: context.sessionId,
			operation_id: operationId,
		})),
	];
}
