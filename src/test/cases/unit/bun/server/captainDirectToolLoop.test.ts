import { environmentRequestObserver } from "../../../../tooling/turnRuntime/requestCaptureEnvironment";
import { interruptConversationCommand } from "../../../../../server";
import { graphSourceArgs } from "../../../../support/builders/graphSource";
import { unlinkSync } from "node:fs";
import { createGraphTemplateCatalog } from "../../../../../graphTemplates";
import { ExecutionIntentionalYieldError, readToolResultFollowups } from "../../../../../execution";
import { NIMBLING_BASE_PROMPT, NIMBLING_ROLE_PROMPT } from "../../../../../prompts";
import { renderToolReadProgressWarning } from "../../../../../modelContext";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { omittedToolArgumentPlaceholder } from "../../../../../core";
import { describe, expect, it } from "vitest";

import {
	answerInputRequestCommand,
	createProviderBackedCaptainGraphGeneratorAppServerContext,
	ensureCaptainSessionFacts,
	postCaptainUserMessageRoute,
	readConversationPage,
} from "../../../../../server";
import { getInputDeliveryRoute, postCancelInputDeliveryRoute } from "../../../../../server/conversations/inputDelivery";
import { createCaptainEffectivePolicy } from "../../../../../server/captain/captainToolSet";
import { resolveModelRuntimeConfig } from "../../../../../config";
import { sortedJson, type JsonValue } from "../../../../../core";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../../model";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import {
	createGraphWithSnapshot,
	readOperationDetailFacts,
	type SessionDbHandle,
} from "../../../../../storage";
import { readToolFailureStreakSync } from "../../../../../storage/operations/toolWorkCountPolicy";
import {
	materializeToolResult,
} from "../../../../../storage/operations/toolResultCodec";
import {
	readNormalizedToolResultItemSync,
} from "../../../../../storage/operations/toolResultItemReader";
import {
	createFileSystemToolHandlers,
	createForegroundRealShellToolHandlers,
} from "../../../../../tools";
import {
	createDeterministicClock,
	createDeterministicIdSource,
	graphPayloadFixture,
	graphSnapshotDocument,
} from "../../../../support";
import { openTempSessionDb, reopenTempSessionDb } from "../../../../support/storage/tempSessionDbHooks";
import { admitSteer, steerGate, steerText, SteerAdapter, steerCaptainContext, steerSend } from "../../../../support/fixtures/steerRuntime.support";
import { testTime } from "../../../../support/common/testTime";

