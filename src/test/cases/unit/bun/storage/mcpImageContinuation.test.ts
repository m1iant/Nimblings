import { closeSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
	type AppServerContext,
	readOperationDetail,
	readOperationDetailAtEventSeq,
} from "../../../../../server";
import { prepareArtifactContentResponse } from "../../../../../server/http/artifactContentResponse";
import { readToolResultFollowups } from "../../../../../execution";
import {
	renderToolResultFollowups,
	type ModelRequest,
} from "../../../../../modelContext";
import {
	HttpModelProviderAdapter,
	generateDurableModel,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { prepareModelInputImages } from "../../../../../model/modelInputImages";
import {
	createSessionImageResolver,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	getArtifactSync,
	readArtifactBytesSync,
	startTurn,
} from "../../../../../storage";
import {
	createMcpToolHandlers,
	createToolInvocationService,
	createToolRegistry,
} from "../../../../../tools";
import {
	createRunningTestTurnOwner,
} from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// Actual PNG: two pixels, red followed by blue; valid CRC and compressed scanline.
const png =
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==";
const bytes = Buffer.from(png, "base64");
type WirePayload = {
	input: [{ [key: string]: unknown }, { output: unknown[] }];
	messages: [{ content: unknown[] }, { content: [{ content: unknown[] }] }];
};

describe("MCP tool images through the real durable continuation boundary", () => {
	it.each(["openai", "anthropic"] as const)(
		"retains bytes and originating tool result through reopen and %s dispatch",
		async (family) => {
			let db = await openTempSessionDb();
			const owner = createRunningTestTurnOwner(db, `mcp_image_${family}`);
			const toolCall = {
				tool_call_id: "call_screenshot",
				tool_id: "mcp:editor.screenshot",
				arguments_json: { viewport: "game" },
				provider_metadata: {
					provider_call_id: "call_screenshot",
					provider_tool_name: "mcp_editor_screenshot",
				},
			};
			const initialRequest: ModelRequest = {
				model: { provider_id: "fake", model_id: "deterministic" },
				provenance: owner,
				input: [
					{
						kind: "history",
						role_hint: "user",
						layer: "owning_actor_history",
						priority: 1,
						text: "Inspect the game screenshot.",
					},
				],
			};
			expect(
				db.sqlite
					.prepare("SELECT status FROM turns WHERE turn_id=?")
					.get(owner.turn_id),
			).toMatchObject({ status: "running" });
			const initial = await generateDurableModel({
				request: initialRequest,
				adapter: new FakeProviderAdapter({
					scripts: [
						{
							script_id: "screenshot",
							events: [{ kind: "tool_call_completed", tool_call: toolCall }],
						},
					],
				}),
				persistence: createStorageModelCallPersistence({ db }),
				execution: {
					model_call_id: "model_screenshot",
					operation_id: "model_screenshot",
				},
			});
			expect(initial.status).toBe("completed");
			const service = createToolInvocationService({
				registry: createToolRegistry(
					createMcpToolHandlers({
						catalog: {
							generated_at: "2026-09-22T00:00:00Z",
							tools: [{ server_id: "editor", tool_name: "screenshot" }],
						},
						executeTool: () => ({
							ok: true,
							summary: "Captured game.",
							content: [
								{
									role: "mcp.tool.result.text",
									mime: "text/plain",
									value: "Current game viewport",
								},
								{
									role: "mcp.tool.result.image",
									mime: "image/png",
									value: { type: "image", data: png, mimeType: "image/png" },
								},
							],
						}),
					}),
				),
				persistence: createStorageToolInvocationPersistence({ db }),
			});
			const execution = await service.invokeModelToolCall({
				tool_call: initial.tool_calls?.[0] ?? toolCall,
				surface: "captain_agent_tool_call",
				provenance: { ...owner, model_call_id: "model_screenshot" },
				tool_invocation_id: "invocation_screenshot",
				operation_id: "invocation_screenshot",
			});
			expect(execution.result.ok).toBe(true);
			const image = execution.result.images?.[0];
			if (!image) throw new Error("Missing image result");
			expect(image).toMatchObject({
				mime: "image/png",
				width: 2,
				height: 1,
				size_bytes: bytes.length,
				source_tool_invocation_id: "invocation_screenshot",
				part_ordinal: 1,
			});
			expect(getArtifactSync(db, image.artifact_id)).toMatchObject({
				mime: "image/png",
				storage_kind: "file",
				sha256: image.sha256,
			});
			expect(
				Buffer.from(readArtifactBytesSync(db, image.artifact_id) ?? []),
			).toEqual(bytes);
			const before = db.sqlite
				.prepare(
					"SELECT source_model_call_id,source_tool_call_item_id,result_item_id FROM tool_invocations WHERE tool_invocation_id=?",
				)
				.get("invocation_screenshot");
			const userCount = db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='user_input'",
				)
				.get();
			const snapshots = readToolResultFollowups(db, owner.turn_id);
			expect(snapshots[0]?.snapshot.images).toEqual([image]);
			const request: ModelRequest = {
				model: {
					provider_id: family,
					model_id: family === "openai" ? "gpt-6-astra" : "claude-opus-5",
				},
				input: renderToolResultFollowups(
					snapshots.map(({ snapshot }) => snapshot),
				),
				provenance: owner,
			};
			expect(request.input).toHaveLength(1);
			expect(request.input[0]?.kind).toBe("tool_result");
			expect(request.input[0]?.content).toBeUndefined();
			expect(JSON.stringify(request)).not.toContain(png);
			let wire = {} as WirePayload;
			const fetch = vi.fn(async (ignoredUrl: unknown, init?: RequestInit) => {
				wire = JSON.parse(String(init?.body));
				const events =
					family === "openai"
						? [
								{
									type: "response.completed",
									response: { id: "response_image", status: "completed" },
								},
							]
						: [
								{
									type: "message_start",
									message: {
										id: "message_image",
										usage: { input_tokens: 1, output_tokens: 1 },
									},
								},
								{ type: "message_delta", delta: { stop_reason: "end_turn" } },
								{ type: "message_stop" },
							];
				return new Response(
					events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
				);
			});
			let resolver = createSessionImageResolver(db);
			// Tool dependency settlement requeues the same Turn; Captain dispatch starts it again.
			startTurn(db, owner.turn_id);
			expect(
				db.sqlite
					.prepare("SELECT status FROM turns WHERE turn_id=?")
					.get(owner.turn_id),
			).toMatchObject({ status: "running" });
			const response = await generateDurableModel({
				request,
				adapter: new HttpModelProviderAdapter({
					provider_id: family,
					api_key_env: "FIXTURE",
					readEnv: () => "fixture",
					liveProviderCalls: true,
					fetch,
				}),
				persistence: createStorageModelCallPersistence({ db }),
				imageResolver: resolver,
				execution: {
					model_call_id: "model_vision",
					operation_id: "model_vision",
				},
			});
			expect(response.status).toBe("completed");
			expect(fetch).toHaveBeenCalledTimes(1);
			if (family === "openai") {
				expect(wire.input).toHaveLength(2);
				expect(wire.input[0]).toMatchObject({
					type: "function_call",
					call_id: "call_screenshot",
					arguments: JSON.stringify(toolCall.arguments_json),
				});
				expect(wire.input[1]).toMatchObject({
					type: "function_call_output",
					call_id: "call_screenshot",
				});
				expect(wire.input[1].output[1]).toMatchObject({ type: "input_text", text: expect.stringContaining(image.artifact_id) });
				expect(wire.input[1].output[2]).toEqual({
					type: "input_image",
					image_url: `data:image/png;base64,${png}`,
					detail: "auto",
				});
			} else {
				expect(wire.messages).toHaveLength(2);
				expect(wire.messages[0].content[0]).toMatchObject({
					type: "tool_use",
					id: "call_screenshot",
					input: toolCall.arguments_json,
				});
				expect(wire.messages[1].content[0]).toMatchObject({
					type: "tool_result",
					tool_use_id: "call_screenshot",
				});
				expect(wire.messages[1].content[0].content[1]).toMatchObject({ type: "text", text: expect.stringContaining(image.artifact_id) });
				expect(wire.messages[1].content[0].content[2]).toEqual({
					type: "image",
					source: { type: "base64", media_type: "image/png", data: png },
				});
			}
			expect(
				db.sqlite
					.prepare(
						"SELECT source_model_call_id,source_tool_call_item_id,result_item_id FROM tool_invocations WHERE tool_invocation_id=?",
					)
					.get("invocation_screenshot"),
			).toEqual(before);
			expect(
				db.sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM conversation_items WHERE item_kind='user_input'",
					)
					.get(),
			).toEqual(userCount);
			expect(
				db.sqlite
					.prepare(
						"SELECT artifact_id FROM artifact_links WHERE operation_id='model_vision' AND role='input'",
					)
					.all(),
			).toEqual([{ artifact_id: image.artifact_id }]);
			await expect(
				prepareModelInputImages(request, new FakeProviderAdapter(), resolver),
			).rejects.toThrow("does not accept images according to its model definition");
			const foreignDb = await openTempSessionDb();
			await expect(
				createSessionImageResolver(foreignDb)(image),
			).rejects.toThrow();
			db = await reopenTempSessionDb(db);
			expect(
				readToolResultFollowups(db, owner.turn_id)[0]?.snapshot.images,
			).toEqual([image]);
			resolver = createSessionImageResolver(db);
			expect(Buffer.from((await resolver(image)).bytes)).toEqual(bytes);
			await expect(
				resolver({ ...image, source_tool_invocation_id: "other_invocation" }),
			).rejects.toThrow();
			await expect(resolver({ ...image, part_ordinal: 0 })).rejects.toThrow();
			await expect(
				resolver({ ...image, sha256: "0".repeat(64) }),
			).rejects.toThrow();
			const context: AppServerContext = {
				db,
				sessionId: db.session.session_id,
				projectRoot: db.session.project_root,
				flowRunService: {
					async startGraphVersionRun() {
						throw new Error("unused");
					},
				},
			};
			const detail = await readOperationDetail(
				context,
				"invocation_screenshot",
			);
			expect(detail).toMatchObject({
				status: "ok",
				view: {
					kind: "tool",
					mcp: {
						images: [
							{
								artifact_id: image.artifact_id,
								width: 2,
								height: 1,
								content_ordinal: 1,
								content_url: `/sessions/${db.session.session_id}/artifacts/${image.artifact_id}/content`,
							},
						],
					},
				},
			});
			const boundary = db.sqlite
				.prepare("SELECT MAX(event_seq) AS seq FROM events")
				.get() as { seq: number };
			expect(
				await readOperationDetailAtEventSeq(
					context,
					"invocation_screenshot",
					boundary.seq,
				),
			).toMatchObject({
				status: "ok",
				view: {
					mcp: {
						images: [
							{
								content_url: `/sessions/${db.session.session_id}/artifacts/${image.artifact_id}/content?snapshot_event_seq=${boundary.seq}`,
							},
						],
					},
				},
			});
			const served = prepareArtifactContentResponse(
				context,
				image.artifact_id,
				undefined,
			);
			expect(served.kind).toBe("file");
			if (served.kind === "file") {
				try {
					expect(readFileSync(served.file_descriptor)).toEqual(bytes);
					expect(served.headers["content-type"]).toBe("image/png");
				} finally {
					closeSync(served.file_descriptor);
				}
			}
		},
	);
});
