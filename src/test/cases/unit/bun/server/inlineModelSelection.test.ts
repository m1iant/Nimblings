import { handleAppServerHttpMutationRequest, createAppServerHttpMutationRouter } from "../../../../../server/http/mutationRouter";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createInMemoryServerPushBus } from "../../../../../server/live/serverPushBus";
import { getConversationModelSelectionRoute, saveConversationModelSelection } from "../../../../../server/settings/modelSelectionCommands";
import { currentModelSelection, readConversationModelSelection, withConversationModelSelection } from "../../../../../server/settings/modelSelection";
import { readConversationPage, readElementTree, type AppServerContext } from "../../../../../server";
import { clearRemoteModelLimits, mergeRemoteModelLimits } from "../../../../../core";
import { conversationModelOverridePath, readConversationModelOverride, writeConversationModelOverride } from "../../../../../config/conversationModelOverride";
import { createStorageModelCallPersistence, createActorConversation, closeConversation } from "../../../../../storage";
import { createFileSystemToolHandlers } from "../../../../../tools";
import { wakeModelRetries } from "../../../../../model";
import { readTurnModelRetryStateSync } from "../../../../../storage/operations/modelRetryState";
import { createInMemoryTeammateRegistry, fakeTeammateDefinition } from "../../../../support/harnesses/appServerHarness";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { admitSteer, steerGate, steerCaptainContext, steerSend, SteerAdapter, steerText } from "../../../../support/fixtures/steerRuntime.support";

const route = (context: AppServerContext, id = "conversation_captain") => `/sessions/${context.sessionId}/conversations/${id}/model-selection`;
const patch = (context: AppServerContext, body: unknown, id = "conversation_captain") => handleAppServerHttpMutationRequest(context, { method: "PATCH", path: route(context, id), body: JSON.stringify(body) });