describe("Captain direct durable tool loop", () => {
	it("rejects retired JSON create and node_updates at the actual Captain boundary", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "old_create", tool_id: "tool:graph.create", arguments_json: { revision: captainGraphRevision(minimalDraftGraph()) } } },
			{ toolCall: { tool_call_id: "old_update", tool_id: "tool:graph.update", arguments_json: { graph_id: "g", base_preview_id: "p", node_updates: [{ graph_node_id: "work_1", label: "Changed" }] } } },
			{ text: "These obsolete interfaces were rejected." },
		]);
		const context = await captainDirectContext(db, adapter, "retired-json");
		expect((await submit(context, "retired_json", "Validate these inputs.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(call => call.outcome)).toEqual(["invalid", "invalid"]);
		expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(0);
	});

	it("executes Captain template tools through durable invocations and offers them in every Captain request", async () => {
		const db = await openTempSessionDb();
		const template = { id: "captain_template_fixture", title: "Fixture", summary: "Reusable advice", use_when: "tests", avoid_when: "production", guide: "Use a single block." };
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.template.save", arguments_json: template } },
			{ toolCall: { tool_call_id: "list", tool_id: "tool:graph.template.list", arguments_json: { query: "captain_template_fixture" } } },
			{ toolCall: { tool_call_id: "get", tool_id: "tool:graph.template.get", arguments_json: { id: "captain_template_fixture", include_source: true } } },
			{ toolCall: { tool_call_id: "no_overwrite", tool_id: "tool:graph.template.save", arguments_json: template } },
			{ toolCall: { tool_call_id: "update", tool_id: "tool:graph.template.update", arguments_json: { ...template, guide: "Updated" } } },
			{ toolCall: { tool_call_id: "delete", tool_id: "tool:graph.template.delete", arguments_json: { id: template.id } } },
			{ text: "Template updated and deleted." },
		]);
		const context = await captainDirectContext(db, adapter, "templates");
		expect((await submit(context, "templates", "Save reusable advice and find it again.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.template.save", "success"], ["tool:graph.template.list", "success"], ["tool:graph.template.get", "success"], ["tool:graph.template.save", "failure"],
			["tool:graph.template.update", "success"], ["tool:graph.template.delete", "success"],
		]);
		for (const request of adapter.dispatchedRequests) expect(request.tools?.map(t => t.id)).toEqual(expect.arrayContaining([
			"tool:graph.template.list", "tool:graph.template.get", "tool:graph.template.save", "tool:graph.template.update", "tool:graph.template.delete",
		]));
	});

	it("freezes a rejected template candidate across library deletion and auxiliary reads before its repair", async () => {
		const db = await openTempSessionDb();
		await createGraphTemplateCatalog(db.session.project_root).save({
			id: "frozen_step", title: "Step", summary: "Step", use_when: "tests", avoid_when: "production",
			params: { out: { description: "Next node" } },
			nodes: { step_1: { kind: "TypeScriptNode", code: 'return "frozen";' } },
			edges: { "step_1 > <%_out_%>": null },
		});
		const source = `name: Frozen repair
execution_profile: {rerun: safe, recovery: restart, reason: fixture}
templates: {lane: {from: frozen_step}}
uses: {lane: [{out: missing_1}]}
nodes:
  start_1: {kind: StartNode}
  done_1: {kind: EndNode}
edges:
  start_1 > step_1:
`;
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "bad", tool_id: "tool:graph.create", arguments_json: { source } } },
			{ toolCall: { tool_call_id: "auxiliary", tool_id: "tool:graph.template.list", arguments_json: { query: "frozen_step" } } },
			{ build: request => {
				unlinkSync(join(db.session.project_root, ".nimblings/graphTemplates/frozen_step.yaml"));
				return { tool_call_id: "fix", tool_id: "tool:graph.update", arguments_json: { base: rejectedInvocationId(request), replacements: [{ old_text: "out: missing_1", new_text: "out: done_1" }] } };
			} },
			{ text: "Saved frozen repair." },
		]);
		const context = await captainDirectContext(db, adapter, "frozen-template");
		expect((await submit(context, "frozen_template", "Create and fix this Graph.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.create", "failure"], ["tool:graph.template.list", "success"], ["tool:graph.update", "success"],
		]);
		const previews = await context.graphPreviewStore!.listBySession(db.session.session_id);
		expect(previews).toHaveLength(1);
		for (const request of adapter.dispatchedRequests) expect(JSON.stringify(request.input)).not.toContain("template_snapshots");
		expect(previews[0]!.source_text).toMatch(/frozen_step@[a-f0-9]{12}/);
		expect(Object.values(previews[0]!.template_snapshots ?? {})[0]?.source).toContain("frozen");
	});

	it.each(["graph", "spawn"] as const)("returns a mixed %s response as durable failures before accepting corrected work", async (kind) => {
		const db = await openTempSessionDb();
		const badFirst: ModelToolCall = kind === "graph"
			? { tool_call_id: "bad_graph", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } }
			: { tool_call_id: "bad_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Should never start", target: { kind: "new" } } };
		const adapter = new SequenceCaptainAdapter([
			{ toolCalls: [badFirst, { tool_call_id: "bad_write", tool_id: "tool:file.write", arguments_json: { path: "rejected.txt", content: "must not exist" } }] },
			{ toolCall: { tool_call_id: "corrected_write", tool_id: "tool:file.write", arguments_json: { path: "corrected.txt", content: "corrected once" } } },
			{ text: "Corrected work completed." },
		]);
		const context = await captainDirectContext(db, adapter, `mixed-${kind}`);
		expect((await submit(context, `mixed_${kind}`, "Do the requested work.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["invalid", "invalid", "success"]);
		await expect(stat(join(db.session.project_root, "rejected.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(db.session.project_root, "corrected.txt"), "utf8")).toBe("corrected once");
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM graphs").get()).toEqual({ n: 0 });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
		const results = adapter.dispatchedRequests[1]!.input.filter(item => item.tool_result);
		expect(results.map(item => item.tool_result?.toolCallId)).toEqual([badFirst.tool_call_id, "bad_write"]);
		expect(results.every(item => item.tool_result?.ok === false)).toBe(true);
		const error = kind === "graph"
			? { code: "captain_graph_mixed_batch_invalid", message: "No tool handlers ran. Send one Graph tool in its own response, then use its result before sending other calls.", retryable: false }
			: { code: "agent_spawn_mixed_batch_invalid", message: "No tool handlers ran. Send agent.spawn calls together in their own response; send other tools in a separate response.", retryable: false };
		for (const item of results) { expect(item.tool_result!.modelText).toContain(error.code); expect(item.tool_result!.modelText).toContain(error.message); }
		const turnId = adapter.dispatchedRequests[0]!.provenance!.turn_id!;
		expect(new Set(adapter.dispatchedRequests.map(request => request.provenance?.turn_id))).toEqual(new Set([turnId]));
		const restored = readToolResultFollowups(await reopenTempSessionDb(db), turnId);
		expect(restored).toHaveLength(3);
	});

	it("returns every filtered Spawn sibling without admitting an Agent", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCalls: ["a", "b"].map(id => ({ tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt: `Child ${id}`, target: { kind: "new" } } })) },
			{ text: "I will proceed within the available tools." },
		]);
		const context = await captainDirectContext(db, adapter, "filtered-spawn", {
			captainEffectivePolicy: createCaptainEffectivePolicy({ id: "no-spawn", profile: "custom", tools: { toolIds: { deny: ["tool:agent.spawn"] } } }),
		});
		expect((await submit(context, "filtered_spawn", "Do the task.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["denied", "denied"]);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 0 });
		expect(adapter.dispatchedRequests[1]!.input.filter(item => item.tool_result).map(item => item.tool_result?.toolCallId)).toEqual(["a", "b"]);
	});

	it("preserves a saved Graph and returns wrong followup calls to Captain for correction", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCalls: [
				{ tool_call_id: "wrong_a", tool_id: "tool:file.write", arguments_json: { path: "wrong-a.txt", content: "wrong" } },
				{ tool_call_id: "wrong_b", tool_id: "tool:file.write", arguments_json: { path: "wrong-b.txt", content: "wrong" } },
			] },
			{ text: "The Graph is saved and ready for your review." },
		]);
		const context = await captainDirectContext(db, adapter, "saved-graph-correction");
		expect((await submit(context, "saved_graph", "Create a Graph for review.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["success", "invalid", "invalid"]);
		for (const path of ["wrong-a.txt", "wrong-b.txt"]) await expect(stat(join(db.session.project_root, path))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(1);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
		const feedback = adapter.dispatchedRequests[2]!.input.filter(item => item.tool_result);
		expect(feedback.map(item => item.tool_result?.toolCallId)).toEqual(["save", "wrong_a", "wrong_b"]);
		expect(feedback.at(-1)?.text).toContain("The Graph revision is already saved.");
	});

	it("lets a child correct a denied Spawn batch without starting grandchildren or writing its sibling file", async () => {
		const db = await openTempSessionDb();
		const spawn = (id: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:agent.spawn", arguments_json: { prompt: "Do this task.", target: { kind: "new" } } });
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { ...spawn("parent_spawn"), arguments_json: { prompt: "Do this task.", target: { kind: "new" } } } },
			{ toolCalls: [spawn("hidden_spawn"), { tool_call_id: "sibling_write", tool_id: "tool:file.write", arguments_json: { path: "child-rejected.txt", content: "must not write" } }] },
			{ text: "Child corrected its plan and finished." },
			{ text: "The child completed." },
		]);
		const context = await captainDirectContext(db, adapter, "child-rejection");
		try {
			expect((await submit(context, "child_rejection", "Delegate the task.")).body).toMatchObject({ status: "completed" });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM agent_spawns").get()).toEqual({ n: 1 });
			await expect(stat(join(db.session.project_root, "child-rejected.txt"))).rejects.toMatchObject({ code: "ENOENT" });
			const feedback = adapter.dispatchedRequests[2]!.input.filter(item => item.tool_result);
			expect(feedback.map(item => item.tool_result?.toolCallId)).toEqual(["hidden_spawn", "sibling_write"]);
			expect(feedback.every(item => item.tool_result?.ok === false)).toBe(true);
			// A nimbling gets only the general rules and its own short role: no Nimblings terms, no AINode section.
			const nimbling = adapter.dispatchedRequests[1]!;
			const base = nimbling.input.find(item => item.layer === "base_instructions")?.text ?? "";
			expect(base).toContain(NIMBLING_BASE_PROMPT);
			expect(base).not.toContain("# Nimblings terms");
			expect(base).not.toContain("# Working on an AINode task");
			expect(nimbling.input.find(item => item.layer === "actor_definition")?.text).toBe(NIMBLING_ROLE_PROMPT().text);
		} finally { await context.agentRuntime?.stop({ timeoutMs: 5_000 }); }
	});

	it("lets Captain update a Graph it just saved at most three times before it runs it or replies", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			relabelSavedGraph("update_1", "Work 1"),
			relabelSavedGraph("update_2", "Work 2", "Work 1"),
			relabelSavedGraph("update_3", "Work 3", "Work 2"),
			relabelSavedGraph("update_4", "Work 4", "Work 3"),
			{ text: "The Graph is saved; I also meant to relabel the work node once more." },
		]);
		const context = await captainDirectContext(db, adapter, "updates-after-save");
		expect((await submit(context, "updates_after_save", "Create a Graph for review.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["success", "success", "success", "success", "invalid"]);
		const previews = (await context.graphPreviewStore?.listBySession(db.session.session_id)) ?? [];
		expect(previews).toHaveLength(4);
		const latest = previews.find(preview => preview.graph_preview_id === latestSavedGraph(adapter.dispatchedRequests[5]!).previewId);
		expect(JSON.stringify(latest?.draft_graph)).toContain('"label":"Work 3"');
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM flow_runs").get()).toEqual({ n: 0 });
		// While updates are left the saved Graph does not force a reply; once they are used, the rejection says so.
		expect(adapter.dispatchedRequests[1]!.tool_choice).toBeUndefined();
		const rejected = adapter.dispatchedRequests[5]!.input.filter(item => item.tool_result).at(-1);
		expect(rejected?.tool_result?.toolCallId).toBe("update_4");
		expect(rejected?.text).toContain("updates after saving are used");
	});

	it("lets Captain schedule one reminder alone after saving a Graph and then run it, but still refuses other tools", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCall: { tool_call_id: "wake", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 300, note: "check the run" } } },
			{ toolCall: { tool_call_id: "other", tool_id: "tool:file.write", arguments_json: { path: "x.txt", content: "no" } } },
			{ build: request => {
				const saved = latestSavedGraph(request);
				const preview = /"preview_hash":\s*"([^"]+)"/.exec([...request.input].reverse().find(item => item.tool_result?.ok && item.text?.includes(saved.previewId))?.text ?? "")?.[1];
				return { tool_call_id: "run_saved", tool_id: "tool:graph.run", arguments_json: { graph_id: saved.graphId, graph_preview_id: saved.previewId, preview_hash: preview ?? "" } };
			} },
			{ toolCall: { tool_call_id: "complete_work", tool_id: "tool:ai_node.complete", arguments_json: { text: "Work done." } } },
			{ text: "The saved Graph ran successfully." },
		]);
		const context = await captainDirectContext(db, adapter, "reminder-after-save");
		try {
			expect((await submit(context, "reminder_after_save", "Create a Graph and run it.")).body).toMatchObject({ status: "completed" });
			const outcomes = (await listToolInvocations(db)).map(row => row.outcome);
			expect(outcomes.slice(0, 3)).toEqual(["success", "success", "invalid"]);
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
			await expect(stat(join(db.session.project_root, "x.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally { context.captainInteractionService?.dispose?.(); await context.agentRuntime?.stop(); }
	});

	const wake = (id: string): ModelToolCall => ({ tool_call_id: id, tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 300, note: `check ${id}` } });
	const runSaved = { build: (request: Parameters<typeof latestSavedGraph>[0]) => {
		const saved = latestSavedGraph(request);
		const preview = /"preview_hash":\s*"([^"]+)"/.exec([...request.input].reverse().find(item => item.tool_result?.ok && item.text?.includes(saved.previewId))?.text ?? "")?.[1];
		return { tool_call_id: "run_saved", tool_id: "tool:graph.run" as const, arguments_json: { graph_id: saved.graphId, graph_preview_id: saved.previewId, preview_hash: preview ?? "" } };
	} };
	const finishRun = [
		{ toolCall: { tool_call_id: "complete_work", tool_id: "tool:ai_node.complete", arguments_json: { text: "Work done." } } },
		{ text: "The saved Graph ran successfully." },
	];

	// A call under the name the model is shown (reminder_set) runs, and is recorded under the stored id.
	it("runs a call that names the reminder tool by its model-facing name and records the stored tool id", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "reminder", tool_id: "tool:captain.reminder_set", arguments_json: { delay_seconds: 300, note: "check the run" } } },
			{ text: "Reminder set." },
		]);
		const context = await captainDirectContext(db, adapter, "reminder-new-name");
		try {
			expect((await submit(context, "reminder_new_name", "Remind me in five minutes.")).body).toMatchObject({ status: "completed" });
			expect(db.sqlite.prepare("SELECT tool_id, COUNT(*) AS n FROM tool_invocations GROUP BY tool_id").all()).toEqual([{ tool_id: "tool:captain.reminder_set", n: 1 }]);
			expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["success"]);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 1 });
		} finally { context.captainInteractionService?.dispose?.(); await context.agentRuntime?.stop(); }
	});

	it("refuses a reminder mixed with other calls after a save, creating none, and accepts it alone afterwards", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCalls: [wake("mixed_file"), { tool_call_id: "mixed_read", tool_id: "tool:file.write", arguments_json: { path: "m.txt", content: "no" } }] },
			{ toolCalls: [wake("twice_a"), wake("twice_b")] },
			{ toolCall: wake("alone") },
			runSaved,
			...finishRun,
		]);
		const context = await captainDirectContext(db, adapter, "reminder-mixed-after-save");
		try {
			expect((await submit(context, "reminder_mixed", "Create a Graph and run it.")).body).toMatchObject({ status: "completed" });
			const outcomes = (await listToolInvocations(db)).map(row => row.outcome);
			expect(outcomes.filter(o => o === "invalid")).toHaveLength(4);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 1 });
			await expect(stat(join(db.session.project_root, "m.txt"))).rejects.toMatchObject({ code: "ENOENT" });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
		} finally { context.captainInteractionService?.dispose?.(); await context.agentRuntime?.stop(); }
	});

	it("still lets Captain schedule a reminder and run after the updates after saving are used", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			relabelSavedGraph("update_1", "Work 1"),
			relabelSavedGraph("update_2", "Work 2", "Work 1"),
			relabelSavedGraph("update_3", "Work 3", "Work 2"),
			{ toolCall: wake("after_updates") },
			runSaved,
			...finishRun,
		]);
		const context = await captainDirectContext(db, adapter, "reminder-after-updates");
		try {
			expect((await submit(context, "reminder_after_updates", "Create, refine and run a Graph.")).body).toMatchObject({ status: "completed" });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 1 });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
		} finally { context.captainInteractionService?.dispose?.(); await context.agentRuntime?.stop(); }
	});

	it("refuses a fourth pending reminder with its own error, not the saved-Graph one, and still runs the Graph", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCall: wake("w1") }, { toolCall: wake("w2") }, { toolCall: wake("w3") }, { toolCall: wake("w4") },
			runSaved,
			...finishRun,
		]);
		const context = await captainDirectContext(db, adapter, "reminder-pending-limit");
		try {
			expect((await submit(context, "reminder_limit", "Create a Graph and run it.")).body).toMatchObject({ status: "completed" });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM reminders").get()).toEqual({ n: 3 });
			const rejected = adapter.dispatchedRequests[5]!.input.filter(item => item.tool_result).at(-1);
			expect(rejected?.tool_result?.toolCallId).toBe("w4");
			expect(rejected?.text).toContain("reminder_limit_reached");
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
		} finally { context.captainInteractionService?.dispose?.(); await context.agentRuntime?.stop(); }
	});

	it("counts the updates after a save again when a Turn resumes", async () => {
		let db = await openTempSessionDb();
		const first = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			relabelSavedGraph("update_1", "Work 1"),
			relabelSavedGraph("update_2", "Work 2", "Work 1"),
			relabelSavedGraph("update_3", "Work 3", "Work 2"),
		]);
		const context = await captainDirectContext(db, first, "updates-after-save-resume");
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing runtime tools.");
		const execute = service.execute.bind(service);
		service.execute = async input => {
			const result = await execute(input);
			if (input.model_tool_call_id === "update_3") throw new ExecutionIntentionalYieldError("Test runtime closes after the third update.");
			return result;
		};
		await submit(context, "updates_after_save_resume", "Create a Graph and run it.").catch(() => undefined);
		const turnId = first.dispatchedRequests[0]!.provenance!.turn_id!;
		expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["success", "success", "success", "success"]);
		context.captainInteractionService?.dispose?.();
		await context.agentRuntime?.stop();
		db = await reopenTempSessionDb(db);
		const resumed = new SequenceCaptainAdapter([
			relabelSavedGraph("update_after_reload", "Work 4", "Work 3"),
			{ build: request => {
				const saved = latestSavedGraph(request);
				const preview = /"preview_hash":\s*"([^"]+)"/.exec([...request.input].reverse().find(item => item.tool_result?.ok && item.text?.includes(saved.previewId))?.text ?? "")?.[1];
				return { tool_call_id: "run_saved", tool_id: "tool:graph.run", arguments_json: { graph_id: saved.graphId, graph_preview_id: saved.previewId, preview_hash: preview ?? "" } };
			} },
			{ toolCall: { tool_call_id: "complete_work", tool_id: "tool:ai_node.complete", arguments_json: { text: "Work done." } } },
			{ text: "The saved Graph ran successfully." },
		]);
		const reopened = await captainDirectContext(db, resumed, "updates-after-save-resumed");
		try {
			expect(await reopened.captainInteractionService?.recoverTurn?.(turnId)).toMatchObject({ kind: "terminal", status: "completed" });
			const restored = readToolResultFollowups(db, turnId);
			expect(restored.find(row => row.snapshot.toolCallId === "update_after_reload")?.errorCode).toBe("captain_graph_run_or_reply_required");
			expect(restored.find(row => row.snapshot.toolCallId === "run_saved")?.snapshot.ok).toBe(true);
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
		} finally { reopened.captainInteractionService?.dispose?.(); await reopened.agentRuntime?.stop(); }
	});

	it.each(["mixed_update", "mixed_run"] as const)("restores the saved-Graph gate after a real %s rejection and a partial runtime yield", async mode => {
		let db = await openTempSessionDb();
		const wrong: ModelToolCall = { tool_call_id: "wrong_graph", tool_id: mode === "mixed_run" ? "tool:graph.run" : "tool:graph.update", arguments_json: {} };
		const first = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "save", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCalls: [wrong, { tool_call_id: "pending_sibling", tool_id: "tool:file.write", arguments_json: { path: "pending.txt", content: "must not write" } }] },
		]);
		const context = await captainDirectContext(db, first, `restore-${mode}`);
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing runtime tools.");
		const execute = service.execute.bind(service);
		service.execute = async input => {
			const result = await execute(input);
			if (input.model_tool_call_id === "wrong_graph") throw new ExecutionIntentionalYieldError("Test runtime closes after the actual durable rejection.");
			return result;
		};
		// The supported runtime-yield boundary leaves the real rejected invocation
		// and any pending sibling on disk; no synthetic tool/state rows are added.
		await submit(context, `restore_${mode}`, "Create and run the Graph.").catch(() => undefined);
		const turnId = first.dispatchedRequests[0]!.provenance!.turn_id!;
		expect((await listToolInvocations(db)).map(row => row.outcome)).toEqual(["success", "invalid"]);
		const preview = (await context.graphPreviewStore?.listBySession(db.session.session_id))?.[0];
		if (!preview) throw new Error("Missing saved Graph.");
		context.captainInteractionService?.dispose?.();
		await context.agentRuntime?.stop();
		db = await reopenTempSessionDb(db);
		const resumed = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "wrong_after_reload", tool_id: "tool:file.write", arguments_json: { path: "after-reload.txt", content: "must not write" } } },
			{ toolCall: { tool_call_id: "corrected_run", tool_id: "tool:graph.run", arguments_json: { graph_id: preview.graph_id, graph_preview_id: preview.graph_preview_id, preview_hash: preview.preview_hash } } },
			{ toolCall: { tool_call_id: "complete_work", tool_id: "tool:ai_node.complete", arguments_json: { text: "Work done." } } },
			{ text: "The saved Graph ran successfully." },
		]);
		const reopened = await captainDirectContext(db, resumed, `restored-${mode}`);
		try {
			expect(await reopened.captainInteractionService?.recoverTurn?.(turnId)).toMatchObject({ kind: "terminal", status: "completed" });
			expect(resumed.dispatchedRequests[0]!.input.some(item => item.title === "Unfinished Graph repair")).toBe(false);
			for (const path of ["pending.txt", "after-reload.txt"]) await expect(stat(join(db.session.project_root, path))).rejects.toMatchObject({ code: "ENOENT" });
			expect(db.sqlite.prepare("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
			const restored = readToolResultFollowups(db, turnId);
			expect(restored.filter(row => row.snapshot.toolCallId === "wrong_graph")).toHaveLength(1);
			expect(restored.find(row => row.snapshot.toolCallId === "wrong_after_reload")?.errorCode).toBe("captain_graph_run_or_reply_required");
			expect(restored.find(row => row.snapshot.toolCallId === "corrected_run")?.snapshot.ok).toBe(true);
		} finally { reopened.captainInteractionService?.dispose?.(); await reopened.agentRuntime?.stop(); }
	});

	it("warns after five real reads, reconstructs it from durable results and isolates the next task", async () => {
		const db = await openTempSessionDb();
		await writeFile(join(db.session.project_root, "repeat.txt"), "same full content");
		const adapter = new SequenceCaptainAdapter([
			...Array.from({ length: 5 }, (_, i) => ({ toolCall: { tool_call_id: `repeat_${i}`, tool_id: "tool:file.read", arguments_json: { path: "repeat.txt" } } })),
			{ text: "I have enough information." }, { text: "New task done." },
		]);
		const context = await captainDirectContext(db, adapter, "repeat-warning");
		expect((await submit(context, "repeat_warning", "Read the file then answer.")).body).toMatchObject({ status: "completed" });
		const hasWarning = (request: ModelRequest) => request.input.some(item => item.title === "Runtime read progress warning");
		expect(adapter.dispatchedRequests.map(hasWarning)).toEqual([false, false, false, false, false, true]);
		const turnId = adapter.dispatchedRequests[0]!.provenance!.turn_id!;
		const restored = readToolResultFollowups(db, turnId).map(row => row.snapshot);
		expect(restored).toHaveLength(5);
		expect(renderToolReadProgressWarning(restored)).toHaveLength(1);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM conversation_items WHERE text_body LIKE '%Runtime observation:%'").get()).toEqual({ n: 0 });
		expect((await submit(context, "next_task", "A new independent task.")).body).toMatchObject({ status: "completed" });
		expect(hasWarning(adapter.dispatchedRequests.at(-1)!)).toBe(false);
		const reopened = await reopenTempSessionDb(db);
		expect(renderToolReadProgressWarning(readToolResultFollowups(reopened, turnId).map(row => row.snapshot))).toHaveLength(1);
	});

	it("keeps rejected Graph work pending through real file and Graph reads, then accepts its correction", async () => {
		const db = await openTempSessionDb();
		await writeFile(join(db.session.project_root, "package.json"), '{"name":"repair-fixture"}');
		const invalid = JSON.parse(JSON.stringify(minimalDraftGraph()));
		invalid.nodes.push({ graph_node_id: "extra_end", kind: "EndNode", config: {} });
		const create = (id: string, draft: JsonValue): SequenceCaptainRound => ({ toolCall: {
			tool_call_id: id, tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(draft) },
		} });
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "malformed_create", tool_id: "tool:graph.create", arguments_json: { graph_id: "stray_old_graph_id", source: captainGraphSource(minimalDraftGraph()) } } },
			create("invalid_candidate", invalid),
			{ toolCall: { tool_call_id: "repair_read", tool_id: "tool:file.read", arguments_json: { path: "package.json" } } },
			{ toolCall: { tool_call_id: "repair_list", tool_id: "tool:graph.list", arguments_json: {} } },
			{ toolCall: { tool_call_id: "repair_inspect", tool_id: "tool:graph.inspect", arguments_json: { graph_id: "graph_missing" } } },
			create("corrected_candidate", minimalDraftGraph()),
			{ text: "The corrected Graph is created." },
		]);
		const context = await captainDirectContext(db, adapter, "graph-repair-interleaving");
		const result = await submit(context, "repair_with_reads", "Create the Graph and correct any errors.");
		expect(result.body, JSON.stringify(result.body)).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.create", "invalid"], ["tool:graph.create", "failure"], ["tool:file.read", "success"],
			["tool:graph.list", "success"], ["tool:graph.inspect", "failure"], ["tool:graph.create", "success"],
		]);
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Captain Conversation.");
		expect(page.recent_turns.flatMap(turn => turn.items).find(item => item.tool?.tool_id === "tool:graph.inspect")?.tool?.operation?.summary)
			.toContain("does not exist in this Session. List the Session's Graphs with introspection.graph (view list) and copy the exact graph_id");
		expect(adapter.dispatchedRequests).toHaveLength(7);
		for (const request of adapter.dispatchedRequests.slice(1, 6)) {
			expect(request.input.find(item => item.title === "Unfinished Graph repair")?.text).toContain("Graph create has not succeeded");
		}
		expect(adapter.dispatchedRequests[3]?.input.some(item => item.kind === "tool_result" && item.text.includes("repair-fixture"))).toBe(true);
		expect(adapter.dispatchedRequests[6]?.input.some(item => item.title === "Unfinished Graph repair")).toBe(false);
		expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(1);
	});

	it("preserves the exact pending update across Graph reads and rejects attempts to run its old version", async () => {
		const db = await openTempSessionDb();
		const invalid = JSON.parse(JSON.stringify(minimalDraftGraph()));
		invalid.nodes.push({ graph_node_id: "extra_end", kind: "EndNode", config: {} });
		const rounds: SequenceCaptainRound[] = [
			{ toolCall: { tool_call_id: "original", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ text: "Graph created." },
		];
		const adapter = new SequenceCaptainAdapter(rounds);
		const context = await captainDirectContext(db, adapter, "graph-update-repair");
		expect((await submit(context, "create_before_update", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const original = (await context.graphPreviewStore?.listBySession(db.session.session_id))?.[0];
		if (!original) throw new Error("Missing accepted preview.");
		const coordinates = { base: original.graph_preview_id };
		rounds.push(
			{ toolCall: { tool_call_id: "invalid_update", tool_id: "tool:graph.update", arguments_json: { ...coordinates, source: captainGraphSource(invalid) } } },
			{ toolCall: { tool_call_id: "inspect_original", tool_id: "tool:graph.inspect", arguments_json: { graph_id: original.graph_id } } },
			{ toolCall: { tool_call_id: "wrong_target", tool_id: "tool:graph.update", arguments_json: { ...coordinates, base: "preview_other", source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCall: { tool_call_id: "run_old", tool_id: "tool:graph.run", arguments_json: { graph_id: original.graph_id, graph_preview_id: original.graph_preview_id, preview_hash: original.preview_hash } } },
			{ toolCall: { tool_call_id: "new_instead", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCall: { tool_call_id: "corrected_update", tool_id: "tool:graph.update", arguments_json: { ...coordinates, source: captainGraphSource(minimalDraftGraph()) } } },
			{ text: "Graph updated." },
		);
		expect((await submit(context, "repair_update", "Update the existing Graph.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.slice(1).map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.update", "failure"], ["tool:graph.inspect", "success"],
			["tool:graph.update", "failure"], ["tool:graph.run", "failure"],
			["tool:graph.create", "failure"], ["tool:graph.update", "success"],
		]);
		expect(calls[3]!.error_json).toMatchObject({ code: "captain_graph_candidate_invalid" });
		for (const call of calls.slice(4, 6)) expect(call.error_json).toMatchObject({ code: "captain_graph_repair_pending" });
		for (const request of adapter.dispatchedRequests.slice(3, 8)) {
			expect(request.input.find(item => item.title === "Unfinished Graph repair")?.text).toContain(original.graph_id);
		}
		expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get()).toEqual({ count: 0 });
		expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(2);
	});

	it("repairs a rejected create twice through source revisions and saves it once, without using updates after save", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "create_bad", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(typeScriptDraftGraph(BAD_TS, BAD_TS)) } } },
			repairRejected("fix_prepare", captainGraphSource(typeScriptDraftGraph(GOOD_TS, BAD_TS))),
			repairRejected("fix_polish", captainGraphSource(typeScriptDraftGraph(GOOD_TS, GOOD_TS))),
			relabelSavedGraph("update_1", "Work 1"),
			relabelSavedGraph("update_2", "Work 2", "Work 1"),
			relabelSavedGraph("update_3", "Work 3", "Work 2"),
			{ text: "The Graph is saved." },
		]);
		const context = await captainDirectContext(db, adapter, "candidate-repair-create");
		expect((await submit(context, "candidate_repair_create", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.create", "failure"], ["tool:graph.update", "failure"], ["tool:graph.update", "success"],
			["tool:graph.update", "success"], ["tool:graph.update", "success"], ["tool:graph.update", "success"],
		]);
		// Each rejection names its own call; the second repair continues from the first repair's candidate.
		expect(calls[0]!.error_json).toMatchObject({ code: "graph_revision_rejected", detail_json: { repair: { rejected_invocation_id: calls[0]!.tool_invocation_id } } });
		expect(calls[1]!.error_json).toMatchObject({ detail_json: { repair: { rejected_invocation_id: calls[1]!.tool_invocation_id } } });
		const fixPolish = adapter.dispatchedRequests[2]!.input.filter(item => item.tool_result).at(-1);
		expect(fixPolish?.text).toContain(calls[1]!.tool_invocation_id);
		const previews = (await context.graphPreviewStore?.listBySession(db.session.session_id)) ?? [];
		expect(previews).toHaveLength(4);
		expect(new Set(previews.map(preview => preview.graph_id)).size).toBe(1);
		const first = previews.find(preview => preview.revision_ordinal === 1)!;
		expect(first.draft_graph).toEqual(captainGraphRevision(typeScriptDraftGraph(GOOD_TS, GOOD_TS)).draft_graph);
		expect(adapter.dispatchedRequests[3]!.input.some(item => item.title === "Unfinished Graph repair")).toBe(false);
		// The repairs count against the create they fix, and the save ends that create's failure streak.
		const createTarget = workTarget(db, calls[0]!.tool_invocation_id);
		expect(workTarget(db, calls[1]!.tool_invocation_id)).toEqual(createTarget);
		expect(workTarget(db, calls[2]!.tool_invocation_id)).toEqual(createTarget);
		expect(readToolFailureStreakSync(db, createTarget.scope_key, createTarget.key).count).toBe(0);
	});

	it("creates from source text, fixes the rejected candidate by line, edits the saved source and refuses stale or reused bases", async () => {
		const db = await openTempSessionDb();
		const badTs = 'const count: number = "three";\n      return String(count);';
		const source = [
			"name: Source protocol",
			"execution_profile: {rerun: safe, recovery: restart, reason: fixture}",
			"nodes:",
			"  start_1: {kind: StartNode}",
			"  prepare_1:",
			"    kind: TypeScriptNode",
			"    code: |",
			`      ${badTs}`,
			"  extra_1:",
			"    kind: TypeScriptNode",
			"    code: |",
			"      return \"extra\";",
			"  work_1:",
			"    kind: AINode",
			"    initial_prompt: |",
			"      Do the work.",
			"  end_1: {kind: EndNode}",
			"edges:",
			"  start_1 > prepare_1:",
			"  prepare_1 > extra_1:",
			"  extra_1 > work_1:",
			"  work_1 > end_1:",
			"",
		].join("\n");
		const update = (id: string, base: (request: ModelRequest) => string, replacements: JsonValue): SequenceCaptainRound => ({
			build: request => ({ tool_call_id: id, tool_id: "tool:graph.update", arguments_json: { base: base(request), replacements } }),
		});
		let firstPreview = "";
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "create_bad", tool_id: "tool:graph.create", arguments_json: { source } } },
			update("fix_candidate", rejectedInvocationId, [{ old_text: badTs, new_text: 'return "prepared";' }]),
			update("drop_extra", request => (firstPreview = latestSavedGraph(request).previewId), [
				{ old_text: "  extra_1:\n    kind: TypeScriptNode\n    code: |\n      return \"extra\";\n", new_text: "" },
				{ old_text: "  prepare_1 > extra_1:\n  extra_1 > work_1:\n", new_text: "  prepare_1 > work_1:\n" },
			]),
			update("stale_base", () => firstPreview, [{ old_text: "Do the work.", new_text: "Do it." }]),
			update("reused_candidate", request => /"rejected_invocation_id":\s*"([^"]+)"/.exec(request.input.find(item => item.tool_result && /rejected_invocation_id/.test(item.text ?? ""))?.text ?? "")![1]!, [{ old_text: "Do the work.", new_text: "Do it." }]),
			{ text: "The Graph is saved." },
			// A later Turn reads the saved source (right after a save only update, run or a reply is allowed).
			{ build: request => ({ tool_call_id: "read_source", tool_id: "tool:introspection.graph", arguments_json: { view: "source", graph_id: latestSavedGraph(request).graphId, grep: { query: "prepare_1 > work_1" } } }) },
			{ text: "Here is the source." },
		]);
		const context = await captainDirectContext(db, adapter, "source-protocol");
		expect((await submit(context, "source_protocol", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		expect((await submit(context, "source_protocol_read", "Show me the source.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.create", "failure"], ["tool:graph.update", "success"], ["tool:graph.update", "success"],
			["tool:graph.update", "failure"], ["tool:graph.update", "failure"], ["tool:introspection.graph", "success"],
		]);
		// The source view shows the saved text, searchable by line.
		const sourceRead = adapter.dispatchedRequests.at(-1)!.input.filter(item => item.tool_result).at(-1)?.text ?? "";
		expect(sourceRead).toContain("prepare_1 > work_1");
		// The rejection names the line of the node whose code does not compile, and its own call as the base to fix.
		expect(calls[0]!.error_json).toMatchObject({ code: "graph_revision_rejected", detail_json: { kind: "graph.source_rejected", repair: { rejected_invocation_id: calls[0]!.tool_invocation_id } } });
		const rejected = calls[0]!.error_json as { detail_json: { diagnostics: { line?: number }[] } };
		expect(rejected.detail_json.diagnostics.some(item => item.line === 5)).toBe(true);
		const previews = (await context.graphPreviewStore?.listBySession(db.session.session_id)) ?? [];
		expect(previews.map(preview => preview.revision_ordinal)).toEqual([1, 2]);
		expect(new Set(previews.map(preview => preview.graph_id)).size).toBe(1);
		expect(previews[0]!.source_text).toBe(source.replace(badTs, 'return "prepared";'));
		expect(previews[1]!.draft_graph.nodes.map(node => node.graph_node_id)).toEqual(["start_1", "prepare_1", "work_1", "end_1"]);
		expect(previews[1]!.source_text).not.toContain("extra_1");
		expect(JSON.stringify(calls[3]!.error_json)).toContain("is not the latest Preview");
		expect(JSON.stringify(calls[4]!.error_json)).toContain("was already fixed and saved");
		// The fix and the refused reuse count against the create they name; the edits count against the saved Graph.
		const createTarget = workTarget(db, calls[0]!.tool_invocation_id);
		expect(workTarget(db, calls[1]!.tool_invocation_id)).toEqual(createTarget);
		expect(workTarget(db, calls[4]!.tool_invocation_id)).toEqual(createTarget);
		expect(workTarget(db, calls[2]!.tool_invocation_id).key).toContain(previews[0]!.graph_id);
		// The save ended the create's first failure; only the refused reuse after it is counted.
		expect(readToolFailureStreakSync(db, createTarget.scope_key, createTarget.key).count).toBe(1);
		// Restarting keeps the source text exactly.
		const reopened = await reopenTempSessionDb(db);
		const store = (await import("../../../../../server/graphs/graphPreviewStore")).createDurableGraphPreviewStore(reopened);
		expect((await store.read(previews[1]!.graph_preview_id))?.source_text).toBe(previews[1]!.source_text);
	});

	it("fixes a source candidate twice keeping its force, answers a mistyped base while the create is pending, and refuses a graph_id base", async () => {
		const db = await openTempSessionDb();
		const lines = (code: string) => [
			"name: Forced source",
			"execution_profile: {rerun: safe, recovery: restart, reason: fixture}",
			"nodes:",
			"  start_1: {kind: StartNode}",
			"  prepare_1:",
			"    kind: TypeScriptNode",
			"    code: |",
			`      ${code}`,
			"  work_1:",
			"    kind: AINode",
			"    initial_prompt: |",
			"      Do the work.",
			"  end_1: {kind: EndNode}",
			"edges:",
			"  start_1 > prepare_1:",
			"  prepare_1 > work_1:",
			"  work_1 > end_1:",
			"",
		].join("\n");
		const fix = (id: string, oldText: string, newText: string, force?: boolean): SequenceCaptainRound => ({
			build: request => ({ tool_call_id: id, tool_id: "tool:graph.update", arguments_json: { base: rejectedInvocationId(request), replacements: [{ old_text: oldText, new_text: newText }], ...(force !== undefined ? { force } : {}) } }),
		});
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "create_forced", tool_id: "tool:graph.create", arguments_json: { source: lines("const a: number = \"x\"; return String(a);"), force: true } } },
			{ toolCall: { tool_call_id: "mistyped_base", tool_id: "tool:graph.update", arguments_json: { base: "tool_invocation_typo", replacements: [{ old_text: "x", new_text: "y" }] } } },
			fix("fix_once", "const a: number = \"x\";", "const a: number = \"y\";", false),
			fix("fix_twice", "const a: number = \"y\"; return String(a);", "return \"prepared\";"),
			{ build: request => ({ tool_call_id: "graph_id_base", tool_id: "tool:graph.update", arguments_json: { base: latestSavedGraph(request).graphId, replacements: [{ old_text: "Do the work.", new_text: "Do it." }] } }) },
			{ text: "Saved." },
		]);
		const context = await captainDirectContext(db, adapter, "source-force");
		const service = context.graphRevisionService;
		if (!service) throw new Error("Missing Graph revision service.");
		const forces: (boolean | undefined)[] = [];
		const create = service.create.bind(service);
		service.create = async command => { forces.push(command.force); return create(command); };
		expect((await submit(context, "source_force", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		// The create's force reaches the service; an explicit false on the first fix replaces it, and the second fix,
		// which gives none, keeps that false.
		expect(forces).toEqual([true, false, false]);
		const calls = await listToolInvocations(db);
		expect(calls.map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.create", "failure"], ["tool:graph.update", "failure"], ["tool:graph.update", "failure"],
			["tool:graph.update", "success"], ["tool:graph.update", "failure"],
		]);
		// The mistyped base reaches the handler, which says it names nothing, instead of a "repair pending" refusal.
		expect(JSON.stringify(calls[1]!.error_json)).toContain("names no Preview or rejected candidate");
		// The first fix still does not compile and becomes the base of the second, which saves the create once.
		expect(calls[2]!.error_json).toMatchObject({ code: "graph_revision_rejected", detail_json: { repair: { rejected_invocation_id: calls[2]!.tool_invocation_id } } });
		const previews = (await context.graphPreviewStore?.listBySession(db.session.session_id)) ?? [];
		expect(previews.map(preview => preview.revision_ordinal)).toEqual([1]);
		expect(previews[0]!.source_text).toContain("return \"prepared\";");
		expect(JSON.stringify(calls[4]!.error_json)).toContain("is a graph_id; base is an exact graph_preview_id");
		// Both fixes count against the create they fix.
		const createTarget = workTarget(db, calls[0]!.tool_invocation_id);
		expect(workTarget(db, calls[3]!.tool_invocation_id)).toEqual(createTarget);
	});

	it("does not save a source candidate twice when the save of its fix was written but its result was lost", async () => {
		const db = await openTempSessionDb();
		const bad = "const a: number = \"x\"; return String(a);";
		const source = ["name: Lost result", "execution_profile: {rerun: safe, recovery: restart, reason: fixture}", "nodes:",
			"  start_1: {kind: StartNode}", "  prepare_1:", "    kind: TypeScriptNode", "    code: |", `      ${bad}`,
			"  end_1: {kind: EndNode}", "edges:", "  start_1 > prepare_1:", "  prepare_1 > end_1:", ""].join("\n");
		let createId = "";
		const fixOf = (id: string): SequenceCaptainRound => ({
			build: request => {
				createId ||= rejectedInvocationId(request);
				return { tool_call_id: id, tool_id: "tool:graph.update", arguments_json: { base: createId, replacements: [{ old_text: bad, new_text: "return \"ok\";" }] } };
			},
		});
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "create_bad", tool_id: "tool:graph.create", arguments_json: { source } } },
			fixOf("fix_lost"),
			fixOf("fix_again"),
			{ text: "Done." },
		]);
		const context = await captainDirectContext(db, adapter, "source-lost-result");
		const service = context.graphRevisionService;
		if (!service) throw new Error("Missing Graph revision service.");
		const create = service.create.bind(service);
		let calls = 0;
		// The second create (the fix) writes its Snapshot, then the host "stops" before the tool's success result.
		service.create = async command => {
			calls += 1;
			const saved = await create(command);
			if (calls === 2) throw new Error("host stopped after the Snapshot was written");
			return saved;
		};
		expect((await submit(context, "source_lost", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const rows = await listToolInvocations(db);
		expect(rows.map(row => [row.tool_id, row.outcome])).toEqual([
			["tool:graph.create", "failure"], ["tool:graph.update", "failure"], ["tool:graph.update", "failure"],
		]);
		expect(JSON.stringify(rows[2]!.error_json)).toContain("was already fixed and saved");
		const previews = (await context.graphPreviewStore?.listBySession(db.session.session_id)) ?? [];
		expect(previews).toHaveLength(1);
		expect(JSON.stringify(rows[2]!.error_json)).toContain(previews[0]!.graph_preview_id);
	});

	it("repairs a candidate rejected in an earlier Turn once, keeping its force, and refuses later references without using updates", async () => {
		const db = await openTempSessionDb();
		const rounds: SequenceCaptainRound[] = [
			{ toolCall: { tool_call_id: "create_bad", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(typeScriptDraftGraph(BAD_TS)), force: true } } },
			{ text: "The Graph still has a TypeScript error; I stop here." },
		];
		const adapter = new SequenceCaptainAdapter(rounds);
		const context = await captainDirectContext(db, adapter, "candidate-repair-refusals");
		const service = context.graphRevisionService;
		if (!service) throw new Error("Missing Graph revision service.");
		const forces: (boolean | undefined)[] = [];
		const create = service.create.bind(service);
		service.create = async command => { forces.push(command.force); return create(command); };
		expect((await submit(context, "candidate_turn_1", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const rejectedId = (await listToolInvocations(db))[0]!.tool_invocation_id;
		const repair = (id: string, source: string): SequenceCaptainRound => ({ toolCall: {
			tool_call_id: id, tool_id: "tool:graph.update", arguments_json: { base: rejectedId, source },
		} });
		rounds.push(
			repair("fix", captainGraphSource(typeScriptDraftGraph(GOOD_TS))),
			repair("fix_again", captainGraphSource(typeScriptDraftGraph(GOOD_TS))),
			{ toolCall: { tool_call_id: "fix_missing", tool_id: "tool:graph.update", arguments_json: { base: "tool_invocation_missing", source: captainGraphSource(typeScriptDraftGraph(GOOD_TS)) } } },
			relabelSavedGraph("update_1", "Work 1"),
			relabelSavedGraph("update_2", "Work 2", "Work 1"),
			relabelSavedGraph("update_3", "Work 3", "Work 2"),
			{ text: "Done." },
		);
		expect((await submit(context, "candidate_turn_2", "Fix that Graph.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.map(row => row.outcome)).toEqual(["failure", "success", "failure", "failure", "success", "success", "success"]);
		expect(forces).toEqual([true, true]);
		expect(calls[2]!.error_json).toMatchObject({ code: "captain_graph_candidate_invalid" });
		expect(String((calls[2]!.error_json as { message: string }).message)).toContain("already fixed and saved as Graph");
		expect(calls[3]!.error_json).toMatchObject({ code: "captain_graph_candidate_invalid" });
		// The repair in Turn 2 counts against the create of Turn 1 and its save ends that streak; only the refused
		// second reference after it counts.
		const createTarget = workTarget(db, calls[0]!.tool_invocation_id);
		expect(workTarget(db, calls[1]!.tool_invocation_id)).toEqual(createTarget);
		expect(workTarget(db, calls[2]!.tool_invocation_id)).toEqual(createTarget);
		expect(readToolFailureStreakSync(db, createTarget.scope_key, createTarget.key).count).toBe(1);
		expect(workTarget(db, calls[3]!.tool_invocation_id).key).toContain("base:tool_invocation_missing");
		expect(workTarget(db, calls[3]!.tool_invocation_id)).not.toEqual(workTarget(db, calls[0]!.tool_invocation_id));
		expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(4);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM graphs").get()).toEqual({ n: 1 });
		for (const request of adapter.dispatchedRequests.slice(3)) expect(request.input.some(item => item.title === "Unfinished Graph repair")).toBe(false);
	});




	it("refuses to repair an update candidate once its base is no longer the latest Preview", async () => {
		const db = await openTempSessionDb();
		const rounds: SequenceCaptainRound[] = [
			{ toolCall: { tool_call_id: "original", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(typeScriptDraftGraph(GOOD_TS)) } } },
			{ text: "Graph created." },
		];
		const context = await captainDirectContext(db, new SequenceCaptainAdapter(rounds), "candidate-repair-stale");
		expect((await submit(context, "stale_create", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const original = (await context.graphPreviewStore?.listBySession(db.session.session_id))?.[0];
		if (!original) throw new Error("Missing accepted preview.");
		const coordinates = { base: original.graph_preview_id };
		rounds.push(
			{ toolCall: { tool_call_id: "update_bad", tool_id: "tool:graph.update", arguments_json: { ...coordinates, source: captainGraphSource(typeScriptDraftGraph(BAD_TS)) } } },
			{ toolCall: { tool_call_id: "update_other", tool_id: "tool:graph.update", arguments_json: { base: original.graph_preview_id, replacements: [{ old_text: "kind: AINode", new_text: "kind: AINode\n    label: Other" }] } } },
			repairRejected("fix_stale", captainGraphSource(typeScriptDraftGraph(GOOD_TS))),
			{ text: "Graph updated." },
		);
		expect((await submit(context, "stale_update", "Change the Graph.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.map(row => row.outcome)).toEqual(["success", "failure", "success", "failure"]);
		expect(calls[3]!.error_json).toMatchObject({ code: "captain_graph_candidate_invalid" });
		expect(String((calls[3]!.error_json as { message: string }).message)).toContain("is not the latest Preview");
		expect(String((calls[3]!.error_json as { message: string }).message)).not.toContain("still rejected_invocation_id");
	});

	it("repairs a rejected full update against its original base and keeps it pending across a restart", async () => {
		let db = await openTempSessionDb();
		const rounds: SequenceCaptainRound[] = [
			{ toolCall: { tool_call_id: "original", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(typeScriptDraftGraph(GOOD_TS)) } } },
			{ text: "Graph created." },
		];
		const adapter = new SequenceCaptainAdapter(rounds);
		const context = await captainDirectContext(db, adapter, "candidate-repair-update");
		expect((await submit(context, "create_first", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const original = (await context.graphPreviewStore?.listBySession(db.session.session_id))?.[0];
		if (!original) throw new Error("Missing accepted preview.");
		const coordinates = { base: original.graph_preview_id };
		rounds.push({ toolCall: { tool_call_id: "update_bad", tool_id: "tool:graph.update", arguments_json: { ...coordinates, source: captainGraphSource(typeScriptDraftGraph(BAD_TS)) } } });
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing runtime tools.");
		const execute = service.execute.bind(service);
		service.execute = async input => {
			const result = await execute(input);
			if (input.model_tool_call_id === "update_bad") throw new ExecutionIntentionalYieldError("Test runtime closes after the rejected update.");
			return result;
		};
		await submit(context, "update_then_close", "Change the Graph.").catch(() => undefined);
		const turnId = adapter.dispatchedRequests[2]!.provenance!.turn_id!;
		context.captainInteractionService?.dispose?.();
		await context.agentRuntime?.stop();
		db = await reopenTempSessionDb(db);
		const resumed = new SequenceCaptainAdapter([
			repairRejected("fix_update", captainGraphSource(typeScriptDraftGraph(GOOD_TS)).replace("kind: TypeScriptNode", "label: Prepared\n    kind: TypeScriptNode")),
			{ text: "Graph updated." },
		]);
		const reopened = await captainDirectContext(db, resumed, "candidate-repair-update-resumed", { startAt: "2026-08-13T01:00:00.000Z" });
		try {
			expect(await reopened.captainInteractionService?.recoverTurn?.(turnId)).toMatchObject({ kind: "terminal", status: "completed" });
			expect(resumed.dispatchedRequests[0]!.input.find(item => item.title === "Unfinished Graph repair")?.text).toContain(original.graph_id);
			const calls = await listToolInvocations(db);
			expect(calls.map(row => [row.tool_id, row.outcome])).toEqual([
				["tool:graph.create", "success"], ["tool:graph.update", "failure"], ["tool:graph.update", "success"],
			]);
			const previews = (await reopened.graphPreviewStore?.listBySession(db.session.session_id)) ?? [];
			expect(previews.map(preview => preview.graph_id)).toEqual([original.graph_id, original.graph_id]);
			expect(JSON.stringify(previews.find(preview => preview.revision_ordinal === 2)?.draft_graph)).toContain('"label":"Prepared"');
		} finally { reopened.captainInteractionService?.dispose?.(); await reopened.agentRuntime?.stop(); }
	});

	it("lets Captain correct a Graph call that copied a history placeholder instead of the real content", async () => {
		const db = await openTempSessionDb();
		const copied = JSON.parse(JSON.stringify(minimalDraftGraph()));
		copied.nodes[0].description = omittedToolArgumentPlaceholder(90_000);
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "copied", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(copied) } } },
			{ toolCall: { tool_call_id: "written", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ text: "Graph created." },
		]);
		const context = await captainDirectContext(db, adapter, "graph-copied-placeholder");
		expect((await submit(context, "copied_placeholder", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.map(row => [row.tool_id, row.outcome])).toEqual([["tool:graph.create", "invalid"], ["tool:graph.create", "success"]]);
		expect(calls[0]?.error_json).toMatchObject({ code: "tool_input_history_placeholder" });
	});

	it("answers an update to a mistyped Preview base without locking the Turn on that missing Graph", async () => {
		const db = await openTempSessionDb();
		const rounds: SequenceCaptainRound[] = [
			{ toolCall: { tool_call_id: "original", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(minimalDraftGraph()) } } },
			{ text: "Graph created." },
		];
		const adapter = new SequenceCaptainAdapter(rounds);
		const context = await captainDirectContext(db, adapter, "graph-update-missing-target");
		expect((await submit(context, "create_first", "Create the Graph.")).body).toMatchObject({ status: "completed" });
		const original = (await context.graphPreviewStore?.listBySession(db.session.session_id))?.[0];
		if (!original) throw new Error("Missing accepted preview.");
		const coordinates = { base: original.graph_preview_id };
		const mistyped = original.graph_preview_id.slice(0, -1);
		rounds.push(
			{ toolCall: { tool_call_id: "mistyped_update", tool_id: "tool:graph.update", arguments_json: { ...coordinates, base: mistyped, source: captainGraphSource(minimalDraftGraph()) } } },
			{ toolCall: { tool_call_id: "corrected_update", tool_id: "tool:graph.update", arguments_json: { ...coordinates, source: captainGraphSource(minimalDraftGraph()) } } },
			{ text: "Graph updated." },
		);
		expect((await submit(context, "update_mistyped", "Update the existing Graph.")).body).toMatchObject({ status: "completed" });
		const calls = await listToolInvocations(db);
		expect(calls.slice(1).map(row => [row.tool_id, row.outcome])).toEqual([["tool:graph.update", "failure"], ["tool:graph.update", "success"]]);
		expect(calls[1]?.error_json).toMatchObject({ code: "captain_graph_candidate_invalid",
			message: expect.stringContaining(`${mistyped} names no Preview or rejected candidate`) });
		expect(adapter.dispatchedRequests.slice(3).some(request => request.input.some(item => item.title === "Unfinished Graph repair"))).toBe(false);
	});

	it("allows stopping after a rejected candidate while publishing an explicit unfinished Graph status", async () => {
		const db = await openTempSessionDb();
		const invalid = JSON.parse(JSON.stringify(minimalDraftGraph()));
		invalid.nodes.push({ graph_node_id: "extra_end", kind: "EndNode", config: {} });
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { tool_call_id: "invalid_candidate", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(invalid) } } },
			{ text: "Stopped as requested. The graph has two EndNodes." },
		]);
		const context = await captainDirectContext(db, adapter, "graph-repair-no-progress");
		expect((await submit(context, "repair_no_progress", "Create the Graph; if it fails, stop and explain the error.")).body).toMatchObject({ status: "completed" });
		expect(adapter.dispatchedRequests).toHaveLength(2);
		const messages = await listMessages(db, { conversation_id: "conversation_captain" });
		expect(messages.some(item => item.content_text === "Stopped as requested. The graph has two EndNodes.")).toBe(true);
		expect(db.sqlite.prepare("SELECT text_body FROM conversation_items WHERE item_kind='assistant_output' ORDER BY item_ordinal DESC LIMIT 1").get()).toEqual({ text_body: "Graph status: creation remains unfinished. No corrected candidate was accepted or run." });
		const page = await readConversationPage(context, "conversation_captain");
		expect(JSON.stringify(page)).toContain("Graph status: creation remains unfinished");
		expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(0);
	});

	it("honors a delivered Guide to stop repairing in the same Turn without extra model attempts", async () => {
		const db = await openTempSessionDb();
		const held = steerGate();
		const invalid = JSON.parse(JSON.stringify(minimalDraftGraph()));
		invalid.nodes.push({ graph_node_id: "extra_end", kind: "EndNode", config: {} });
		const adapter = new SteerAdapter(async function* (ignoredInput, ordinal) {
			if (ordinal === 1) {
				yield { kind: "tool_call_completed", tool_call: { tool_call_id: "invalid_candidate", tool_id: "tool:graph.create", arguments_json: { source: captainGraphSource(invalid) } } };
				yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
				return;
			}
			if (ordinal === 2) await held.promise;
			yield* steerText(ordinal === 2 ? "The draft needs correction." : "Stopped repairing as requested.");
		});
		const context = await steerCaptainContext(db, adapter);
		const running = steerSend(context, "create_then_stop", "Create a Graph.");
		try {
			await expect.poll(() => adapter.requests.length).toBe(2);
			const turnId = adapter.requests[0]?.provenance.turn_id;
			if (!turnId) throw new Error("Missing active Turn.");
			admitSteer(db, turnId, "stop_repair", "Stop repairing; summarize the validation error.");
			held.release();
			expect((await running).body).toMatchObject({ status: "completed" });
			expect(adapter.requests).toHaveLength(3);
			expect(adapter.requests[2]?.input.some(item => item.text === "Stop repairing; summarize the validation error.")).toBe(true);
			expect(adapter.requests[2]?.input.find(item => item.title === "Unfinished Graph repair")?.text).toContain("Unless the user asks you to stop");
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM turns").get()).toEqual({ count: 1 });
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items WHERE text_body LIKE 'Graph status:%'").get()).toEqual({ count: 1 });
			expect(await context.graphPreviewStore?.listBySession(db.session.session_id)).toHaveLength(0);
		} finally {
			held.release();
			await running;
			await context.captainInteractionService?.waitForIdle?.();
			context.captainInteractionService?.dispose?.();
		}
	});

	it("releases parent Interrupt while a real child ignores cancellation and drains B/C before its late result", async () => {
		const db = await openTempSessionDb();
		let releaseChild!: () => void;
		const childRelease = new Promise<void>((resolve) => { releaseChild = resolve; });
		let childTurnId: string | undefined;
		let childSettled = false;
		const captainMessages: string[] = [];
		class HeldChildAdapter extends FakeProviderAdapter {
			async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-direct-tool-loop.test.ts")?.(input);
				const turnId = input.request.provenance.turn_id;
				const turn = db.sqlite.prepare("SELECT parent_turn_id FROM turns WHERE turn_id=?").get(turnId) as { parent_turn_id: string | null };
				if (turn.parent_turn_id) {
					childTurnId = turnId;
					await childRelease;
					childSettled = true;
					yield { kind: "text_delta", text: "Late child output must stay fenced." };
					yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
					return;
				}
				const message = input.request.input.find((item) => item.title === "Current user message")?.text ?? "";
				captainMessages.push(message);
				if (message === "A") {
					yield { kind: "tool_call_completed", tool_call: { tool_call_id: "held_child_spawn", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Hold this child.", target: { kind: "new" } } } };
					yield { kind: "completed", response: { status: "completed", stop_reason: "tool_calls" } };
					return;
				}
				yield { kind: "text_delta", text: `Reply ${message}` };
				yield { kind: "completed", response: { status: "completed", stop_reason: "stop" } };
			}
		}
		const context = await captainDirectContext(db, new HeldChildAdapter(), "stop-held-child");
		const submissions: ReturnType<typeof submit>[] = [];
		try {
			submissions.push(submit(context, "held_child_a", "A"));
			await expect.poll(() => childTurnId).toBeTruthy();
			const active = await context.captainInteractionService?.getMessageQueueState?.("conversation_captain");
			if (!active?.activeTurnId) throw new Error("Missing active parent Turn.");
			const parentTurnId = active.activeTurnId;
			submissions.push(submit(context, "held_child_b", "B"), submit(context, "held_child_c", "C"));
			await expect.poll(async () => (await context.captainInteractionService?.getMessageQueueState?.("conversation_captain"))?.pendingCount).toBe(2);
			expect(await interruptConversationCommand(context, {
				conversationId: "conversation_captain",
				expectedTurnId: parentTurnId,
				clientCommandId: "stop_held_child",
				requestedBy: { actorId: "actor_captain" }
			})).toMatchObject({ status: "completed" });
			await expect.poll(() => captainMessages, { timeout: testTime(3_000) }).toEqual(["A", "B", "C"]);
			await Promise.all(submissions);
			expect(childSettled).toBe(false);
			expect(db.sqlite.prepare("SELECT status FROM turns WHERE turn_id IN (?,?)").all(parentTurnId, childTurnId)).toEqual([{ status: "interrupted" }, { status: "interrupted" }]);
			releaseChild();
			await expect(context.agentRuntime?.waitForIdle()).resolves.toBeUndefined();
			expect(childSettled).toBe(true);
			expect(db.sqlite.prepare("SELECT COUNT(*) AS count FROM conversation_items WHERE producer_turn_id=? AND item_kind='assistant_output'").get(childTurnId)).toEqual({ count: 0 });
			expect(db.sqlite.prepare("SELECT operation.outcome FROM operations operation JOIN model_calls call ON call.model_call_id=operation.operation_id WHERE call.turn_id=?").all(childTurnId)).toEqual([{ outcome: "interrupted" }]);
			expect(captainMessages).toEqual(["A", "B", "C"]);
			expect(await context.captainInteractionService?.getMessageQueueState?.("conversation_captain")).toMatchObject({ status: "idle", pendingCount: 0 });
		} finally {
			releaseChild();
			await Promise.allSettled(submissions);
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("preserves atomic sibling Agent admission for one Captain batch", async () => {
		const db = await openTempSessionDb();
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "joined",
					match: { contains_text: "Atomic B complete." },
					events: [{ kind: "text_delta", text: "Joined both children." }],
				},
				{
					script_id: "child-a",
					match: { contains_text: "Atomic child A" },
					events: [{ kind: "text_delta", text: "Atomic A complete." }],
				},
				{
					script_id: "child-b",
					match: { contains_text: "Atomic child B" },
					events: [{ kind: "text_delta", text: "Atomic B complete." }],
				},
				{
					script_id: "spawn",
					match: { contains_text: "Spawn a pair." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "spawn_a",
								tool_id: "tool:agent.spawn",
								arguments_json: {
									prompt: "Atomic child A",
									target: { kind: "new" },
								},
							},
						},
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "spawn_b",
								tool_id: "tool:agent.spawn",
								arguments_json: {
									prompt: "Atomic child B",
									target: { kind: "new" },
								},
							},
						},
					],
				},
			],
		});
		const context = await captainDirectContext(db, adapter, "spawn-batch");
		try {
			const result = await submit(context, "spawn_batch", "Spawn a pair.");
			expect(result.body.status, JSON.stringify(result.body)).toBe("completed");
			const invocations = await listToolInvocations(db);
			expect(invocations.map((row) => [row.tool_id, row.outcome])).toEqual([
				["tool:agent.spawn", "success"],
				["tool:agent.spawn", "success"],
			]);
			expect(
				new Set(invocations.map((row) => row.source_model_call_id)).size,
			).toBe(1);
			expect(await listModelCalls(db)).toHaveLength(4);
			const ordering = db.sqlite
				.prepare(`
				SELECT
				  (SELECT MAX(event_seq) FROM events WHERE event_type='operation.starting'
					AND operation_id IN (SELECT agent_spawn_id FROM agent_spawns)) AS last_admission,
				  (SELECT MIN(event.event_seq) FROM events event
					JOIN model_calls model ON model.model_call_id=event.operation_id
					JOIN turns turn ON turn.turn_id=model.turn_id
					WHERE event.event_type='operation.starting' AND turn.parent_turn_id IS NOT NULL) AS first_child_model
			`)
				.get() as { last_admission: number; first_child_model: number };
			expect(ordering.last_admission).toBeGreaterThan(0);
			expect(ordering.first_child_model).toBeGreaterThan(
				ordering.last_admission,
			);
		} finally {
			await context.agentRuntime?.stop({ timeoutMs: 5_000 });
		}
	});

	it("settles two real reads from one Captain response before the shared followup", async () => {
		const db = await openTempSessionDb();
		await writeFile(
			join(db.session.project_root, "left.txt"),
			"left-batch-data",
		);
		await writeFile(
			join(db.session.project_root, "right.txt"),
			"right-batch-data",
		);
		const adapter = new SequenceCaptainAdapter([
			{
				toolCalls: [
					{
						tool_call_id: "read_left",
						tool_id: "tool:file.read",
						arguments_json: { path: "left.txt" },
					},
					{
						tool_call_id: "read_right",
						tool_id: "tool:file.read",
						arguments_json: { path: "right.txt" },
					},
				],
			},
			{ text: "Both files read." },
		]);
		const context = await captainDirectContext(db, adapter, "ordinary-batch");
		const result = await submit(context, "ordinary_batch", "Read both files.");
		expect(result.body.status, JSON.stringify(result.body)).toBe("completed");
		const invocations = await listToolInvocations(db);
		expect(invocations.map((row) => row.outcome)).toEqual([
			"success",
			"success",
		]);
		expect(
			new Set(invocations.map((row) => row.source_model_call_id)).size,
		).toBe(1);
		expect(adapter.dispatchedRequests).toHaveLength(2);
		const followups = adapter.dispatchedRequests[1]?.input.filter(
			(item) => item.kind === "tool_result",
		);
		expect(followups).toHaveLength(2);
		expect(JSON.stringify(followups)).toContain("left-batch-data");
		expect(JSON.stringify(followups)).toContain("right-batch-data");
		expect(await listModelCalls(db)).toHaveLength(2);
	});

	it.each(["failure", "file-denial", "filtered"] as const)(
		"keeps the first ordinary batch %s and executes its allowed sibling",
		async (kind) => {
			const db = await openTempSessionDb();
			await writeFile(
				join(db.session.project_root, "allowed.txt"),
				"allowed-batch-data",
			);
			await writeFile(
				join(db.session.project_root, "secret.txt"),
				"unchanged-secret",
			);
			const first: ModelToolCall =
				kind === "filtered"
					? {
							tool_call_id: "first",
							tool_id: "tool:file.write",
							arguments_json: { path: "secret.txt", content: "changed" },
						}
					: {
							tool_call_id: "first",
							tool_id: "tool:file.read",
							arguments_json: {
								path: kind === "failure" ? "missing.txt" : "secret.txt",
							},
						};
			const adapter = new SequenceCaptainAdapter([
				{
					toolCalls: [
						first,
						{
							tool_call_id: "second",
							tool_id: "tool:file.read",
							arguments_json: { path: "allowed.txt" },
						},
					],
				},
				{ text: "Reported both actual results." },
			]);
			const context = await captainDirectContext(db, adapter, `batch-${kind}`, {
				captainEffectivePolicy: createCaptainEffectivePolicy({
					id: `policy_batch_${kind}`,
					profile: "custom",
					source: { kind: "session", ref: "batch-test" },
					...(kind === "file-denial"
						? { files: { read: { allow: ["allowed.txt"] } } }
						: {}),
					...(kind === "filtered"
						? {
								tools: {
									toolIds: { allow: ["tool:file.read"] },
									toolTags: { allow: "*" },
									mutating: "allow" as const,
								},
							}
						: {}),
				}),
			});
			const result = await submit(
				context,
				`batch_${kind}`,
				"Perform both calls and report their results.",
			);
			expect(result.body.status, JSON.stringify(result.body)).toBe("completed");
			const invocations = await listToolInvocations(db);
			expect(invocations.map((row) => row.outcome)).toEqual([
				kind === "failure" ? "failure" : "denied",
				"success",
			]);
			expect(invocations[0]?.error_json).toMatchObject({
				code:
					kind === "failure"
						? "file_not_found"
						: kind === "file-denial"
							? "file_read_denied"
							: "tool_not_visible",
			});
			expect(
				new Set(invocations.map((row) => row.source_model_call_id)).size,
			).toBe(1);
			expect(
				await readFile(join(db.session.project_root, "secret.txt"), "utf8"),
			).toBe("unchanged-secret");
			const followups = adapter.dispatchedRequests[1]?.input.filter(
				(item) => item.kind === "tool_result",
			);
			expect(followups?.map((item) => item.tool_result?.toolCallId)).toEqual([
				"first",
				"second",
			]);
			expect(JSON.stringify(followups)).toContain("allowed-batch-data");
			expect(adapter.dispatchedRequests).toHaveLength(2);
		},
	);

	it.each(["pause", "interrupt"] as const)(
		"honors %s after the first durable batch result before admitting the second read",
		async (action) => {
			const db = await openTempSessionDb();
			await writeFile(
				join(db.session.project_root, "left.txt"),
				"completed-first",
			);
			await writeFile(
				join(db.session.project_root, "right.txt"),
				"second-after-continue",
			);
			const adapter = new SequenceCaptainAdapter([
				{
					toolCalls: [
						{
							tool_call_id: "read_left",
							tool_id: "tool:file.read",
							arguments_json: { path: "left.txt" },
						},
						{
							tool_call_id: "read_right",
							tool_id: "tool:file.read",
							arguments_json: { path: "right.txt" },
						},
					],
				},
				{ text: "Both reads finished." },
			]);
			const context = await captainDirectContext(db, adapter, `batch-${action}`);
			const service = context.toolInvocationService;
			if (!service) throw new Error("Expected real Tool invocation service.");
			const originalInvoke = service.invokeModelToolCall.bind(service);
			let firstDone!: () => void;
			const firstCompleted = new Promise<void>((resolve) => {
				firstDone = resolve;
			});
			let releaseFirst!: () => void;
			const release = new Promise<void>((resolve) => {
				releaseFirst = resolve;
			});
			service.invokeModelToolCall = async (input) => {
				const result = await originalInvoke(input);
				if (input.tool_call.tool_call_id === "read_left") {
					firstDone();
					await release;
				}
				return result;
			};
			const submitted = submit(context, `batch_${action}`, "Read both files.");
			let firstSeen = false;
			void firstCompleted.then(() => {
				firstSeen = true;
			});
			try {
				// If the submit ends first, say so now; waiting for a first read that can no longer happen would only hit the test timeout.
				await Promise.race([
					firstCompleted,
					submitted.then((ended) => {
						if (!firstSeen)
							throw new Error(`Captain submit ended before the first read finished: ${JSON.stringify(ended.body)}`);
					}),
				]);
				const state =
					await context.captainInteractionService?.getMessageQueueState?.(
						"conversation_captain",
					);
				const turnId = state?.activeTurnId;
				if (!turnId) throw new Error("Expected active Captain Turn.");
				const control = (command: "pause" | "continue" | "interrupt") =>
					command === "interrupt" ? interruptConversationCommand(context, {
						conversationId: "conversation_captain", expectedTurnId: turnId,
						clientCommandId: `batch_${action}_${command}`, requestedBy: { actorId: "actor_captain" },
					}) :
					context.captainInteractionService?.controlTurn?.({
						conversationId: "conversation_captain",
						turnId,
						clientCommandId: `batch_${action}_${command}`,
						action: command,
						requestedBy: {
							actorId: "actor_captain",
							conversationId: "conversation_captain",
						},
					});
				expect(await listToolInvocations(db)).toMatchObject([
					{ tool_id: "tool:file.read", outcome: "success" },
				]);
				expect(await control(action)).toMatchObject({ status: "completed" });
				releaseFirst();
				if (action === "pause") {
					await expect
						.poll(
							async () =>
								(
									await context.captainInteractionService?.getMessageQueueState?.(
										"conversation_captain",
									)
								)?.status,
						)
						.toBe("paused");
					expect(await listToolInvocations(db)).toHaveLength(1);
					expect(adapter.dispatchedRequests).toHaveLength(1);
					expect(await control("continue")).toMatchObject({
						status: "completed",
					});
					const completed = await submitted;
					expect(completed.body.status, JSON.stringify(completed.body)).toBe(
						"completed",
					);
					expect(
						(await listToolInvocations(db)).map((row) => row.outcome),
					).toEqual(["success", "success"]);
					expect(adapter.dispatchedRequests).toHaveLength(2);
				} else {
					expect((await submitted).body.status).toBe("failed");
					await new Promise<void>((resolve) => setImmediate(resolve));
					expect(await listToolInvocations(db)).toMatchObject([
						{ tool_id: "tool:file.read", outcome: "success" },
					]);
					expect(await listToolInvocations(db)).toHaveLength(1);
					expect(adapter.dispatchedRequests).toHaveLength(1);
					expect(
						db.sqlite
							.prepare("SELECT status FROM turns WHERE turn_id=?")
							.get(turnId),
					).toEqual({ status: "interrupted" });
				}
			} finally {
				releaseFirst();
				const pending =
					await context.captainInteractionService?.getMessageQueueState?.(
						"conversation_captain",
					);
				if (pending?.activeTurnId)
					await interruptConversationCommand(context, {
						conversationId: "conversation_captain",
						expectedTurnId: pending.activeTurnId,
						clientCommandId: `batch_${action}_cleanup`,
						requestedBy: {
							actorId: "actor_captain",
							conversationId: "conversation_captain",
						}
					});
				await submitted;
				service.invokeModelToolCall = originalInvoke;
			}
		},
	);

	it("reads and changes a real temporary-workspace file, verifies it with Shell, and does not mutate Graph state", async () => {
		const db = await openTempSessionDb();
		const notePath = join(db.session.project_root, "note.txt");
		await writeFile(notePath, "alpha\n", "utf8");
		const turnId = "turn_captain_direct_file_shell";
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_direct_final",
					match: {
						contains_text: "verified:beta",
					},
					events: [
						{
							kind: "text_delta",
							text: "Updated note.txt to beta and verified it with the shell.",
						},
					],
				},
				{
					script_id: "captain_direct_shell_verify",
					match: {
						contains_text: "Applied 1 replacement(s)",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_shell_verify",
								tool_id: "tool:shell.exec",
								arguments_json: {
									command:
										'test "$(cat note.txt)" = beta && printf "verified:%s" "$(cat note.txt)"',
									cwd: db.session.project_root,
									mode: "foreground",
								},
							},
						},
					],
				},
				{
					script_id: "captain_direct_update",
					match: {
						contains_text: "alpha",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_file_update",
								tool_id: "tool:file.update",
								arguments_json: {
									path: "note.txt",
									replacements: [
										{
											old_text: "alpha",
											new_text: "beta",
										},
									],
								},
							},
						},
					],
				},
				{
					script_id: "captain_direct_read",
					match: { contains_text: "Fix note.txt directly." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_file_read",
								tool_id: "tool:file.read",
								arguments_json: { path: "note.txt" },
							},
						},
					],
				},
			],
		});
		const context = await captainDirectContext(db, adapter, "direct-file-shell");

		const route = await submit(context, turnId, "Fix note.txt directly.");
		if (route.body.status !== "completed") {
			throw new Error(
				`Direct Captain route failed: ${JSON.stringify(route.body)}`,
			);
		}

		expect(route).toMatchObject({
			http_status: 200,
			body: { status: "completed", result_ref: { kind: "message" } },
		});
		expect(await readFile(notePath, "utf8")).toBe("beta\n");
		const invocations = await listToolInvocations(db, {
			conversation_id: "conversation_captain",
		});
		expect(
			invocations.map((row) => [
				row.tool_id,
				row.outcome,
				row.invocation_surface,
			]),
		).toEqual([
			["tool:file.read", "success", "captain_agent_tool_call"],
			["tool:file.update", "success", "captain_agent_tool_call"],
			["tool:shell.exec", "success", "captain_agent_tool_call"],
		]);
		expect(
			invocations.filter((row) => row.tool_id.startsWith("tool:graph.")),
		).toEqual([]);
		expect(
			context.db.transaction((tx) =>
				tx.sqlite.prepare("SELECT graph_id FROM graphs").all(),
			),
		).toEqual([]);
		expect(
			db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get(),
		).toEqual({ count: 0 });

		const calls = await listModelCalls(db);
		expect(calls.map((call) => call.model_call_id)).toEqual([
			"model_call_for_captain_client_turn_captain_direct_file_shell",
			"model_call_for_captain_client_turn_captain_direct_file_shell_tool_followup_1",
			"model_call_for_captain_client_turn_captain_direct_file_shell_tool_followup_2",
			"model_call_for_captain_client_turn_captain_direct_file_shell_tool_followup_3",
		]);
		expect(calls.every((call) => call.outcome === "success")).toBe(true);
	});

	it("attributes a retry-success File call and retried final Message to their actual attempt ModelCalls", async () => {
		const db = await openTempSessionDb();
		const turnId = "turn_captain_retry_file";
		const notePath = join(db.session.project_root, "retry-note.txt");
		await writeFile(notePath, "before\n", "utf8");
		const adapter = new RetryingCaptainAdapter({
			toolCall: {
				tool_call_id: "call_captain_retry_file",
				tool_id: "tool:file.update",
				arguments_json: {
					path: "retry-note.txt",
					replacements: [{ old_text: "before", new_text: "after" }],
				},
			},
			finalText: "Updated retry-note.txt after the transient failures.",
		});
		const context = await captainDirectContext(db, adapter, "retry-file", {
			modelRuntimeConfig: noDelayRetryRuntimeConfig(),
		});

		const route = await submit(context, turnId, "Update retry-note.txt.");

		if (route.body.status !== "completed") {
			throw new Error(`Retry route failed: ${JSON.stringify(route.body)}`);
		}
		expect(route.body).toMatchObject({ status: "completed" });
		expect(await readFile(notePath, "utf8")).toBe("after\n");
		const baseId = "model_call_for_captain_client_turn_captain_retry_file";
		const followupId = `${baseId}_tool_followup_1`;
		expect(
			(
				await listToolInvocations(db, { conversation_id: "conversation_captain" })
			).map((row) => [row.tool_id, row.outcome, row.source_model_call_id]),
		).toEqual([["tool:file.update", "success", `${baseId}.retry_2`]]);
		const calls = await listModelCalls(db);
		expect(calls.map((call) => call.model_call_id)).toEqual([
			baseId,
			`${baseId}.retry_2`,
			followupId,
			`${followupId}.retry_2`,
		]);
		expect(adapter.dispatchedRequests).toHaveLength(calls.length);
		for (const dispatched of adapter.dispatchedRequests) {
			expect(Object.keys(dispatched).sort()).toEqual([
				"input",
				"limits",
				"model",
				"output_contract",
				"provenance",
				"tools",
			]);
		}
		const followupRequest = adapter.dispatchedRequests.at(-1);
		expect(
			(
				followupRequest as {
					input?: Array<{
						kind?: string;
						tool_result?: { toolCallId?: string; toolId?: string };
					}>;
				}
			).input?.find((item) => item.kind === "tool_result")?.tool_result,
		).toMatchObject({
			toolCallId: "call_captain_retry_file",
			toolId: "tool:file.update",
		});
		const assistant = (
			await listMessages(db, { conversation_id: "conversation_captain" })
		).find((message) => message.kind === "assistant_output");
		expect(assistant?.model_call_id).toBe(`${followupId}.retry_2`);
	});

	it("attributes a retry-success Graph call, preview creator, ToolResult, and final Message to actual attempt ModelCalls", async () => {
		const db = await openTempSessionDb();
		const turnId = "turn_captain_retry_graph";
		const adapter = new RetryingCaptainAdapter({
			toolCall: {
				tool_call_id: "call_captain_retry_graph",
				tool_id: "tool:graph.create",
				arguments_json: {
					source: captainGraphSource(minimalDraftGraph()),
				},
			},
			finalText: "Created the retry Graph after the transient failures.",
		});
		const context = await captainDirectContext(db, adapter, "retry-graph", {
			modelRuntimeConfig: noDelayRetryRuntimeConfig(),
		});

		const route = await submit(
			context,
			turnId,
			"Create a Graph for this task.",
		);

		if (route.body.status !== "completed") {
			throw new Error(
				`Retry Graph route failed: ${JSON.stringify(route.body)}`,
			);
		}
		const baseId = "model_call_for_captain_client_turn_captain_retry_graph";
		const followupId = `${baseId}_tool_followup_1`;
		const invocations = await listToolInvocations(db, {
			conversation_id: "conversation_captain",
		});
		expect(
			invocations.map((row) => [
				row.tool_id,
				row.outcome,
				row.source_model_call_id,
			]),
		).toEqual([["tool:graph.create", "success", `${baseId}.retry_2`]]);
		const graphToolResult = invocations[0]?.result_json as
			| { structured?: { graph_id?: string } }
			| undefined;
		const graphId = graphToolResult?.structured?.graph_id;
		if (!graphId) throw new Error("Captain retry Graph id was not returned.");
		const previews = await context.graphPreviewStore?.listByGraph(graphId);
		if (!previews) throw new Error("Captain retry Preview store is missing.");
		expect(previews).toHaveLength(1);
		expect(previews[0]?.created_by_model_call_id).toBe(`${baseId}.retry_2`);
		const calls = await listModelCalls(db);
		expect(calls.map((call) => call.model_call_id)).toEqual([
			baseId,
			`${baseId}.retry_2`,
			followupId,
			`${followupId}.retry_2`,
		]);
		const followupRequest = adapter.dispatchedRequests.at(-1);
		expect(
			(
				followupRequest as {
					input?: Array<{
						kind?: string;
						tool_result?: { toolCallId?: string; toolId?: string };
					}>;
				}
			).input?.find((item) => item.kind === "tool_result")?.tool_result,
		).toMatchObject({
			toolCallId: "call_captain_retry_graph",
			toolId: "tool:graph.create",
		});
		const assistant = (
			await listMessages(db, { conversation_id: "conversation_captain" })
		).find((message) => message.kind === "assistant_output");
		expect(assistant?.model_call_id).toBe(`${followupId}.retry_2`);
	});

	it("keeps behavioral Graph structure compact for one exact immutable Preview", async () => {
		const db = await openTempSessionDb();
		const previewCount = 6;
		const largeFragment = "x".repeat(70_000);
		const inspectArguments: {
			graph_id: string;
			graph_preview_id?: string;
		} = { graph_id: "pending_graph" };
		const adapter = new SequenceCaptainAdapter([
			{
				toolCall: {
					tool_call_id: "call_captain_graph_inspect_compact",
					tool_id: "tool:graph.inspect",
					arguments_json: inspectArguments,
				},
			},
			{ text: "Inspected the current Graph revision." },
		]);
		const context = await captainDirectContext(
			db,
			adapter,
			"graph-inspect-compact",
		);
		const revisionService = context.graphRevisionService;
		if (!revisionService) throw new Error("Graph revision service is missing.");
		const previews: Array<{
			graph_id: string;
			graph_preview_id: string;
			preview_hash: string;
			revision_ordinal: number;
		}> = [];
		for (let ordinal = 1; ordinal <= previewCount; ordinal += 1) {
			const draftGraph = structuredClone(minimalDraftGraph()) as Record<
				string,
				unknown
			>;
			const nodes = draftGraph.nodes as Array<Record<string, unknown>>;
			const workNode = nodes.find((node) => node.graph_node_id === "work_1");
			if (!workNode) throw new Error("Missing large Graph fixture node.");
			workNode.config = {
				initial_prompt: `${largeFragment}:${ordinal}`,
				context_mode: "fresh",
			};
			const revision = captainGraphRevision(
				draftGraph as JsonValue,
			) as unknown as Parameters<typeof revisionService.create>[0]["revision"];
			const requester = {
				kind: "captain_tool" as const,
				captain_conversation_id: "conversation_captain",
				captain_turn_id: `turn_preview_${ordinal}`,
				tool_invocation_id: `tool_preview_${ordinal}`,
			};
			const next =
				ordinal === 1
					? await revisionService.create({
							revision,
							coordinate: {
								captain_turn_ordinal: 100,
								captain_model_call_ordinal: 1,
								model_tool_call_ordinal: 1,
							},
							requester,
							actor: {
								actor_id: "actor_captain",
								actor_kind: "captain",
								captain_capability: true,
							},
						})
					: await revisionService.update({
							graph_id: previews[0]?.graph_id ?? "",
							base_preview_id: previews.at(-1)?.graph_preview_id ?? "",
							base_preview_hash: previews.at(-1)?.preview_hash ?? "",
							revision,
							requester,
							actor: {
								actor_id: "actor_captain",
								actor_kind: "captain",
								captain_capability: true,
							},
						});
			previews.push(next.preview);
		}
		const graphId = previews[0]?.graph_id;
		const selectedPreview = previews.at(-1);
		if (!graphId || !selectedPreview) {
			throw new Error("Current-process Preview history is missing.");
		}
		inspectArguments.graph_id = graphId;
		inspectArguments.graph_preview_id = selectedPreview.graph_preview_id;

		const route = await submit(
			context,
			"turn_captain_graph_inspect_compact",
			"Inspect the current Graph.",
		);

		if (route.body.status !== "completed") {
			throw new Error(JSON.stringify(route.body, null, 2));
		}
		expect(route.body).toMatchObject({ status: "completed" });
		const inspectPage = await readConversationPage(context, "conversation_captain");
		if (inspectPage?.status !== "ok") throw new Error("Missing Captain conversation after Graph Inspect.");
		const inspectItem = inspectPage.recent_turns.flatMap(turn => turn.items)
			.find(item => item.tool?.tool_id === "tool:graph.inspect");
		expect(inspectItem?.tool?.operation?.compact_target).toBe("Synthetic Captain workflow");
		expect(adapter.dispatchedRequests).toHaveLength(2);
		const followup = adapter.dispatchedRequests[1];
		if (!followup) throw new Error("Missing Graph inspect follow-up request.");
		const toolResult = followup.input.find(
			(item) => item.kind === "tool_result",
		);
		expect(toolResult?.tool_result?.structured).toMatchObject({ graph_id: graphId, graph_preview_id: selectedPreview.graph_preview_id, view: "structure" });
		expect(Buffer.byteLength(JSON.stringify(toolResult))).toBeLessThanOrEqual(65536);
		const storedInvocation = (await listToolInvocations(db)).find((row) => row.tool_id === "tool:graph.inspect");
		if (!storedInvocation) throw new Error("Missing Graph inspect invocation.");
		const storedLocator = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id=?").get(storedInvocation.tool_invocation_id) as { result_item_id: string };
		const structured = materializeToolResult(db, readNormalizedToolResultItemSync(db, storedLocator.result_item_id)).structured as
			| Record<string, unknown>
			| undefined;
		expect(structured).toMatchObject({
			view: "structure", graph_id: graphId, graph_preview_id: selectedPreview.graph_preview_id,
			revision: previewCount, node_count: 3, edge_count: 2,
			nodes: expect.arrayContaining([expect.objectContaining({ id: "work_1", type: "AINode", content: {
				prompt: expect.objectContaining({ chars: `${largeFragment}:${previewCount}`.length }),
			} })]),
		});
		expect(structured).not.toHaveProperty("selected_preview");
		expect(structured).not.toHaveProperty("recent_revisions");
		expect(JSON.stringify(structured)).not.toContain(largeFragment);

		const invocation = (await listToolInvocations(db)).find(
			(row) => row.tool_id === "tool:graph.inspect",
		);
		if (!invocation) {
			throw new Error("Graph inspect ToolResult item is missing.");
		}
		const resultLocator = db.sqlite
			.prepare(
				"SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id = ?",
			)
			.get(invocation.tool_invocation_id) as { result_item_id: string | null };
		if (!resultLocator.result_item_id) {
			throw new Error("Graph inspect normalized result locator is missing.");
		}
		const storedItem = db.sqlite
			.prepare("SELECT json_body FROM conversation_items WHERE item_id = ?")
			.get(resultLocator.result_item_id) as { json_body: string | null };
		expect(
			db.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM artifact_links WHERE conversation_item_id=?",
				)
				.get(resultLocator.result_item_id),
		).toEqual({ count: 0 });
		const storedEnvelope = JSON.parse(storedItem.json_body ?? "null") as {
			payload?: { structured?: Record<string, unknown> };
		};
		expect(storedEnvelope.payload?.structured).toMatchObject({
			graph_preview_id: selectedPreview.graph_preview_id,
			revision: previewCount,
		});
		expect(storedItem.json_body).not.toContain(largeFragment);
		expect(Buffer.byteLength(storedItem.json_body ?? "", "utf8")).toBeLessThan(
			1_000_000,
		);
		expect(Buffer.byteLength(JSON.stringify(followup), "utf8")).toBeLessThan(
			1_000_000,
		);

		await revisionService.update({
			graph_id: graphId,
			base_preview_id: selectedPreview.graph_preview_id,
			base_preview_hash: selectedPreview.preview_hash,
			revision: captainGraphRevision(minimalDraftGraph()) as unknown as Parameters<
				typeof revisionService.update
			>[0]["revision"],
			requester: {
				kind: "captain_tool",
				captain_conversation_id: "conversation_captain",
				captain_turn_id: "turn_preview_after_inspect",
				tool_invocation_id: "tool_preview_after_inspect",
			},
			actor: {
				actor_id: "actor_captain",
				actor_kind: "captain",
				captain_capability: true,
			},
		});
		await expect(
			readToolInvocation(db, invocation.tool_invocation_id),
		).resolves.toMatchObject({
			result_json: {
				structured: {
					graph_preview_id: selectedPreview.graph_preview_id,
					revision: previewCount,
				},
			},
		});
	});

	it("stores one bounded Graph list summary without full programs", async () => {
		const db = await openTempSessionDb();
		const largeGraphFragment = "graph-list-body-must-not-be-stored".repeat(
			3_000,
		);
		for (let ordinal = 1; ordinal <= 55; ordinal += 1) {
			const graphId = `graph_list_${String(ordinal).padStart(2, "0")}`;
			const graphPayload = structuredClone(minimalDraftGraph()) as Record<
				string,
				JsonValue
			>;
			if (ordinal === 1) {
				const nodes = graphPayload.nodes as Array<Record<string, JsonValue>>;
				const workNode = nodes.find((node) => node.graph_node_id === "work_1");
				if (!workNode) throw new Error("Missing Graph list fixture node.");
				workNode.config = {
					initial_prompt: largeGraphFragment,
					context_mode: "fresh",
				};
			}
			createGraphWithSnapshot(db, {
				graph_id: graphId,
				graph_snapshot_id: `snapshot_${graphId}`,
				graph_json: graphSnapshotDocument(graphPayloadFixture(graphPayload)),
				created_at: `2026-08-13T00:00:${String(ordinal).padStart(2, "0")}.000Z`,
			});
		}
		const adapter = new SequenceCaptainAdapter([
			{
				toolCall: {
					tool_call_id: "call_captain_graph_list_bounded",
					tool_id: "tool:graph.list",
					arguments_json: {},
				},
			},
			{ text: "Listed the bounded Graph summaries." },
		]);
		const route = await submit(
			await captainDirectContext(db, adapter, "graph-list-bounded"),
			"turn_captain_graph_list_bounded",
			"List the Session Graphs.",
		);
		expect(route.body).toMatchObject({ status: "completed" });
		const followup = adapter.dispatchedRequests[1];
		if (!followup) throw new Error("Missing Graph list follow-up request.");
		const result = followup.input.find((item) => item.kind === "tool_result")
			?.tool_result?.structured as Record<string, unknown> | undefined;
		expect(result).toMatchObject({
			view: "list",
			total_count: 55,
			truncated: true,
		});
		expect(result).not.toHaveProperty("graphs");
		expect(result?.graph_summaries).toHaveLength(50);
		expect(Buffer.byteLength(JSON.stringify(followup.input.find((item) => item.kind === "tool_result")))).toBeLessThanOrEqual(65536);
		expect(JSON.stringify(result)).not.toContain(largeGraphFragment);

		const invocation = (await listToolInvocations(db)).find(
			(row) => row.tool_id === "tool:graph.list",
		);
		if (!invocation) throw new Error("Graph list invocation is missing.");
		const resultItem = db.sqlite
			.prepare(
				"SELECT result_item_id FROM tool_invocations WHERE tool_invocation_id = ?",
			)
			.get(invocation.tool_invocation_id) as { result_item_id: string | null };
		if (!resultItem.result_item_id)
			throw new Error("Graph list result item is missing.");
		const normalized = materializeToolResult(db, readNormalizedToolResultItemSync(db, resultItem.result_item_id));
		expect(normalized.structured).toMatchObject({ total_count: 55, truncated: true });
		expect((normalized.structured as Record<string, unknown>).graph_summaries).toHaveLength(50);
		const stored = db.sqlite
			.prepare("SELECT json_body FROM conversation_items WHERE item_id = ?")
			.get(resultItem.result_item_id) as { json_body: string | null };
		expect(stored.json_body).not.toContain(largeGraphFragment);
		expect(Buffer.byteLength(stored.json_body ?? "", "utf8")).toBeLessThan(
			64 * 1024,
		);
		const before = await readToolInvocation(db, invocation.tool_invocation_id);
		createGraphWithSnapshot(db, {
			graph_id: "graph_list_after_snapshot",
			graph_snapshot_id: "snapshot_graph_list_after_snapshot",
			graph_json: graphSnapshotDocument(
				graphPayloadFixture(minimalDraftGraph()),
			),
			created_at: "2026-08-13T00:01:00.000Z",
		});
		expect(await readToolInvocation(db, invocation.tool_invocation_id)).toEqual(
			before,
		);
	});

	it("rejects a Graph whose AINode policy cannot complete before persisting a preview", async () => {
		const db = await openTempSessionDb();
		const turnId = "turn_captain_graph_missing_completion";
		const revision = captainGraphRevision(
			minimalDraftGraph({
				id: "policy_file_only",
				profile: "custom",
				tools: { toolIds: { allow: ["tool:file.*"] } },
			}),
		);
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_graph_missing_completion_repair",
					match: {
						contains_text: "ability_request must allow tool:ai_node.complete",
					},
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_graph_missing_completion_retry",
								tool_id: "tool:graph.create",
								arguments_json: graphSourceArgs(revision),
							},
						},
					],
				},
				{
					script_id: "captain_graph_missing_completion_call",
					match: { contains_text: "Create this Graph." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_graph_missing_completion",
								tool_id: "tool:graph.create",
								arguments_json: graphSourceArgs(revision),
							},
						},
					],
				},
			],
		});
		const context = await captainDirectContext(
			db,
			adapter,
			"graph-missing-completion",
		);

		const route = await submit(context, turnId, "Create this Graph.");

		expect(route.body).toMatchObject({
			status: "failed",
			error: expect.objectContaining({
				message: expect.stringContaining("10 consecutive times"),
			}),
		});
		expect(
			(
				await listToolInvocations(db, { conversation_id: "conversation_captain" })
			).map((row) => [row.tool_id, row.outcome]),
		).toEqual(
			Array.from({ length: 10 }, () => ["tool:graph.create", "failure"]),
		);
		const calls = await listModelCalls(db);
		// The next model may explain/correct the failure; its eleventh identical tool request is fenced.
		expect(calls).toHaveLength(11);
		const failures = db.sqlite.prepare("SELECT result_item_id FROM tool_invocations WHERE tool_id='tool:graph.create'").all() as { result_item_id: string }[];
		for (const failure of failures) {
			expect(materializeToolResult(db, readNormalizedToolResultItemSync(db, failure.result_item_id)).summary).toContain("tool:ai_node.complete");
		}
		expect(
			context.db.sqlite.prepare("SELECT COUNT(*) AS count FROM graphs").get(),
		).toEqual({ count: 0 });
		expect(
			context.db.sqlite
				.prepare("SELECT COUNT(*) AS count FROM flow_runs")
				.get(),
		).toEqual({ count: 0 });
	});

	it("persists a failed ordinary tool result and lets the next ModelCall answer", async () => {
		const db = await openTempSessionDb();
		const turnId = "turn_captain_failed_tool_followup";
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_failed_tool_final",
					match: {
						contains_text: '"exists":false',
					},
					events: [
						{
							kind: "text_delta",
							text: "The requested file does not exist, so I made no change.",
						},
					],
				},
				{
					script_id: "captain_missing_file_read",
					match: { contains_text: "Read missing.txt." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_missing_file",
								tool_id: "tool:file.read",
								arguments_json: { path: "missing.txt" },
							},
						},
					],
				},
			],
		});
		const context = await captainDirectContext(db, adapter, "failed-tool");

		const route = await submit(context, turnId, "Read missing.txt.");

		expect(route.body).toMatchObject({ status: "completed" });
		expect(
			(
				await listToolInvocations(db, { conversation_id: "conversation_captain" })
			).map((row) => [row.tool_id, row.outcome]),
		).toEqual([["tool:file.read", "failure"]]);
		expect(await listModelCalls(db)).toHaveLength(2);
	});

	it("persists a provider call to a filtered tool as denied before the follow-up", async () => {
		const db = await openTempSessionDb();
		const turnId = "turn_captain_filtered_tool";
		await writeFile(join(db.session.project_root, "secret.txt"), "untouched\n");
		const adapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_filtered_tool_final",
					match: {
						contains_text: "tool_not_visible",
					},
					events: [
						{
							kind: "text_delta",
							text: "The current Captain policy does not allow that file read.",
						},
					],
				},
				{
					script_id: "captain_calls_filtered_tool",
					match: { contains_text: "Read secret.txt." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_filtered_file",
								tool_id: "tool:file.read",
								arguments_json: { path: "secret.txt" },
							},
						},
					],
				},
			],
		});
		const context = await captainDirectContext(db, adapter, "filtered-tool", {
			captainEffectivePolicy: createCaptainEffectivePolicy({
				id: "policy_captain_no_file",
				profile: "custom",
				source: { kind: "session", ref: "captain-filtered-test" },
				tools: {
					toolIds: { allow: ["tool:introspection.query"] },
					toolTags: { allow: "*" },
					mutating: "allow",
				},
			}),
		});

		const route = await submit(context, turnId, "Read secret.txt.");

		expect(route.body).toMatchObject({
			status: "completed",
			result_ref: { kind: "message" },
		});
		expect(
			(
				await listToolInvocations(db, { conversation_id: "conversation_captain" })
			).map((invocation) => [
				invocation.tool_id,
				invocation.outcome,
				(invocation.error_json as { code?: string } | undefined)?.code,
			]),
		).toEqual([["tool:file.read", "denied", "tool_not_visible"]]);
		expect((await listModelCalls(db)).map((call) => call.outcome)).toEqual([
			"success",
			"success",
		]);
		expect(
			await readFile(join(db.session.project_root, "secret.txt"), "utf8"),
		).toBe("untouched\n");
	});

	it("admits a relative File policy only at the handler's shared default root", async () => {
		const db = await openTempSessionDb();
		const allowedPath = join(db.session.project_root, "allowed.txt");
		await writeFile(allowedPath, "allowed-original\n", "utf8");
		const relativePolicy = createCaptainEffectivePolicy({
			id: "policy_captain_one_relative_file",
			profile: "custom",
			source: { kind: "session", ref: "one-relative-file" },
			files: {
				read: { allow: ["allowed.txt"] },
				write: { allow: ["allowed.txt"] },
				delete: { allow: ["allowed.txt"] },
			},
		});

		const allowedTurnId = "turn_captain_file_relative_default_cwd";
		const allowedAdapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_relative_default_final",
					match: {
						contains_text: "Applied 1 replacement(s)",
					},
					events: [
						{
							kind: "text_delta",
							text: "Updated the allowed default-root file.",
						},
					],
				},
				{
					script_id: "captain_relative_default_update",
					match: { contains_text: "Update allowed.txt." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_relative_default",
								tool_id: "tool:file.update",
								arguments_json: {
									path: "allowed.txt",
									replacements: [
										{
											old_text: "allowed-original",
											new_text: "allowed-updated",
										},
									],
								},
							},
						},
					],
				},
			],
		});
		const allowedContext = await captainDirectContext(
			db,
			allowedAdapter,
			"relative-default-cwd",
			{ captainEffectivePolicy: relativePolicy },
		);

		const allowedRoute = await submit(
			allowedContext,
			allowedTurnId,
			"Update allowed.txt.",
		);

		expect(allowedRoute.body).toMatchObject({ status: "completed" });
		expect(await readFile(allowedPath, "utf8")).toBe("allowed-updated\n");
		expect(
			(
				await listToolInvocations(db, { conversation_id: "conversation_captain" })
			).map((row) => [row.tool_id, row.outcome, row.source_model_call_id]),
		).toEqual([
			[
				"tool:file.update",
				"success",
				"model_call_for_captain_client_turn_captain_file_relative_default_cwd",
			],
		]);

		const deniedDb = await openTempSessionDb();
		const deniedAllowedPath = join(
			deniedDb.session.project_root,
			"allowed.txt",
		);
		const deniedAlternateCwd = join(deniedDb.session.project_root, "alternate");
		const deniedAlternatePath = join(deniedAlternateCwd, "allowed.txt");
		await mkdir(deniedAlternateCwd, { recursive: true });
		await writeFile(deniedAllowedPath, "allowed-original\n", "utf8");
		await writeFile(deniedAlternatePath, "alternate-original\n", "utf8");
		const deniedTurnId = "turn_captain_file_relative_alternate_cwd";
		const deniedAdapter = new FakeProviderAdapter({
			scripts: [
				{
					script_id: "captain_forged_cwd_final",
					match: {
						contains_text: "file_write_denied",
					},
					events: [
						{
							kind: "text_delta",
							text: "The resolved target is outside the allowed File policy.",
						},
					],
				},
				{
					script_id: "captain_forged_cwd_update",
					match: { contains_text: "Update allowed.txt." },
					events: [
						{
							kind: "tool_call_completed",
							tool_call: {
								tool_call_id: "call_captain_forged_cwd",
								tool_id: "tool:file.update",
								arguments_json: {
									path: "allowed.txt",
									cwd: deniedAlternateCwd,
									replacements: [
										{
											old_text: "alternate-original",
											new_text: "forged-change",
										},
									],
								},
							},
						},
					],
				},
			],
		});
		const deniedContext = await captainDirectContext(
			deniedDb,
			deniedAdapter,
			"relative-alternate-cwd",
			{
				captainEffectivePolicy: createCaptainEffectivePolicy({
					id: "policy_captain_one_relative_file",
					profile: "custom",
					source: { kind: "session", ref: "one-relative-file" },
					files: {
						read: { allow: ["allowed.txt"] },
						write: { allow: ["allowed.txt"] },
						delete: { allow: ["allowed.txt"] },
					},
				}),
			},
		);

		const deniedRoute = await submit(
			deniedContext,
			deniedTurnId,
			"Update allowed.txt.",
		);

		expect(deniedRoute.body).toMatchObject({ status: "completed" });
		expect(await readFile(deniedAllowedPath, "utf8")).toBe(
			"allowed-original\n",
		);
		expect(await readFile(deniedAlternatePath, "utf8")).toBe(
			"alternate-original\n",
		);
		expect(
			(
				await listToolInvocations(deniedDb, {
					conversation_id: "conversation_captain",
				})
			).map((row) => [row.tool_id, row.outcome, row.source_model_call_id]),
		).toEqual([
			[
				"tool:file.update",
				"denied",
				"model_call_for_captain_client_turn_captain_file_relative_alternate_cwd",
			],
		]);
	});

	it("preserves every repository matcher branch including both dual-edge branches", async () => {
		const cases = [
			{
				name: "deny-prefix",
				mode: "deny",
				pattern: "*foo*",
				relativePath: "*foobar",
				fileBytes: "deny-prefix-private",
				expectedOutcome: "denied",
			},
			{
				name: "deny-suffix",
				mode: "deny",
				pattern: "*foo*",
				relativePath: "barfoo*",
				fileBytes: "deny-suffix-private",
				expectedOutcome: "denied",
			},
			{
				name: "allow-prefix",
				mode: "allow",
				pattern: "*foo*",
				relativePath: "*foobar",
				fileBytes: "allow-prefix-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-suffix",
				mode: "allow",
				pattern: "*foo*",
				relativePath: "barfoo*",
				fileBytes: "allow-suffix-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-prefix-only",
				mode: "allow",
				pattern: "prefix*",
				relativePath: "prefix-tail",
				fileBytes: "allow-prefix-only-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-suffix-only",
				mode: "allow",
				pattern: "*suffix",
				relativePath: "head-suffix",
				fileBytes: "allow-suffix-only-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-terminal-globstar",
				mode: "allow",
				pattern: "gallery/**",
				relativePath: "gallery/piece.txt",
				fileBytes: "allow-terminal-globstar-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-dual-terminal-prefix",
				mode: "allow",
				pattern: "*gallery/**",
				relativePath: "*gallery/piece.txt",
				fileBytes: "allow-dual-terminal-prefix-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-dual-terminal-suffix",
				mode: "allow",
				pattern: "*gallery/**",
				relativePath: "othergallery/*",
				fileBytes: "allow-dual-terminal-suffix-visible",
				expectedOutcome: "success",
			},
			{
				name: "allow-internal-literal-star",
				mode: "allow",
				pattern: "literal*middle",
				relativePath: "literal*middle",
				fileBytes: "allow-internal-literal-star-visible",
				expectedOutcome: "success",
			},
		] as const;
		const observed: Array<{
			name: string;
			outcome: string | undefined;
			errorCode: string | undefined;
		}> = [];
		for (const patternCase of cases) {
			const db = await openTempSessionDb();
			const filePath = join(db.session.project_root, patternCase.relativePath);
			await mkdir(dirname(filePath), { recursive: true });
			await writeFile(filePath, `${patternCase.fileBytes}\n`, "utf8");
			const turnId = `turn_captain_dual_edge_${patternCase.name}`;
			const denied = patternCase.mode === "deny";
			const adapter = new FakeProviderAdapter({
				scripts: [
					{
						script_id: `captain_dual_edge_${patternCase.name}_final`,
						match: {
							contains_text: denied
								? "file_read_denied"
								: patternCase.fileBytes,
						},
						events: [
							{
								kind: "text_delta",
								text: denied
									? "The dual-edge deny policy blocked the file read."
									: "The dual-edge finite allow admitted the file read.",
							},
						],
					},
					{
						script_id: `captain_dual_edge_${patternCase.name}_read`,
						match: {
							contains_text: `Read ${patternCase.relativePath}.`,
						},
						events: [
							{
								kind: "tool_call_completed",
								tool_call: {
									tool_call_id: `call_captain_dual_edge_${patternCase.name}`,
									tool_id: "tool:file.read",
									arguments_json: { path: patternCase.relativePath },
								},
							},
						],
					},
				],
			});
			const context = await captainDirectContext(
				db,
				adapter,
				`dual-edge-${patternCase.name}`,
				{
					captainEffectivePolicy: createCaptainEffectivePolicy({
						id: `policy_captain_dual_edge_${patternCase.name}`,
						profile: "custom",
						source: { kind: "session", ref: patternCase.name },
						files: {
							read: denied
								? { allow: "*", deny: [patternCase.pattern] }
								: { allow: [patternCase.pattern] },
						},
					}),
				},
			);

			const route = await submit(
				context,
				turnId,
				`Read ${patternCase.relativePath}.`,
			);

			expect(route.body).toMatchObject({ status: "completed" });
			const invocations = await listToolInvocations(db, {
				conversation_id: "conversation_captain",
			});
			expect(invocations).toHaveLength(1);
			const invocation = invocations[0];
			expect(invocation?.tool_id).toBe("tool:file.read");
			expect(invocation?.outcome).toBe(patternCase.expectedOutcome);
			const resultText = sortedJson(invocation?.result_json ?? null);
			if (denied) {
				expect(invocation?.error_json).toMatchObject({
					code: "file_read_denied",
				});
				expect(resultText).not.toContain(patternCase.fileBytes);
			} else {
				expect(invocation?.error_json).toBeUndefined();
				expect(resultText).toContain(patternCase.fileBytes);
			}
			observed.push({
				name: patternCase.name,
				outcome: invocation?.outcome,
				errorCode:
					invocation?.error_json &&
					typeof invocation.error_json === "object" &&
					!Array.isArray(invocation.error_json) &&
					typeof invocation.error_json.code === "string"
						? invocation.error_json.code
						: undefined,
			});
		}
		expect(observed).toEqual([
			{
				name: "deny-prefix",
				outcome: "denied",
				errorCode: "file_read_denied",
			},
			{
				name: "deny-suffix",
				outcome: "denied",
				errorCode: "file_read_denied",
			},
			{
				name: "allow-prefix",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-suffix",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-prefix-only",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-suffix-only",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-terminal-globstar",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-dual-terminal-prefix",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-dual-terminal-suffix",
				outcome: "success",
				errorCode: undefined,
			},
			{
				name: "allow-internal-literal-star",
				outcome: "success",
				errorCode: undefined,
			},
		]);
	});

	it("observes the fixed Captain decision corpus through durable continuation outcomes without a keyword oracle", async () => {
		const cases: Array<{
			name: string;
			message: string;
			expected:
				| "direct"
				| "tool:graph.create"
				| "ask_without_mutation"
				| "introspection";
			rounds: readonly SequenceCaptainRound[];
		}> = [
			{
				name: "direct",
				message: "Read package.json and fix the failing test directly.",
				expected: "direct",
				rounds: [{ text: "Completed the direct task." }],
			},
			{
				name: "graph",
				message: "Create a Graph workflow for this release process.",
				expected: "tool:graph.create",
				rounds: [
					{
						toolCall: {
							tool_call_id: "call_decision_graph",
							tool_id: "tool:graph.create",
							arguments_json: {
								source: captainGraphSource(minimalDraftGraph()),
							},
						},
					},
					{ text: "Created the requested Graph." },
				],
			},
			{
				name: "ambiguous",
				message: "Continue and optimize it.",
				expected: "ask_without_mutation",
				rounds: [
					{
						text: "Should I continue directly, or change the Session Graph?",
					},
				],
			},
			{
				name: "introspection",
				message: "Repeat the outputs from the last FlowRun.",
				expected: "introspection",
				rounds: [
					{
						toolCall: {
							tool_call_id: "call_decision_introspection",
							tool_id: "tool:introspection.query",
							arguments_json: {
								query: { kind: "session_summary" },
								limit: 20,
								include_content: "preview",
								include_debug_refs: false,
							},
						},
					},
					{ text: "No prior FlowRun output is recorded in this fixture." },
				],
			},
		];
		const observed: Array<{
			name: string;
			expected: string;
			observed: string;
		}> = [];
		for (const decisionCase of cases) {
			const db = await openTempSessionDb();
			const turnId = `turn_captain_decision_${decisionCase.name}`;
			const context = await captainDirectContext(
				db,
				new SequenceCaptainAdapter(decisionCase.rounds),
				`decision-${decisionCase.name}`,
			);
			const route = await submit(context, turnId, decisionCase.message);
			expect(route.body).toMatchObject({ status: "completed" });
			const invocations = await listToolInvocations(db, {
				conversation_id: "conversation_captain",
			});
			const messages = await listMessages(db, {
				conversation_id: "conversation_captain",
			});
			const assistantText = messages.find(
				(message) => message.kind === "assistant_output",
			)?.content_text;
			const observedOutcome = invocations.some(
				(invocation) => invocation.tool_id === "tool:graph.create",
			)
				? "tool:graph.create"
				: invocations.some(
							(invocation) => invocation.tool_id === "tool:introspection.query",
						)
					? "introspection"
					: assistantText ===
							"Should I continue directly, or change the Session Graph?"
						? "ask_without_mutation"
						: "direct";
			observed.push({
				name: decisionCase.name,
				expected: decisionCase.expected,
				observed: observedOutcome,
			});
			if (decisionCase.expected === "ask_without_mutation") {
				expect(invocations).toEqual([]);
				expect(
					context.db.transaction((tx) =>
						tx.sqlite.prepare("SELECT graph_id FROM graphs").all(),
					),
				).toEqual([]);
				expect(
					db.sqlite.prepare("SELECT COUNT(*) AS count FROM graphs").get(),
				).toEqual({ count: 0 });
				expect(
					db.sqlite.prepare("SELECT COUNT(*) AS count FROM flow_runs").get(),
				).toEqual({ count: 0 });
			}
		}
		expect(observed).toEqual(
			cases.map((decisionCase) => ({
				name: decisionCase.name,
				expected: decisionCase.expected,
				observed: decisionCase.expected,
			})),
		);
	});
});

