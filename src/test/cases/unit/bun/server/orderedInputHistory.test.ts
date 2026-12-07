import { describe, expect, it } from "vitest";
import { createProviderBackedCaptainGraphGeneratorAppServerContext, ensureCaptainSessionFacts, postCaptainUserMessageRoute, type AppServerContext } from "../../../../../server";
import type { ModelInputContentPart, TransportConversationInput } from "../../../../../core/contracts/conversationInput";
import { type AdapterStreamInput, type ModelRequest, type ModelStreamEvent } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { imageEncoder } from "../../../../../model/modelInputImages";
import { prepareModelRequestForDispatch, getModelRequestRecordingNormalizationAuthority } from "../../../../../modelContext/recordingNormalization";
import type { SessionDbHandle } from "../../../../../storage";
import { readCommandQueueStateSync } from "../../../../../storage/commands/commandQueueState";
import { readQueueEditSourceSync, submitQueueManagementCommand } from "../../../../../storage/commands/queueManagementFactOwner";
import type { QueueManagementRequest } from "../../../../../core/contracts/queueManagement";
import { wakeSessionQueueRuntime } from "../../../../../server/conversations/queueRuntimeWake";
import { createDeterministicClock, createDeterministicIdSource } from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

import { ORDERED_INPUT_PNG as PNG, stageOrderedInputFixture as orderedContent } from "../../../../support/fixtures/orderedInput.support";
import { createMcpToolHandlers } from "../../../../../tools";

class ImageHistoryAdapter extends FakeProviderAdapter {
	readonly requests: ModelRequest[] = [];
	readonly resolved: string[][] = [];
	constructor(private readonly response?: (input: AdapterStreamInput, ordinal: number) => AsyncIterable<ModelStreamEvent>) {
		super({ id: "image-history", imageInput: true });
	}
	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.requests.push(input.request);
		this.resolved.push(input.request.input.flatMap((item) => (item.content ?? []).flatMap((part) => part.type === "image" ? [imageEncoder(input)(part)] : [])));
		if (this.response) { yield* this.response(input, this.requests.length); return; }
		yield { kind: "text_delta", text: input.request.tool_choice === "none" ? "Earlier conversation summary." : "Acknowledged." };
		yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
	}
}

async function context(db: SessionDbHandle, adapter: ImageHistoryAdapter, threshold?: number) {
	const clock = createDeterministicClock({ now: "2026-09-12T00:00:00Z", step_ms: 1 });
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
		ids: createDeterministicIdSource(`ordered-${db.session.session_id}-${adapter.requests.length}`), now: () => clock.tick(),
		model: { provider_id: adapter.id, model_id: "image-model" },
		graphGeneratorModel: { provider_id: adapter.id, model_id: "image-model" },
		modelAdapters: [adapter],
		captainContextCompactionThresholdTokens: threshold,
	});
}

function send(ctx: AppServerContext, id: string, input: string | TransportConversationInput) {
	return postCaptainUserMessageRoute(ctx, { sessionId: ctx.sessionId }, {
		client_command_id: id, payload: {
			...(typeof input === "string" ? { message_text: input } : { input_content: input }),
			conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" },
		},
	});
}

function parts(request: ModelRequest | undefined): ModelInputContentPart[] {
	return request?.input.flatMap((item) => item.content ?? []) ?? [];
}