describe("inline Conversation model selection", () => {
	it("shows the live Teammate base and exact sidebar target while definitions remain separate", async () => {
		const db = await openTempSessionDb("inline-teammate-base");
		const definition = fakeTeammateDefinition(db.session.project_root, { id:"reviewer",name:"Reviewer",description:"Review",prompt:"Review",model:"definition-model",reasoningEffort:"xhigh" });
		const registry = createInMemoryTeammateRegistry([definition]);
		const childGate = steerGate();
		const adapter = new SteerAdapter(async function* (input, ordinal) {
			if (ordinal === 1) {
				yield {kind:"tool_call_completed",tool_call:{tool_call_id:"spawn_reviewer",tool_id:"tool:agent.spawn",arguments_json:{prompt:"Review",target:{kind:"teammate",teammate_id:"reviewer"}}}};
				yield {kind:"completed",response:{status:"completed",stop_reason:"tool_calls"}};
			} else { if (input.request.provenance.actor_id !== "actor_captain") await childGate.promise; yield* steerText("Done."); }
		});
		const context = await steerCaptainContext(db,adapter,{shellRuntime:"disabled",teammateRegistry:registry.registry});
		const running = steerSend(context,"spawn-captain","Delegate the review.");
		try {
			await expect.poll(() => adapter.requests.length).toBe(2);
			const conversationId = adapter.requests[1]?.provenance.conversation_id;
			if (!conversationId) throw new Error("Expected actual child Conversation");
			// Read definitions may advance; the already-acquired Turn still owns its base.
			context.teammateRegistry = createInMemoryTeammateRegistry([{...definition,model:"future-model",reasoningEffort:"low"}]).registry;
			expect(await readConversationModelSelection(context,conversationId)).toMatchObject({model_id:"definition-model",reasoning_effort:"xhigh",control:{inherited:{model_id:"definition-model",reasoning_effort:"xhigh"}}});
			expect((await patch(context,{expected_revision:0,model_id:"override-model",reasoning_effort:null},conversationId)).statusCode).toBe(200);
			const tree = await readElementTree(context);
			const all = (nodes: typeof tree.nodes): typeof tree.nodes => nodes.flatMap(node => [node,...all(node.children ?? [])]);
			expect(all(tree.nodes).find(node => node.element_id === "teammate:reviewer")?.model_selection).toMatchObject({model_id:"override-model",reasoning_effort:"xhigh",control:{conversation_id:conversationId}});
			expect((await context.teammateRegistry.get(db.session.project_root,"reviewer"))?.model).toBe("future-model");
			childGate.release();
			await running;
			closeConversation(db,conversationId,new Date().toISOString());
			expect((await readConversationModelSelection(context,conversationId))?.control?.editable).toBe(false);
			expect((await patch(context,{expected_revision:1,model_id:null,reasoning_effort:null},conversationId)).statusCode).toBe(409);
		} finally { childGate.release(); await running; }
	});

	it("resolves compaction and its following ordinary request independently at their real boundaries", async () => {
		const db = await openTempSessionDb("inline-compaction");
		const compacting = steerGate();
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 2) await compacting.promise;
			yield* steerText(ordinal === 2 ? "The user asked to retain earlier context." : "Completed the task.");
		});
		const context = await steerCaptainContext(db, adapter, { shellRuntime: "disabled", captainContextCompactionThresholdTokens: 1,
			// A frozen legacy observer proves forwarding does not mutate decorators.
			modelCallPersistenceDecorator: base => Object.freeze({ allocateIds: base.allocateIds.bind(base), writeArtifact: base.writeArtifact.bind(base), appendEvent: base.appendEvent.bind(base) }),
		});
		await steerSend(context, "before-compaction", "Remember earlier context.");
		await patch(context, { expected_revision: 0, model_id: "compact-model", reasoning_effort: "low" });
		const running = steerSend(context, "after-compaction", "Use earlier context.");
		try {
			await expect.poll(() => adapter.requests.length).toBe(2);
			expect(adapter.requests[1]).toMatchObject({ model: { model_id: "compact-model" }, inference: { reasoning_effort: "low" } });
			await patch(context, { expected_revision: 1, model_id: "answer-model", reasoning_effort: "xhigh" });
			compacting.release();
			await running;
			expect(adapter.requests).toHaveLength(3);
			expect(adapter.requests[2]).toMatchObject({ model: { model_id: "answer-model" }, inference: { reasoning_effort: "xhigh" }, provenance: { turn_id: adapter.requests[1]?.provenance.turn_id } });
		} finally { compacting.release(); await running; }
	});
	it("preserves in-flight Captain, updates the next same-Turn request, and resets to inherited base without losing Guide or real tools", async () => {
		const db = await openTempSessionDb("inline-captain");
		const gates = [steerGate(), steerGate()];
		const path = join(db.session.project_root, "value.txt");
		writeFileSync(path, "REAL_TOOL_VALUE");
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal <= 2) {
				await gates[ordinal - 1]!.promise;
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: `read_${ordinal}`, tool_id: "tool:file.read", arguments_json: { path } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
			} else yield* steerText("Done after both reads.");
		});
		const context = await steerCaptainContext(db, adapter, { serverPushBus: createInMemoryServerPushBus(), shellRuntime: "disabled",
			extraCapabilities: [{ capability_id: "inline.files", phase: "phase2", handlers: createFileSystemToolHandlers({ defaultCwd: db.session.project_root }) }] });
		const running = steerSend(context, "inline_captain_send", "Read twice then answer.");
		try {
			await expect.poll(() => adapter.requests.length).toBe(1);
			const first = adapter.requests[0]!;
			const before = JSON.stringify(first);
			const saved = await patch(context, { expected_revision: 0, model_id: "new-model", reasoning_effort: "high" });
			expect(saved.statusCode).toBe(200);
			const steer = admitSteer(db, first.provenance.turn_id!, "inline-guide", "Preserve this Guide.");
			expect(JSON.stringify(first)).toBe(before);
			gates[0]!.release();
			await expect.poll(() => adapter.requests.length).toBe(2);
			expect(adapter.requests[1]).toMatchObject({ model: { model_id: "new-model" }, inference: { reasoning_effort: "high" }, provenance: { turn_id: first.provenance.turn_id } });
			expect(adapter.requests[1]!.input.filter(item => item.provenance?.ref === steer.input_item_id)).toHaveLength(1);
			expect(adapter.requests[1]!.input.map(item => item.text).join("\n")).toContain("REAL_TOOL_VALUE");
			expect((await readConversationPage(context, "conversation_captain"))?.status).toBe("ok");
			expect((await readElementTree(context)).nodes[0]?.model_selection).toMatchObject({ model_id: "new-model", control: { revision: 1 } });
			expect((await patch(context, { expected_revision: 1, model_id: null, reasoning_effort: null })).statusCode).toBe(200);
			gates[1]!.release();
			await running;
			await context.captainInteractionService?.waitForIdle?.();
			expect(adapter.requests).toHaveLength(3);
			expect(adapter.requests[2]!.model.model_id).toBe("image-model");
			expect(adapter.requests[2]!.inference?.reasoning_effort).toBeUndefined();
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tool_invocations WHERE tool_id='tool:file.read'").get()).toEqual({ n: 2 });
			expect(db.sqlite.prepare("SELECT model_id FROM model_calls ORDER BY call_ordinal").all()).toEqual([{model_id:"image-model"},{model_id:"new-model"},{model_id:"image-model"}]);
		} finally { for (const gate of gates) gate.release(); await running; }
	});

	it("re-resolves each network retry and retains the unmodified inheritance base", async () => {
		const db = await openTempSessionDb("inline-retry");
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal <= 2) yield { kind: "failed", error: { code: "provider_unavailable", message: "offline fixture", retryable: true } };
			else yield* steerText("Recovered.");
		});
		const context = await steerCaptainContext(db, adapter, { shellRuntime: "disabled" });
		const running = steerSend(context, "inline_retry", "Continue across network retries.");
		await expect.poll(() => adapter.requests.length).toBe(1);
		const turnId = adapter.requests[0]!.provenance.turn_id!;
		await expect.poll(() => readTurnModelRetryStateSync(db, turnId)?.phase).toBe("waiting");
		await patch(context, { expected_revision: 0, model_id: "retry-model", reasoning_effort: "max" });
		wakeModelRetries({ session_id: context.sessionId, turn_id: turnId }, "manual");
		await expect.poll(() => readTurnModelRetryStateSync(db, turnId)).toMatchObject({ phase: "waiting", attempts_started: 2 });
		await patch(context, { expected_revision: 1, model_id: null, reasoning_effort: null });
		wakeModelRetries({ session_id: context.sessionId, turn_id: turnId }, "manual");
		await running;
		expect(adapter.requests.map(request => [request.model.model_id, request.inference?.reasoning_effort])).toEqual([["image-model", undefined], ["retry-model", "max"], ["image-model", undefined]]);
		expect(new Set(adapter.requests.map(request => request.provenance.turn_id)).size).toBe(1);
	});

	it("isolates Conversations and Sessions, preserves independent inheritance, and reopens persisted current selection", async () => {
		let db = await openTempSessionDb("inline-scope");
		const other = await openTempSessionDb("inline-other");
		const adapter = new SteerAdapter(async function* () { yield* steerText("done"); });
		let context = await steerCaptainContext(db, adapter, { shellRuntime: "disabled" });
		createActorConversation(db, { actor_id: "actor_child", actor_kind: "ordinary", parent_actor_id: "actor_captain", conversation_id: "child", title: "Child" });
		expect((await patch(context, { expected_revision: 0, model_id: "custom", reasoning_effort: null }, "child")).statusCode).toBe(200);
		expect(readConversationModelOverride(db.session.db_path, "conversation_captain").revision).toBe(0);
		expect(readConversationModelOverride(other.session.db_path, "child").revision).toBe(0);
		expect((await patch(context, { expected_revision: 1, model_id: "custom", reasoning_effort: "low" }, "child")).statusCode).toBe(200);
		expect((await patch(context, { expected_revision: 2, model_id: null, reasoning_effort: "low" }, "child")).statusCode).toBe(200);
		expect(await readConversationModelSelection(context, "child")).toMatchObject({ model_id: "image-model", reasoning_effort: "low", control: { revision: 3, model_id: null, reasoning_effort: "low" } });
		db = await reopenTempSessionDb(db);
		context = await steerCaptainContext(db, adapter, { shellRuntime: "disabled" });
		expect(await readConversationModelSelection(context, "child")).toMatchObject({ reasoning_effort: "low", control: { revision: 3 } });
		expect((await getConversationModelSelectionRoute(context, { sessionId: context.sessionId, conversationId: "child" })).http_status).toBe(200);
	});

	it("rejects invalid/unsupported fields, distinguishes stale CAS from repeated receipt, and reports unreadable/save failure truthfully", async () => {
		const db = await openTempSessionDb("inline-validation");
		const context = await steerCaptainContext(db, new SteerAdapter(async function* () { yield* steerText("done"); }), { shellRuntime: "disabled" });
		for (const invalid of [{}, {expected_revision:0,model_id:" ",reasoning_effort:null}, {expected_revision:0,model_id:"x",reasoning_effort:"unsupported-tier"}, {expected_revision:0,model_id:"x",reasoning_effort:null,provider_id:"another"}])
			expect((await patch(context, invalid)).statusCode).toBe(400);
		expect((await patch(context, { expected_revision: 0, model_id: "one", reasoning_effort: null })).statusCode).toBe(200);
		expect((await patch(context, { expected_revision: 0, model_id: "one", reasoning_effort: null })).statusCode).toBe(200);
		expect((await patch(context, { expected_revision: 0, model_id: "two", reasoning_effort: null })).statusCode).toBe(409);
		const current = (await readConversationModelSelection(context, "conversation_captain"))!;
		try {
			mergeRemoteModelLimits(
				[
					{ model_id: "claude-no-effort", supported_reasoning_efforts: [] },
					{ model_id: "one", supported_reasoning_efforts: [] },
				],
				"anthropic",
			);
			expect(
				saveConversationModelSelection({
					dbPath: db.session.db_path,
					selection: {
						...current,
						provider_id: "anthropic",
						model_id: "claude-no-effort",
						control: { ...current.control!, inherited: { ...current.control!.inherited, provider_id: "anthropic", model_id: "claude-no-effort" } },
					},
					body: { expected_revision: 1, model_id: null, reasoning_effort: "high" },
				}).statusCode,
			).toBe(400);
			const router = createAppServerHttpMutationRouter(context);
			expect((await router.handle({method:"PATCH",path:route(context,"missing"),body:JSON.stringify({expected_revision:0,model_id:null,reasoning_effort:null})})).statusCode).toBe(404);
			expect((await router.handle({method:"PATCH",path:route(context).replace(context.sessionId,"wrong"),body:"{}"})).statusCode).toBe(404);
			await patch(context,{expected_revision:1,model_id:"one",reasoning_effort:"high"});
			const conflict = saveConversationModelSelection({
				dbPath: db.session.db_path,
				selection: {
					...current,
					provider_id: "anthropic",
					model_id: "claude-no-effort",
					control: { ...current.control!, inherited: { ...current.control!.inherited, provider_id: "anthropic", model_id: "claude-no-effort" } },
				},
				body: { expected_revision: 0, model_id: null, reasoning_effort: null },
			});
			expect(conflict.statusCode).toBe(409);
			expect(JSON.parse(conflict.body).model_selection).toMatchObject({reasoning_effort:null,control:{reasoning_effort:"high"}});
		} finally {
			clearRemoteModelLimits();
		}
		writeFileSync(conversationModelOverridePath(db.session.db_path), "broken");
		expect((await readConversationModelSelection(context,"conversation_captain"))?.status).toBe("unavailable");
		expect(saveConversationModelSelection({dbPath:db.session.db_path,selection:current,body:{expected_revision:1,model_id:"three",reasoning_effort:null}}).statusCode).toBe(500);
	});

	it("draft preference read creates nothing and saving creates only current configuration", async () => {
		const fixture = await openTempSessionDb("inline-draft-fixture");
		const dbPath = join(fixture.session.project_root,"uncreated.sqlite");
		const context = await steerCaptainContext(fixture, new SteerAdapter(async function* () { yield* steerText("done"); }), { shellRuntime:"disabled" });
		const base = currentModelSelection(context,"captain");
		const selection = withConversationModelSelection(dbPath,"uncreated","conversation_captain",base);
		expect(existsSync(dbPath)).toBe(false);
		expect(existsSync(conversationModelOverridePath(dbPath))).toBe(false);
		expect(saveConversationModelSelection({dbPath,selection,body:{expected_revision:0,model_id:"draft-model",reasoning_effort:"xhigh"}}).statusCode).toBe(200);
		expect(existsSync(dbPath)).toBe(false);
		expect(readConversationModelOverride(dbPath,"conversation_captain")).toEqual({revision:1,model_id:"draft-model",reasoning_effort:"xhigh"});
		// Runtime's selection hook reads only the exact Session file and original base.
		writeConversationModelOverride(fixture.session.db_path,"conversation_captain",{expected_revision:0,model_id:"runtime-model",reasoning_effort:null});
		const persistence = createStorageModelCallPersistence({db:fixture});
		const original = {model:{provider_id:"openai",model_id:"base"},inference:{reasoning_effort:"high" as const},instructions:[],input:[],provenance:{session_id:fixture.session.session_id,conversation_id:"conversation_captain"}};
		expect(persistence.resolveModelSelection?.(original)).toMatchObject({model:{model_id:"runtime-model"},inference:{reasoning_effort:"high"}});
	});

	it("overrides conversation provider_id and routes future model calls to the selected provider adapter", async () => {
		const db = await openTempSessionDb("inline-provider-override");
		const primaryAdapter = new SteerAdapter(async function* () { yield* steerText("from-primary"); });
		const altRequests: Array<{ model: { provider_id: string; model_id: string } }> = [];
		const altAdapter = {
			id: "sample-gateway",
			capabilities: () => ({ image_input: true }),
			stream(input: { request: { model: { provider_id: string; model_id: string } } }) {
				altRequests.push({ model: { ...input.request.model } });
				return steerText("from-alt");
			},
		};
		const context = await steerCaptainContext(db, primaryAdapter, {
			shellRuntime: "disabled",
			modelAdapters: [primaryAdapter, altAdapter],
		});
		// Changing provider without specifying a model is rejected.
		expect((await patch(context, { expected_revision: 0, provider_id: "sample-gateway", model_id: null, reasoning_effort: null })).statusCode).toBe(400);
		// Switching provider + model succeeds and routes the next Captain call to altAdapter.
		const switched = await patch(context, {
			expected_revision: 0,
			provider_id: "sample-gateway",
			model_id: "sample/catalog/demo-gemini-pro",
			reasoning_effort: "high",
		});
		expect(switched.statusCode).toBe(200);
		expect(await readConversationModelSelection(context, "conversation_captain")).toMatchObject({
			provider_id: "sample-gateway",
			model_id: "sample/catalog/demo-gemini-pro",
			reasoning_effort: "high",
			control: { revision: 1, provider_id: "sample-gateway", model_id: "sample/catalog/demo-gemini-pro", reasoning_effort: "high" },
		});
		await steerSend(context, "provider_override_turn", "Say hi from alt provider.");
		expect(altRequests.length).toBeGreaterThanOrEqual(1);
		expect(altRequests[0]?.model).toEqual({
			provider_id: "sample-gateway",
			model_id: "sample/catalog/demo-gemini-pro",
		});
		expect(primaryAdapter.requests.length).toBe(0);
		// Resetting back to inherited restores primaryAdapter's provider.
		const reset = await patch(context, {
			expected_revision: 1,
			provider_id: null,
			model_id: null,
			reasoning_effort: null,
		});
		expect(reset.statusCode).toBe(200);
		expect(await readConversationModelSelection(context, "conversation_captain")).toMatchObject({
			provider_id: primaryAdapter.id,
			control: { revision: 2, provider_id: null, model_id: null, reasoning_effort: null },
		});
	});
});