describe("Captain questionnaire", () => {
	const ask: ModelToolCall = { tool_call_id: "ask_mode", tool_id: "tool:user.input_request", arguments_json: { questions: [{
		id: "mode", header: "Mode", question: "Build a Graph or work directly?",
		options: [{ label: "Graph (Recommended)", description: "A reusable Graph." }, { label: "Direct", description: "Do it now." }],
	}] } };
	const admitted = (context: Awaited<ReturnType<typeof captainDirectContext>>, id: string, text: string) =>
		postCaptainUserMessageRoute(context, { sessionId: context.sessionId }, {
			client_command_id: `client_${id}`,
			payload: { message_text: text, conversation_id: "conversation_captain", requested_by: { actor_id: "actor_captain", conversation_id: "conversation_captain" } },
		}, { completion: "admitted" });
	const pendingRequest = (db: SessionDbHandle) => waitUntil(() =>
		(db.sqlite.prepare("SELECT input_request_id FROM input_requests WHERE status='pending'").get() as { input_request_id: string } | null)?.input_request_id);
	const captainTurns = (db: SessionDbHandle) => db.sqlite.prepare(
		"SELECT turn_row.turn_id, turn_row.status FROM turns turn_row JOIN actors actor ON actor.actor_id=turn_row.actor_id WHERE actor.actor_kind='captain'",
	).all() as { turn_id: string; status: string }[];
	const answerOf = (request: ModelRequest | undefined) => request?.input.find((item) => item.tool_result?.toolCallId === "ask_mode")?.tool_result;

	it("waits in the same Turn and continues with the answer chosen on the card", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([{ toolCall: ask }, { text: "Building the Graph." }]);
		const context = await captainDirectContext(db, adapter, "questionnaire-card");
		await admitted(context, "card", "Help me with the report.");
		const inputRequestId = await pendingRequest(db);
		expect(captainTurns(db)).toEqual([{ turn_id: expect.any(String), status: "waiting_input" }]);
		const page = await readConversationPage(context, "conversation_captain");
		if (page?.status !== "ok") throw new Error("Missing Captain Conversation.");
		expect(page.pending_input_requests).toEqual([expect.objectContaining({
			input_request_id: inputRequestId, message_answers: true, questions: [expect.objectContaining({ id: "mode" })],
		})]);
		const answered = await answerInputRequestCommand(context, {
			inputRequestId, clientCommandId: "client_card_answer", requestedBy: { actorId: "actor_captain" },
			answer: { answers: { mode: { answers: ["Graph (Recommended)"] } } },
		});
		expect(answered).toMatchObject({ status: "completed" });
		await waitUntil(() => captainTurns(db)[0]?.status === "completed");
		expect(adapter.dispatchedRequests).toHaveLength(2);
		expect(new Set(adapter.dispatchedRequests.map((request) => request.provenance?.turn_id))).toEqual(new Set([captainTurns(db)[0]!.turn_id]));
		expect(answerOf(adapter.dispatchedRequests[1])?.modelText).toContain("Graph (Recommended)");
	});

	it("takes an ordinary Captain message sent while the questionnaire waits as its plain-text answer", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([{ toolCall: ask }, { text: "Working directly." }]);
		const context = await captainDirectContext(db, adapter, "questionnaire-text");
		await admitted(context, "first", "Help me with the report.");
		const inputRequestId = await pendingRequest(db);
		const reply = await admitted(context, "reply", "Just do it directly, no Graph.");
		expect(reply.body).toMatchObject({ status: "completed", command_type: "input_request.answer" });
		await waitUntil(() => captainTurns(db)[0]?.status === "completed");
		expect(captainTurns(db)).toHaveLength(1);
		expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(inputRequestId)).toEqual({ status: "answered" });
		expect(answerOf(adapter.dispatchedRequests[1])?.modelText).toBe("Just do it directly, no Graph.");
		// A retry of the same request is recognised by the route it took, not sent again as a new prompt.
		expect((await admitted(context, "reply", "Just do it directly, no Graph.")).body).toMatchObject({ status: "already_applied" });
		expect(captainTurns(db)).toHaveLength(1);
	});

	it("gives a routed answer the composer's delivery receipt and honours a delivery cancelled first", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([{ toolCall: ask }, { text: "Working directly." }]);
		const context = await captainDirectContext(db, adapter, "questionnaire-receipt");
		await admitted(context, "receipt_first", "Help me with the report.");
		const inputRequestId = await pendingRequest(db);
		// A delivery the composer cancelled before it arrived must not answer the questionnaire later.
		const params = (clientCommandId: string) => ({ sessionId: context.sessionId, conversationId: "conversation_captain", clientCommandId });
		expect(postCancelInputDeliveryRoute(context, params("client_late")).body).toMatchObject({ status: "cancelled" });
		expect((await admitted(context, "late", "Direct, please.")).body).toMatchObject({ status: "failed" });
		expect(db.sqlite.prepare("SELECT status FROM input_requests WHERE input_request_id=?").get(inputRequestId)).toEqual({ status: "pending" });
		// A delivered answer is found by the composer's receipt lookup, like any sent message.
		await admitted(context, "on_time", "Direct, please.");
		expect(getInputDeliveryRoute(context, params("client_on_time")).body).toMatchObject({ status: "found" });
		await waitUntil(() => captainTurns(db)[0]?.status === "completed");
	});

	it("keeps waiting after Pause and Continue, then continues with the answer", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([{ toolCall: ask }, { text: "Building the Graph." }]);
		const context = await captainDirectContext(db, adapter, "questionnaire-pause");
		await admitted(context, "pause", "Help me with the report.");
		const inputRequestId = await pendingRequest(db);
		const turnId = captainTurns(db)[0]!.turn_id;
		const control = (action: "pause" | "continue") => context.captainInteractionService?.controlTurn?.({
			conversationId: "conversation_captain", turnId, clientCommandId: `client_control_${action}`, action, requestedBy: { actorId: "actor_captain" },
		});
		expect(await control("pause")).toMatchObject({ status: "completed" });
		expect(await control("continue")).toMatchObject({ status: "completed" });
		expect(captainTurns(db)[0]?.status).toBe("waiting_input");
		await answerInputRequestCommand(context, {
			inputRequestId, clientCommandId: "client_pause_answer", requestedBy: { actorId: "actor_captain" },
			answer: { answers: { mode: { answers: ["Graph (Recommended)"] } } },
		});
		await waitUntil(() => captainTurns(db)[0]?.status === "completed");
		expect(answerOf(adapter.dispatchedRequests[1])?.modelText).toContain("Graph (Recommended)");
	});

	it("refuses a questionnaire sent together with another tool", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCalls: [ask, { tool_call_id: "sibling_write", tool_id: "tool:file.write", arguments_json: { path: "sibling.txt", content: "must not write" } }] },
			{ text: "I will ask on its own next time." },
		]);
		const context = await captainDirectContext(db, adapter, "questionnaire-mixed");
		expect((await submit(context, "questionnaire_mixed", "Help me.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map((row) => row.outcome)).toEqual(["invalid", "invalid"]);
		expect(answerOf(adapter.dispatchedRequests[1])?.modelText).toContain("Send tool:user.input_request alone in its own response");
		await expect(stat(join(db.session.project_root, "sibling.txt"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM input_requests").get()).toEqual({ n: 0 });
	});

	it("returns a malformed questionnaire to Captain without leaving an unanswerable question behind", async () => {
		const db = await openTempSessionDb();
		const adapter = new SequenceCaptainAdapter([
			{ toolCall: { ...ask, arguments_json: { questions: [{ id: "mode", header: "Mode", question: "Which?", options: [] }] } } },
			{ text: "I will ask in plain text instead." },
		]);
		const context = await captainDirectContext(db, adapter, "questionnaire-malformed");
		expect((await submit(context, "questionnaire_malformed", "Help me.")).body).toMatchObject({ status: "completed" });
		expect((await listToolInvocations(db)).map((row) => row.outcome)).toEqual(["invalid"]);
		expect(answerOf(adapter.dispatchedRequests[1])?.ok).toBe(false);
		expect(db.sqlite.prepare("SELECT COUNT(*) AS n FROM input_requests").get()).toEqual({ n: 0 });
		expect(captainTurns(db).map((row) => row.status)).toEqual(["completed"]);
	});

	it("runs a message queued behind the questionnaire once the restarted Turn finishes", async () => {
		let db = await openTempSessionDb();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const first = new SequenceCaptainAdapter([{ toolCall: ask }], gate);
		const context = await captainDirectContext(db, first, "questionnaire-tail");
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing runtime tools.");
		const execute = service.execute.bind(service);
		service.execute = async (input) => {
			const result = await execute(input);
			if (input.model_tool_call_id === "ask_mode") throw new ExecutionIntentionalYieldError("Host stops while the questionnaire waits.");
			return result;
		};
		void admitted(context, "tail_first", "Help me with the report.").catch(() => undefined);
		await waitUntil(() => first.dispatchedRequests.length === 1);
		// Sent while Captain is still working: it queues behind the Turn that is about to ask.
		await admitted(context, "tail_second", "Afterwards, summarise the plan.");
		release();
		const inputRequestId = await pendingRequest(db);
		context.captainInteractionService?.dispose?.();
		await context.agentRuntime?.stop();
		db = await reopenTempSessionDb(db);
		const resumed = new SequenceCaptainAdapter([{ text: "Building the Graph." }, { text: "Here is the plan summary." }]);
		const reopened = await captainDirectContext(db, resumed, "questionnaire-tail-restarted", { startAt: "2026-08-13T01:00:00.000Z" });
		try {
			await answerInputRequestCommand(reopened, {
				inputRequestId, clientCommandId: "client_tail_answer", requestedBy: { actorId: "actor_captain" },
				answer: { answers: { mode: { answers: ["Graph (Recommended)"] } } },
			});
			await waitUntil(() => captainTurns(db).length === 2 && captainTurns(db).every((row) => row.status === "completed"));
			expect(resumed.dispatchedRequests).toHaveLength(2);
		} finally { reopened.captainInteractionService?.dispose?.(); await reopened.agentRuntime?.stop(); }
	});

	it("runs a questionnaire Turn paused across a restart once it is answered and continued", async () => {
		let db = await openTempSessionDb();
		const first = new SequenceCaptainAdapter([{ toolCall: ask }]);
		const context = await captainDirectContext(db, first, "questionnaire-paused-restart");
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing runtime tools.");
		const execute = service.execute.bind(service);
		service.execute = async (input) => {
			const result = await execute(input);
			if (input.model_tool_call_id === "ask_mode") throw new ExecutionIntentionalYieldError("Host stops while the questionnaire waits.");
			return result;
		};
		await admitted(context, "paused_restart", "Help me with the report.").catch(() => undefined);
		const inputRequestId = await pendingRequest(db);
		const turnId = first.dispatchedRequests[0]!.provenance!.turn_id!;
		const control = (target: typeof context, action: "pause" | "continue") => target.captainInteractionService?.controlTurn?.({
			conversationId: "conversation_captain", turnId, clientCommandId: `client_paused_restart_${action}`, action, requestedBy: { actorId: "actor_captain" },
		});
		expect(await control(context, "pause")).toMatchObject({ status: "completed" });
		context.captainInteractionService?.dispose?.();
		await context.agentRuntime?.stop();
		db = await reopenTempSessionDb(db);
		const resumed = new SequenceCaptainAdapter([{ text: "Building the Graph." }]);
		const reopened = await captainDirectContext(db, resumed, "questionnaire-paused-restarted", { startAt: "2026-08-13T01:00:00.000Z" });
		try {
			await answerInputRequestCommand(reopened, {
				inputRequestId, clientCommandId: "client_paused_restart_answer", requestedBy: { actorId: "actor_captain" },
				answer: { answers: { mode: { answers: ["Graph (Recommended)"] } } },
			});
			expect(await control(reopened, "continue")).toMatchObject({ status: "completed" });
			await waitUntil(() => captainTurns(db).find((row) => row.turn_id === turnId)?.status === "completed");
			expect(answerOf(resumed.dispatchedRequests[0])?.modelText).toContain("Graph (Recommended)");
		} finally { reopened.captainInteractionService?.dispose?.(); await reopened.agentRuntime?.stop(); }
	});

	it("continues a Turn that was waiting on its questionnaire when the host restarted", async () => {
		let db = await openTempSessionDb();
		const first = new SequenceCaptainAdapter([{ toolCall: ask }]);
		const context = await captainDirectContext(db, first, "questionnaire-restart");
		const service = context.toolInvocationService;
		if (!service) throw new Error("Missing runtime tools.");
		const execute = service.execute.bind(service);
		service.execute = async (input) => {
			const result = await execute(input);
			if (input.model_tool_call_id === "ask_mode") throw new ExecutionIntentionalYieldError("Host stops while the questionnaire waits.");
			return result;
		};
		await admitted(context, "restart", "Help me with the report.").catch(() => undefined);
		const inputRequestId = await pendingRequest(db);
		const turnId = first.dispatchedRequests[0]!.provenance!.turn_id!;
		context.captainInteractionService?.dispose?.();
		await context.agentRuntime?.stop();
		db = await reopenTempSessionDb(db);
		const resumed = new SequenceCaptainAdapter([{ text: "Building the Graph after the restart." }]);
		const reopened = await captainDirectContext(db, resumed, "questionnaire-restarted", { startAt: "2026-08-13T01:00:00.000Z" });
		try {
			expect(await answerInputRequestCommand(reopened, {
				inputRequestId, clientCommandId: "client_restart_answer", requestedBy: { actorId: "actor_captain" },
				answer: { answers: { mode: { answers: ["Graph (Recommended)"] } } },
			})).toMatchObject({ status: "completed" });
			await waitUntil(() => captainTurns(db).find((row) => row.turn_id === turnId)?.status === "completed");
			expect(resumed.dispatchedRequests).toHaveLength(1);
			expect(resumed.dispatchedRequests[0]?.provenance?.turn_id).toBe(turnId);
			expect(answerOf(resumed.dispatchedRequests[0])?.modelText).toContain("Graph (Recommended)");
		} finally { reopened.captainInteractionService?.dispose?.(); await reopened.agentRuntime?.stop(); }
	});
});

async function waitUntil<T>(read: () => T | undefined | false, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value) return value;
		if (Date.now() > deadline) throw new Error("Timed out waiting for the Captain questionnaire state.");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

function captainGraphSource(draftGraph: JsonValue): string {
	return graphSourceArgs(captainGraphRevision(draftGraph)).source;
}

function captainGraphRevision(draftGraph: JsonValue) {
	return {
		name: "Synthetic Captain workflow",
		execution_profile: {
			rerun: "safe",
			recovery: "restart",
			reason: "The synthetic workflow is deterministic.",
		},
		draft_graph: draftGraph,
	};
}

async function captainDirectContext(
	db: Awaited<ReturnType<typeof openTempSessionDb>>,
	adapter: ModelProviderAdapter,
	suffix: string,
	input: {
		captainEffectivePolicy?: ReturnType<typeof createCaptainEffectivePolicy>;
		modelRuntimeConfig?: ReturnType<typeof noDelayRetryRuntimeConfig>;
		/** A restarted host's clock continues after the earlier one. */
		startAt?: string;
	} = {},
) {
	const clock = createDeterministicClock({
		now: input.startAt ?? "2026-08-13T00:00:00.000Z",
		step_ms: 1,
	});
	await ensureCaptainSessionFacts(db, undefined, () => clock.tick());
	return createProviderBackedCaptainGraphGeneratorAppServerContext({
		sessionId: db.session.session_id,
		projectRoot: db.session.project_root,
		db,
		ids: createDeterministicIdSource(`captain-direct-${suffix}`),
		now: () => clock.tick(),
		...(input.modelRuntimeConfig
			? {}
			: {
					model: {
						provider_id: "fake" as const,
						model_id: `captain-direct-${suffix}`,
					},
					graphGeneratorModel: {
						provider_id: "fake" as const,
						model_id: `captain-direct-${suffix}`,
					},
				}),
		modelAdapters: [adapter],
		modelRuntimeConfig: input.modelRuntimeConfig,
		shellRuntime: "disabled",
		captainEffectivePolicy: input.captainEffectivePolicy,
		extraHandlers: [
			...createFileSystemToolHandlers({ defaultCwd: db.session.project_root }),
			...createForegroundRealShellToolHandlers({
				defaultCwd: db.session.project_root,
			}),
		],
	});
}

function submit(
	context: Awaited<ReturnType<typeof captainDirectContext>>,
	turnId: string,
	messageText: string,
) {
	return postCaptainUserMessageRoute(
		context,
		{ sessionId: context.sessionId },
		{
			client_command_id: `client_${turnId}`,
			payload: {
				message_text: messageText,
				conversation_id: "conversation_captain",
				requested_by: {
					actor_id: "actor_captain",
					conversation_id: "conversation_captain",
				},
			},
		},
	);
}

async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

function noDelayRetryRuntimeConfig() {
	const resolved = resolveModelRuntimeConfig({
		default_provider_id: "openai",
		providers: { openai: { model_id: "captain-retry-fixture" } },
		flow_runtime: { provider_id: "openai" },
		captain_graph_generator: { provider_id: "openai" },
		retry: {
			enabled: true,
			max_attempts: 2,
			base_delay_ms: 1,
			max_delay_ms: 1,
		},
	});
	if (!resolved.ok) throw new Error("Expected valid retry runtime config.");
	return resolved.config;
}

class RetryingCaptainAdapter implements ModelProviderAdapter {
	readonly id = "openai";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	readonly dispatchedRequests: ModelRequest[] = [];

	constructor(
		private readonly input: Readonly<{
			toolCall: ModelToolCall;
			finalText: string;
		}>,
	) {}

	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-direct-tool-loop.test.ts")?.(input);
		this.dispatchedRequests.push(structuredClone(input.request));
		const modelCallId = input.call_context?.model_call_id ?? "";
		if (!modelCallId.endsWith(".retry_2")) {
			yield {
				kind: "failed",
				error: {
					code: "provider_rate_limited",
					message: "Deterministic transient retry fixture.",
					retryable: true,
					provider_id: this.id,
					model_id: input.request.model.model_id,
				},
			};
			return;
		}
		const hasToolResult = input.request.input.some(
			(item) => item.kind === "tool_result",
		);
		if (hasToolResult) {
			yield { kind: "text_delta", text: this.input.finalText };
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			};
			return;
		}
		yield { kind: "tool_call_completed", tool_call: this.input.toolCall };
		yield {
			kind: "completed",
			response: {
				status: "completed",
				stop_reason: "tool_calls",
				tool_calls: [this.input.toolCall],
			},
		};
	}
}

