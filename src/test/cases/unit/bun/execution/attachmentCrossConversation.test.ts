import { buildCaptainToolRequestSet, createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { buildConversationTurnRequest } from "../../../../../execution/agents/teammateConversationRequest";
import { buildAgentAbilityLayers, nimblingToolListPolicy } from "../../../../../execution/agents/agentAbilityLayers";
import { buildPolicyFilteredAbilityLayer } from "../../../../../modelContext/abilities";
import { toolCatalogSpecsFromInvocationService } from "../../../../../turnLoop/aiNodeTurnRunner";
import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { graphPayloadFixture, graphSnapshotDocument } from "../../../../support/builders/graphSnapshotDocument";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { generateDurableModel } from "../../../../../model";
import {
	applyQueuedCommand, readConversationTranscriptPageSync, createStorageToolInvocationPersistence, createStorageModelCallPersistence,
	ensureCaptainActorConversation, ensureTeammateConversation, startTurn, submitConversationInputCommand,
	createGraphWithSnapshot, createFlowRun, markFlowRunRunning, createNodeRun, startNodeRun,
	createAINodeTurn, resolveAccessibleArtifactSync, stageInputImageUpload, type SessionDbHandle,
} from "../../../../../storage";
import { createActorConversation } from "../../../../../storage/agents/actorWriter";
import { appendAcceptedItemInTx } from "../../../../../storage/conversations/conversationItemWriter";
import { createTurnInTx } from "../../../../../storage/conversations/turnWriter";
import { stageSmallInputFile } from "../../../../../storage/commands/inputUploadStaging";
import { createFlowRunAncestryToolInvocationPersistence } from "../../../../../execution/flowRuns/flowExecutionBoundaries";
import { createInMemoryFlowRunModelCancellationRegistry } from "../../../../../execution/flowRuns/flowRunCancellation";
import { createToolInvocationService, createToolRegistry, createFileSystemToolHandlers, createForegroundRealShellToolHandlers,
	createScratchDirectoryManager, scratchScopeKeyFromProvenance, type ToolExecutionProvenance } from "../../../../../tools";

const VALID_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
const VALID_PNG_SHA = createHash("sha256").update(VALID_PNG).digest("hex");

it("dispatches durable attachment calls (list, file.read, image.read, export, shell.exec & search.grep on @scratch) across Captain, Teammate, Nimbling, Subagent & Graph AINode without exposing queued input", async () => {
	const db = await openTempSessionDb();
	const session_id = db.session.session_id;
	const captain = ensureCaptainActorConversation(db);
	async function submit(name: string, db: SessionDbHandle, conversation_id: string, teammate = false) {
		const file = stageSmallInputFile(db, Buffer.from(`${name}\nERROR: timeout on node-42\n`), { filename: `${name}.log`, mime: "text/plain" });
		const image = await stageInputImageUpload(db, (async function* () { yield VALID_PNG; })(), { contentType: "image/png", filename: "café-ticket.png" });
		const parts = [
			{ type: "file" as const, artifact_id: file.artifact_id, upload_token: file.upload_token },
			{ type: "image" as const, artifact_id: image.artifact_id, upload_token: image.upload_token },
		];
		const result = submitConversationInputCommand(db, {
			command_type: teammate ? "ainode.send_message" : "captain.send_message", client_command_id: name, conversation_id, input: {},
		}, { parts });
		if (result.kind !== "accepted") throw new Error(JSON.stringify(result));
		return { itemId: result.command.input_item_id!, id: file.artifact_id, conversation_id, imageId: image.artifact_id, command: result.command.command_id };
	}
	const a = await submit("visible", db, captain.conversation_id);
	const turn = applyQueuedCommand(db, a.command).applied_turn_id!;
	expect(resolveAccessibleArtifactSync(db, a.id)).toBeNull();
	startTurn(db, turn);
	const b = await submit("secret", db, captain.conversation_id);
	expect(resolveAccessibleArtifactSync(db, b.id)).toBeNull();
	const owners: ToolExecutionProvenance[] = [{ session_id, actor_id: captain.actor_id, conversation_id: captain.conversation_id, turn_id: turn }];
	const foreign = await openTempSessionDb("foreign");
	const other = await submit("other", foreign, ensureCaptainActorConversation(foreign).conversation_id);
	startTurn(foreign, applyQueuedCommand(foreign, other.command).applied_turn_id!);
	expect(resolveAccessibleArtifactSync(foreign, other.id)).not.toBeNull();
	const visible = [a], hidden = [b, other];
	for (const teammate_id of ["reviewer", "writer"]) {
		const { actor_id, conversation_id } = ensureTeammateConversation(db, { teammate_id });
		const shared = await submit(teammate_id, db, conversation_id, true);
		const turn_id = applyQueuedCommand(db, shared.command).applied_turn_id!;
		expect(resolveAccessibleArtifactSync(db, shared.id)).toBeNull();
		startTurn(db, turn_id);
		visible.push(shared);
		hidden.push(await submit(teammate_id + "_pending", db, conversation_id, true));
		owners.push({ session_id, actor_id, conversation_id, turn_id });
	}
	for (const entry of visible) {
		const history = readConversationTranscriptPageSync(db, entry.conversation_id)!;
		expect(history.turns.map(row => row.input_item?.item_id)).toEqual([entry.itemId]);
		expect(history.queued_inputs.map(row => row.item.item_id)).toEqual(
			hidden.filter(row => row !== other && row.conversation_id === entry.conversation_id).map(row => row.itemId));
	}
	for (const actor_kind of ["nimbling", "ordinary"] as const) {
		const { actor_id, conversation_id } = createActorConversation(db, { actor_kind, parent_actor_id: captain.actor_id });
		const { turn_id } = db.transaction(tx => {
			const item = appendAcceptedItemInTx(tx, { conversation_id, item_kind: "user_input", text_body: "Read the shared file" });
			return createTurnInTx(tx, { actor_id, conversation_id, input_item_id: item.item_id });
		});
		startTurn(db, turn_id);
		owners.push({ session_id, actor_id, conversation_id, turn_id });
	}
	const node = aiNode(db);
	owners.push({ session_id, turn_id: node.turn_id, conversation_id: node.conversation_id, actor_id: node.actor_id,
		node_run_id: "node", graph_node_id: "agent", flow_run_id: "flow" });
	const scratchManager = createScratchDirectoryManager();
	const base = createStorageToolInvocationPersistence({ db });
	expect(await base.readArtifact!(b.id)).toBeNull();
	expect(Buffer.from((await base.readArtifact!(a.id))!.bytes).toString()).toContain("visible");
	const persistence = createFlowRunAncestryToolInvocationPersistence({ db, base, registry: createInMemoryFlowRunModelCancellationRegistry() });
	const service = createToolInvocationService({
		scratchManager,
		registry: createToolRegistry([
			...createFileSystemToolHandlers({ defaultCwd: db.session.project_root }),
			...createForegroundRealShellToolHandlers({ defaultCwd: db.session.project_root }),
		]),
		persistence,
	});
	const effectivePolicy = createCaptainEffectivePolicy({ id:"restricted", profile:"custom", source:{kind:"session",ref:"test"},
		files:{read:{allow:[]},write:{allow:[]}} });
	const model = {provider_id:"fake",model_id:"deterministic"};
	const specs = toolCatalogSpecsFromInvocationService(service.listSpecs());
	const scope = { model, nodeKind:"AINode" as const, toolCatalog:{specs}, effectivePolicy };
	const captainSet = buildCaptainToolRequestSet({service,effectivePolicy,fileSystem:{defaultCwd:db.session.project_root},model});
	const teammate = owners[1]!;
	const teammateSet = buildConversationTurnRequest({ db, model, actorKind:"teammate", role:{title:"Reviewer",text:"Review files"},
		turn:{actor_id:teammate.actor_id!, conversation_id:teammate.conversation_id!,turn_id:teammate.turn_id!},
		listPolicy:effectivePolicy, callablePolicy:effectivePolicy, toolSpecs:specs, skillCandidates:[], loadedSkillFragments:[] });
	const graph = buildPolicyFilteredAbilityLayer({...scope,actorKind:"ordinary_agent",flowRunId:"flow",nodeRunId:"node",graphNodeId:"agent",
		actorId:node.actor_id,conversationId:node.conversation_id,turnId:node.turn_id});
	const catalogs = [new Set(captainSet.modelTools.map(t=>t.id)), captainSet.visibleToolIds,
		teammateSet.listedToolIds,teammateSet.visibleToolIds,new Set(graph.tools.map(t=>t.id))];
	for (const [index, actorKind] of [[3,"nimbling_agent"],[4,"ordinary_agent"]] as const) {
		const owner = owners[index]!;
		const actorId = owner.actor_id!, turnId = owner.turn_id!;
		const layers = buildAgentAbilityLayers({...scope,actorKind,actorId,turnId,conversationId:owner.conversation_id},
			index === 3 ? nimblingToolListPolicy({actorId,turnId,now:()=>new Date().toISOString()}) : undefined);
		catalogs.push(layers.listedToolIds,layers.visibleToolIds);
	}
	for (const catalog of catalogs)
		for (const id of ["tool:attachment.list","tool:attachment.export","tool:image.read","tool:file.read"])
			expect(catalog.has(id), id).toBe(true);
	const paths = new Set<string>();
	try {
		for (const [index, owner] of owners.entries()) {
			const exportedPng = `exports/agent-${index}.png`;
			const matrix = [...visible, ...hidden].flatMap(entry => [
				{ tool_id: "tool:file.read", arguments_json: { artifact_id: entry.id } },
				{ tool_id: "tool:image.read", arguments_json: { artifact_id: entry.imageId } },
				{ tool_id: "tool:attachment.export", arguments_json: { artifact_id: entry.id, path: "@scratch/" + entry.id } },
			]);
			const calls = [
				{ tool_id: "tool:attachment.list", arguments_json: {} },
				{ tool_id: "tool:file.read", arguments_json: { artifact_id: a.id } },
				{ tool_id: "tool:image.read", arguments_json: { artifact_id: a.imageId! } },
				{ tool_id: "tool:attachment.export", arguments_json: { artifact_id: a.id, path: "@scratch/input.log" } },
				{ tool_id: "tool:search.grep", arguments_json: { cwd: "@scratch", query: "timeout on node-42" } },
				{ tool_id: "tool:shell.exec", arguments_json: { command: 'cat "$NIMBLINGS_SCRATCH_DIR/input.log"' } },
				{ tool_id: "tool:attachment.export", arguments_json: { artifact_id: a.imageId!, path: exportedPng } },
				{ tool_id: "tool:file.read", arguments_json: { artifact_id: b.id } },
				...matrix,
			].map(({ tool_id, arguments_json }, i) => ({ tool_id, arguments_json: { ...arguments_json } as import("../../../../../core").JsonObject,
				tool_call_id: "call_" + index + "_" + i, provider_metadata: { provider_tool_name: "tool_" + i, provider_call_id: "p_" + index + "_" + i } }));
			const model_call_id = "model_" + index;
			const model = await generateDurableModel({
				request: { model: { provider_id: "fake", model_id: "deterministic" }, provenance: owner,
					input: [{ kind: "history", role_hint: "user", layer: "owning_actor_history", priority: 1, text: "inspect" }] },
				adapter: new FakeProviderAdapter({ scripts: [{ script_id: "inspect", events: calls.map(tool_call => ({ kind: "tool_call_completed" as const, tool_call })) }] }),
				persistence: createStorageModelCallPersistence({ db }), execution: { model_call_id, operation_id: model_call_id },
			});
			expect(model.status).toBe("completed");
			const results = [];
			for (const tool_call of calls) {
				if (!owner.node_run_id && db.sqlite.prepare("SELECT 1 FROM turns WHERE turn_id=? AND status='queued'").get(owner.turn_id!)) startTurn(db, owner.turn_id!);
				const execution = await service.invokeModelToolCall({ tool_call,
					surface: owner.node_run_id ? "ai_node_tool_call" : index ? "agent_tool_call" : "captain_agent_tool_call",
					provenance: { ...owner, model_call_id } });
				results.push(execution.result);
			}
			const listedIds = ((results[0]?.structured as { items?: Array<{ artifact_id: string }> })?.items ?? []).map(item => item.artifact_id);
			expect(listedIds).toEqual(expect.arrayContaining([a.id, a.imageId!]));
			for (const entry of visible) expect(listedIds).toEqual(expect.arrayContaining([entry.id, entry.imageId]));
			for (const entry of hidden) {
				expect(listedIds).not.toContain(entry.id);
				expect(listedIds).not.toContain(entry.imageId);
			}
			for (const [i, call] of matrix.entries()) {
				const result = results[8 + i];
				if (i < visible.length * 3) expect(result?.ok, JSON.stringify(call)).toBe(true);
				else expect(result?.error?.code, JSON.stringify(call)).toBe("attachment_not_accessible");
			}
			expect(results[1]?.modelText).toContain("timeout on node-42");
			expect(results[2]).toMatchObject({ ok: true });
			expect(results[2]?.images?.length).toBe(1);
			expect(results[3]).toMatchObject({ ok: true });
			expect(results[4]?.ok).toBe(true);
			expect(results[4]?.modelText).toContain("timeout on node-42");
			expect(results[5]?.ok).toBe(true);
			expect(results[5]?.modelText).toContain("timeout on node-42");
			expect(results[6]).toMatchObject({ ok: true });
			const savedBytes = readFileSync(join(db.session.project_root, exportedPng));
			expect(createHash("sha256").update(savedBytes).digest("hex")).toBe(VALID_PNG_SHA);
			expect(results[7]?.error?.code).toBe("attachment_not_accessible");
			const path = scratchManager.lookupScope(scratchScopeKeyFromProvenance(owner)!)!.scratchDir;
			paths.add(path);
			expect(readFileSync(join(path, "input.log"), "utf8")).toContain("visible");
		}
		expect(paths.size).toBe(6);
	} finally { scratchManager.disposeAll(); }
});
function aiNode(db: SessionDbHandle) {
	createGraphWithSnapshot(db, {
		graph_id: "graph",
		graph_snapshot_id: "snapshot",
		graph_json: graphSnapshotDocument(
			graphPayloadFixture({
				contract: { variables: [], teammate_refs: [] },
				nodes: [
					{ graph_node_id: "start", kind: "StartNode", config: {} },
					{
						graph_node_id: "agent",
						kind: "AINode",

						config: { initial_prompt: "Run", context_mode: "fresh" },
					},
					{ graph_node_id: "end", kind: "EndNode", config: {} },
				],
				edges: [
					{ edge_id: "a", kind: "execution", from: { graph_node_id: "start" }, to: { graph_node_id: "agent" } },
					{ edge_id: "b", kind: "execution", from: { graph_node_id: "agent" }, to: { graph_node_id: "end" } },
				],
			}),
		),
	});
	createFlowRun(db, { flow_run_id: "flow", graph_snapshot_id: "snapshot" });
	markFlowRunRunning(db, "flow");
	createNodeRun(db, {
		node_run_id: "node",
		flow_run_id: "flow",
		graph_node_id: "agent",
		status: "ready",
	});
	startNodeRun(db, "node");
	return createAINodeTurn(db, {
		node_run_id: "node",
		prompt: "Run",
		conversation_id: "ai_conversation",
		input_item_id: "ai_initial",
		turn_id: "ai_turn",
	});
}
