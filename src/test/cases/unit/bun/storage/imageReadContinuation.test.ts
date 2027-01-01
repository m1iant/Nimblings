import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { type AppServerContext, readOperationDetail } from "../../../../../server";
import { readToolResultFollowups } from "../../../../../execution";
import { type ModelRequest, renderToolResultFollowups } from "../../../../../modelContext";
import { HttpModelProviderAdapter, generateDurableModel } from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createSessionImageResolver,
	createStorageModelCallPersistence,
	createStorageToolInvocationPersistence,
	readArtifactBytesSync,
	startTurn,
} from "../../../../../storage";
import { createToolInvocationService, createToolRegistry, imageReadHandler } from "../../../../../tools";
import { createRunningTestTurnOwner } from "../../../../support/harnesses/storageHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";

// Actual PNG: two pixels, red followed by blue; valid CRC and compressed scanline.
const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGP4zwAE/wEHAAH/4iOeWQAAAABJRU5ErkJggg==";
const bytes = Buffer.from(png, "base64");

describe("tool:image.read through the real durable continuation boundary", () => {
	it("keeps the snapshot it read, sends real pixels to the provider and shows them in Operation Detail", async () => {
		let db = await openTempSessionDb();
		const source = join(db.session.project_root, "screenshot.png");
		writeFileSync(source, bytes);
		const owner = createRunningTestTurnOwner(db, "image_read");
		const toolCall = {
			tool_call_id: "call_look",
			tool_id: "tool:image.read",
			arguments_json: { path: "screenshot.png" },
			provider_metadata: { provider_call_id: "call_look", provider_tool_name: "image_read" },
		};
		const initial = await generateDurableModel({
			request: {
				model: { provider_id: "fake", model_id: "deterministic" },
				provenance: owner,
				input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", priority: 1, text: "Look at the screenshot." }],
			},
			adapter: new FakeProviderAdapter({ scripts: [{ script_id: "look", events: [{ kind: "tool_call_completed", tool_call: toolCall }] }] }),
			persistence: createStorageModelCallPersistence({ db }),
			execution: { model_call_id: "model_look", operation_id: "model_look" },
		});
		expect(initial.status).toBe("completed");
		const modelChecks: Array<string | undefined> = [];
		const service = createToolInvocationService({
			registry: createToolRegistry([imageReadHandler({
				defaultCwd: db.session.project_root,
				modelAcceptsImages: (context) => { modelChecks.push(context.provenance.model_call_id); return true; },
			})]),
			persistence: createStorageToolInvocationPersistence({ db }),
		});
		const execution = await service.invokeModelToolCall({
			tool_call: initial.tool_calls?.[0] ?? toolCall,
			surface: "captain_agent_tool_call",
			provenance: { ...owner, model_call_id: "model_look" },
			tool_invocation_id: "invocation_look",
			operation_id: "invocation_look",
		});
		expect(modelChecks).toEqual(["model_look"]);
		expect(execution.result.ok).toBe(true);
		const image = execution.result.images?.[0];
		if (!image) throw new Error("Missing image result");
		expect(image).toMatchObject({ mime: "image/png", width: 2, height: 1, size_bytes: bytes.length, source_tool_invocation_id: "invocation_look", part_ordinal: 0 });
		expect(db.sqlite.prepare("SELECT artifact_kind, storage_kind FROM artifacts WHERE artifact_id=?").get(image.artifact_id))
			.toEqual({ artifact_kind: "tool.image.read.snapshot", storage_kind: "file" });

		// Changing the source file afterwards never changes the stored result.
		writeFileSync(source, Buffer.from("replaced later"));
		expect(Buffer.from(readArtifactBytesSync(db, image.artifact_id) ?? [])).toEqual(bytes);

		const snapshots = readToolResultFollowups(db, owner.turn_id);
		expect(snapshots[0]?.snapshot.images).toEqual([image]);
		const request: ModelRequest = {
			model: { provider_id: "openai", model_id: "gpt-6-astra" },
			input: renderToolResultFollowups(snapshots.map(({ snapshot }) => snapshot)),
			provenance: owner,
		};
		expect(JSON.stringify(request)).not.toContain(png);
		let wire = {} as { input: [unknown, { output: unknown[] }] };
		const fetch = vi.fn(async (ignoredUrl: unknown, init?: RequestInit) => {
			wire = JSON.parse(String(init?.body));
			return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { id: "response_look", status: "completed" } })}\n\n`);
		});
		startTurn(db, owner.turn_id);
		const response = await generateDurableModel({
			request,
			adapter: new HttpModelProviderAdapter({ provider_id: "openai", api_key_env: "FIXTURE", readEnv: () => "fixture", liveProviderCalls: true, fetch }),
			persistence: createStorageModelCallPersistence({ db }),
			imageResolver: createSessionImageResolver(db),
			execution: { model_call_id: "model_vision", operation_id: "model_vision" },
		});
		expect(response.status).toBe("completed");
		expect(wire.input[1].output[1]).toMatchObject({ type: "input_text", text: expect.stringContaining(image.artifact_id) });
		expect(wire.input[1].output[2]).toEqual({ type: "input_image", image_url: `data:image/png;base64,${png}`, detail: "auto" });
		expect(String((wire.input[1].output[0] as { text: string }).text)).toContain("2x1 PNG");

		db = await reopenTempSessionDb(db);
		expect(Buffer.from((await createSessionImageResolver(db)(image)).bytes)).toEqual(bytes);
		const context: AppServerContext = {
			db, sessionId: db.session.session_id, projectRoot: db.session.project_root,
			flowRunService: { async startGraphVersionRun() { throw new Error("unused"); } },
		};
		const detail = await readOperationDetail(context, "invocation_look");
		expect(detail).toMatchObject({
			status: "ok",
			view: {
				kind: "tool",
				tool_id: "tool:image.read",
				image: {
					image_detail_kind: "read",
					path: "screenshot.png",
					mime: "image/png",
					width: 2,
					height: 1,
					size_bytes: bytes.length,
					content_url: `/sessions/${db.session.session_id}/artifacts/${image.artifact_id}/content`,
				},
			},
		});
	});
});
