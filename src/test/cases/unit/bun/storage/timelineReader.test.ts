import { failRuntimeException } from "../../../../../storage";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { submitCommand, applyQueuedCommand } from "../../../../../storage/commands/commandStore";
import {
	createActorConversation,
} from "../../../../../storage/agents/actorWriter";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
	interruptSettledTurnForRecovery,
	startTurn,
} from "../../../../../storage/conversations/turnWriter";
import {
	transitionOperationRunningInTx,
} from "../../../../../storage/operations/operationWriter";
import {
	completeModelCall,
	startModelCall,
} from "../../../../../storage/operations/modelCallWriter";
import {
	completeToolInvocation,
	startToolInvocation,
} from "../../../../../storage/operations/toolInvocationWriter";
import {
	startInputRequest,
} from "../../../../../storage/commands/inputRequestWriter";
import {
	completeTypeScriptExecution,
	markManagedShellRunning,
	publishArtifact,
	startManagedShell,
	startTypeScriptExecution,
} from "../../../../../storage/operations/executionArtifactFactOwner";
import {
	createGraphWithSnapshot,
	selectGraphSnapshot,
} from "../../../../../storage/graphs/graphSnapshotWriter";
import {
	createFlowRun,
	markFlowRunRunning,
} from "../../../../../storage/flowRuns/flowRunWriter";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	createNodeRun,
	startNodeRun,
} from "../../../../../storage/flowRuns/nodeRunWriter";
import {
	publishNodeResult,
} from "../../../../../storage/flowRuns/nodeResultWriter";
import {
	recordGuardFacts,
} from "../../../../../storage/flowRuns/guardCheckWriter";
import { closeSessionDb, openSessionDb } from "../../../../../storage/sessions/sessionDb";
import {
	decodeTimelineRow,
	readLatestEventSeq,
	readTimelineEvents,
} from "../../../../../storage/repositoryReaders/timeline";
import { TimelineReadError } from "../../../../../storage/repositoryReaders/timelineTypes";
import type { SessionDbHandle } from "../../../../../storage/types";
import {
	createGraphFixtureBuilder,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";

const LATE = "2026-09-04T10:00:03.000Z";
const EARLY = "2026-09-04T10:00:01.000Z";
const roots: string[] = [];
const handles = new Set<SessionDbHandle>();

afterEach(async () => {
	for (const handle of handles) await closeSessionDb(handle);
	handles.clear();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("normalized fixed-boundary timeline reader", () => {
	it.each<{
		name: string;
		row: unknown;
		expectedSubject?:
			| { kind: "operation"; operation_id: string }
			| { kind: "node_run"; subject_id: string };
	}>([
		{
			name: "valid Operation envelope",
			row: rawTimelineRow({
				event_type: "operation.starting",
				operation_id: "operation_1",
				subject_kind: null,
				subject_id: null,
			}),
			expectedSubject: { kind: "operation", operation_id: "operation_1" },
		},
		{
			name: "valid normalized subject envelope",
			row: rawTimelineRow(),
			expectedSubject: { kind: "node_run", subject_id: "node_1" },
		},
		{ name: "null", row: null },
		{ name: "array", row: [] },
		{ name: "primitive", row: "event" },
		{ name: "non-plain object", row: new Date(0) },
		{
			name: "both Operation and normalized subject forms",
			row: rawTimelineRow({ operation_id: "operation_1" }),
		},
		{
			name: "neither subject form",
			row: rawTimelineRow({ subject_kind: null, subject_id: null }),
		},
		{
			name: "subject kind without subject id",
			row: rawTimelineRow({ subject_id: null }),
		},
		{
			name: "subject id without subject kind",
			row: rawTimelineRow({ subject_kind: null }),
		},
		{
			name: "empty Operation id",
			row: rawTimelineRow({
				operation_id: "",
				subject_kind: null,
				subject_id: null,
			}),
		},
		{
			name: "empty subject kind",
			row: rawTimelineRow({ subject_kind: "" }),
		},
		{
			name: "empty subject id",
			row: rawTimelineRow({ subject_id: "" }),
		},
	])("strictly handles $name", ({ row, expectedSubject }) => {
		if (expectedSubject) {
			expect(decodeTimelineRow(row).subject).toEqual(expectedSubject);
			return;
		}
		let thrown: unknown;
		try {
			decodeTimelineRow(row);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toMatchObject({
			name: "TimelineReadError",
			code: "timeline_event_contract_invalid",
			message:
				"Timeline Event row must be a plain object with exactly one subject form.",
		});
	});

	it("rejects invalid normalized values after the raw subject envelope", () => {
		for (const invalid of [
			{ event_seq: 0 },
			{ event_seq: 9, caused_by_event_seq: 9 },
			{ event_seq: 9, payload_json: "{" },
			{ event_seq: 9, event_type: "legacy.event" },
			{
				event_seq: 9,
				event_type: "flow_run.running",
				subject_kind: "node_run",
			},
		]) {
			expect(() =>
				decodeTimelineRow({ ...rawTimelineRow(), ...invalid }),
			).toThrow(TimelineReadError);
		}
	});

	it("orders only by event_seq and pages one immutable S across edge cursors", async () => {
		const { db } = await freshDb("timeline_order");
		expect(await readTimelineEvents(db)).toMatchObject({
			snapshot_event_seq: 0,
			events: [],
			has_older: false,
			has_newer: false,
		});
		const graph = createTimelineGraph(db, "order");
		createFlowRun(db, {
			flow_run_id: "flow_order",
			graph_snapshot_id: graph.graph_snapshot_id,
			created_at: LATE,
		});
		markFlowRunRunning(db, "flow_order", LATE);
		const snapshotEventSeq = await readLatestEventSeq(db);
		createNodeRun(db, {
			node_run_id: "node_order",
			flow_run_id: "flow_order",
			graph_node_id: "typescript",
			status: "ready",
			created_at: LATE,
		});
		createTimelineGraph(db, "backward_clock", EARLY);

		const fixed = await readTimelineEvents(db, {
			through_event_seq: snapshotEventSeq,
			limit: 100,
		});
		expect(fixed.snapshot_event_seq).toBe(snapshotEventSeq);
		expect(fixed.events.every((event) => event.event_seq <= snapshotEventSeq)).toBe(
			true,
		);
		expect(fixed.events.map((event) => event.event_type)).not.toContain(
			"node_run.ready",
		);

		const current = await readTimelineEvents(db, { limit: 100 });
		expect(current.events.map((event) => event.event_seq)).toEqual(
			[...current.events.map((event) => event.event_seq)].sort(
				(left, right) => left - right,
			),
		);
		expect(current.events.some((event) => event.occurred_at === EARLY)).toBe(true);
		expect(current.events.some((event) => event.occurred_at === LATE)).toBe(true);

		const first = await readTimelineEvents(db, {
			after_event_seq: 0,
			through_event_seq: current.snapshot_event_seq,
			limit: 2,
		});
		// A later request may race with new durable facts. Every remaining page must
		// still be evaluated against the boundary captured by the first page.
		createTimelineGraph(db, "concurrent_append", EARLY);
		const second = await readTimelineEvents(db, {
			after_event_seq: first.newest_event_seq,
			through_event_seq: first.snapshot_event_seq,
			limit: 100,
		});
		expect([...first.events, ...second.events]).toEqual(current.events);
		expect(
			second.events.every(
				(event) => event.event_seq <= first.snapshot_event_seq,
			),
		).toBe(true);
		expect(first.has_older).toBe(false);
		expect(first.has_newer).toBe(true);

		const newest = await readTimelineEvents(db, {
			before_event_seq: current.snapshot_event_seq + 1,
			through_event_seq: current.snapshot_event_seq,
			limit: 1,
		});
		expect(newest.events).toEqual([current.events.at(-1)]);
		expect(newest.has_older).toBe(true);
		expect(newest.has_newer).toBe(false);

		const middle = await readTimelineEvents(db, {
			before_event_seq: current.events.at(-1)?.event_seq,
			through_event_seq: current.snapshot_event_seq,
			limit: 1,
		});
		expect(middle.events).toHaveLength(1);
		expect(middle).toMatchObject({ has_older: true, has_newer: true });

		const beyond = await readTimelineEvents(db, {
			after_event_seq: current.snapshot_event_seq + 20,
			through_event_seq: current.snapshot_event_seq,
		});
		expect(beyond).toMatchObject({ events: [], has_older: true, has_newer: false });
		expect((await readTimelineEvents(db, { limit: 999 })).limit).toBe(100);

		for (const input of [
			{ after_event_seq: -1 },
			{ before_event_seq: 1.5 },
			{ after_event_seq: Number.MAX_SAFE_INTEGER + 1 },
			{ before_event_seq: Number.MAX_SAFE_INTEGER + 1 },
			{ limit: Number.NaN },
			{ limit: 0 },
			{ through_event_seq: Number.MAX_SAFE_INTEGER },
			{ after_event_seq: 1, before_event_seq: 2 },
		]) {
			await expect(readTimelineEvents(db, input)).rejects.toBeInstanceOf(
				TimelineReadError,
			);
		}
		assertIntegrity(db);
	});

	it("caps a real production-owned page at 100 and continues without gaps or duplicates", async () => {
		const { db } = await freshDb("timeline_limit_cap");
		const graph = createGraphFixtureBuilder()
			.start()
			.end()
			.edge("start_end", "start", "end")
			.build();
		for (let index = 0; index < 51; index += 1) {
			createGraphWithSnapshot(db, {
				graph_id: `graph_cap_${index}`,
				graph_snapshot_id: `snapshot_cap_${index}`,
				graph_json: graphSnapshotDocument(graphPayloadFixture(graph)),
				created_at: EARLY,
			});
		}

		const first = await readTimelineEvents(db, {
			after_event_seq: 0,
			limit: 999,
		});
		expect({
			limit: first.limit,
			count: first.events.length,
			has_older: first.has_older,
			has_newer: first.has_newer,
		}).toEqual({ limit: 100, count: 100, has_older: false, has_newer: true });
		const second = await readTimelineEvents(db, {
			after_event_seq: first.newest_event_seq,
			through_event_seq: first.snapshot_event_seq,
			limit: 999,
		});
		const allEventSeqs = [...first.events, ...second.events].map(
			(event) => event.event_seq,
		);
		expect({
			second_count: second.events.length,
			has_older: second.has_older,
			has_newer: second.has_newer,
			unique_count: new Set(allEventSeqs).size,
			all_count: allEventSeqs.length,
		}).toEqual({
			second_count: 2,
			has_older: true,
			has_newer: false,
			unique_count: 102,
			all_count: 102,
		});
		assertIntegrity(db);
	});

	it("isolates sequential Flows and resolves direct orchestration ancestry", async () => {
		const { db } = await freshDb("timeline_flow_ancestry");
		const graph = createTimelineGraph(db, "ancestry");
		createFlowRun(db, {
			flow_run_id: "flow_a",
			graph_snapshot_id: graph.graph_snapshot_id,
			created_at: EARLY,
		});
		markFlowRunRunning(db, "flow_a", EARLY);
		terminalizeFlowRun(db, {
			flow_run_id: "flow_a",
			status: "succeeded",
			terminal_at: EARLY,
		});
		createFlowRun(db, {
			flow_run_id: "flow_b",
			graph_snapshot_id: graph.graph_snapshot_id,
			created_at: EARLY,
		});
		markFlowRunRunning(db, "flow_b", EARLY);

		for (const graphNodeId of [
			"typescript",
			"tool",
			"shell",
			"input",
			"ai_result",
			"ai",
			"output",
		]) {
			createNodeRun(db, {
				node_run_id: `node_${graphNodeId}`,
				flow_run_id: "flow_b",
				graph_node_id: graphNodeId,
				status: "ready",
				created_at: EARLY,
			});
			startNodeRun(db, `node_${graphNodeId}`, EARLY);
		}

		startTypeScriptExecution(db, {
			typescript_execution_id: "typescript_direct",
			node_run_id: "node_typescript",
			input: { secret: "must-not-be-public" },
			created_at: EARLY,
		});
		completeTypeScriptExecution(db, {
			typescript_execution_id: "typescript_direct",
			outcome: "success",
			result: { secret_result: "must-not-be-public" },
			terminal_at: EARLY,
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_direct",
			tool_id: "tool:test",
			direct: { node_run_id: "node_tool", input: { secret: true } },
			created_at: EARLY,
		});
		completeToolInvocation(db, {
			tool_invocation_id: "tool_direct",
			outcome: "success",
			result: { private: "tool-body" },
			terminal_at: EARLY,
		});
		startToolInvocation(db, {
			tool_invocation_id: "shell_launcher",
			tool_id: "tool:shell.exec",
			direct: { node_run_id: "node_shell", input: { command: "true" } },
			created_at: EARLY,
		});
		completeToolInvocation(db, {
			tool_invocation_id: "shell_launcher",
			outcome: "success",
			result: { process_ref: "shell_direct" },
			terminal_at: EARLY,
		});
		startManagedShell(db, {
			process_ref: "shell_direct",
			origin_tool_invocation_id: "shell_launcher",
			command: "secret-command",
			created_at: EARLY,
		});
		markManagedShellRunning(db, "shell_direct", { started_at: EARLY });
		const input = startInputRequest(db, {
			tool_invocation_id: "input_direct",
			direct: { node_run_id: "node_input", input: { prompt: "private" } },
			created_at: EARLY,
		});
		recordGuardFacts(db, {
			node_run_id: "node_tool",
			guard_check_id: "guard_direct",
			guard_id: "input_guard",
			outcome: "passed",
			result: { private: "guard-body" },
			policy: {
				policy_decision_id: "policy_direct",
				policy_id: "policy:test",
				outcome: "allowed",
				reason_code: "allowed",
			},
			created_at: EARLY,
		});
		publishNodeResult(db, {
			node_result_id: "result_ai",
			node_run_id: "node_ai_result",
			value: { kind: "json", value: { private: "result-body" } },
			output_node_run_id: "node_output",
			created_at: EARLY,
		});
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items").get(),
		).toEqual({ count: 0 });

		const actor = createActorConversation(db, {
			actor_id: "actor_ai",
			actor_kind: "captain",
			conversation_id: "conversation_ai",
			created_at: EARLY,
		});
		const turn = db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "item_ai",
				conversation_id: actor.conversation_id,
				item_kind: "user_input",
				text_body: "private prompt",
				created_at: EARLY,
			});
			return createTurnInTx(tx, {
				turn_id: "turn_ai",
				conversation_id: actor.conversation_id,
				input_item_id: item.item_id,
				actor_id: actor.actor_id,
				node_run_id: "node_ai",
				created_at: EARLY,
			});
		});
		startTurn(db, turn.turn_id, EARLY);
		startModelCall(db, {
			model_call_id: "model_internal",
			turn_id: turn.turn_id,
			provider_id: "provider",
			model_id: "model",
			created_at: EARLY,
		});
		completeModelCall(db, {
			model_call_id: "model_internal",
			responses: [
				{
					item_id: "tool_call_internal",
					item_kind: "tool_call",
					json_body: { private: "tool-call-body" },
				},
			],
			outcome: "success",
			terminal_at: EARLY,
		});
		startToolInvocation(db, {
			tool_invocation_id: "tool_internal",
			tool_id: "tool:internal",
			source: {
				model_call_id: "model_internal",
				tool_call_item_id: "tool_call_internal",
			},
			created_at: EARLY,
		});
		publishArtifact(db, {
			artifact_id: "artifact_internal",
			artifact_kind: "test",
			mime: "text/plain",
			bytes: new TextEncoder().encode("private artifact body"),
			links: [
				{
					conversation_item_id: "tool_call_internal",
					role: "attachment",
					ordinal: 0,
				},
			],
			created_at: EARLY,
		});

		const timelineA = await readTimelineEvents(db, {
			target: { kind: "flow_run", flow_run_id: "flow_a" },
			limit: 100,
		});
		const timelineB = await readTimelineEvents(db, {
			target: { kind: "flow_run", flow_run_id: "flow_b" },
			limit: 100,
		});
		expect(new Set(timelineA.events.map((event) => event.ancestry.flow_run_id))).toEqual(
			new Set(["flow_a"]),
		);
		expect(new Set(timelineB.events.map((event) => event.ancestry.flow_run_id))).toEqual(
			new Set(["flow_b"]),
		);
		const operationIds = timelineB.events.flatMap((event) =>
			event.subject.kind === "operation" ? [event.subject.operation_id] : [],
		);
		expect(operationIds).toEqual(
			expect.arrayContaining([
				"typescript_direct",
				"tool_direct",
				"shell_launcher",
				"shell_direct",
				input.input_request_id,
			]),
		);
		expect(operationIds).not.toContain("model_internal");
		expect(operationIds).not.toContain("tool_internal");
		const flowBEventSeqs = timelineB.events.map((event) => event.event_seq);
		expect(
			flowBEventSeqs.some(
				(eventSeq, index) =>
					index > 0 && eventSeq > (flowBEventSeqs[index - 1] ?? eventSeq) + 1,
			),
		).toBe(true);
		expect(
			timelineB.events.find(
				(event) =>
					event.subject.kind === "operation" &&
					event.subject.operation_id === "shell_direct",
			)?.ancestry,
		).toMatchObject({
			flow_run_id: "flow_b",
			node_run_id: "node_shell",
			operation_id: "shell_direct",
			operation_kind: "shell",
		});
		expect(
			timelineB.events.find(
				(event) =>
					event.subject.kind === "input_request" &&
					event.subject.subject_id === input.input_request_id,
			)?.ancestry,
		).toMatchObject({
			flow_run_id: "flow_b",
			node_run_id: "node_input",
			input_request_id: "input_direct",
		});
		expect(
			timelineB.events.find(
				(event) => event.event_type === "output_node_emission.published",
			)?.ancestry,
		).toMatchObject({
			flow_run_id: "flow_b",
			node_result_id: "result_ai",
			output_node_run_id: "node_output",
		});
		const sessionTimeline = await readTimelineEvents(db, { limit: 100 });
		expect(
			sessionTimeline.events.find(
				(event) => event.event_type === "conversation_item.artifact_linked",
			)?.ancestry,
		).toMatchObject({
			conversation_id: "conversation_ai",
			item_id: "tool_call_internal",
			artifact_id: "artifact_internal",
			artifact_role: "attachment",
		});
		expect(
			sessionTimeline.events.find(
				(event) => event.event_type === "artifact.published",
			)?.ancestry,
		).toMatchObject({ artifact_id: "artifact_internal" });
		assertIntegrity(db);
	});

	it("does not back-project later Command application into an older S", async () => {
		const { db } = await freshDb("timeline_command_snapshot");
		const graph = createTimelineGraph(db, "command");
		selectGraphSnapshot(db, graph.graph_id, graph.graph_snapshot_id, LATE);
		const submitted = submitCommand(db, {
			client_command_id: "client_run",
			command_type: "graph.run",
			graph_id: graph.graph_id,
			server_ids: { command_id: "command_run" },
			now: EARLY,
		});
		expect(submitted).toMatchObject({
			kind: "accepted",
			command: { status: "queued" },
		});
		const beforeApply = await readLatestEventSeq(db);
		applyQueuedCommand(
			db,
			"command_run",
			{ flow_run_id: "flow_from_command" },
			EARLY,
		);

		const oldPage = await readTimelineEvents(db, {
			through_event_seq: beforeApply,
			limit: 100,
		});
		const oldAccepted = oldPage.events.find(
			(event) =>
				event.event_type === "command.accepted" &&
				event.subject.kind === "command" &&
				event.subject.subject_id === "command_run",
		);
		expect(oldAccepted?.ancestry).toMatchObject({
			graph_id: graph.graph_id,
			command_id: "command_run",
		});
		expect(oldAccepted?.ancestry.flow_run_id).toBeUndefined();
		expect(
			oldPage.events.find((event) => event.event_type === "graph.created")
				?.ancestry,
		).toMatchObject({
			graph_id: graph.graph_id,
			graph_snapshot_id: graph.graph_snapshot_id,
		});
		expect(
			oldPage.events.find(
				(event) => event.event_type === "graph.snapshot_selected",
			)?.ancestry,
		).toMatchObject({
			graph_id: graph.graph_id,
			graph_snapshot_id: graph.graph_snapshot_id,
		});
		await expect(
			readTimelineEvents(db, {
				target: { kind: "flow_run", flow_run_id: "flow_from_command" },
				through_event_seq: beforeApply,
			}),
		).rejects.toMatchObject({ code: "timeline_flow_run_not_found" });

		const current = await readTimelineEvents(db, {
			target: { kind: "flow_run", flow_run_id: "flow_from_command" },
			limit: 100,
		});
		expect(current.events.map((event) => event.event_type)).toEqual(
			expect.arrayContaining([
				"command.accepted",
				"flow_run.created",
				"command.applied",
			]),
		);
		expect(
			current.events.filter((event) => event.subject.kind === "command"),
		).toEqual([
			expect.objectContaining({
				ancestry: expect.objectContaining({ flow_run_id: "flow_from_command" }),
			}),
			expect.objectContaining({
				ancestry: expect.objectContaining({ flow_run_id: "flow_from_command" }),
			}),
		]);
		assertIntegrity(db);
	});

	it("keeps Command targets distinct from fresh result owners", async () => {

		const restartFixture = await freshDb("timeline_command_restart");
		const restart = createFailedAINode(restartFixture.db, "restart");
		submitCommand(restartFixture.db, {
			client_command_id: "client_restart",
			command_type: "flow.restart",
			flow_run_id: restart.flowRunId,
			server_ids: {
				command_id: "command_restart",
				flow_run_id: "flow_restart_fresh",
			},
			now: EARLY,
		});
		const oldFlowTimeline = await readTimelineEvents(restartFixture.db, {
			target: { kind: "flow_run", flow_run_id: restart.flowRunId },
			limit: 100,
		});
		const restartCommands = oldFlowTimeline.events.filter(
			(event) =>
				event.subject.kind === "command" &&
				event.subject.subject_id === "command_restart",
		);
		expect(restartCommands).toHaveLength(1);
		expect(restartCommands.map((event) => event.ancestry)).toEqual([
			expect.objectContaining({
				flow_run_id: restart.flowRunId,
				result_flow_run_id: "flow_restart_fresh",
			}),
		]);
		const freshFlowTimeline = await readTimelineEvents(restartFixture.db, {
			target: { kind: "flow_run", flow_run_id: "flow_restart_fresh" },
			limit: 100,
		});
		expect(
			freshFlowTimeline.events.some(
				(event) =>
					event.subject.kind === "command" &&
						event.subject.subject_id === "command_restart",
			),
		).toBe(false);

		const retryFixture = await freshDb("timeline_command_turn_retry");
		const retryOwner = createActorConversation(retryFixture.db, {
			actor_id: "actor_retry",
			actor_kind: "captain",
			conversation_id: "conversation_retry",
			created_at: EARLY,
		});
		const retryTurn = retryFixture.db.transaction((tx) => {
			const item = appendAcceptedItemInTx(tx, {
				item_id: "item_retry",
				conversation_id: retryOwner.conversation_id,
				item_kind: "user_input",
				text_body: "retry me",
				created_at: EARLY,
			});
			return createTurnInTx(tx, {
				turn_id: "turn_retry_old",
				conversation_id: retryOwner.conversation_id,
				input_item_id: item.item_id,
				actor_id: retryOwner.actor_id,
				created_at: EARLY,
			});
		});
		startTurn(retryFixture.db, retryTurn.turn_id, EARLY);
		startModelCall(retryFixture.db, {
			model_call_id: "model_retry_unknown",
			turn_id: retryTurn.turn_id,
			provider_id: "provider",
			model_id: "model",
			created_at: EARLY,
		});
		retryFixture.db.transaction((tx) =>
			transitionOperationRunningInTx(tx, "model_retry_unknown", EARLY),
		);
		completeModelCall(retryFixture.db, {
			model_call_id: "model_retry_unknown",
			operation_status: "crashed",
			outcome: "unknown",
			terminal_at: EARLY,
		});
		interruptSettledTurnForRecovery(retryFixture.db, {
			turn_id: retryTurn.turn_id,
			terminal_at: EARLY,
		});
		submitCommand(retryFixture.db, {
			client_command_id: "client_turn_retry",
			command_type: "turn.retry_interrupted",
			conversation_id: retryOwner.conversation_id,
			turn_id: retryTurn.turn_id,
			server_ids: {
				command_id: "command_turn_retry",
				turn_id: "turn_retry_fresh",
			},
			now: EARLY,
		});
		const retryTimeline = await readTimelineEvents(retryFixture.db, {
			limit: 100,
		});
		expect(
			retryTimeline.events
				.filter(
					(event) =>
						(event.subject.kind === "command" &&
							event.subject.subject_id === "command_turn_retry") ||
						event.event_type === "turn.interrupted_retried",
				)
				.map((event) => ({
					event_type: event.event_type,
					turn_id: event.ancestry.turn_id,
					result_turn_id: event.ancestry.result_turn_id,
				})),
		).toEqual([
			{
				event_type: "turn.interrupted_retried",
				turn_id: "turn_retry_old",
				result_turn_id: "turn_retry_fresh",
			},
			{
				event_type: "command.applied",
				turn_id: "turn_retry_old",
				result_turn_id: "turn_retry_fresh",
			},
		]);

		for (const handle of [
			restartFixture.db,
			retryFixture.db,
		]) {
			assertIntegrity(handle);
		}
	});

	it("reopens the physical database with the same durable page", async () => {
		const fixture = await freshDb("timeline_reopen");
		const graph = createTimelineGraph(fixture.db, "reopen");
		createFlowRun(fixture.db, {
			flow_run_id: "flow_reopen",
			graph_snapshot_id: graph.graph_snapshot_id,
			created_at: EARLY,
		});
		const before = await readTimelineEvents(fixture.db, { limit: 100 });
		await closeSessionDb(fixture.db);
		handles.delete(fixture.db);
		const reopened = await openSessionDb({
			session_id: fixture.sessionId,
			project_root: fixture.root,
			state_dir: fixture.root,
		});
		handles.add(reopened.db);
		const after = await readTimelineEvents(reopened.db, {
			through_event_seq: before.snapshot_event_seq,
			limit: 100,
		});
		expect(after).toEqual(before);
		assertIntegrity(reopened.db);
	});
});