type SequenceCaptainRound =
	| Readonly<{ text: string }>
	| Readonly<{ toolCall: ModelToolCall }>
	| Readonly<{ toolCalls: readonly ModelToolCall[] }>
	/** A call that needs the request it answers, such as an update of the Graph saved just before. */
	| Readonly<{ build: (request: ModelRequest) => ModelToolCall }>;

/** The Graph and Preview of the newest successful save in the request's tool results. */
function latestSavedGraph(request: ModelRequest): { graphId: string; previewId: string } {
	for (const item of [...request.input].reverse()) {
		const text = item.text ?? "";
		const graph = /"graph_id":\s*"([^"]+)"/.exec(text);
		const preview = /"graph_preview_id":\s*"([^"]+)"/.exec(text);
		if (item.tool_result?.ok && graph?.[1] && preview?.[1]) return { graphId: graph[1], previewId: preview[1] };
	}
	throw new Error("No saved Graph in the request.");
}

/** An update of the newest saved Graph that only relabels its work node. */
function relabelSavedGraph(toolCallId: string, label: string, previousLabel?: string): SequenceCaptainRound {
	return {
		build: request => {
			const saved = latestSavedGraph(request);
			return {
				tool_call_id: toolCallId,
				tool_id: "tool:graph.update",
				arguments_json: { base: saved.previewId, replacements: [{ old_text: previousLabel ? `label: ${previousLabel}` : "kind: AINode", new_text: previousLabel ? `label: ${label}` : `kind: AINode\n    label: ${label}` }] },
			};
		},
	};
}

