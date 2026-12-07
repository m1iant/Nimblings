import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readIntrospectionFlowRun } from "../../../../../storage/repositoryReaders/introspectionFlow";
import { createIntrospectionToolHandlers } from "../../../../../tools/builtins/introspectionTools";
import { readIntrospection } from "../../../../../storage/repositoryReaders/introspectionRead";
import { renderToolResultFollowups } from "../../../../../modelContext/builder";
import type { AppServerContext } from "../../../../../server";
import { readOperationDetail } from "../../../../../server/operations/operationShell";

import {
	createStorageToolInvocationPersistence,
	createFlowRun,
	createGraphWithSnapshot,
	createNodeRun,
	completeToolInvocation,
	completeModelCall,
	ensureCaptainActorConversation,
	publishNodeResult,
	publishArtifact,
	markFlowRunRunning,
	startModelCall,
	startNodeRun,
	startTurn,
	startToolInvocation,
	readToolInvocationSync,
	readLatestEventSeq,
	writeFlowRunVariable,
} from "../../../../../storage";
import { terminalizeFlowRun } from "../../../../support/fixtures/storage/flowRunTerminalFixture";
import {
	appendAcceptedItemInTx,
} from "../../../../../storage/conversations/conversationItemWriter";
import {
	createTurnInTx,
} from "../../../../../storage/conversations/turnWriter";
import type { JsonObject } from "../../../../../core";
import type { SessionDbHandle } from "../../../../../storage/types";
import {
	materializeToolResult,
} from "../../../../../storage/operations/toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "../../../../../storage/operations/toolResultItemReader";
import { MAX_INLINE_OUTPUT_PAYLOAD_BYTES } from "../../../../../storage/storagePolicy";
import {
	createFileSystemToolHandlers,
	createTeammateToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import {
	createGraphFixtureBuilder,
	graphSnapshotDocument,
} from "../../../../support";
import { storageEchoToolHandler } from "../../../../support/harnesses/storageHarness";
import {
	openTempSessionDb,
	reopenTempSessionDb,
} from "../../../../support/storage/tempSessionDbHooks";
import { teammateCapabilities } from "../../../../support/harnesses/toolsHarness";
import { tempDir } from "../../../../support/harnesses/toolsHarness";

describe("storage ToolResult immutable locators", () => {
	it("preserves an empty modelText for a zero-match Search Grep round trip", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "grep");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createFileSystemToolHandlers({ defaultCwd: tempDir() }),
			),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const source = createModelToolSource(db, owner, {
			suffix: "zero_match_grep",
			tool_id: "tool:search.grep",
			arguments_json: {
				query: "definitely-no-match-owner-locator-sentinel",
			},
		});
		const execution = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "definitely-no-match-owner-locator-sentinel" },
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_zero_match_grep",
			operation_id: "tool_invocation_zero_match_grep",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(execution.result).toMatchObject({ ok: true, modelText: "" });

		const normalized = readNormalizedToolResultItemSync(
			db,
			resultItemIdFor(db, "tool_invocation_zero_match_grep"),
		);
		expect(normalized.payload).toMatchObject({
			codec: "boundedStructured",
			model_render: "search_grep_lines",
		});
		expect(materializeToolResult(db, normalized)).toMatchObject({
			ok: true,
			modelText: "",
		});
	});

	it("rebuilds the same Search Grep text for a match cut from a long line", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "grep_long_line");
		const cwd = tempDir();
		writeFileSync(join(cwd, "data.json"), `{"values":"${"x".repeat(5_000)}needle${"y".repeat(5_000)}"}\n`, "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const source = createModelToolSource(db, owner, {
			suffix: "long_line_grep",
			tool_id: "tool:search.grep",
			arguments_json: { query: "needle" },
		});
		const execution = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "needle" },
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_long_line_grep",
			operation_id: "tool_invocation_long_line_grep",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(execution.result.modelText).toMatch(/^data\.json:1:5012: \[part of a longer line\] x{200}needle/);
		const normalized = readNormalizedToolResultItemSync(db, resultItemIdFor(db, "tool_invocation_long_line_grep"));
		expect(materializeToolResult(db, normalized).modelText).toBe(execution.result.modelText);
	});

	it("rebuilds the same Search Grep text with its truncation note", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "grep_note");
		const cwd = tempDir();
		writeFileSync(join(cwd, "many.txt"), "needle\n".repeat(5), "utf8");
		const service = createToolInvocationService({
			registry: createToolRegistry(createFileSystemToolHandlers({ defaultCwd: cwd })),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const source = createModelToolSource(db, owner, { suffix: "note_grep", tool_id: "tool:search.grep", arguments_json: { query: "needle", max_results: 2 } });
		const execution = await service.execute({
			tool_id: "tool:search.grep",
			input: { query: "needle", max_results: 2 },
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_note_grep",
			operation_id: "tool_invocation_note_grep",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(execution.result.modelText).toBe("many.txt:1:1: needle\nmany.txt:2:1: needle\n[Showing 2 of 5 matches in 1 file; raise max_results or narrow the query, include or cwd to see the rest.]");
		const normalized = readNormalizedToolResultItemSync(db, resultItemIdFor(db, "tool_invocation_note_grep"));
		expect(materializeToolResult(db, normalized).modelText).toBe(execution.result.modelText);
	});

	it("persists the already-bounded Teammate summary without a revision/hash owner", async () => {
		let db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "teammate");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createTeammateToolHandlers({
					...teammateCapabilities(),
					list() {
						return {
							ok: true,
							summary: "Loaded 1 Teammate definition.",
							structured: {
								kind: "teammate.list",
								teammates: [
									{
										id: "developer",
										name: "Developer",
										definitionHash: "must-not-enter-tool-result-hash",
										prompt: "must-not-enter-tool-result",
									},
								],
							},
						};
					},
				}),
			),
			persistence: createStorageToolInvocationPersistence({ db }),
		});

		for (const ordinal of [1, 2]) {
			const source = createModelToolSource(db, owner, {
				suffix: `teammate_${ordinal}`,
				tool_id: "tool:teammate.list",
				arguments_json: {},
			});
			const execution = await service.execute({
				tool_id: "tool:teammate.list",
				input: {},
				surface: "captain_agent_tool_call",
				tool_invocation_id: `tool_invocation_teammate_locator_${ordinal}`,
				operation_id: `tool_invocation_teammate_locator_${ordinal}`,
				model_tool_call_id: source.model_tool_call_id,
				provenance: source.provenance,
			});
			expect(execution.result).toMatchObject({ ok: true });
		}

		const resultItemId = resultItemIdFor(
			db,
			"tool_invocation_teammate_locator_1",
		);
		const normalized = readNormalizedToolResultItemSync(db, resultItemId);
		expect(normalized.payload).toMatchObject({
			codec: "boundedStructured",
			model_render: "teammate_summary",
			structured: {
				kind: "teammate.list",
				total_count: 1,
				truncated: false,
				teammates: [
					{
						teammate_id: "developer",
						name: "Developer",
						status: "active",
					},
				],
			},
		});
		expect(JSON.stringify(normalized)).not.toContain(
			"must-not-enter-tool-result",
		);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifacts").get(),
		).toEqual({ count: 0 });

		const before = readToolInvocationSync(
			db,
			"tool_invocation_teammate_locator_1",
		);
		db = await reopenTempSessionDb(db);
		expect(
			readToolInvocationSync(db, "tool_invocation_teammate_locator_1"),
		).toEqual(before);
	});

	it("retains Introspection evidence at its event boundary", async () => {
		let db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "introspection");
		const service = createToolInvocationService({
			registry: createToolRegistry([
				storageEchoToolHandler(),
				...createIntrospectionToolHandlers(
					(domain, request, context) => {
						if (domain === "graph") throw new Error("Unexpected graph read");
						return db.transaction((tx) =>
							readIntrospection(tx, domain, request, context),
						);
					},
				),
			]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});

		await executeEcho(db, owner, service, {
			ordinal: 1,
			text: "evidence-before-snapshot",
		});
		const introspectionInput = {
			view: "tools",
			filter: { tool_id: "tool:fake.echo" },
		} as const;
		const source = createModelToolSource(db, owner, {
			suffix: "introspection_locator",
			tool_id: "tool:introspection.query",
			arguments_json: introspectionInput,
		});
		const introspectionExecution = await service.execute({
			tool_id: "tool:introspection.query",
			input: introspectionInput,
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_introspection_locator",
			operation_id: "tool_invocation_introspection_locator",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(introspectionExecution.result).toMatchObject({ ok: true });

		const resultItemId = resultItemIdFor(
			db,
			"tool_invocation_introspection_locator",
		);
		const stored = db.sqlite
			.prepare(
				`SELECT item.json_body, link.artifact_id
				 FROM conversation_items item
				 LEFT JOIN artifact_links link
				   ON link.conversation_item_id=item.item_id
				  AND link.role='tool.result.normalized' AND link.ordinal=0
				 WHERE item.item_id = ?`,
			)
			.get(resultItemId) as {
			json_body: string | null;
			artifact_id: string | null;
		};
		expect(Boolean(stored.json_body) !== Boolean(stored.artifact_id)).toBe(
			true,
		);
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM artifact_links WHERE operation_id = ?",
				)
				.get("tool_invocation_introspection_locator"),
		).toEqual({ count: 0 });

		const before = readToolInvocationSync(
			db,
			"tool_invocation_introspection_locator",
		);
		expect(before?.result_json).toMatchObject({
			ok: true,
			structured: {
				kind: "introspection.result",
				domain: "query",
				view: "tools",
				snapshot_event_seq: expect.any(Number),
				data: {
					items: [
						expect.objectContaining({
							tool_invocation_id: "tool_invocation_locator_echo_1",
						}),
					],
				},
			},
		});
		expect(before?.result_json).toEqual(introspectionExecution.result);
		expect(JSON.stringify(before?.result_json)).toContain(
			"tool_invocation_locator_echo_1",
		);

		await executeEcho(db, owner, service, {
			ordinal: 2,
			text: "evidence-after-snapshot",
		});
		const after = readToolInvocationSync(
			db,
			"tool_invocation_introspection_locator",
		);
		expect(after?.result_json).toEqual(before?.result_json);
		expect(JSON.stringify(after?.result_json)).not.toContain(
			"tool_invocation_locator_echo_2",
		);
		expect(JSON.stringify(after?.result_json)).not.toContain(
			"evidence-after-snapshot",
		);

		const normalized = readNormalizedToolResultItemSync(db, resultItemId);
		expect(normalized.payload).toMatchObject({ codec: "boundedStructured" });
		expect(materializeToolResult(db, normalized)).toEqual(before?.result_json);
		db = await reopenTempSessionDb(db);
		expect(
			readToolInvocationSync(db, "tool_invocation_introspection_locator")
				?.result_json,
		).toEqual(before?.result_json);
		expect(
			materializeToolResult(
				db,
				readNormalizedToolResultItemSync(db, resultItemId),
			),
		).toEqual(before?.result_json);
	});

	it("stores an oversized generic ToolResult in the normalized Item Artifact", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "artifact_threshold");
		const largeValue = `artifact-threshold-sentinel:${"x".repeat(
			200 * 1024,
		)}`;
		const evidence = Array.from({ length: 6 }, (_, ordinal) => ({
			ordinal,
			value: largeValue,
		}));
		const service = createToolInvocationService({
			registry: createToolRegistry([{
				...storageEchoToolHandler(),
				execute(input) {
					return { ok: true, summary: input.text, structured: { evidence } };
				},
			}]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const toolInput = { text: "Loaded oversized retained evidence." };
		const source = createModelToolSource(db, owner, {
			suffix: "artifact_threshold",
			tool_id: "tool:fake.echo",
			arguments_json: toolInput,
		});
		const execution = await service.execute({
			tool_id: "tool:fake.echo",
			input: toolInput,
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_artifact_threshold",
			operation_id: "tool_invocation_artifact_threshold",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(execution.result).toMatchObject({ ok: true });

		const resultItemId = resultItemIdFor(
			db,
			"tool_invocation_artifact_threshold",
		);
		const stored = db.sqlite
			.prepare(
				`SELECT item.json_body, link.artifact_id, artifact.storage_kind
				 FROM conversation_items item
				 JOIN artifact_links link
				   ON link.conversation_item_id=item.item_id
				  AND link.role='tool.result.normalized' AND link.ordinal=0
				 JOIN artifacts artifact ON artifact.artifact_id=link.artifact_id
				 WHERE item.item_id=?`,
			)
			.get(resultItemId) as {
			json_body: string | null;
			artifact_id: string;
			storage_kind: string;
		};
		expect(stored).toMatchObject({ json_body: null, storage_kind: "file" });
		expect(stored.artifact_id).toBeTruthy();
		const reopened = await reopenTempSessionDb(db);
		const normalized = readNormalizedToolResultItemSync(reopened, resultItemId);
		expect(Buffer.byteLength(JSON.stringify(normalized), "utf8")).toBeGreaterThan(
			MAX_INLINE_OUTPUT_PAYLOAD_BYTES,
		);
		expect(normalized.payload).toEqual({
			summary: toolInput.text,
			structured: { evidence },
		});
		expect(materializeToolResult(reopened, normalized)).toEqual({
			ok: true,
			summary: toolInput.text,
			structured: { evidence },
		});
	});

	it("rolls back generic ToolResult image normalization before fencing one failure Item", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "locator_rollback");
		const otherInvocation = startToolInvocation(db, {
			tool_invocation_id: "tool_invocation_other",
			tool_id: "tool:fake.echo",
			direct: { turn_id: owner.turn_id, input: { text: "Image owner." } },
		});
		const artifact = publishArtifact(db, {
			artifact_id: "artifact_unowned_result",
			artifact_kind: "tool_output",
			mime: "image/png",
			bytes: Uint8Array.of(0),
			links: [{ operation_id: otherInvocation.tool_invocation_id, role: "output", ordinal: 0 }],
		});
		completeToolInvocation(db, {
			tool_invocation_id: otherInvocation.tool_invocation_id,
			outcome: "success",
		});
		const persistence = createStorageToolInvocationPersistence({ db });
		const appendEvent = persistence.appendEvent.bind(persistence);
		const persistenceErrors: unknown[] = [];
		persistence.appendEvent = async (event) => {
			try {
				await appendEvent(event);
			} catch (error) {
				persistenceErrors.push(error);
				throw error;
			}
		};
		const service = createToolInvocationService({
			registry: createToolRegistry([{
				...storageEchoToolHandler(),
				execute(input) {
					return {
						ok: true,
						summary: input.text,
						contentRefs: [artifact.artifact_id],
						// A valid image shape with another invocation's identity reaches
						// generic normalization: the Artifact exists, so linking succeeds
						// before the image owner check rejects and rolls back that link.
						images: [{
							type: "image",
							artifact_id: artifact.artifact_id,
							sha256: artifact.sha256,
							mime: "image/png",
							size_bytes: artifact.size_bytes,
							width: 1,
							height: 1,
							detail: "auto",
							source_tool_invocation_id: otherInvocation.tool_invocation_id,
							part_ordinal: 0,
						}],
					};
				},
			}]),
			persistence,
		});
		const toolInput = { text: "Malformed retained image ownership." };
		const source = createModelToolSource(db, owner, {
			suffix: "locator_rollback",
			tool_id: "tool:fake.echo",
			arguments_json: toolInput,
		});
		const execution = await service.execute({
			tool_id: "tool:fake.echo",
			input: toolInput,
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_locator_rollback",
			operation_id: "tool_invocation_locator_rollback",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(execution.result).toMatchObject({
			ok: false,
			error: { code: "tool_terminal_persistence_failed" },
		});
		expect(persistenceErrors).toEqual([
			expect.objectContaining({
				message: "ToolInvocation terminal persistence failed.",
				cause: expect.objectContaining({ message: "Tool image does not belong to its result." }),
			}),
		]);
		expect(
			db.sqlite
				.prepare(
					`SELECT operation.operation_status, operation.outcome,
					        tool.result_item_id, tool.error_json
					 FROM tool_invocations tool
					 JOIN operations operation
					   ON operation.operation_id=tool.tool_invocation_id
					 WHERE tool.tool_invocation_id=?`,
				)
				.get("tool_invocation_locator_rollback"),
		).toMatchObject({
			operation_status: "finished",
			outcome: "failure",
			result_item_id: expect.any(String),
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='tool_result' AND producer_turn_id=?",
				)
				.get(owner.turn_id),
		).toEqual({ count: 1 });
		expect(materializeToolResult(db, readNormalizedToolResultItemSync(
			db,
			resultItemIdFor(db, "tool_invocation_locator_rollback"),
		))).toMatchObject({
			ok: false,
			error: { code: "tool_terminal_persistence_failed" },
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT artifact_id, operation_id, role, ordinal FROM artifact_links",
				)
				.all(),
		).toEqual([{
			artifact_id: artifact.artifact_id,
			operation_id: otherInvocation.tool_invocation_id,
			role: "output",
			ordinal: 0,
		}]);
		// Only the pre-existing image and its original owner's link survive.
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifacts").get()).toEqual(
			{ count: 1 },
		);
	});

	it("returns the exact terminal model-origin result on retry and fences conflicts", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "retry_fence");
		const service = createToolInvocationService({
			registry: createToolRegistry([storageEchoToolHandler()]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const toolInput = { text: "stable terminal result" };
		const source = createModelToolSource(db, owner, {
			suffix: "retry_fence",
			tool_id: "tool:fake.echo",
			arguments_json: toolInput,
		});
		const request = {
			tool_id: "tool:fake.echo",
			input: toolInput,
			surface: "captain_agent_tool_call" as const,
			tool_invocation_id: "tool_invocation_retry_fence",
			operation_id: "tool_invocation_retry_fence",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		};
		const first = await service.execute(request);
		const beforeCounts = db.sqlite
			.prepare(
				`SELECT
				   (SELECT COUNT(*) FROM conversation_items) AS items,
				   (SELECT COUNT(*) FROM events) AS events`,
			)
			.get();
		const retry = await service.execute(request);
		expect(retry.result).toEqual(first.result);
		expect(
			db.sqlite
				.prepare(
					`SELECT
					   (SELECT COUNT(*) FROM conversation_items) AS items,
					   (SELECT COUNT(*) FROM events) AS events`,
				)
				.get(),
		).toEqual(beforeCounts);
		await expect(
			service.execute({ ...request, input: { text: "conflicting retry" } }),
		).rejects.toThrow("Conflicting ToolInvocation retry identity");
		expect(() =>
			completeToolInvocation(db, {
				tool_invocation_id: request.tool_invocation_id,
				outcome: "success",
				result: { echoed: "late write" },
			}),
		).toThrow("tool_completion_fenced");
	});

	it("keeps direct ToolNode results on ToolInvocation without adding a ConversationItem", async () => {
		const db = await openTempSessionDb();
		const owner = createRunningToolOwner(db, "direct_no_item");
		const service = createToolInvocationService({
			registry: createToolRegistry([storageEchoToolHandler()]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const before = db.sqlite
			.prepare(
				"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='tool_result'",
			)
			.get();
		const execution = await service.execute({
			tool_id: "tool:fake.echo",
			input: { text: "direct result" },
			surface: "tool_node",
			tool_invocation_id: "tool_invocation_direct_no_item",
			operation_id: "tool_invocation_direct_no_item",
			provenance: {
				session_id: db.session.session_id,
				flow_run_id: owner.flow_run_id,
				node_run_id: owner.node_run_id,
				graph_node_id: "tool",
			},
		});
		expect(execution.result).toMatchObject({
			ok: true,
			structured: { echoed: "direct result" },
		});
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='tool_result'",
				)
				.get(),
		).toEqual(before);
		expect(
			db.sqlite
				.prepare(
					"SELECT result_item_id, result_json FROM tool_invocations WHERE tool_invocation_id=?",
				)
				.get("tool_invocation_direct_no_item"),
		).toMatchObject({
			result_item_id: null,
			result_json: JSON.stringify({ echoed: "direct result" }),
		});
	});

	it("retains mutable Flow, Node, and current variable evidence from S after S+1 changes", async () => {
		let db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "fixed_snapshot");
		const snapshot = createGraphWithSnapshot(db, {
			graph_id: "graph_fixed_snapshot",
			graph_snapshot_id: "snapshot_fixed_snapshot",
			graph_json: graphSnapshotDocument(
				createGraphFixtureBuilder({
					contract: {
						variables: [{ name: "answer", type: "number", initial: 0 }],
					},
				})
					.start("start")
					.typeScriptNode("worker", {
						code: "return 1;",
						writes_variables: ["answer"],
					})
					.end("end")
					.edge("edge_start_worker", "start", "worker")
					.edge("edge_worker_end", "worker", "end")
					.build(),
			),
		});
		const flowRun = createFlowRun(db, {
			flow_run_id: "flow_fixed_snapshot",
			graph_snapshot_id: snapshot.graph_snapshot_id,
		});
		markFlowRunRunning(db, flowRun.flow_run_id);
		const node = createNodeRun(db, {
			node_run_id: "node_fixed_snapshot",
			flow_run_id: flowRun.flow_run_id,
			graph_node_id: "worker",
			status: "ready",
		});
		startNodeRun(db, node.node_run_id);
		writeFlowRunVariable(db, {
			flow_run_id: flowRun.flow_run_id,
			variable_name: "answer",
			is_set: true,
			value: 1,
			node_run_id: node.node_run_id,
		});

		const service = createToolInvocationService({
			registry: createToolRegistry(
				createIntrospectionToolHandlers((domain, request, context) => {
					if (domain === "graph") throw new Error("Unexpected graph read");
					return db.transaction((tx) =>
						readIntrospection(tx, domain, request, context),
					);
				}),
			),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const saved: Array<{ itemId: string; result: unknown }> = [];
		for (const view of ["variables", "summary"] as const) {
			const input = { view, flow_run_id: flowRun.flow_run_id };
			const source = createModelToolSource(db, owner, {
				suffix: `fixed_${view}_s`,
				tool_id: "tool:introspection.flow",
				arguments_json: input,
			});
			const execution = await service.execute({
				tool_id: "tool:introspection.flow",
				input,
				surface: "captain_agent_tool_call",
				tool_invocation_id: `tool_invocation_fixed_${view}_s`,
				operation_id: `tool_invocation_fixed_${view}_s`,
				model_tool_call_id: source.model_tool_call_id,
				provenance: source.provenance,
			});
			expect(execution.result.ok).toBe(true);
			saved.push({
				itemId: resultItemIdFor(db, `tool_invocation_fixed_${view}_s`),
				result: execution.result,
			});
		}
		expect(saved[0]?.result).toMatchObject({
			structured: {
				data: {
					items: [
						expect.objectContaining({
							variable_name: "answer",
							value: expect.objectContaining({ value: 1 }),
						}),
					],
				},
			},
		});
		expect(saved[1]?.result).toMatchObject({
			structured: {
				data: {
					flow_run_id: flowRun.flow_run_id,
					status: "running",
					current_nodes: {
						items: [
							expect.objectContaining({
								node_run_id: node.node_run_id,
								status: "running",
							}),
						],
					},
				},
			},
		});
		writeFlowRunVariable(db, {
			flow_run_id: flowRun.flow_run_id,
			variable_name: "answer",
			is_set: true,
			value: 2,
			node_run_id: node.node_run_id,
		});
		publishNodeResult(db, {
			node_run_id: node.node_run_id,
			value: { kind: "text", text: "finished at S+1" },
		});
		terminalizeFlowRun(db, {
			flow_run_id: flowRun.flow_run_id,
			status: "succeeded",
		});

		const currentS = await readLatestEventSeq(db);
		expect(
			db.transaction((tx) =>
				readIntrospectionFlowRun(tx, currentS, {
					view: "variables",
					flow_run_id: flowRun.flow_run_id,
				}),
			),
		).toMatchObject({
			items: [
				expect.objectContaining({
					variable_name: "answer",
					value: expect.objectContaining({ value: 2 }),
				}),
			],
		});
		expect(
			db.transaction((tx) =>
				readIntrospectionFlowRun(tx, currentS, {
					view: "summary",
					flow_run_id: flowRun.flow_run_id,
				}),
			),
		).toMatchObject({ status: "succeeded" });
		expect(
			db.transaction((tx) =>
				readIntrospectionFlowRun(tx, currentS, {
					view: "nodes",
					flow_run_id: flowRun.flow_run_id,
				}),
			),
		).toMatchObject({
			items: [
				expect.objectContaining({
					node_run_id: node.node_run_id,
					status: "succeeded",
				}),
			],
		});

		for (const entry of saved) {
			expect(
				materializeToolResult(
					db,
					readNormalizedToolResultItemSync(db, entry.itemId),
				),
			).toEqual(entry.result);
		}
		db = await reopenTempSessionDb(db);
		for (const entry of saved) {
			expect(
				materializeToolResult(
					db,
					readNormalizedToolResultItemSync(db, entry.itemId),
				),
			).toEqual(entry.result);
		}
	});

	it("reads a stored old single-tool Introspection result back as its summary only", async () => {
		// Normal product assembly cannot write this encoding into a version-19 Session
		// (no database constraint forbids it; a test assembly can still write it).
		// This pins that reading such a row does not throw and falls back to the summary.
		const db = await openTempSessionDb();
		const owner = createRunningCaptainTurn(db, "legacy_payload");
		const service = createToolInvocationService({
			registry: createToolRegistry(
				createIntrospectionToolHandlers(() => ({ ok: true, summary: "Placeholder result." })),
			),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const input = { view: "tools" };
		const source = createModelToolSource(db, owner, {
			suffix: "legacy_payload",
			tool_id: "tool:introspection.query",
			arguments_json: input,
		});
		const execution = await service.execute({
			tool_id: "tool:introspection.query",
			input,
			surface: "captain_agent_tool_call",
			tool_invocation_id: "tool_invocation_legacy_payload",
			operation_id: "tool_invocation_legacy_payload",
			model_tool_call_id: source.model_tool_call_id,
			provenance: source.provenance,
		});
		expect(execution.result).toMatchObject({ ok: true });
		const itemId = resultItemIdFor(db, "tool_invocation_legacy_payload");
		// Items are immutable; lift that trigger on this temporary database only to
		// plant the old row, then restore it from its own stored definition.
		const trigger = db.sqlite
			.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'conversation_items_no_update'")
			.get() as { sql: string };
		db.sqlite.exec("DROP TRIGGER conversation_items_no_update");
		db.sqlite
			.prepare("UPDATE conversation_items SET json_body = ? WHERE item_id = ?")
			.run(JSON.stringify(LEGACY_INTROSPECTION_LOCATOR_RESULT), itemId);
		db.sqlite.exec(trigger.sql);
		const reopened = await reopenTempSessionDb(db);

		const normalized = readNormalizedToolResultItemSync(reopened, itemId);
		expect(normalized).toEqual(LEGACY_INTROSPECTION_LOCATOR_RESULT);
		const summary = "Loaded 1 tool invocations evidence item(s).";
		const restored = materializeToolResult(reopened, normalized);
		expect(restored).toEqual({ ok: true, summary });

		// The same row as it reaches a model request: one tool result with only the summary.
		const followup = renderToolResultFollowups([
			{ toolId: "tool:introspection.query", toolCallId: "call_legacy_payload", ...restored, toolArguments: input },
		])[0]?.tool_result;
		expect(followup).toMatchObject({ toolId: "tool:introspection.query", ok: true, summary });
		expect(followup?.structured).toBeUndefined();
		expect(followup?.modelText).toBeUndefined();

		// Operation detail: no records and no materialization error.
		const detail = await readOperationDetail({
			db: reopened, sessionId: reopened.session.session_id, projectRoot: reopened.session.project_root,
		} as unknown as AppServerContext, "tool_invocation_legacy_payload");
		expect(detail).toMatchObject({ status: "ok", view: { kind: "tool", tool_id: "tool:introspection.query" } });
		const view = (detail as { view: { introspection?: Record<string, unknown> } }).view.introspection;
		expect(view?.result).toBeUndefined();
		expect(view?.records).toBeUndefined();
		expect(view?.materialization_error).toBeUndefined();
		expect(view?.result_summary).toBe(summary);
	});
});

async function executeEcho(
	db: SessionDbHandle,
	owner: CaptainTurnOwner,
	service: ReturnType<typeof createToolInvocationService>,
	input: { ordinal: number; text: string },
): Promise<void> {
	const toolInput = { text: input.text };
	const source = createModelToolSource(db, owner, {
		suffix: `locator_echo_${input.ordinal}`,
		tool_id: "tool:fake.echo",
		arguments_json: toolInput,
	});
	await service.execute({
		tool_id: "tool:fake.echo",
		input: toolInput,
		surface: "captain_agent_tool_call",
		tool_invocation_id: `tool_invocation_locator_echo_${input.ordinal}`,
		operation_id: `tool_invocation_locator_echo_${input.ordinal}`,
		model_tool_call_id: source.model_tool_call_id,
		provenance: source.provenance,
	});
}

type CaptainTurnOwner = {
	session_id: string;
	actor_id: string;
	conversation_id: string;
	turn_id: string;
};

function createRunningCaptainTurn(
	db: SessionDbHandle,
	suffix: string,
): CaptainTurnOwner {
	const actorId = `actor_captain_${suffix}`;
	const conversationId = `conversation_captain_${suffix}`;
	const turnId = `turn_captain_${suffix}`;
	ensureCaptainActorConversation(db, {
		actor_id: actorId,
		conversation_id: conversationId,
	});
	db.transaction((tx) => {
		const input = appendAcceptedItemInTx(tx, {
			item_id: `item_captain_${suffix}`,
			conversation_id: conversationId,
			item_kind: "user_input",
			text_body: `Run ${suffix}.`,
		});
		createTurnInTx(tx, {
			turn_id: turnId,
			conversation_id: conversationId,
			input_item_id: input.item_id,
			actor_id: actorId,
		});
	});
	startTurn(db, turnId);
	return {
		session_id: db.session.session_id,
		actor_id: actorId,
		conversation_id: conversationId,
		turn_id: turnId,
	};
}

function createModelToolSource(
	db: SessionDbHandle,
	owner: CaptainTurnOwner,
	input: { suffix: string; tool_id: string; arguments_json: JsonObject },
): {
	model_tool_call_id: string;
	provenance: CaptainTurnOwner & { model_call_id: string };
} {
	const modelCallId = `model_call_${input.suffix}`;
	const modelToolCallId = `model_tool_call_${input.suffix}`;
	const turn = db.sqlite
		.prepare("SELECT status FROM turns WHERE turn_id=?")
		.get(owner.turn_id) as { status: string } | undefined;
	if (turn?.status === "queued") startTurn(db, owner.turn_id);
	else if (turn?.status !== "running") {
		throw new Error(
			`Captain Turn is not dispatchable: ${turn?.status ?? "missing"}`,
		);
	}
	startModelCall(db, {
		model_call_id: modelCallId,
		turn_id: owner.turn_id,
		provider_id: "fake",
		model_id: "deterministic",
	});
	completeModelCall(db, {
		model_call_id: modelCallId,
		responses: [
			{
				item_kind: "tool_call",
				json_body: {
					model_tool_call_id: modelToolCallId,
					tool_id: input.tool_id,
					arguments_json: input.arguments_json,
				},
			},
		],
		stop_reason: "tool_calls",
	});
	return {
		model_tool_call_id: modelToolCallId,
		provenance: { ...owner, model_call_id: modelCallId },
	};
}

function createRunningToolOwner(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	suffix: string,
): { flow_run_id: string; node_run_id: string } {
	const graphId = `graph_tool_owner_${suffix}`;
	const snapshotId = `snapshot_tool_owner_${suffix}`;
	const flowRunId = `flow_tool_owner_${suffix}`;
	const nodeRunId = `node_tool_owner_${suffix}`;
	createGraphWithSnapshot(db, {
		graph_id: graphId,
		graph_snapshot_id: snapshotId,
		graph_json: graphSnapshotDocument(
			createGraphFixtureBuilder()
				.start("start")
				.toolNode("tool", { tool_name: "tool:fake.echo" })
				.end("end")
				.edge("edge_start_tool", "start", "tool")
				.edge("edge_tool_end", "tool", "end")
				.build(),
		),
	});
	createFlowRun(db, {
		flow_run_id: flowRunId,
		graph_snapshot_id: snapshotId,
	});
	markFlowRunRunning(db, flowRunId);
	createNodeRun(db, {
		node_run_id: nodeRunId,
		flow_run_id: flowRunId,
		graph_node_id: "tool",
		status: "ready",
	});
	startNodeRun(db, nodeRunId);
	return { flow_run_id: flowRunId, node_run_id: nodeRunId };
}

function resultItemIdFor(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	toolInvocationId: string,
): string {
	const row = db.sqlite
		.prepare(
			"SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id = ?",
		)
		.get(toolInvocationId) as { result_item_id: string | null } | undefined;
	if (!row?.result_item_id)
		throw new Error("Missing normalized ToolResult item.");
	return row.result_item_id;
}

// Generated by the pre-deletion encoder (normalizeToolResult at commit 4978be06), not hand-written.
const LEGACY_INTROSPECTION_LOCATOR_RESULT: JsonObject = {
	"error": null,
	"ok": true,
	"payload": {
		"codec": "introspection_locator_v1",
		"count": 1,
		"evidence": [
			{
				"created_at": "2026-11-12T22:36:44.868Z",
				"input": {
					"present": true,
					"value": {
						"text": "evidence-before-snapshot"
					},
					"value_kind": "object"
				},
				"invocation_surface": "captain_agent_tool_call",
				"operation_id": "tool_invocation_locator_echo_1",
				"operation_status": "finished",
				"outcome": "success",
				"provenance": {
					"conversation_id": "conversation_captain_legacy_payload",
					"turn_id": "turn_captain_legacy_payload"
				},
				"result": {
					"present": true,
					"value": {
						"ok": true,
						"structured": {
							"echoed": "evidence-before-snapshot"
						},
						"summary": "evidence-before-snapshot"
					},
					"value_kind": "object"
				},
				"source": {
					"kind": "model",
					"model_call_id": "model_call_locator_echo_1",
					"model_tool_call_id": "model_tool_call_locator_echo_1",
					"tool_call_item_id": "item_6b6065fc85e34cf583870ee0520df626"
				},
				"source_kind": "model",
				"terminal_at": "2026-11-12T22:36:44.872Z",
				"tool_id": "tool:fake.echo",
				"tool_invocation_id": "tool_invocation_locator_echo_1",
				"updated_at": "2026-11-12T22:36:44.872Z",
				"view_boundary": {
					"event_seq": 21,
					"kind": "event_snapshot"
				}
			}
		],
		"evidence_render": "inline",
		"include_content": "preview",
		"include_debug_refs": false,
		"inspected_count": 4,
		"limit": 10,
		"ordered_result_locators": [
			{
				"ordinal": 0,
				"tool_invocation_id": "tool_invocation_locator_echo_1"
			}
		],
		"query_json": {
			"filter": {
				"tool_id": "tool:fake.echo"
			},
			"kind": "tool_invocations"
		},
		"render_profile": "obsoleteIntrospection",
		"result_kind": "tool_invocations",
		"search_exhausted": true,
		"session_id": "session_test",
		"snapshot_event_seq": 21,
		"summary": "Loaded 1 tool invocations evidence item(s).",
		"truncated": false,
		"truncated_present": true
	},
	"payload_kind": "tool_result",
	"render_profile": "toolResult",
	"tool_invocation_id": "tool_invocation_legacy_payload"
};