async function freshDb(name: string): Promise<{
	db: SessionDbHandle;
	root: string;
	sessionId: string;
}> {
	const root = mkdtempSync(join(tmpdir(), "nimblings-phase4c-timeline-"));
	const sessionId = `phase4c_${name}`;
	roots.push(root);
	const opened = await openSessionDb({
		session_id: sessionId,
		project_root: root,
		state_dir: root,
	});
	handles.add(opened.db);
	return { db: opened.db, root, sessionId };
}

function createTimelineGraph(
	db: SessionDbHandle,
	suffix: string,
	createdAt = LATE,
): { graph_id: string; graph_snapshot_id: string } {
	const graph = createGraphFixtureBuilder()
		.start()
		.typeScriptNode("typescript", { label: "TypeScript" })
		.toolNode("tool", {
			tool_name: "tool:test",
			label: "Tool",
			input_guard: {
				expression: {
					kind: "check",
					checker: {
						kind: "not_null",
						input: { kind: "control_handoff" },
					},
				},
			},
			ability_request: { id: "policy:test" },
		})
		.shellNode("shell", { label: "Shell", command: "true" })
		.inputNode("input", { label: "Input" })
		.aiNode("ai_result", {
			label: "AI result",
			initial_prompt: "Produce result",
			context_mode: "fresh",
		})
		.aiNode("ai", {
			label: "AI",
			initial_prompt: "Work",
			context_mode: "fresh",
		})
		.outputNode("output", { label: "Output" })
		.end()
		.edge("edge_start_typescript", "start", "typescript")
		.edge("edge_typescript_tool", "typescript", "tool")
		.edge("edge_tool_shell", "tool", "shell")
		.edge("edge_shell_input", "shell", "input")
		.edge("edge_input_ai_result", "input", "ai_result")
		.edge("edge_ai_result_ai", "ai_result", "ai")
		.edge("edge_ai_output", "ai", "output")
		.edge("edge_output_end", "output", "end")
		.build();
	return createGraphWithSnapshot(db, {
		graph_id: `graph_${suffix}`,
		graph_snapshot_id: `snapshot_${suffix}`,
		graph_json: graphSnapshotDocument(graphPayloadFixture(graph)),
		created_at: createdAt,
	});
}