/** The scope and target a tool call's consecutive-failure count was kept under. */
function workTarget(db: SessionDbHandle, toolInvocationId: string): { scope_key: string; key: string } {
	const row = db.sqlite.prepare("SELECT payload_json FROM events WHERE operation_id=? AND event_type='operation.starting'").get(toolInvocationId) as { payload_json: string };
	const fact = JSON.parse(row.payload_json).work_count as { scope_key: string; targets: { key: string }[] };
	return { scope_key: fact.scope_key, key: fact.targets[0]!.key };
}

/** TypeScript that fails strict compilation, and its correction. */
const BAD_TS = 'const count: number = "three";\nreturn String(count);';
const GOOD_TS = 'return "prepared";';

/** The rejected_invocation_id of the newest compilation rejection in the request's tool results. */
function rejectedInvocationId(request: ModelRequest): string {
	for (const item of [...request.input].reverse()) {
		const id = /"rejected_invocation_id":\s*"([^"]+)"/.exec(item.text ?? "")?.[1];
		if (item.tool_result && id) return id;
	}
	throw new Error("No rejected candidate in the request.");
}

/** A graph.update that fixes nodes of the newest rejected candidate. */
function repairRejected(toolCallId: string, source: string): SequenceCaptainRound {
	return {
		build: request => ({
			tool_call_id: toolCallId,
			tool_id: "tool:graph.update",
			arguments_json: { base: rejectedInvocationId(request), source },
		}),
	};
}

