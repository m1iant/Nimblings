import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import {
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
} from "../../../../../server";
import { admitCaptainUserMessageCommand } from "../../../../../server/captain/captainQueueAuthority";
import { resolveDefaultProductModelRuntimeConfig } from "../../../../../config";
import { CONTEXT_CHECKPOINT_PREAMBLE } from "../../../../../turnLoop";
import {
	type AdapterStreamInput,
	type ModelCallPersistenceEvent,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../../model";
import {
	FakeProviderAdapter,
	type FakeProviderScript,
} from "../../../../support/fakes/modelProviderFake";
import {
	applyQueuedCommand,
	closeSessionDb,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	openSessionDb,
	type SessionDbHandle,
	type StorageTransaction,
	startTurn,
	submitCommand,
} from "../../../../../storage";
import {
	createFileSystemToolHandlers,
	FILE_WRITE_TOOL_ID,
	type ToolInvocationPersistenceEvent,
} from "../../../../../tools";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";

const openHandles = new Set<SessionDbHandle>();
const ownedRoots = new Set<string>();
const openContexts = new Set<ReturnType<typeof createProviderBackedCaptainGraphGeneratorAppServerContext>>();
const gatedAdapters = new Set<GatedInspectingFakeAdapter>();

afterEach(async () => {
	for (const adapter of gatedAdapters) {
		adapter.release();
		adapter.releaseSecond();
	}
	gatedAdapters.clear();
	for (const handle of [...openHandles]) {
		await closeTracked(handle);
	}
	for (const root of [...ownedRoots]) {
		ownedRoots.delete(root);
		rmSync(root, { recursive: true, force: true });
	}
});

describe("Phase 2B normalized Captain write vertical", () => {
	it("runs Hello through Command, Turn, ModelCall, assistant Item, and exact Events", async () => {
		const fixture = await freshFixture("hello");
		const adapter = new InspectingFakeAdapter("phase2b-hello", [
			{
				script_id: "hello",
				match: { contains_text: "Hello" },
				events: [{ kind: "text_delta", text: "Hello" }],
			},
		]);
		const context = await captainContext(fixture.db, adapter, "hello");
		const eventFloor = latestEventSeq(fixture.db);

		const response = await submit(context, "client_phase2b_hello", "Hello");

		expect(response.body).toMatchObject({ status: "completed" });
		expect(adapter.requests).toHaveLength(1);
		expect(currentUserText(requiredRequest(adapter, 0))).toBe("Hello");
		const command = one<{
			command_id: string;
			input_item_id: string;
			status: string;
			applied_turn_id: string;
		}>(
			fixture.db,
			"SELECT command_id, input_item_id, status, applied_turn_id FROM commands WHERE client_command_id=?",
			"client_phase2b_hello",
		);
		expect(command.status).toBe("applied");
		expect(
			one(
				fixture.db,
				`SELECT item_id, conversation_id, item_kind, text_body, producer_turn_id
				 FROM conversation_items WHERE item_id=?`,
				command.input_item_id,
			),
		).toEqual({
			item_id: command.input_item_id,
			conversation_id: "conversation_captain",
			item_kind: "user_input",
			text_body: "Hello",
			producer_turn_id: null,
		});
		const turn = one<{
			turn_id: string;
			conversation_id: string;
			input_item_id: string;
			actor_id: string;
			status: string;
		}>(
			fixture.db,
			"SELECT turn_id, conversation_id, input_item_id, actor_id, status FROM turns WHERE turn_id=?",
			command.applied_turn_id,
		);
		expect(turn).toEqual({
			turn_id: command.applied_turn_id,
			conversation_id: "conversation_captain",
			input_item_id: command.input_item_id,
			actor_id: "actor_captain",
			status: "completed",
		});
		const call = one<{
			model_call_id: string;
			operation_id: string;
			operation_status: string;
			outcome: string;
			response_first_item_id: string;
			response_last_item_id: string;
		}>(
			fixture.db,
			`SELECT call.model_call_id, operation.operation_id,
			        operation.operation_status, operation.outcome,
			        call.response_first_item_id, call.response_last_item_id
			 FROM model_calls call
			 JOIN operations operation ON operation.operation_id=call.model_call_id
			 WHERE call.turn_id=?`,
			turn.turn_id,
		);
		expect(call.operation_id).toBe(call.model_call_id);
		expect(call.operation_status).toBe("finished");
		expect(call.outcome).toBe("success");
		expect(call.response_first_item_id).toBe(call.response_last_item_id);
		expect(
			one(
				fixture.db,
				"SELECT item_kind, text_body, producer_turn_id FROM conversation_items WHERE item_id=?",
				call.response_last_item_id,
			),
		).toEqual({
			item_kind: "assistant_output",
			text_body: "Hello",
			producer_turn_id: turn.turn_id,
		});
		expect(phase2bExecutionEventTypesAfter(fixture.db, eventFloor)).toEqual([
			"command.accepted",
			"turn.ready",
			"command.applied",
			"turn.running",
			"operation.starting",
			"operation.running",
			"model_call.progress",
			"model_call.progress",
			"operation.terminal",
			"turn.terminal",
		]);
		expect(
			all<{
				event_type: string;
				subject_kind: string;
				subject_id: string;
				operation_id: string | null;
			}>(
				fixture.db,
				`SELECT event_type, subject_kind, subject_id, operation_id
				 FROM events
				 WHERE event_seq>? AND event_type<>'conversation_item.published'
				 ORDER BY event_seq`,
				eventFloor,
			).map((event) => [
				event.event_type,
				event.subject_kind,
				event.subject_id,
				event.operation_id,
			]),
		).toEqual([
			["command.accepted", "command", command.command_id, null],
			["turn.ready", "turn", turn.turn_id, null],
			["command.applied", "command", command.command_id, null],
			["turn.running", "turn", turn.turn_id, null],
			["operation.starting", null, null, call.operation_id],
			["operation.running", null, null, call.operation_id],
			["model_call.progress", null, null, call.operation_id],
			["model_call.progress", null, null, call.operation_id],
			["operation.terminal", null, null, call.operation_id],
			["turn.terminal", "turn", turn.turn_id, null],
		]);
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("reuses the exact final ModelCall range for a multipart assistant response", async () => {
		const fixture = await freshFixture("multipart-assistant");
		const adapter = new InspectingFakeAdapter("phase2b-multipart", [
			{
				script_id: "multipart",
				match: { contains_text: "MULTI_PART" },
				events: [
					{
						kind: "completed",
						response_patch: {
							assistant_text: "Hello multipart",
							output_parts: [
								{ kind: "assistant_text", text: "Hello " },
								{ kind: "assistant_text", text: "multipart" },
							],
						},
					},
				],
			},
		]);
		const context = await captainContext(
			fixture.db,
			adapter,
			"multipart-assistant",
		);

		expect(
			(await submit(context, "client_phase2b_multipart", "MULTI_PART")).body,
		).toMatchObject({ status: "completed" });
		const turn = one<{ turn_id: string }>(
			fixture.db,
			"SELECT turn_id FROM turns",
		);
		expect(
			all<{ item_id: string; text_body: string }>(
				fixture.db,
				`SELECT item_id, text_body FROM conversation_items
				 WHERE producer_turn_id=? AND item_kind='assistant_output'
				 ORDER BY item_ordinal`,
				turn.turn_id,
			).map((item) => item.text_body),
		).toEqual(["Hello ", "multipart"]);
		expect(
			count(
				fixture.db,
				"SELECT COUNT(*) AS count FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'",
				turn.turn_id,
			),
		).toBe(2);
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("publishes exact provider debug Artifacts on their live Model Operations", async () => {
		const fixture = await freshFixture("model-debug-artifacts");
		const adapter = new DebugInspectingFakeAdapter("phase2b-model-debug", [
			{
				script_id: "debug-error",
				match: { contains_text: "Debug error" },
				events: [
					{
						kind: "failed",
						error: {
							code: "provider_unavailable",
							message: "Debug provider failure.",
							retryable: false,
						},
					},
				],
			},
			{
				script_id: "debug-success",
				match: { contains_text: "Debug success" },
				events: [{ kind: "text_delta", text: "Debug captured." }],
			},
		]);
		const context = await captainContext(
			fixture.db,
			adapter,
			"model-debug-artifacts",
			{ persistRawModelPayloads: true },
		);

		expect(
			(await submit(context, "client_phase2b_debug_success", "Debug success."))
				.body,
		).toMatchObject({ status: "completed" });
		expect(
			(await submit(context, "client_phase2b_debug_error", "Debug error."))
				.body,
		).toMatchObject({ status: "failed" });

		const links = all<{
			role: string;
			operation_id: string;
			conversation_item_id: string | null;
			node_result_id: string | null;
			operation_kind: string;
			artifact_kind: string;
		}>(
			fixture.db,
			`SELECT link.role, link.operation_id, link.conversation_item_id,
			        link.node_result_id, operation.operation_kind, artifact.artifact_kind
			 FROM artifact_links link
			 JOIN operations operation ON operation.operation_id=link.operation_id
			 JOIN artifacts artifact ON artifact.artifact_id=link.artifact_id
			 ORDER BY link.role, link.operation_id`,
		);
		expect(links.map((link) => link.role)).toEqual([
			"model.provider.error",
			"model.provider.request",
			"model.provider.request",
			"model.provider.response",
		]);
		for (const link of links) {
			expect(link.operation_id).toMatch(/^model_call_/);
			expect(link.operation_kind).toBe("model");
			expect(link.conversation_item_id).toBeNull();
			expect(link.node_result_id).toBeNull();
			expect(link.artifact_kind).toBe(link.role);
		}
		expect(count(fixture.db, "SELECT COUNT(*) AS count FROM artifacts")).toBe(
			4,
		);
		expect(count(fixture.db, "SELECT COUNT(*) AS count FROM model_calls")).toBe(
			2,
		);
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("runs the real registered file-write Tool and preserves its diff Artifact roles", async () => {
		const fixture = await freshFixture("file-write");
		const filePath = join(fixture.root, "hello.txt");
		writeFileSync(filePath, "x".repeat(2 * 1024 * 1024), "utf8");
		const content = "Hello Nimblings";
		const userText =
			`Create hello.txt containing ${content}. Tell me where you wrote it when finished.`;
		const adapter = new InspectingFakeAdapter("phase2b-file", [
			{
				script_id: "file-followup",
				match: { contains_text: `Wrote ${Buffer.byteLength(content, "utf8")} byte(s)` },
				events: [
					{
						kind: "text_delta",
						text: `Written to ${filePath}`,
					},
				],
			},
			{
				script_id: "file-call",
				match: { contains_text: userText },
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "provider_file_call_phase2b",
							tool_id: FILE_WRITE_TOOL_ID,
							arguments_json: {
								path: "hello.txt",
								content,
								overwrite: true,
							},
						},
					},
				],
			},
		]);
		const context = await captainContext(fixture.db, adapter, "file-write");
		const eventFloor = latestEventSeq(fixture.db);

		const response = await submit(
			context,
			"client_phase2b_file_write",
			userText,
		);

		expect(response.body).toMatchObject({ status: "completed" });
		expect(readFileSync(filePath, "utf8")).toBe(content);
		expect(adapter.requests).toHaveLength(2);
		expect(currentUserText(requiredRequest(adapter, 0))).toBe(userText);
		expect(adapter.requests[0]?.tools?.map((tool) => tool.id)).toContain(
			FILE_WRITE_TOOL_ID,
		);
		const followup = adapter.requests[1]?.input.find(
			(item) => item.kind === "tool_result",
		);
		expect(followup?.text).toContain(filePath);
		expect(followup?.tool_result?.toolId).toBe(FILE_WRITE_TOOL_ID);
		const tool = one<{
			tool_invocation_id: string;
			operation_id: string;
			operation_status: string;
			outcome: string;
			source_model_call_id: string;
			source_tool_call_item_id: string;
			result_item_id: string;
		}>(
			fixture.db,
			`SELECT tool.tool_invocation_id, operation.operation_id,
			        operation.operation_status, operation.outcome,
			        tool.source_model_call_id, tool.source_tool_call_item_id,
			        tool.result_item_id
			 FROM tool_invocations tool
			 JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			 WHERE tool.tool_id=?`,
			FILE_WRITE_TOOL_ID,
		);
		expect(tool.operation_id).toBe(tool.tool_invocation_id);
		expect(tool.operation_status).toBe("finished");
		expect(tool.outcome).toBe("success");
		const sourceItem = one<{ item_kind: string; json_body: string }>(
			fixture.db,
			"SELECT item_kind, json_body FROM conversation_items WHERE item_id=?",
			tool.source_tool_call_item_id,
		);
		expect(sourceItem.item_kind).toBe("tool_call");
		expect(JSON.parse(sourceItem.json_body)).toMatchObject({
			model_tool_call_id: "provider_file_call_phase2b",
			tool_id: FILE_WRITE_TOOL_ID,
			arguments_json: { path: "hello.txt", content },
		});
		expect(
			one(
				fixture.db,
				"SELECT item_kind FROM conversation_items WHERE item_id=?",
				tool.result_item_id,
			),
		).toEqual({ item_kind: "tool_result" });
		expect(
			all<{ role: string }>(
				fixture.db,
				"SELECT role FROM artifact_links WHERE operation_id=? ORDER BY role",
				tool.operation_id,
			).map((row) => row.role),
		).toEqual(["tool.file.write.diff", "tool.result.artifact"]);
		expect(count(fixture.db, "SELECT COUNT(*) AS count FROM model_calls")).toBe(
			2,
		);
		expect(
			count(fixture.db, "SELECT COUNT(*) AS count FROM tool_invocations"),
		).toBe(1);
		expect(phase2bExecutionEventTypesAfter(fixture.db, eventFloor)).toEqual([
			"command.accepted",
			"turn.ready",
			"command.applied",
			"turn.running",
			"operation.starting",
			"operation.running",
			"model_call.progress",
			"model_call.progress",
			"operation.terminal",
			"operation.starting",
			"turn.waiting",
			"operation.running",
			"artifact.published",
			"operation.terminal",
			"turn.ready",
			"turn.running",
			"operation.starting",
			"operation.running",
			"model_call.progress",
			"model_call.progress",
			"operation.terminal",
			"turn.terminal",
		]);
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("retries Tool terminal contention through the composed Captain production persistence", async () => {
		const fixture = await freshFixture("composed-tool-terminal-retry");
		const filePath = join(fixture.root, "once.txt");
		const baseImmediate = fixture.db.transactionImmediate;
		if (!baseImmediate) {
			throw new Error("Fresh Phase 2B storage must expose BEGIN IMMEDIATE.");
		}
		let terminalAttempts = 0;
			const flakyDb: SessionDbHandle = {
				sqlite: fixture.db.sqlite,
				session: fixture.db.session,
			close: () => fixture.db.close(),
			transaction: <T>(fn: (tx: StorageTransaction) => T) =>
				fixture.db.transaction(fn),
			transactionImmediate: <T>(fn: (tx: StorageTransaction) => T) => {
				const liveTool = count(
					fixture.db,
					`SELECT COUNT(*) AS count
					 FROM tool_invocations tool
					 JOIN operations operation
					   ON operation.operation_id=tool.tool_invocation_id
					 WHERE operation.operation_status='running'`,
				);
				if (
					liveTool === 1 &&
					existsSync(filePath) &&
					readFileSync(filePath, "utf8") === "ONCE"
				) {
					terminalAttempts += 1;
					if (terminalAttempts <= 2) {
						throw Object.assign(new Error("injected composed terminal busy"), {
							code: "SQLITE_BUSY",
						});
					}
				}
				return baseImmediate(fn);
			},
		};
		const adapter = new InspectingFakeAdapter("phase2b-composed-retry", [
			{
				script_id: "composed-retry-followup",
				match: { contains_text: "Wrote 4 byte(s)" },
				events: [{ kind: "text_delta", text: "The file was written once." }],
			},
			{
				script_id: "composed-retry-tool",
				match: { contains_text: "WRITE_ONCE" },
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "provider_file_once_phase2b",
							tool_id: FILE_WRITE_TOOL_ID,
							arguments_json: {
								path: "once.txt",
								content: "ONCE",
								overwrite: false,
							},
						},
					},
				],
			},
		]);
		const context = await captainContext(
			flakyDb,
			adapter,
			"composed-tool-terminal-retry",
		);

		expect(
			(
				await submit(
					context,
					"client_phase2b_composed_tool_retry",
					"WRITE_ONCE",
				)
			).body,
		).toMatchObject({ status: "completed" });
		expect(terminalAttempts).toBe(3);
		expect(readFileSync(filePath, "utf8")).toBe("ONCE");
		expect(adapter.requests).toHaveLength(2);
		expect(
			requiredRequest(adapter, 1).input.find(
				(item) => item.kind === "tool_result",
			)?.text,
		).toContain("once.txt");
		const tool = one<{ tool_invocation_id: string }>(
			fixture.db,
			"SELECT tool_invocation_id FROM tool_invocations",
		);
		expect(
			count(fixture.db, "SELECT COUNT(*) AS count FROM tool_invocations"),
		).toBe(1);
		expect(
			count(
				fixture.db,
				"SELECT COUNT(*) AS count FROM events WHERE event_type='operation.terminal' AND operation_id=?",
				tool.tool_invocation_id,
			),
		).toBe(1);
		expect(one(fixture.db, "SELECT status FROM turns")).toEqual({
			status: "completed",
		});
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("settles provider and real Tool ordinary failures without fake success facts", async () => {
		const providerFixture = await freshFixture("provider-failure");
		const providerAdapter = new InspectingFakeAdapter("phase2b-provider-fail", [
			{
				script_id: "provider-failure",
				events: [
					{
						kind: "failed",
						error: {
							code: "provider_unavailable",
							message: "Deterministic provider failure.",
							retryable: false,
						},
					},
				],
			},
		]);
		const providerContext = await captainContext(
			providerFixture.db,
			providerAdapter,
			"provider-failure",
		);
		const providerEventFloor = latestEventSeq(providerFixture.db);
		expect(
			(
				await submit(
					providerContext,
					"client_phase2b_provider_fail",
					"Fail once.",
				)
			).body,
		).toMatchObject({ status: "failed" });
		expect(
			one(
				providerFixture.db,
				`SELECT operation.operation_status, operation.outcome, call.error_json,
				        call.response_first_item_id, call.response_last_item_id
				 FROM model_calls call
				 JOIN operations operation ON operation.operation_id=call.model_call_id`,
			),
		).toMatchObject({
			operation_status: "finished",
			outcome: "failure",
			response_first_item_id: null,
			response_last_item_id: null,
		});
		expect(one(providerFixture.db, "SELECT status FROM turns")).toEqual({
			status: "failed",
		});
		expect(
			count(
				providerFixture.db,
				"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='tool_result'",
			),
		).toBe(0);
		expect(
			phase2bExecutionEventTypesAfter(providerFixture.db, providerEventFloor),
		).toEqual([
			"command.accepted",
			"turn.ready",
			"command.applied",
			"turn.running",
			"operation.starting",
			"operation.running",
			"model_call.progress",
			"operation.terminal",
			"turn.terminal",
		]);
		assertNoOrphans(providerFixture.db);
		assertPhysicalIntegrity(providerFixture.db);

		const toolFixture = await freshFixture("tool-failure");
		const filePath = join(toolFixture.root, "exists.txt");
		writeFileSync(filePath, "original", "utf8");
		const toolAdapter = new InspectingFakeAdapter("phase2b-tool-fail", [
			{
				script_id: "tool-failure-followup",
				match: { contains_text: "File already exists" },
				events: [{ kind: "text_delta", text: "The file was not overwritten." }],
			},
			{
				script_id: "tool-failure-call",
				match: { contains_text: "Do not overwrite" },
				events: [
					{
						kind: "tool_call_completed",
						tool_call: {
							tool_call_id: "provider_file_failure_phase2b",
							tool_id: FILE_WRITE_TOOL_ID,
							arguments_json: {
								path: "exists.txt",
								content: "replacement",
								overwrite: false,
							},
						},
					},
				],
			},
		]);
		const toolContext = await captainContext(
			toolFixture.db,
			toolAdapter,
			"tool-failure",
		);
		const toolEventFloor = latestEventSeq(toolFixture.db);
		expect(
			(
				await submit(
					toolContext,
					"client_phase2b_tool_fail",
					"Do not overwrite.",
				)
			).body,
		).toMatchObject({ status: "completed" });
		expect(readFileSync(filePath, "utf8")).toBe("original");
		expect(
			one(
				toolFixture.db,
				`SELECT operation.operation_status, operation.outcome,
				        tool.error_json, tool.result_item_id
				 FROM tool_invocations tool
				 JOIN operations operation ON operation.operation_id=tool.tool_invocation_id`,
			),
		).toMatchObject({
			operation_status: "finished",
			outcome: "failure",
		});
		expect(
			count(toolFixture.db, "SELECT COUNT(*) AS count FROM artifacts"),
		).toBe(0);
		expect(
			phase2bExecutionEventTypesAfter(toolFixture.db, toolEventFloor),
		).toEqual([
			"command.accepted",
			"turn.ready",
			"command.applied",
			"turn.running",
			"operation.starting",
			"operation.running",
			"model_call.progress",
			"model_call.progress",
			"operation.terminal",
			"operation.starting",
			"turn.waiting",
			"operation.running",
			"operation.terminal",
			"turn.ready",
			"turn.running",
			"operation.starting",
			"operation.running",
			"model_call.progress",
			"model_call.progress",
			"operation.terminal",
			"turn.terminal",
		]);
		assertNoOrphans(toolFixture.db);
		assertPhysicalIntegrity(toolFixture.db);
	});

	it("leaves a failed Captain input that no model answered out of the next real request", async () => {
		const fixture = await freshFixture("completed-only-history");
		const adapter = new InspectingFakeAdapter("phase2b-completed-only", [
			{
				script_id: "second-succeeds",
				match: { contains_text: "SECOND_OK" },
				events: [{ kind: "text_delta", text: "SECOND_OK_REPLY" }],
			},
			{
				script_id: "first-fails",
				match: { contains_text: "FIRST_FAIL" },
				events: [
					{
						kind: "failed",
						error: {
							code: "provider_bad_request",
							message: "intentional first failure",
							retryable: false,
						},
					},
				],
			},
		]);
		const context = await captainContext(
			fixture.db,
			adapter,
			"completed-only-history",
		);

		expect(
			(await submit(context, "client_phase2b_first_fail", "FIRST_FAIL")).body,
		).toMatchObject({ status: "failed" });
		expect(
			(await submit(context, "client_phase2b_second_ok", "SECOND_OK")).body,
		).toMatchObject({ status: "completed" });

		expect(adapter.requests).toHaveLength(2);
		const second = requiredRequest(adapter, 1);
		expect(
			second.input
				.filter((item) => item.layer === "owning_actor_history")
				.map((item) => [item.title, item.text]),
		).toEqual([
			// FIRST_FAIL never reached a model answer; carrying it would repeat whatever made it fail.
			["Current user message", "SECOND_OK"],
		]);
		expect(JSON.stringify(second)).not.toContain("FIRST_FAIL");
		expect(
			all<{ status: string }>(
				fixture.db,
				"SELECT status FROM turns ORDER BY turn_ordinal",
			),
		).toEqual([{ status: "failed" }, { status: "completed" }]);
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("settles final failure against its exact ModelCall, keeps its checkpoint, and leaves its unanswered message out", async () => {
		const fixture = await freshFixture("failed-compaction-owner");
		const adapter = new InspectingFakeAdapter("phase2b-failed-compaction", [
			{
				script_id: "compaction-output",
				match: { contains_text: "write a continuation checkpoint of this conversation" },
				events: [{ kind: "text_delta", text: "CHECKPOINT_ONLY_TEXT" }],
			},
			{
				script_id: "final-model-fails",
				match: { contains_text: "COMPACTION_FAIL" },
				events: [
					{
						kind: "failed",
						error: {
							code: "provider_bad_request",
							message: "FINAL_MODEL_FAILED",
							retryable: false,
						},
					},
				],
			},
			{
				script_id: "base-turn",
				match: { contains_text: "COMPACTION_BASE" },
				events: [{ kind: "text_delta", text: "BASE_REPLY" }],
			},
		]);
		const context = await captainContext(
			fixture.db,
			adapter,
			"failed-compaction-owner",
			{ contextCompactionThresholdTokens: 1 },
		);

		expect(
			(
				await submit(
					context,
					"client_phase2b_compaction_base",
					"COMPACTION_BASE",
				)
			).body,
		).toMatchObject({ status: "completed" });
		expect(
			(
				await submit(
					context,
					"client_phase2b_compaction_fail",
					"COMPACTION_FAIL",
				)
			).body,
		).toMatchObject({ status: "failed" });
		expect(adapter.requests).toHaveLength(3);

		const failedTurn = one<{ turn_id: string; status: string }>(
			fixture.db,
			"SELECT turn_id, status FROM turns WHERE turn_ordinal=2",
		);
		expect(failedTurn.status).toBe("failed");
		expect(
			all<{
				operation_status: string;
				outcome: string;
				response_first_item_id: string | null;
			}>(
				fixture.db,
				`SELECT operation.operation_status, operation.outcome,
				        call.response_first_item_id
				 FROM model_calls call
				 JOIN operations operation ON operation.operation_id=call.model_call_id
				 WHERE call.turn_id=? ORDER BY call.call_ordinal`,
				failedTurn.turn_id,
			),
		).toEqual([
			{
				operation_status: "finished",
				outcome: "success",
				response_first_item_id: expect.any(String),
			},
			{
				operation_status: "finished",
				outcome: "failure",
				response_first_item_id: null,
			},
		]);
		const produced = all<{
			item_kind: string;
			text_body: string | null;
			json_body: string | null;
		}>(
			fixture.db,
			// Project-instruction baselines are context the conversation was given, not produced output.
			`SELECT item_kind, text_body, json_body
			 FROM conversation_items WHERE producer_turn_id=? AND json_extract(json_body,'$.context_kind') IS NULL ORDER BY item_ordinal`,
			failedTurn.turn_id,
		);
		expect(produced.map((item) => [item.item_kind, item.text_body])).toEqual([
			["assistant_output", "CHECKPOINT_ONLY_TEXT"],
			["system", null],
		]);
		expect(JSON.parse(produced[1]?.json_body ?? "null")).toMatchObject({
			checkpoint_kind: "contextCheckpoint",
		});

		const laterAdapter = new InspectingFakeAdapter(
			"phase2b-after-failed-compaction",
			[
				{
					script_id: "later-turn",
					match: { contains_text: "AFTER_FAIL" },
					events: [{ kind: "text_delta", text: "AFTER_FAIL_REPLY" }],
				},
			],
		);
		const laterContext = await captainContext(
			fixture.db,
			laterAdapter,
			"after-failed-compaction",
		);
		expect(
			(
				await submit(
					laterContext,
					"client_phase2b_after_failed_compaction",
					"AFTER_FAIL",
				)
			).body,
		).toMatchObject({ status: "completed" });
		const laterRequest = requiredRequest(laterAdapter, 0);
		expect(
			laterRequest.input
				.filter((item) => item.layer === "owning_actor_history")
				.map((item) => [item.title, item.text]),
		).toEqual([
			// The checkpoint still stands for the earlier Turn. The Turn that made it failed before any
			// non-compaction call answered, so its own message is left out.
			["Earlier context checkpoint", `${CONTEXT_CHECKPOINT_PREAMBLE}\n\nCHECKPOINT_ONLY_TEXT`],
			["Current user message", "AFTER_FAIL"],
		]);
		expect(JSON.stringify(laterRequest)).not.toContain("COMPACTION_FAIL");
		expect(JSON.stringify(laterRequest)).not.toContain("COMPACTION_BASE");
		expect(JSON.stringify(laterRequest)).not.toContain("FINAL_MODEL_FAILED");
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("rejects contradictory Model terminal facts without partial response writes", async () => {
		const fixture = await freshFixture("model-terminal-contract");
		const turn = await startNormalizedCaptainTurn(
			fixture.db,
			"model_terminal_contract",
		);
		const persistence = createStorageModelCallPersistence({
			db: fixture.db,
			ids: createDeterministicIdSource("phase2b-model-terminal-contract"),
			now: () => "2026-08-31T02:00:00.000Z",
		});
		const request: ModelRequest = {
			model: { provider_id: "phase2b-direct", model_id: "captain" },
			input: [],
			provenance: {
				session_id: fixture.db.session.session_id,
				actor_id: "actor_captain",
				conversation_id: "conversation_captain",
				turn_id: turn.turnId,
			},
		};
		const ids = await persistence.allocateIds({ request });
		await persistence.appendEvent({
			event_type: "model.model_call.started",
			...ids,
			provenance: request.provenance,
			payload: {},
			request,
		} satisfies ModelCallPersistenceEvent);
		const contradictory = {
			event_type: "model.model_call.completed",
			...ids,
			provenance: request.provenance,
			payload: { outcome: "failure", operation_status: "finished" },
			response: {
				status: "completed",
				assistant_text: "This response must roll back.",
				stop_reason: "stop",
			},
		} satisfies ModelCallPersistenceEvent;
		await expect(persistence.appendEvent(contradictory)).rejects.toThrow(
			"ModelCall terminal Event/payload outcome mismatch.",
		);
		expect(
			one(
				fixture.db,
				`SELECT operation.operation_status, operation.outcome,
				        call.response_first_item_id, call.response_last_item_id
				 FROM model_calls call
				 JOIN operations operation ON operation.operation_id=call.model_call_id
				 WHERE call.model_call_id=?`,
				ids.model_call_id,
			),
		).toEqual({
			operation_status: "running",
			outcome: null,
			response_first_item_id: null,
			response_last_item_id: null,
		});
		expect(
			count(
				fixture.db,
				"SELECT COUNT(*) AS count FROM events WHERE operation_id=? AND event_type='operation.terminal'",
				ids.operation_id,
			),
		).toBe(0);

		await persistence.appendEvent({
			...contradictory,
			payload: { outcome: "success", operation_status: "finished" },
		});
		expect(
			one(
				fixture.db,
				"SELECT operation_status, outcome FROM operations WHERE operation_id=?",
				ids.operation_id,
			),
		).toEqual({ operation_status: "finished", outcome: "success" });
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("retries transient Tool terminal persistence and rejects contradictory outcomes", async () => {
		const fixture = await freshFixture("tool-terminal-retry");
		const turn = await startNormalizedCaptainTurn(
			fixture.db,
			"tool_terminal_retry",
		);
		const baseImmediate = fixture.db.transactionImmediate;
		if (!baseImmediate) {
			throw new Error("Fresh Phase 2B storage must expose BEGIN IMMEDIATE.");
		}
		let injectBusy = false;
		let terminalAttempts = 0;
			const flakyDb: SessionDbHandle = {
				sqlite: fixture.db.sqlite,
				session: fixture.db.session,
			close: () => fixture.db.close(),
			transaction: <T>(fn: (tx: StorageTransaction) => T) =>
				fixture.db.transaction(fn),
			transactionImmediate: <T>(fn: (tx: StorageTransaction) => T) => {
				if (injectBusy) {
					terminalAttempts += 1;
					if (terminalAttempts <= 2) {
						throw Object.assign(new Error("injected terminal busy"), {
							code: "SQLITE_BUSY",
						});
					}
				}
				return baseImmediate(fn);
			},
		};
		const persistence = createStorageToolInvocationPersistence({
			db: flakyDb,
			ids: createDeterministicIdSource("phase2b-tool-terminal-retry"),
			now: () => "2026-08-31T03:00:00.000Z",
		});
		const provenance = {
			session_id: fixture.db.session.session_id,
			actor_id: "actor_captain",
			conversation_id: "conversation_captain",
			turn_id: turn.turnId,
		};
		const requestIdentity = {
			tool_id: "tool:phase2b.persistence_probe",
			tool_kind: "framework",
			invocation_surface: "test",
			tool_spec: {
				tool_id: "tool:phase2b.persistence_probe",
				description: "Phase 2B terminal persistence probe.",
				input_schema: { type: "object" },
				kind: "framework",
				mutating: true,
			},
			input: { side_effect_already_completed: true },
			policy_evidence: {},
			provenance,
		} as const;
		const ids = await persistence.allocateIds({
			tool_id: requestIdentity.tool_id,
			request_identity: requestIdentity,
		});
		await persistence.appendEvent({
			event_type: "tools.tool_invocation.started",
			...ids,
			provenance,
			payload: {},
			request_identity: requestIdentity,
		} satisfies ToolInvocationPersistenceEvent);
		const terminal = {
			event_type: "tools.tool_invocation.completed",
			...ids,
			provenance,
			payload: { outcome: "failure", operation_status: "finished" },
			result: {
				ok: true,
				summary: "The external side effect completed once.",
				structured: { durable: true },
			},
		} satisfies ToolInvocationPersistenceEvent;
		await expect(persistence.appendEvent(terminal)).rejects.toThrow(
			"ToolInvocation terminal persistence failed.",
		);
		expect(
			one(
				fixture.db,
				`SELECT operation.operation_status, operation.outcome, tool.result_json
				 FROM tool_invocations tool
				 JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
				 WHERE tool.tool_invocation_id=?`,
				ids.tool_invocation_id,
			),
		).toEqual({
			operation_status: "running",
			outcome: null,
			result_json: null,
		});

		injectBusy = true;
		await persistence.appendEvent({
			...terminal,
			payload: { outcome: "success", operation_status: "finished" },
		});
		expect(terminalAttempts).toBe(3);
		const durable = one<{
			operation_status: string;
			outcome: string;
			result_json: string;
		}>(
			fixture.db,
			`SELECT operation.operation_status, operation.outcome, tool.result_json
			 FROM tool_invocations tool
			 JOIN operations operation ON operation.operation_id=tool.tool_invocation_id
			 WHERE tool.tool_invocation_id=?`,
			ids.tool_invocation_id,
		);
		expect(durable.operation_status).toBe("finished");
		expect(durable.outcome).toBe("success");
		// The Fresh ToolInvocation projection persists the Tool's structured payload,
		// rather than re-wrapping it in the model-facing `{ ok }` envelope.
		expect(JSON.parse(durable.result_json)).toEqual({ durable: true });
		expect(
			count(
				fixture.db,
				"SELECT COUNT(*) AS count FROM events WHERE operation_id=? AND event_type='operation.terminal'",
				ids.operation_id,
			),
		).toBe(1);
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});

	it("reopens a queued Command and concurrent kicks apply it exactly once", async () => {
		const fixture = await freshFixture("durability");
		const clock = createDeterministicClock({
			now: "2026-08-31T00:00:00.000Z",
			step_ms: 1,
		});
		await ensureCaptainSessionFacts(fixture.db, "Phase 2B", () => clock.tick());
		const admission = admitCaptainUserMessageCommand(
			{
				db: fixture.db,
				sessionId: fixture.db.session.session_id,
				projectRoot: fixture.root,
				now: () => clock.tick(),
			},
			{
				clientCommandId: "client_phase2b_durable",
				messageText: "Durable hello",
				conversationId: "conversation_captain",
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
				},
			},
		);
		expect(admission.kind).toBe("accepted");
		expect(one(fixture.db, "SELECT status FROM commands")).toEqual({
			status: "queued",
		});

		await closeTracked(fixture.db);
		const reopened = await reopenFixture(fixture);
		expect(one(reopened, "SELECT status FROM commands")).toEqual({
			status: "queued",
		});
		const adapter = new InspectingFakeAdapter("phase2b-durable", [
			{
				script_id: "durable",
				match: { contains_text: "Durable hello" },
				events: [{ kind: "text_delta", text: "Durable hello" }],
			},
		]);
		const context = await captainContext(reopened, adapter, "durability");

		await Promise.all([
			context.captainInteractionService?.kickCaptainQueue?.("conversation_captain"),
			context.captainInteractionService?.kickCaptainQueue?.("conversation_captain"),
		]);

		expect(adapter.requests).toHaveLength(1);
		expect(count(reopened, "SELECT COUNT(*) AS count FROM turns")).toBe(1);
		expect(count(reopened, "SELECT COUNT(*) AS count FROM model_calls")).toBe(
			1,
		);
		expect(one(reopened, "SELECT status FROM commands")).toEqual({
			status: "applied",
		});
		expect(one(reopened, "SELECT status FROM turns")).toEqual({
			status: "completed",
		});
		assertNoOrphans(reopened);
		assertPhysicalIntegrity(reopened);
	});

	it("keeps cross-context work accepted until its own Turn reaches terminal", async () => {
		const fixture = await freshFixture("cross-context");
		const firstAdapter = new GatedInspectingFakeAdapter("phase2b-cross-first", [
			{
				script_id: "cross-first",
				match: { contains_text: "First message" },
				events: [{ kind: "text_delta", text: "First complete" }],
			},
			{
				script_id: "cross-second-owned-by-first-context",
				match: { contains_text: "Second message" },
				events: [{ kind: "text_delta", text: "Second complete" }],
			},
		]);
		const secondAdapter = new InspectingFakeAdapter("phase2b-cross-second", [
			{
				script_id: "cross-second",
				match: { contains_text: "Second message" },
				events: [{ kind: "text_delta", text: "Second complete" }],
			},
		]);
		const firstContext = await captainContext(
			fixture.db,
			firstAdapter,
			"cross-first",
		);
		const secondContext = await captainContext(
			fixture.db,
			secondAdapter,
			"cross-second",
		);

		const firstResponse = submit(
			firstContext,
			"client_phase2b_cross_first",
			"First message",
		);
		await firstAdapter.entered;
		const queuedResponse = await submit(
			secondContext,
			"client_phase2b_cross_second",
			"Second message",
			"admitted",
		);

		expect(queuedResponse.body).toMatchObject({ status: "accepted" });
		expect(
			all<{ client_command_id: string; status: string }>(
				fixture.db,
				"SELECT client_command_id, status FROM commands ORDER BY queue_seq",
			),
		).toEqual([
			{ client_command_id: "client_phase2b_cross_first", status: "applied" },
			{ client_command_id: "client_phase2b_cross_second", status: "queued" },
		]);
		expect(one(fixture.db, "SELECT status FROM turns")).toEqual({
			status: "running",
		});
		expect(secondAdapter.requests).toHaveLength(0);

		firstAdapter.release();
		await firstAdapter.secondEntered;
		expect(
			all<{ client_command_id: string; status: string }>(
				fixture.db,
				"SELECT client_command_id, status FROM commands ORDER BY queue_seq",
			),
		).toEqual([
			{ client_command_id: "client_phase2b_cross_first", status: "applied" },
			{ client_command_id: "client_phase2b_cross_second", status: "applied" },
		]);
		expect(
			all<{ status: string }>(
				fixture.db,
				"SELECT status FROM turns ORDER BY turn_ordinal",
			),
		).toEqual([{ status: "completed" }, { status: "running" }]);

		const runningRetry = await submit(
			secondContext,
			"client_phase2b_cross_second",
			"Second message",
			"admitted",
		);
		expect(runningRetry.body).toMatchObject({ status: "accepted" });
		firstAdapter.releaseSecond();
		expect((await firstResponse).body).toMatchObject({ status: "completed" });
		await firstContext.captainInteractionService!.waitForIdle!();

		expect(firstAdapter.requests).toHaveLength(2);
		expect(currentUserText(requiredRequest(firstAdapter, 1))).toBe(
			"Second message",
		);
		expect(secondAdapter.requests).toHaveLength(0);
		expect(count(fixture.db, "SELECT COUNT(*) AS count FROM commands")).toBe(2);
		expect(count(fixture.db, "SELECT COUNT(*) AS count FROM turns")).toBe(2);
		expect(count(fixture.db, "SELECT COUNT(*) AS count FROM model_calls")).toBe(
			2,
		);
		expect(
			all<{ status: string }>(
				fixture.db,
				"SELECT status FROM turns ORDER BY turn_ordinal",
			),
		).toEqual([{ status: "completed" }, { status: "completed" }]);
		expect(
			(
				await submit(
					secondContext,
					"client_phase2b_cross_second",
					"Second message",
				)
			).body,
		).toMatchObject({ status: "already_applied" });
		assertNoOrphans(fixture.db);
		assertPhysicalIntegrity(fixture.db);
	});
});

class InspectingFakeAdapter implements ModelProviderAdapter {
	readonly requests: ModelRequest[] = [];
	private readonly delegate: FakeProviderAdapter;

	constructor(
		readonly id: string,
		scripts: readonly FakeProviderScript[],
	) {
		this.delegate = new FakeProviderAdapter({ id, scripts });
	}

	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.delegate.capabilities(selection);
	}

	stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		return this.delegate.stream(input);
	}
}

class DebugInspectingFakeAdapter extends InspectingFakeAdapter {
	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		if (!input.debug) {
			throw new Error("Phase 2B debug test requires production debug hooks.");
		}
		await input.debug.onProviderRequest?.({
			provider_id: input.request.model.provider_id,
			model_id: input.request.model.model_id,
			kind: "request",
			mime: "application/json",
			body: { phase: "request", text: currentUserText(input.request) ?? null },
		});
		let failed = false;
		for await (const event of super.stream(input)) {
			if (event.kind === "failed") failed = true;
			yield event;
		}
		if (failed) {
			await input.debug.onProviderError?.({
				provider_id: input.request.model.provider_id,
				model_id: input.request.model.model_id,
				kind: "error",
				mime: "application/json",
				body: { phase: "error", code: "provider_unavailable" },
			});
		} else {
			await input.debug.onProviderResponse?.({
				provider_id: input.request.model.provider_id,
				model_id: input.request.model.model_id,
				kind: "response",
				mime: "application/json",
				body: { phase: "response", status: "completed" },
			});
		}
	}
}

class GatedInspectingFakeAdapter extends InspectingFakeAdapter {
	readonly entered: Promise<void>;
	readonly secondEntered: Promise<void>;
	private readonly firstGate: Promise<void>;
	private readonly secondGate: Promise<void>;
	private resolveEntered!: () => void;
	private resolveSecondEntered!: () => void;
	private resolveFirstGate!: () => void;
	private resolveSecondGate!: () => void;

	constructor(id: string, scripts: readonly FakeProviderScript[]) {
		super(id, scripts);
		gatedAdapters.add(this);
		this.entered = new Promise<void>((resolve) => {
			this.resolveEntered = resolve;
		});
		this.secondEntered = new Promise<void>((resolve) => {
			this.resolveSecondEntered = resolve;
		});
		this.firstGate = new Promise<void>((resolve) => {
			this.resolveFirstGate = resolve;
		});
		this.secondGate = new Promise<void>((resolve) => {
			this.resolveSecondGate = resolve;
		});
	}

	release(): void {
		this.resolveFirstGate();
	}

	releaseSecond(): void {
		this.resolveSecondGate();
	}

	override async *stream(
		input: AdapterStreamInput,
	): AsyncIterable<ModelStreamEvent> {
		const delegated = super.stream(input);
		const requestNumber = this.requests.length;
		if (requestNumber === 1) {
			this.resolveEntered();
			await this.firstGate;
		} else if (requestNumber === 2) {
			this.resolveSecondEntered();
			await this.secondGate;
		}
		for await (const event of delegated) yield event;
	}
}

async function freshFixture(label: string): Promise<{
	db: SessionDbHandle;
	root: string;
}> {
	const root = mkdtempSync(join(tmpdir(), `nimblings-phase2b-${label}-`));
	ownedRoots.add(root);
	const { db } = await openSessionDb({
		session_id: `session_phase2b_${label.replaceAll("-", "_")}`,
		project_root: root,
		state_dir: root,
	});
	openHandles.add(db);
	return { db, root };
}

async function reopenFixture(input: {
	db: SessionDbHandle;
	root: string;
}): Promise<SessionDbHandle> {
	const { db } = await openSessionDb({
		session_id: input.db.session.session_id,
		project_root: input.root,
		state_dir: input.root,
		create_if_missing: false,
	});
	openHandles.add(db);
	return db;
}

async function closeTracked(db: SessionDbHandle): Promise<void> {
	for (const context of [...openContexts]) {
		if (context.db !== db) continue;
		await context.captainInteractionService?.waitForIdle?.();
		await context.agentRuntime?.stop();
		context.captainInteractionService?.dispose?.();
		openContexts.delete(context);
	}
	openHandles.delete(db);
	await closeSessionDb(db);
}

async function startNormalizedCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
): Promise<{ commandId: string; turnId: string }> {
	const at = "2026-08-31T01:30:00.000Z";
	await ensureCaptainSessionFacts(db, "Phase 2B direct persistence", () => at);
	const admitted = submitCommand(db, {
		client_command_id: `client_phase2b_${suffix}`,
		command_type: "captain.send_message",
		conversation_id: "conversation_captain",
		input: { text: `Phase 2B ${suffix}` },
		server_ids: {
			command_id: `command_phase2b_${suffix}`,
			input_item_id: `item_phase2b_${suffix}`,
		},
		now: at,
	});
	if (admitted.kind !== "accepted") {
		throw new Error(`Expected accepted Command, got ${admitted.kind}.`);
	}
	const turnId = `turn_phase2b_${suffix}`;
	const applied = applyQueuedCommand(
		db,
		admitted.command.command_id,
		{ turn_id: turnId },
		at,
	);
	if (applied.applied_turn_id !== turnId) {
		throw new Error(`Command did not bind expected Turn ${turnId}.`);
	}
	startTurn(db, turnId, at);
	return { commandId: admitted.command.command_id, turnId };
}

async function captainContext(
	db: SessionDbHandle,
	adapter: ModelProviderAdapter,
	suffix: string,
	options: {
		persistRawModelPayloads?: boolean;
		contextCompactionThresholdTokens?: number;
	} = {},
) {
	const clock = createDeterministicClock({
		now: "2026-08-31T01:00:00.000Z",
		step_ms: 1,
	});
	await ensureCaptainSessionFacts(db, "Phase 2B Captain", () => clock.tick());
	const defaultRuntime = resolveDefaultProductModelRuntimeConfig();
	const context = createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`phase2b-${suffix}`),
		now: () => clock.tick(),
		model: { provider_id: adapter.id, model_id: "flow-unused" },
		graphGeneratorModel: { provider_id: adapter.id, model_id: "captain" },
		modelRuntimeConfig: {
			...defaultRuntime,
			debug: {
				persistRawModelPayloads: options.persistRawModelPayloads === true,
			},
		},
		modelAdapters: [adapter],
		captainContextCompactionThresholdTokens:
			options.contextCompactionThresholdTokens,
		shellRuntime: "disabled",
		extraHandlers: createFileSystemToolHandlers({
			defaultCwd: db.session.project_root,
		}),
	});
	openContexts.add(context);
	return context;
}

function submit(
	context: Awaited<ReturnType<typeof captainContext>>,
	clientCommandId: string,
	messageText: string,
	completion: "admitted" | "settled" = "settled",
) {
	return postCaptainUserMessageRoute(
		context,
		{ sessionId: context.sessionId },
		{
			client_command_id: clientCommandId,
			payload: {
				message_text: messageText,
				conversation_id: "conversation_captain",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		},
		{ completion },
	);
}

function currentUserText(request: ModelRequest): string | undefined {
	return request.input.find((item) => item.title === "Current user message")
		?.text;
}

function requiredRequest(
	adapter: InspectingFakeAdapter,
	index: number,
): ModelRequest {
	const request = adapter.requests[index];
	if (!request)
		throw new Error(`Missing captured ModelRequest at index ${index}.`);
	return request;
}

function one<T extends Record<string, unknown> = Record<string, unknown>>(
	db: SessionDbHandle,
	sql: string,
	...params: QueryParam[]
): T {
	const row = db.sqlite.prepare(sql).get(...params) as T | undefined;
	if (!row) throw new Error(`Expected one row for: ${sql}`);
	return row;
}

function all<T extends Record<string, unknown> = Record<string, unknown>>(
	db: SessionDbHandle,
	sql: string,
	...params: QueryParam[]
): T[] {
	return db.sqlite.prepare(sql).all(...params) as T[];
}

function count(
	db: SessionDbHandle,
	sql: string,
	...params: QueryParam[]
): number {
	return Number(one<{ count: number }>(db, sql, ...params).count);
}

function latestEventSeq(db: SessionDbHandle): number {
	return Number(
		one<{ event_seq: number }>(
			db,
			"SELECT COALESCE(MAX(event_seq), 0) AS event_seq FROM events",
		).event_seq,
	);
}

function phase2bExecutionEventTypesAfter(
	db: SessionDbHandle,
	floor: number,
): string[] {
	return all<{ event_type: string }>(
		db,
		`SELECT event_type FROM events
		 WHERE event_seq>? AND event_type<>'conversation_item.published'
		 ORDER BY event_seq`,
		floor,
	).map((row) => row.event_type);
}

function assertNoOrphans(db: SessionDbHandle): void {
	expect(
		count(
			db,
			`SELECT COUNT(*) AS count FROM operations operation
			 LEFT JOIN model_calls call ON call.model_call_id=operation.operation_id
			 LEFT JOIN tool_invocations tool ON tool.tool_invocation_id=operation.operation_id
			 LEFT JOIN typescript_executions ts ON ts.typescript_execution_id=operation.operation_id
			 LEFT JOIN shell_processes shell ON shell.process_ref=operation.operation_id
			 WHERE (call.model_call_id IS NOT NULL) + (tool.tool_invocation_id IS NOT NULL)
			       + (ts.typescript_execution_id IS NOT NULL) + (shell.process_ref IS NOT NULL) <> 1`,
		),
	).toBe(0);
	expect(
		count(
			db,
			`SELECT COUNT(*) AS count FROM commands command
			 LEFT JOIN conversation_items item ON item.item_id=command.input_item_id
			 WHERE command.input_item_id IS NOT NULL AND item.item_id IS NULL`,
		),
	).toBe(0);
	expect(
		count(
			db,
			`SELECT COUNT(*) AS count FROM turns turn_row
			 LEFT JOIN conversation_items item ON item.item_id=turn_row.input_item_id
			 WHERE item.item_id IS NULL`,
		),
	).toBe(0);
}

function assertPhysicalIntegrity(db: SessionDbHandle): void {
	expect(
		one<{ integrity_check: string }>(db, "PRAGMA integrity_check"),
	).toEqual({ integrity_check: "ok" });
	expect(all(db, "PRAGMA foreign_key_check")).toEqual([]);
}

type QueryParam = string | number | bigint | boolean | null | Uint8Array;