function createFailedAINode(
	db: SessionDbHandle,
	suffix: string,
): { flowRunId: string; nodeRunId: string } {
	const graph = createTimelineGraph(db, `failed_${suffix}`, EARLY);
	const flowRunId = `flow_${suffix}_old`;
	const nodeRunId = `node_${suffix}_old`;
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: graph.graph_snapshot_id,
		created_at: EARLY,
	});
	markFlowRunRunning(db, flowRunId, EARLY);
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "ai",
		status: "ready",
		created_at: EARLY,
	});
	startNodeRun(db, nodeRunId, EARLY);
	const owner = createActorConversation(db, {
		actor_id: `actor_${suffix}`,
		actor_kind: "teammate",
		teammate_id: `teammate_${suffix}`,
		conversation_id: `conversation_${suffix}`,
		created_at: EARLY,
	});
	const turn = db.transaction((tx) => {
		const item = appendAcceptedItemInTx(tx, {
			item_id: `item_${suffix}_old`,
			conversation_id: owner.conversation_id,
			item_kind: "user_input",
			text_body: "recover",
			created_at: EARLY,
		});
		return createTurnInTx(tx, {
			turn_id: `turn_${suffix}_old`,
			conversation_id: owner.conversation_id,
			input_item_id: item.item_id,
			actor_id: owner.actor_id,
			node_run_id: nodeRunId,
			execution_teammate_id: `teammate_${suffix}`,
			created_at: EARLY,
		});
	});
	startTurn(db, turn.turn_id, EARLY);
	failRuntimeException(db, {
		flow_run_id: flowRunId,
		turn_id: turn.turn_id,
		node_run_id: nodeRunId,
		error: { code: "expected_failure" },
		terminal_at: EARLY,
	});
	return { flowRunId: flowRunId, nodeRunId };
}

function rawTimelineRow(
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		event_seq: 9,
		event_type: "node_run.ready",
		occurred_at: EARLY,
		operation_id: null,
		caused_by_event_seq: 4,
		subject_kind: "node_run",
		subject_id: "node_1",
		payload_json: "{}",
		...overrides,
	};
}

function assertIntegrity(db: SessionDbHandle): void {
	expect(db.sqlite.prepare("PRAGMA integrity_check").get()).toEqual({
		integrity_check: "ok",
	});
	expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}