/** Start → TypeScriptNode prepare (→ polish) → AINode work → End. */
function typeScriptDraftGraph(prepare: string, polish?: string): JsonValue {
	const draft = JSON.parse(JSON.stringify(minimalDraftGraph())) as { nodes: JsonValue[]; edges: { edge_id: string; from: { graph_node_id: string }; to: { graph_node_id: string } }[] };
	const steps = polish === undefined ? [["prepare_1", prepare]] : [["prepare_1", prepare], ["polish_1", polish]];
	draft.nodes.splice(1, 0, ...steps.map(([id, code]) => ({ graph_node_id: id!, kind: "TypeScriptNode", config: { code: code! } })));
	const chain = ["start_1", ...steps.map(([id]) => id!), "work_1", "end_1"];
	draft.edges = chain.slice(1).map((to, index) => ({ edge_id: `${chain[index]}-${to}`, kind: "execution", from: { graph_node_id: chain[index]! }, to: { graph_node_id: to } }));
	return draft as unknown as JsonValue;
}

class SequenceCaptainAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	private readonly capabilitiesDelegate = new FakeProviderAdapter();
	private nextRound = 0;
	readonly dispatchedRequests: ModelRequest[] = [];

	/** gate, when given, holds the first response until it resolves. */
	constructor(private readonly rounds: readonly SequenceCaptainRound[], private readonly gate?: Promise<void>) {}

	capabilities(selection: ModelProviderRef): ModelCapabilities {
		return this.capabilitiesDelegate.capabilities(selection);
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		environmentRequestObserver("captain-direct-tool-loop.test.ts")?.(input);
		this.dispatchedRequests.push(structuredClone(input.request));
		if (this.nextRound === 0 && this.gate) await this.gate;
		const round = this.rounds[this.nextRound];
		this.nextRound += 1;
		if (!round) throw new Error("Sequence Captain fixture exhausted.");
		if ("text" in round) {
			yield { kind: "text_delta", text: round.text };
			yield {
				kind: "completed",
				response: { status: "completed", stop_reason: "stop" },
			};
			return;
		}
		const toolCalls = "toolCalls" in round ? round.toolCalls : "build" in round ? [round.build(input.request)] : [round.toolCall];
		for (const toolCall of toolCalls) {
			yield { kind: "tool_call_completed", tool_call: toolCall };
		}
		yield {
			kind: "completed",
			response: {
				status: "completed",
				stop_reason: "tool_calls",
				tool_calls: [...toolCalls],
			},
		};
	}
}