describe("Ordered accepted input through actual Captain history", () => {
	it("lets the summariser see MCP tool images and user images, then continues from the checkpoint", async () => {
		const db = await openTempSessionDb("mcp-image-compaction");
		const adapter = new ImageHistoryAdapter(async function* (input, ordinal) {
			if (ordinal === 1) {
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "mcp_capture", tool_id: "mcp:editor.capture", arguments_json: {}, provider_metadata: { provider_call_id: "mcp_capture", provider_tool_name: "mcp_editor_capture" } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
			} else {
				yield { kind: "text_delta", text: input.request.tool_choice === "none" ? `CHECKPOINT_${ordinal}: a viewport screenshot and two uploaded images.` : "Retained screenshot context." };
				yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			}
		});
		const ctx = await context(db, adapter, 1);
		ctx.toolInvocationService?.replaceHandlersBySource({ source_component: "mcp", handlers: createMcpToolHandlers({
			catalog: { generated_at: "2026-09-22", tools: [{ server_id: "editor", tool_name: "capture" }] },
			executeTool: () => ({ ok: true, summary: "Captured image.", content: [{ role: "mcp.tool.result.image", mime: "image/png", value: { type: "image", data: PNG.toString("base64") } }] }),
		}) });
		const captured = await send(ctx, "capture", "Capture the viewport.");
		expect(captured.body, JSON.stringify(captured.body)).toMatchObject({ status: "completed" });
		expect(adapter.requests[1]?.input.find((item) => item.kind === "tool_result")?.tool_result?.images).toHaveLength(1);
		expect((await send(ctx, "compare", await orderedContent(db))).body).toMatchObject({ status: "completed" });
		expect((await send(ctx, "retain", "Remember the screenshot and uploaded images.")).body).toMatchObject({ status: "completed" });
		const compactions = adapter.requests.flatMap((request, index) => request.tool_choice === "none" ? [index] : []);
		expect(compactions.length).toBeGreaterThanOrEqual(2);
		// The first compaction is the "compare" request itself: the summariser sees the tool image and both uploads.
		const first = adapter.requests[compactions[0]!]!;
		expect(first.input.flatMap((item) => item.tool_result?.images ?? [])).toHaveLength(1);
		expect(parts(first).filter((part) => part.type === "image")).toHaveLength(2);
		// After the last compaction the request starts from the checkpoint; the summarised images are not sent again.
		const after = adapter.requests[compactions.at(-1)! + 1]!;
		const history = after.input.filter((item) => item.layer === "owning_actor_history");
		expect(history[0]?.title).toBe("Earlier context checkpoint");
		expect(history[0]?.text).toContain("CHECKPOINT_");
		expect(after.input.flatMap((item) => item.tool_result?.images ?? [])).toHaveLength(0);
		expect(parts(after).filter((part) => part.type === "image")).toHaveLength(0);
		const rows = db.sqlite.prepare("SELECT count(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get();
		expect(rows).toEqual({ n: compactions.length });
		await ctx.captainInteractionService?.waitForIdle?.();
	});
	it("executes a moved and edited mixed-image input from its replacement facts after Hold release", async () => {
		const db = await openTempSessionDb("ordered-captain-edit");
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		const adapter = new ImageHistoryAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) await held;
			yield { kind: "text_delta", text: "Finished." };
			yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
		});
		const ctx = await context(db, adapter);
		const queueScope = "conversation:conversation_captain";
		const manage = (action: Omit<QueueManagementRequest, "queue_scope" | "expected_snapshot_event_seq"> & Record<string, unknown>) => {
			const result = submitQueueManagementCommand(db, { ...action, queue_scope: queueScope,
				expected_snapshot_event_seq: readCommandQueueStateSync(db, queueScope).snapshot_event_seq,
				now: ctx.now?.() } as QueueManagementRequest);
			expect(result).toMatchObject({ kind: "accepted" });
		};
		const a = send(ctx, "active", "Active task.");
		await expect.poll(() => adapter.requests.length).toBe(1);
		const b = send(ctx, "image-original", await orderedContent(db));
		const c = send(ctx, "move-first", "Run before the images.");
		try {
			const [bId, cId] = readCommandQueueStateSync(db, queueScope).ordered_command_ids;
			if (!bId || !cId) throw new Error("Missing pending inputs");
			const old = readQueueEditSourceSync(db, bId);
			if (!old) throw new Error("Missing editable input");
			const images = old.parts.filter((part) => part.type === "image");
			manage({ command_type: "queue.hold", client_command_id: "hold" });
			manage({ command_type: "queue.item.move", client_command_id: "move", target_command_id: cId, before_command_id: bId });
			manage({ command_type: "queue.item.edit", client_command_id: "edit", target_command_id: bId, input_content: { parts: [
				{ type: "text", text: "Edited image order" },
				{ type: "retained_image", source_item_id: old.input_item_id, part_ordinal: images[1].part_ordinal, artifact_id: images[1].artifact_id, detail: "low" },
				{ type: "text", text: "Then the earlier image" },
				{ type: "retained_image", source_item_id: old.input_item_id, part_ordinal: images[0].part_ordinal, artifact_id: images[0].artifact_id, detail: "high" },
			] } });
			await expect(b).resolves.toMatchObject({ body: { status: "failed", error: { code: "queue_item_cancelled" } } });
			release(); await a;
			expect(adapter.requests).toHaveLength(1);
			manage({ command_type: "queue.release", client_command_id: "release" });
			await wakeSessionQueueRuntime(ctx, queueScope); await c;
			expect(adapter.requests).toHaveLength(3);
			expect(adapter.requests[1]?.input.find((item) => item.title === "Current user message")?.text).toBe("Run before the images.");
			const current = adapter.requests[2]?.input.find((item) => item.title === "Current user message");
			expect(current?.content?.map((part) => part.type)).toEqual(["text", "image", "text", "image"]);
			expect(current?.content?.filter((part) => part.type === "image").map((part) => [part.artifact_id, part.part_ordinal, part.detail])).toEqual([
				[images[1].artifact_id, 1, "low"], [images[0].artifact_id, 3, "high"],
			]);
			expect(JSON.stringify(adapter.requests)).not.toContain("Compare the first");
			expect(adapter.resolved[2]).toEqual([PNG.toString("base64"), PNG.toString("base64")]);
		} finally {
			release();
			ctx.captainInteractionService?.dispose?.();
			await Promise.allSettled([a, b, c]);
			await ctx.captainInteractionService?.waitForIdle?.();
		}
	});

	it("keeps T-I-T-I, materializes actual bytes, and reloads image-only history without JSON envelopes", async () => {
		let db = await openTempSessionDb("ordered-captain");
		const adapter = new ImageHistoryAdapter();
		let ctx = await context(db, adapter);
		const content = await orderedContent(db);
		expect((await send(ctx, "mixed", content)).body).toMatchObject({ status: "completed" });
		const first = parts(adapter.requests[0]);
		expect(first.map((part) => part.type)).toEqual(["text", "image", "text", "image"]);
		expect(first.filter((part) => part.type === "image").map((part) => [part.part_ordinal, part.detail])).toEqual([[1, "low"], [3, "high"]]);
		expect(adapter.resolved[0]).toEqual([PNG.toString("base64"), PNG.toString("base64")]);
		expect(JSON.stringify(adapter.requests[0])).not.toContain(PNG.toString("base64"));
		const firstRequest = adapter.requests[0];
		if (!firstRequest) throw new Error("Missing first request");
		const immutable = prepareModelRequestForDispatch(firstRequest);
		expect(parts(immutable)).toEqual(first);
		expect(getModelRequestRecordingNormalizationAuthority(immutable)).toBeDefined();
		const changed = parts(immutable)[1];
		if (changed?.type !== "image") throw new Error("Missing image fixture");
		changed.detail = "auto";
		expect(() => getModelRequestRecordingNormalizationAuthority(immutable)).toThrow(/mutation/);
		const imageOnly = await orderedContent(db);
		imageOnly.parts = imageOnly.parts.filter((part) => part.type === "image").slice(0, 1);
		expect((await send(ctx, "image-only", imageOnly)).body).toMatchObject({ status: "completed" });
		expect(adapter.requests[1]?.input.find((item) => item.title === "Current user message")).toMatchObject({ text: "", content: [{ type: "image", part_ordinal: 0 }] });
		await ctx.captainInteractionService?.waitForIdle?.();
		db = await reopenTempSessionDb(db);
		ctx = await context(db, adapter);
		expect((await send(ctx, "after-reopen", "Continue comparing.")).body).toMatchObject({ status: "completed" });
		expect(parts(adapter.requests[2]).map((part) => part.type)).toEqual(["text", "image", "text", "image", "image"]);
		expect(adapter.requests[2]?.input.filter((item) => item.content).map((item) => item.text)).toEqual(["Compare the first\nwith the second", ""]);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM artifact_links WHERE role='input'").get()).toEqual({ count: 8 });
	});

	it("does not expose a queued image in an earlier Turn's tool continuation", async () => {
		const db = await openTempSessionDb("queued-image-history");
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const adapter = new ImageHistoryAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) {
				await gate;
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "list_before_queued_image", tool_id: "tool:graph.list", arguments_json: {} } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
			} else {
				yield { kind: "text_delta", text: "Finished." };
				yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			}
		});
		const ctx = await context(db, adapter);
		const first = send(ctx, "before-image", "List graphs first.");
		await expect.poll(() => adapter.requests.length).toBe(1);
		const queued = send(ctx, "queued-image", await orderedContent(db));
		await expect.poll(() => db.sqlite.prepare("SELECT status FROM commands WHERE client_command_id='queued-image'").get()).toEqual({ status: "queued" });
		release();
		await Promise.all([first, queued]);
		expect(parts(adapter.requests[0])).toEqual([]);
		expect(adapter.requests).toHaveLength(3);
		expect(parts(adapter.requests[1])).toEqual([]);
		expect(adapter.requests[1]?.input.some((item) => item.kind === "tool_result")).toBe(true);
		expect(parts(adapter.requests[2]).map((part) => part.type)).toEqual(["text", "image", "text", "image"]);
	});

	it("compacts again in later Turns and after reopen, each checkpoint building on the previous one", async () => {
		let db = await openTempSessionDb("image-compaction");
		const adapter = new ImageHistoryAdapter();
		let ctx = await context(db, adapter, 1);
		await send(ctx, "a", await orderedContent(db));
		await send(ctx, "b", "Remember these.");
		await send(ctx, "c", "Continue.");
		const compactions = () => adapter.requests.flatMap((request, index) => request.tool_choice === "none" ? [index] : []);
		expect(compactions().length).toBeGreaterThanOrEqual(2);
		// The first compaction sees the uploaded images; the second summarises the first checkpoint instead of them.
		expect(parts(adapter.requests[compactions()[0]!]).filter((part) => part.type === "image")).toHaveLength(2);
		const second = adapter.requests[compactions()[1]!]!;
		expect(second.input.find((item) => item.title === "Earlier context checkpoint")?.text).toContain("Earlier conversation summary.");
		expect(parts(second).filter((part) => part.type === "image")).toHaveLength(0);
		await ctx.captainInteractionService?.waitForIdle?.();
		db = await reopenTempSessionDb(db);
		ctx = await context(db, adapter, 1);
		const reopened = await send(ctx, "d", "After reopen.");
		expect(reopened.body, JSON.stringify(reopened.body)).toMatchObject({ status: "completed" });
		const last = adapter.requests.at(-1)!;
		expect(last.tool_choice).toBeUndefined();
		expect(last.input.find((item) => item.layer === "owning_actor_history")?.title).toBe("Earlier context checkpoint");
		expect(db.sqlite.prepare("SELECT count(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get())
			.toEqual({ n: compactions().length });
	});
});
