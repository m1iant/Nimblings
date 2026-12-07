import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AppServerContext } from "../../../../../server";
import {
	readFlowRunTimeline,
	readSessionTimeline,
} from "../../../../../server/live/timelinePush";
import { timelineEventToDTO } from "../../../../../server/readModel/timelineEventDtos";
import { submitCommand } from "../../../../../storage/commands/commandStore";
import {
	createActorConversation,
} from "../../../../../storage/agents/actorWriter";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
	startTurn,
} from "../../../../../storage/conversations/turnWriter";
import {
	startInputRequest,
} from "../../../../../storage/commands/inputRequestWriter";
import {
	completeTypeScriptExecution,
	publishArtifact,
	startTypeScriptExecution,
} from "../../../../../storage/operations/executionArtifactFactOwner";
import {
	createGraphWithSnapshot,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import {
	createFlowRun,
	markFlowRunRunning,
} from "../../../../../storage/flowRuns/flowRunWriter";
import {
	createNodeRun,
	startNodeRun,
} from "../../../../../storage/flowRuns/nodeRunWriter";
import {
	publishNodeResult,
} from "../../../../../storage/flowRuns/nodeResultWriter";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import { readLatestEventSeq } from "../../../../../storage/repositoryReaders/timeline";
import { TimelineReadError } from "../../../../../storage/repositoryReaders/timelineTypes";
import type {
	StoredTimelineEvent,
	SessionDbHandle,
} from "../../../../../storage";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";

const AT = "2026-09-04T12:00:00.000Z";
const handles: SessionDbHandle[] = [];
const roots: string[] = [];

afterEach(async () => {
	for (const handle of handles.splice(0)) await closeSessionDb(handle);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("AppServer normalized Flow timeline DTO", () => {
	it("keeps repeated attempts and operation kinds without current-state or body leakage", async () => {
		const context = await fixture();
		createNodeRun(context.db, {
			node_run_id: "node_attempt_1",
			flow_run_id: "flow_timeline",
			graph_node_id: "typescript",
			attempt: 1,
			status: "ready",
			created_at: AT,
		});
		startNodeRun(context.db, "node_attempt_1", AT);
		startTypeScriptExecution(context.db, {
			typescript_execution_id: "typescript_attempt_1",
			node_run_id: "node_attempt_1",
			input: { private_input: "DO_NOT_LEAK" },
			created_at: AT,
		});
		completeTypeScriptExecution(context.db, {
			typescript_execution_id: "typescript_attempt_1",
			outcome: "success",
			result: { private_result: "DO_NOT_LEAK" },
			diagnostics: { private_diagnostic: "DO_NOT_LEAK" },
			terminal_at: AT,
		});
		publishNodeResult(context.db, {
			node_result_id: "result_attempt_1",
			node_run_id: "node_attempt_1",
			value: { kind: "text", text: "PRIVATE_NODE_RESULT" },
			created_at: AT,
		});
		createNodeRun(context.db, {
			node_run_id: "node_attempt_2",
			flow_run_id: "flow_timeline",
			graph_node_id: "typescript",
			attempt: 2,
			status: "ready",
			created_at: AT,
		});
		const snapshotEventSeq = await readLatestEventSeq(context.db);
		startNodeRun(context.db, "node_attempt_2", AT);

		const timeline = await readFlowRunTimeline(context, "flow_timeline", {
			snapshotEventSeq,
			limit: 100,
		});
		expect(timeline.status).toBe("ok");
		if (timeline.status !== "ok") throw new Error("Expected timeline page.");
		expect(timeline.snapshot_event_seq).toBe(snapshotEventSeq);
		expect(
			timeline.items
				.filter((item) => item.event_type === "node_run.ready")
				.map((item) => item.ancestry.node_attempt),
		).toEqual([1, 2]);
		expect(
			timeline.items.some(
				(item) =>
					item.event_type === "node_run.running" &&
					item.ancestry.node_attempt === 2,
			),
		).toBe(false);
		expect(
			timeline.items.find(
				(item) => item.ancestry.operation_id === "typescript_attempt_1",
			),
		).toMatchObject({
			title: "TypeScript execution",
			ancestry: {
				operation_kind: "typescript",
				node_run_id: "node_attempt_1",
			},
		});

		const serialized = JSON.stringify(timeline);
		for (const forbidden of [
			"payload",
			"PRIVATE_NODE_RESULT",
			"DO_NOT_LEAK",
			"private_input",
			"private_result",
			"private_diagnostic",
			"event_id",
		]) {
			expect(serialized).not.toContain(forbidden);
		}
	});

	it("gates the real Input Tool subtype on its creation Event at fixed S", async () => {
		const context = await fixture();
		createNodeRun(context.db, {
			node_run_id: "node_input",
			flow_run_id: "flow_timeline",
			graph_node_id: "input",
			status: "ready",
			created_at: AT,
		});
		startNodeRun(context.db, "node_input", AT);
		const input = startInputRequest(context.db, {
			tool_invocation_id: "input_real",
			direct: {
				node_run_id: "node_input",
				input: { prompt: "PRIVATE_INPUT_PROMPT" },
			},
			created_at: AT,
		});
		const observedBodies: unknown[] = [];
		const readInputProjection = async (snapshotEventSeq?: number) => {
			const options = {
				limit: 100,
				...(snapshotEventSeq === undefined
					? {}
					: { snapshotEventSeq }),
			};
			const [session, flowRun] = await Promise.all([
				readSessionTimeline(context, options),
				readFlowRunTimeline(context, "flow_timeline", options),
			]);
			if (session.status !== "ok" || flowRun.status !== "ok") {
				throw new Error("Expected Session and Flow timeline pages.");
			}
			observedBodies.push(session, flowRun);
			const project = (items: typeof session.items) => ({
				operations: items
					.filter(
						(item) =>
							item.subject.kind === "operation" &&
							item.subject.operation_id === input.input_request_id,
					)
					.map((item) => ({
						event_seq: item.event_seq,
						event_type: item.event_type,
						title: item.title,
						input_request_id: item.ancestry.input_request_id,
						input_request_refs: item.refs.flatMap((ref) =>
							ref.kind === "input_request" ? [ref.input_request_id] : [],
						),
						conversation_id: item.ancestry.conversation_id,
					})),
				lifecycle: items
					.filter(
						(item) =>
							item.subject.kind === "input_request" &&
							item.subject.subject_id === input.input_request_id,
					)
					.map((item) => ({
						event_seq: item.event_seq,
						event_type: item.event_type,
						title: item.title,
					})),
			});
			return { session: project(session.items), flow: project(flowRun.items) };
		};
		const initial = await readInputProjection();
		const requiredEventSeq = (
			items: typeof initial.session.operations,
			eventType: string,
		): number => {
			const item = items.find((candidate) => candidate.event_type === eventType);
			if (!item) throw new Error(`Missing ${eventType}.`);
			return item.event_seq;
		};
		const startingEventSeq = requiredEventSeq(
			initial.session.operations,
			"operation.starting",
		);
		const runningEventSeq = requiredEventSeq(
			initial.session.operations,
			"operation.running",
		);
		const createdEvent = initial.session.lifecycle.find(
			(item) => item.event_type === "input_request.created",
		);
		if (!createdEvent) throw new Error("Missing input_request.created.");
		const createdEventSeq = createdEvent.event_seq;
		const beforeLaterWrites = {
			atStarting: await readInputProjection(startingEventSeq),
			atRunning: await readInputProjection(runningEventSeq),
			atCreated: await readInputProjection(createdEventSeq),
		};
		const operation = (
			eventSeq: number,
			eventType: (typeof initial.session.operations)[number]["event_type"],
			title: string,
			inputRequestId?: string,
		) => ({
			event_seq: eventSeq,
			event_type: eventType,
			title,
			input_request_id: inputRequestId,
			input_request_refs: inputRequestId ? [inputRequestId] : [],
			conversation_id: undefined,
		});
		const pair = (projection: (typeof beforeLaterWrites)["atCreated"]["session"]) => ({
			session: projection,
			flow: projection,
		});
		expect({
			sequence: {
				startingEventSeq,
				runningEventSeq,
				createdEventSeq,
				strictlyIncreasing:
					startingEventSeq < runningEventSeq &&
					runningEventSeq < createdEventSeq,
			},
			beforeLaterWrites,
		}).toEqual({
			sequence: {
				startingEventSeq: expect.any(Number),
				runningEventSeq: expect.any(Number),
				createdEventSeq: expect.any(Number),
				strictlyIncreasing: true,
			},
			beforeLaterWrites: {
				atStarting: pair({
					operations: [
						operation(
							startingEventSeq,
							"operation.starting",
							"Tool invocation",
						),
					],
					lifecycle: [],
				}),
				atRunning: pair({
					operations: [
						operation(
							startingEventSeq,
							"operation.starting",
							"Tool invocation",
						),
						operation(
							runningEventSeq,
							"operation.running",
							"Tool invocation",
						),
					],
					lifecycle: [],
				}),
				atCreated: pair({
					operations: [
						operation(
							startingEventSeq,
							"operation.starting",
							"Input tool",
							"input_real",
						),
						operation(
							runningEventSeq,
							"operation.running",
							"Input tool",
							"input_real",
						),
					],
					lifecycle: [
						{
							event_seq: createdEventSeq,
							event_type: "input_request.created",
							title: "Input requested",
						},
					],
				}),
			},
		});
		expect(
			submitCommand(context.db, {
				client_command_id: "client_input_answer",
				command_type: "input.answer",
				input_request_id: input.input_request_id,
				answer: { value: "PRIVATE_INPUT_ANSWER" },
				server_ids: { command_id: "command_input_answer" },
				now: AT,
			}),
		).toMatchObject({ kind: "accepted", command: { status: "applied" } });
		const rematerialized = {
			atStarting: await readInputProjection(startingEventSeq),
			atRunning: await readInputProjection(runningEventSeq),
			atCreated: await readInputProjection(createdEventSeq),
		};
		expect(rematerialized).toEqual(beforeLaterWrites);
		const latest = await readInputProjection();
		expect(latest).toEqual(
			pair({
				operations: [
					operation(
						startingEventSeq,
						"operation.starting",
						"Input tool",
						"input_real",
					),
					operation(
						runningEventSeq,
						"operation.running",
						"Input tool",
						"input_real",
					),
					operation(
						latest.session.operations.at(-1)?.event_seq ?? -1,
						"operation.terminal",
						"Input tool",
						"input_real",
					),
				],
				lifecycle: [
					{
						event_seq: createdEventSeq,
						event_type: "input_request.created",
						title: "Input requested",
					},
					{
						event_seq: latest.session.lifecycle.at(-1)?.event_seq ?? -1,
						event_type: "input_request.answered",
						title: "Input answered",
					},
				],
			}),
		);
		const serialized = JSON.stringify(observedBodies);
		expect(serialized).not.toContain("PRIVATE_INPUT_PROMPT");
		expect(serialized).not.toContain("PRIVATE_INPUT_ANSWER");
	});

	it("keeps real Artifact metadata behind Phase 4E while retaining its locator", async () => {
		const context = await fixture();
		createNodeRun(context.db, {
			node_run_id: "node_artifact",
			flow_run_id: "flow_timeline",
			graph_node_id: "typescript",
			status: "ready",
			created_at: AT,
		});
		startNodeRun(context.db, "node_artifact", AT);
		startTypeScriptExecution(context.db, {
			typescript_execution_id: "typescript_artifact_owner",
			node_run_id: "node_artifact",
			input: {},
			created_at: AT,
		});
		const longArtifactKind = `private-${"k".repeat(8_192)}`;
		publishArtifact(context.db, {
			artifact_id: "artifact_bounded_timeline",
			artifact_kind: longArtifactKind,
			mime: "text/plain",
			bytes: new TextEncoder().encode("PRIVATE_ARTIFACT_BODY"),
			links: [
				{
					operation_id: "typescript_artifact_owner",
					role: "output",
					ordinal: 0,
				},
			],
			created_at: AT,
		});

		const timeline = await readSessionTimeline(context, { limit: 100 });
		expect(timeline.status).toBe("ok");
		if (timeline.status !== "ok") throw new Error("Expected timeline page.");
		const artifact = timeline.items.find(
			(item) => item.event_type === "artifact.published",
		);
		expect(artifact).toMatchObject({
			title: "Artifact",
			summary: "Artifact was published.",
			ancestry: { artifact_id: "artifact_bounded_timeline" },
			refs: expect.arrayContaining([
				expect.objectContaining({
					kind: "content",
					content_id: "artifact_bounded_timeline",
				}),
			]),
		});
		expect(artifact?.detail).toBeUndefined();
		const serialized = JSON.stringify(artifact);
		for (const forbidden of [
			longArtifactKind,
			"PRIVATE_ARTIFACT_BODY",
			"artifact_kind",
			"size_bytes",
		]) {
			expect(serialized).not.toContain(forbidden);
		}
	});

	it("turns exact target/result identities into clickable compact refs", async () => {
		const context = await fixture();
		const mapped = [
			timelineEventToDTO(
				context,
				normalizedEvent({
					event_seq: 20,
					event_type: "graph.snapshot_selected",
					subject: { kind: "graph", subject_id: "graph_timeline" },
					payload: { graph_snapshot_id: "snapshot_timeline" },
					ancestry: {
						session_id: context.sessionId,
						graph_id: "graph_timeline",
						graph_snapshot_id: "snapshot_timeline",
					},
				}),
			),
			timelineEventToDTO(
				context,
				normalizedEvent({
					event_seq: 21,
					event_type: "turn.interrupted_retried",
					subject: { kind: "turn", subject_id: "turn_old" },
					payload: { retry_turn_id: "turn_fresh" },
					ancestry: {
						session_id: context.sessionId,
						conversation_id: "conversation_one",
						turn_id: "turn_old",
						result_turn_id: "turn_fresh",
					},
				}),
			),
			timelineEventToDTO(
				context,
				normalizedEvent({
					event_seq: 22,
					event_type: "command.applied",
					subject: { kind: "command", subject_id: "restart_command" },
					payload: { command_type: "flow.restart" },
					ancestry: {
						session_id: context.sessionId,
						flow_run_id: "flow_old",
						result_flow_run_id: "flow_fresh",
					},
				}),
			),
			timelineEventToDTO(
				context,
				normalizedEvent({
					event_seq: 24,
					event_type: "conversation_item.artifact_linked",
					subject: { kind: "conversation_item", subject_id: "item_one" },
					payload: { artifact_link_id: 7 },
					ancestry: {
						session_id: context.sessionId,
						conversation_id: "conversation_one",
						item_id: "item_one",
						artifact_link_id: 7,
						artifact_id: "artifact_one",
						artifact_role: "attachment",
					},
				}),
			),
		];
		expect(mapped.map((item) => item.refs)).toEqual([
			expect.arrayContaining([
				expect.objectContaining({
					kind: "graph_version",
					graph_version_id: "snapshot_timeline",
				}),
			]),
			expect.arrayContaining([
				expect.objectContaining({ kind: "conversation_turn", turn_id: "turn_old" }),
				expect.objectContaining({ kind: "conversation_turn", turn_id: "turn_fresh" }),
			]),
			expect.arrayContaining([
				expect.objectContaining({ kind: "flow_run", flow_run_id: "flow_old" }),
				expect.objectContaining({ kind: "flow_run", flow_run_id: "flow_fresh" }),
			]),
			expect.arrayContaining([
				expect.objectContaining({
					kind: "content",
					content_id: "artifact_one",
					role: "attachment",
				}),
			]),
		]);
		expect(JSON.stringify(mapped)).not.toContain("retry_turn_id");
	});

	it("returns client boundary errors but lets stored-fact failures reach server handling", async () => {
		const context = await fixture();
		expect(
			await readSessionTimeline(context, { afterEventSeq: -1 }),
		).toMatchObject({ status: "invalid_request", code: "timeline_invalid_boundary" });

		const storedFactFailure = new TimelineReadError(
			"timeline_event_owner_mismatch",
			"PRIVATE_INTERNAL_OWNER_DETAIL",
		);
		const brokenContext = {
			sessionId: context.sessionId,
			db: {
				transaction: () => {
					throw storedFactFailure;
				},
			},
		} as unknown as AppServerContext;
		await expect(readSessionTimeline(brokenContext)).rejects.toMatchObject({
			message: "Timeline materialization failed.",
			cause: storedFactFailure,
		});
	});
});

async function fixture(): Promise<AppServerContext> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase4c-dto-"));
	roots.push(root);
	const opened = await openSessionDb({
		session_id: "phase4c_dto",
		project_root: root,
		state_dir: root,
	});
	handles.push(opened.db);
	const graph = createGraphFixtureBuilder()
		.start()
		.typeScriptNode("typescript", { label: "Calculate" })
		.inputNode("input", { label: "Ask" })
		.aiNode("ai", {
			label: "Recoverable AI",
			initial_prompt: "Work",
			context_mode: "fresh",
		})
		.end()
		.edge("edge_start_typescript", "start", "typescript")
		.edge("edge_typescript_input", "typescript", "input")
		.edge("edge_input_ai", "input", "ai")
		.edge("edge_ai_end", "ai", "end")
		.build();
	const owner = createGraphWithSnapshot(opened.db, {
		graph_id: "graph_timeline",
		graph_snapshot_id: "snapshot_timeline",
		graph_json: graphSnapshotDocument(graphPayloadFixture(graph)),
		created_at: AT,
	});
	createFlowRun(opened.db, {
		flow_run_id: "flow_timeline",
		graph_snapshot_id: owner.graph_snapshot_id,
		created_at: AT,
	});
	markFlowRunRunning(opened.db, "flow_timeline", AT);
	return {
		sessionId: "phase4c_dto",
		db: opened.db,
	} as AppServerContext;
}

function normalizedEvent(
	input: Pick<
		StoredTimelineEvent,
		"event_seq" | "event_type" | "subject" | "payload"
	> &
		Partial<
			Pick<StoredTimelineEvent, "caused_by_event_seq" | "ancestry">
		>,
): StoredTimelineEvent {
	return {
		...input,
		occurred_at: AT,
		ancestry: input.ancestry ?? {
			session_id: "phase4c_dto",
			flow_run_id: "flow_timeline",
			node_run_id: "node_attempt_1",
			graph_node_id: "typescript",
			node_attempt: 1,
		},
	};
}