function minimalDraftGraph(abilityRequest?: JsonValue): JsonValue {
	return {
		contract: { variables: [], teammate_refs: [] },
		nodes: [
			{
				graph_node_id: "start_1",
				kind: "StartNode",
				config: {},
			},
			{
				graph_node_id: "work_1",
				kind: "AINode",
				config: { initial_prompt: "Do the work.", context_mode: "fresh" },
				...(abilityRequest === undefined
					? {}
					: { ability_request: abilityRequest }),
			},
			{
				graph_node_id: "end_1",
				kind: "EndNode",
				config: {},
			},
		],
		edges: [
			{ edge_id: "start_1-work_1", kind: "execution", from: { graph_node_id: "start_1" }, to: { graph_node_id: "work_1" } },
			{ edge_id: "work_1-end_1", kind: "execution", from: { graph_node_id: "work_1" }, to: { graph_node_id: "end_1" } },
		],
	};
}

type CurrentToolInvocation = {
	tool_invocation_id: string;
	tool_id: string;
	invocation_surface?: string;
	outcome?: string;
	source_model_call_id?: string;
	result_json?: JsonValue;
	error_json?: JsonValue;
};

async function listToolInvocations(
	db: SessionDbHandle,
	input: { conversation_id?: string } = {},
): Promise<CurrentToolInvocation[]> {
	const clauses: string[] = [];
	const params: string[] = [];
	if (input.conversation_id) {
		clauses.push(
			"COALESCE(model_turn.conversation_id, direct_turn.conversation_id) = ?",
		);
		params.push(input.conversation_id);
	}
	const rows = db.sqlite
		.prepare(`
			SELECT tool.tool_invocation_id
			FROM tool_invocations AS tool
			JOIN operations AS operation
			  ON operation.operation_id=tool.tool_invocation_id
			LEFT JOIN model_calls AS model
			  ON model.model_call_id=tool.source_model_call_id
			LEFT JOIN turns AS model_turn ON model_turn.turn_id=model.turn_id
			LEFT JOIN turns AS direct_turn ON direct_turn.turn_id=tool.direct_turn_id
			${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
			ORDER BY operation.created_at, tool.tool_invocation_id
		`)
		.all(...params) as Array<{ tool_invocation_id: string }>;
	const result: CurrentToolInvocation[] = [];
	for (const row of rows) {
		const facts = await readOperationDetailFacts(
			db,
			row.tool_invocation_id,
		);
		const tool = facts?.toolInvocation;
		if (!tool) continue;
		result.push({
			tool_invocation_id: tool.tool_invocation_id,
			tool_id: tool.tool_id,
			invocation_surface: tool.invocation_surface,
			outcome: tool.outcome,
			source_model_call_id: tool.source_model_call_id,
			result_json: tool.result_item_id && tool.outcome === "success"
				? (materializeToolResult(
						db,
						readNormalizedToolResultItemSync(db, tool.result_item_id),
					) as JsonValue)
				: tool.result_json,
			error_json: tool.error_json,
		});
	}
	return result;
}

