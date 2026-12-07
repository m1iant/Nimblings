import { describe, expect, it } from "vitest";

import type {
	AINodeTurnInput,
	AINodeTurnResult,
} from "../../../../../turnLoop";
import { createExecutionServices } from "../../../../../execution";
import {
	createStorageToolInvocationPersistence,
	readConversationTurnTranscript,
	readStoredEventsSync,
} from "../../../../../storage";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../../../../support";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import {
	createFrameworkToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";

type LateResultCase = {
	label: string;
	kind:
		| "waiting_input"
		| "waiting_agent"
		| "waiting_interaction"
		| "terminal_completion";
};

const lateResultCases: LateResultCase[] = [
	{ label: "Input wait", kind: "waiting_input" },
	{ label: "Agent wait", kind: "waiting_agent" },
	{ label: "interaction wait", kind: "waiting_interaction" },
	{ label: "terminal completion", kind: "terminal_completion" },
];

describe("flow: normalized late AINode result fencing", () => {
	it.each(lateResultCases)(
		"ignores a late $label result after durable Flow cancellation",
		async (testCase) => {
			const db = await openTempSessionDb();
			const graphVersionId = `graph_version_late_${testCase.kind}`;
			await persistCompiledGraph(db, graphVersionId, interactiveAINodeDraft());
			const clock = createDeterministicClock({
				now: "2026-07-01T02:00:00.000Z",
				step_ms: 1,
			});
			const runnerStarted = deferred<AINodeTurnInput>();
			const runnerResult = deferred<AINodeTurnResult>();
			const services = createExecutionServices({
				db,
				ids: createDeterministicIdSource(`late-${testCase.kind}`),
				now: () => clock.tick(),
				aiNodeTurnRunner: {
					runAINodeTurn(input) {
						runnerStarted.resolve(input);
						return runnerResult.promise;
					},
				},
				toolInvocationService: createToolInvocationService({
					registry: createToolRegistry(createFrameworkToolHandlers()),
					persistence: createStorageToolInvocationPersistence({
						db,
						ids: createDeterministicIdSource(`late-tool-${testCase.kind}`),
						now: () => clock.tick(),
					}),
				}),
			});
			const started = await services.flowRunService.startGraphVersionRun({
				graphVersionId,
				clientCommandId: `client_start_late_${testCase.kind}`,
				requestedBy: {
					actorId: "actor_captain",
					conversationId: `conversation_late_${testCase.kind}`,
					turnId: `turn_captain_late_${testCase.kind}`,
				},
			});
			const activeKick = services.flowRuntimeService.kick({
				flowRunId: started.flowRunId,
			});
			const turnInput = await runnerStarted.promise;
			const activeNode = readNodeRunRows(db, started.flowRunId).find(
				(row) => row.graph_node_id === "ai_interact",
			);
			if (!activeNode?.turn_id || !activeNode.conversation_id) {
				throw new Error("Expected an active AINode generation.");
			}

			await expect(
				services.executionControlService.cancelFlowRun({
					flowRunId: started.flowRunId,
					clientCommandId: `client_cancel_late_${testCase.kind}`,
					requestedBy: { actorId: "actor_captain" },
				}),
			).resolves.toMatchObject({
				status: "completed",
				targetStatus: "cancelled",
			});
			await expect(activeKick).resolves.toMatchObject({
				result: { kind: "terminal", status: "cancelled" },
			});

			const boundaryEventCount = readStoredEventsSync(db).length;
			const boundaryItemCount = itemCount(db);
			runnerResult.resolve(resultFor(testCase.kind, turnInput));
			await Promise.resolve();
			await Promise.resolve();

			expect(readStoredEventsSync(db)).toHaveLength(boundaryEventCount);
			expect(itemCount(db)).toBe(boundaryItemCount);
			expect(
				await readConversationTurnTranscript(
					db,
					activeNode.conversation_id,
					activeNode.turn_id,
				),
			).toMatchObject({
				turn: { status: "cancelled" },
				produced_items: [],
				dependencies: [],
			});
			expect(
				readNodeRunRows(db, started.flowRunId).find(
					(row) => row.node_run_id === activeNode.node_run_id,
				),
			).toMatchObject({ status: "cancelled", turn_id: activeNode.turn_id });
			expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
				integrity_check: "ok",
			});
			expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
		},
	);
});

function resultFor(
	kind: LateResultCase["kind"],
	input: AINodeTurnInput,
): AINodeTurnResult {
	const sourceRef = {
		kind: "ai_node_turn" as const,
		model_call_id: `model_call_late_${kind}`,
		operation_id: `operation_late_${kind}`,
	};
	const modelResponse = {
		status: "completed" as const,
		stop_reason: "stop" as const,
	};
	if (kind === "waiting_input") {
		return {
			kind,
			inputRequestId: "input_request_late",
			messageId: "message_input_request_late",
			prompt: "Late input must not be requested.",
			sourceRef,
			modelResponse,
		};
	}
	if (kind === "waiting_agent") {
		return {
			kind,
			parentActorId: input.context.actorId ?? "actor_captain",
			parentConversationId: String(input.context.conversationId),
			parentTurnId: String(input.context.turnId),
			childActorId: "actor_late_child",
			childConversationId: "conversation_late_child",
			childTurnId: "turn_late_child",
			spawnInputMessageId: "message_late_spawn",
			sourceRef,
			modelResponse,
		};
	}
	if (kind === "waiting_interaction") {
		return {
			kind,
			assistantText: "Late interaction wait.",
			sourceRef,
			modelResponse,
		};
	}
	return {
		kind: "completed",
		result: { text: "Late completion." },
		resultText: "Late completion.",
		sourceRef,
		modelResponse,
	};
}

function interactiveAINodeDraft() {
	return createGraphFixtureBuilder()
		.start("start")
		.aiNode("ai_interact", {
			initial_prompt: "Return a controlled late result.",
			context_mode: "fresh",
		})
		.end("end")
		.edge("e_start_ai", "start", "ai_interact")
		.edge("e_ai_end", "ai_interact", "end")
		.build();
}

function readNodeRunRows(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	flowRunId: string,
): Array<{
	node_run_id: string;
	graph_node_id: string;
	status: string;
	turn_id: string | null;
	conversation_id: string | null;
}> {
	return db.sqlite
		.prepare(`
			SELECT node.node_run_id, node.graph_node_id, node.status,
			       active_turn.turn_id, active_turn.conversation_id
			FROM node_runs node
			LEFT JOIN turns active_turn ON active_turn.turn_id=(
			  SELECT candidate.turn_id FROM turns candidate
			  WHERE candidate.node_run_id=node.node_run_id
			  ORDER BY candidate.turn_ordinal DESC, candidate.turn_id DESC LIMIT 1
			)
			WHERE node.flow_run_id=?
			ORDER BY node.ready_event_seq, node.created_at, node.node_run_id
		`)
		.all(flowRunId) as Array<{
		node_run_id: string;
		graph_node_id: string;
		status: string;
		turn_id: string | null;
		conversation_id: string | null;
	}>;
}

function itemCount(db: Awaited<ReturnType<typeof openTempSessionDb>>): number {
	return (
		db.sqlite
			.prepare("SELECT count(*) AS count FROM conversation_items")
			.get() as { count: number }
	).count;
}

type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((next) => {
		resolve = next;
	});
	return { promise, resolve };
}