async function readToolInvocation(
	db: SessionDbHandle,
	toolInvocationId: string,
): Promise<CurrentToolInvocation | null> {
	return (
		(await listToolInvocations(db)).find(
			(row) => row.tool_invocation_id === toolInvocationId,
		) ?? null
	);
}

async function listModelCalls(db: SessionDbHandle) {
	const rows = db.sqlite
		.prepare(`
			SELECT model.model_call_id
			FROM model_calls AS model
			JOIN operations AS operation ON operation.operation_id=model.model_call_id
			ORDER BY operation.created_at, model.model_call_id
		`)
		.all() as Array<{ model_call_id: string }>;
	const result = [];
	for (const row of rows) {
		const facts = await readOperationDetailFacts(db, row.model_call_id);
		if (facts?.modelCall) result.push(facts.modelCall);
	}
	return result;
}

async function listMessages(
	db: SessionDbHandle,
	input: { conversation_id: string },
): Promise<
	Array<{ kind: string; content_text?: string; model_call_id?: string }>
> {
	return db.sqlite
		.prepare(`
			SELECT item.item_kind AS kind, item.text_body AS content_text,
				   model.model_call_id
			FROM conversation_items AS item
			LEFT JOIN model_calls AS model ON model.turn_id=item.producer_turn_id
			LEFT JOIN conversation_items AS first_item
			  ON first_item.item_id=model.response_first_item_id
			LEFT JOIN conversation_items AS last_item
			  ON last_item.item_id=model.response_last_item_id
			WHERE item.conversation_id=?
			  AND (
				model.model_call_id IS NULL
				OR item.item_ordinal BETWEEN first_item.item_ordinal AND last_item.item_ordinal
			  )
			ORDER BY item.item_ordinal
		`)
		.all(input.conversation_id) as Array<{
		kind: string;
		content_text?: string;
		model_call_id?: string;
	}>;
}
