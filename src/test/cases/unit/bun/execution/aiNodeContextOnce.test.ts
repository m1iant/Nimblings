import { afterEach, describe, expect, it } from "vitest";
import { applyHostModelLimits, modelCompactionThreshold } from "../../../../../core";
import { OUTSIDE_GRAPH_NOTICES_PROMPT } from "../../../../../prompts";
import { ESTIMATED_BYTES_PER_TOKEN, estimateModelRequestInputTokens, modelRequestInputBudget } from "../../../../../modelContext";
import type { ModelRequest, ModelToolCall } from "../../../../../model";
import { createProviderToolMappings } from "../../../../../model/providers/http/toolNameMapping";
import { openAiResponsesRequestBody } from "../../../../../model/providers/openai/responsesRequestBody";
import { anthropicInputPayloads, isInstructionItem, openAiInputPayloads } from "../../../../../model/providers/http/inputItemPayloads";
import { AI_NODE_COMPLETED_SUMMARY } from "../../../../../tools/builtins/frameworkTools";
import { submitCommand, type SessionDbHandle } from "../../../../../storage";
import { createGraphFixtureBuilder } from "../../../../support";
import { teammateDefinition, teammateRegistryFor } from "../../../../support/fixtures/execution/flowRuntimeFixtures.support";
import { redesignFixture, requestText } from "../../../../support/fixtures/execution/aiNodeRedesign.support";
import { persistCompiledGraph } from "../../../../support/harnesses/flowHarness";

afterEach(() => applyHostModelLimits(undefined));

const resolver = { teammateResolver: { async resolveTeammateRef(ref: { teammateId: string }) { return { ok: true as const, ref }; } } };
const instructions = (request: ModelRequest | undefined) =>
	(request?.input ?? []).filter((item) => item.role_hint === "system" || item.role_hint === "developer").filter((item) => item.layer !== "owning_actor_history").map((item) => item.text);
const nodeTasks = (request: ModelRequest | undefined) => request?.input.find((item) => item.layer === "node_tasks")?.text;

/** The same Teammate visits one node twice; the build step counts the visits. */
function teammateLoop(prompt: string, variables: Array<{ name: string; type: "string" | "number"; initial: string | number }> = []) {
	return createGraphFixtureBuilder({ contract: { variables: [{ name: "n", type: "number", initial: 0 }, ...variables], teammate_refs: [{ teammateId: "writer" }] } }).start("start")
		.typeScriptNode("build", { code: `const n = (ctx.variables.get("n") ?? 0) + 1; ctx.variables.set("n", n); return "VISIT_" + n;`, reads_variables: ["n"], writes_variables: ["n"] })
		.aiNode("draft", { context_mode: "fresh", initial_prompt: prompt, teammate_ref: { teammateId: "writer" } })
		.decisionNode("again", { code: `return (ctx.variables.get("n") ?? 0) < 2 ? "more" : "done";`, reads_variables: ["n"] } as never)
		.end("end")
		.edge("s", "start", "build").edge("msg", "build", "draft", { input_name: "message" })
		.edge("w", "draft", "again")
		.edge("more", "again", "build", { condition: { kind: "decision_case", value: "more" }, label: "more" })
		.edge("done", "again", "end", { condition: { kind: "decision_case", value: "done" }, label: "done" })
		.build();
}

function teammateOnce(nodeId: string, prompt: string, variables: Array<{ name: string; type: "string"; initial: string }> = []) {
	return createGraphFixtureBuilder({ contract: { variables, teammate_refs: [{ teammateId: "writer" }] } }).start("start")
		.aiNode(nodeId, { context_mode: "fresh", initial_prompt: prompt, teammate_ref: { teammateId: "writer" } }).end("end")
		.edge("s", "start", nodeId).edge("e", nodeId, "end").build();
}

async function runSnapshot(f: Awaited<ReturnType<typeof redesignFixture>>, graphVersionId: string, clientCommandId: string) {
	const started = await f.services.flowRunService.startGraphVersionRun({ graphVersionId, clientCommandId, requestedBy: { actorId: "actor_captain" } });
	const result = await f.services.drainSchedulerUntilIdle({ flowRunId: started.flowRunId });
	expect(result.terminalStatus).toBe("succeeded");
	await f.services.agentRuntime.waitForIdle();
}

describe("AINode context: each thing once", () => {
	it("shows an accepted result once: the call's arguments whole, an acknowledgement as its output, no NodeResult row", async () => {
		const long = `LONG_RESULT ${"x".repeat(6_000)}`;
		const f = await redesignFixture(teammateLoop("Write the next part."), (ignoredRequest, ordinal) => (ordinal === 1 ? long : "second visit done"), {
			teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")),
		});
		try {
			await f.run();
			const second = f.adapter.requests[1]!;
			const completion = second.input.find((item) => item.tool_result?.toolId === "tool:ai_node.complete")!.tool_result!;
			// More than 4 KB, yet the arguments (the result itself) are sent whole.
			expect(completion.toolArguments).toEqual({ text: long });
			expect(completion.summary).toBe(AI_NODE_COMPLETED_SUMMARY);
			expect(completion.structured).toBeUndefined();
			expect(JSON.stringify(second.input).split("LONG_RESULT")).toHaveLength(2);
			expect(second.input.some((item) => item.role_hint === "assistant" && item.text.startsWith('{"text":"LONG_RESULT'))).toBe(false);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("keeps the project instructions and definition the conversation was given and opens the next Turn with the change", async () => {
		// Long enough that a one-line change reads better as a diff than as the whole new text.
		let project = Array.from({ length: 40 }, (_, index) => `Rule ${index + 1}: keep the project tidy in this respect.`).join("\n").replace("Rule 3:", "Rule three.\nRule 3:");
		const writer = teammateDefinition("writer", ["You write short notes.", "Keep them plain.", ...Array.from({ length: 20 }, (_, index) => `Note rule ${index + 1}: be exact here.`)].join("\n"));
		const f = await redesignFixture(teammateLoop("Write the next part."), (ignoredRequest, ordinal) => {
			if (ordinal === 1) {
				project = project.replace("Rule three.", "Rule three, revised.");
				writer.prompt = writer.prompt.replace("Keep them plain.", "Keep them short.");
			}
			return `done ${ordinal}`;
		}, { teammateRegistry: teammateRegistryFor(writer), sessionProjectContextProvider: () => ({ title: "AGENTS.md", text: project }) });
		try {
			await f.run();
			const [first, second] = f.adapter.requests;
			// Neither the instructions nor the project context at the start changed: the cached prefix holds.
			expect(instructions(second)).toEqual(instructions(first));
			expect(second!.input.find((item) => item.layer === "session_project_context")?.text).toContain("Rule three.\nRule 3:");
			// The change opens the second visit, as a developer message in place, right before its visit line.
			const history = second!.input.filter((item) => item.layer === "owning_actor_history");
			const at = history.findIndex((item) => item.title === "Context update");
			expect(history[at]).toMatchObject({ role_hint: "developer" });
			expect(history[at]!.text).toContain("The project instructions changed (unified diff against the version you have):");
			expect(history[at]!.text).toContain("-Rule three.\n+Rule three, revised.");
			expect(history[at]!.text).toContain("Your Teammate definition changed (unified diff against the version you have):");
			expect(history[at]!.text).toContain("-Keep them plain.\n+Keep them short.");
			expect(history[at + 1]!.text).toBe("Task handed to you: draft.");
			// The provider adapter keeps it in place: an input message with the developer role, not part of the instructions.
			expect(isInstructionItem(history[at]!)).toBe(false);
			const payload = openAiInputPayloads(second!.input, { excludeInstructionRoles: true }) as Array<{ role?: string; content?: unknown }>;
			expect(payload.filter((entry) => entry.role === "developer").map((entry) => String(entry.content))).toEqual([expect.stringContaining("Context update")]);
			// Anthropic has no developer role in messages: the change rides in a user message as a system reminder.
			const anthropic = anthropicInputPayloads(second!.input);
			expect(anthropic.systemItems.some((text) => text.includes("Context update"))).toBe(false);
			const reminders = anthropic.messages.filter((message) => JSON.stringify(message.content).includes("<system-reminder>"));
			expect(reminders).toHaveLength(1);
			expect(reminders[0]).toMatchObject({ role: "user" });
			expect(JSON.stringify(reminders[0]!.content)).toContain("Rule three, revised.");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("sends a change again when the Turn that carried it failed without an answer", async () => {
		let project = "Project rule: keep notes short.";
		let failing = false;
		const f = await redesignFixture(teammateOnce("alpha", "Write the alpha note."), (ignoredRequest, ordinal) => {
			if (failing) throw new Error("provider unavailable");
			return `done ${ordinal}`;
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")), sessionProjectContextProvider: () => ({ title: "AGENTS.md", text: project }) });
		try {
			await f.run();
			project = "Project rule: keep notes short and dated.";
			failing = true;
			const second = await f.start();
			expect((await f.services.drainSchedulerUntilIdle({ flowRunId: second.flowRunId })).terminalStatus).toBe("failed");
			const failedTurn = f.db.sqlite.prepare("SELECT turn_id, status FROM turns WHERE node_run_id IS NOT NULL ORDER BY turn_ordinal DESC LIMIT 1").get() as { turn_id: string; status: string };
			expect(failedTurn.status).toBe("failed");
			// The change was stored under the failed Turn, which never reached the model.
			expect(f.db.sqlite.prepare("SELECT producer_turn_id AS turn_id FROM conversation_items WHERE json_extract(json_body,'$.context_kind')='contextChange'").all()).toEqual([{ turn_id: failedTurn.turn_id }]);
			failing = false;
			const before = f.adapter.requests.length;
			await f.run();
			const third = f.adapter.requests.slice(before).find((request) => request.provenance.node_run_id)!;
			expect(third.input.find((item) => item.layer === "session_project_context")?.text).not.toContain("dated");
			const changes = third.input.filter((item) => item.layer === "owning_actor_history" && item.title === "Context update");
			expect(changes).toHaveLength(1);
			expect(changes[0]!.text).toContain("Project rule: keep notes short and dated.");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("keeps the previous visit's result after a compaction in the middle of a visit", async () => {
		applyHostModelLimits({ test: { context_window: 24_000 } });
		let compactions = 0;
		const f = await redesignFixture(teammateLoop("Read the doc.", [{ name: "doc", type: "string", initial: "DOC ".repeat(4_000) }]),
			(request, ordinal): string | ModelToolCall => {
				if (request.tool_choice === "none") { compactions += 1; return `CHECKPOINT_${ordinal}: the doc was read.`; }
				if (ordinal === 1) return "RESULT_ONE short result";
				return compactions === 0 ? { tool_call_id: `read_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } } : `second done ${ordinal}`;
			}, { teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")) });
		try {
			await f.run();
			expect(compactions).toBe(1);
			const at = f.adapter.requests.findIndex((request) => request.tool_choice === "none");
			// Compacted after reading in the second visit, not at its start.
			expect(f.adapter.requests[at - 1]?.input.some((item) => item.tool_result?.toolId === "tool:flow.variables.get")).toBe(true);
			const after = f.adapter.requests[at + 1]!;
			expect(requestText(after)).toContain("CHECKPOINT_");
			expect(requestText(after).split("RESULT_ONE")).toHaveLength(2);
			const checkpoint = f.db.sqlite.prepare("SELECT json_body FROM conversation_items WHERE json_extract(json_body,'$.checkpoint_kind')='contextCheckpoint'").get() as { json_body: string };
			expect(JSON.parse(checkpoint.json_body).covered_result_ids ?? []).toEqual([]);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("keeps the node's result after a compaction in direct chat", async () => {
		// Leave room for the attachment tool schemas. The probe below scales the note to the actual budget.
		applyHostModelLimits({ test: { context_window: 18_000 } });
		let compactions = 0;
		const refusedFor = new Set<string>();
		const f = await redesignFixture(teammateOnce("alpha", "Write the alpha note."), (request, ordinal): string | ModelToolCall => {
			if (request.provenance.node_run_id) return "RESULT_ONE short";
			if (request.tool_choice === "none") { compactions += 1; return `CHECKPOINT_${ordinal}: the user sent long notes.`; }
			// Each chat Turn first calls a node tool (refused here), so a compaction can also meet a fresh tool result.
			const note = [...request.input].reverse().find((item) => item.role_hint === "user" && item.text.startsWith("Note "))?.text ?? "";
			if (refusedFor.has(note)) return `Answer ${ordinal}.`;
			refusedFor.add(note);
			return { tool_call_id: `chat_read_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")) });
		try {
			await f.run();
			const node = f.adapter.requests[0]!;
			// Measure direct chat after a small probe. Node tools and tasks have a different fixed cost.
			for (let index = 1; index <= 10 && compactions === 0; index += 1) {
				let words = 240;
				if (index === 2) {
					const chat = f.adapter.requests.at(-1)!;
					expect(chat.provenance.node_run_id).toBeUndefined();
					const compactAt = modelCompactionThreshold(chat.limits!);
					const headroom = modelRequestInputBudget(chat) - compactAt;
					// Reserve half the threshold-to-budget gap for the tool result and short followups.
					const noteTokens = compactAt - estimateModelRequestInputTokens(chat) - Math.floor(headroom / 2);
					expect(noteTokens).toBeGreaterThan(0);
					words = Math.floor((noteTokens * ESTIMATED_BYTES_PER_TOKEN) / "word ".length);
				}
				expect(submitCommand(f.db, { command_type: "ainode.send_message", conversation_id: node.provenance.conversation_id!, client_command_id: `chat_note_${index}`, input: { text: `Note ${index}: ${"word ".repeat(words)}` } }).kind).toBe("accepted");
				await f.services.agentRuntime.drainReadyTurns();
				await f.services.agentRuntime.waitForIdle();
			}
			expect(compactions).toBeGreaterThan(0);
			const at = f.adapter.requests.findIndex((request) => request.tool_choice === "none");
			expect(estimateModelRequestInputTokens(f.adapter.requests[at]!)).toBeLessThanOrEqual(modelRequestInputBudget(f.adapter.requests[at]!));
			const after = f.adapter.requests[at + 1]!;
			expect(after.provenance.node_run_id).toBeUndefined();
			expect(requestText(after)).toContain("CHECKPOINT_");
			expect(requestText(after).split("RESULT_ONE")).toHaveLength(2);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("compacts under the old node tasks when a Teammate moves to a new Graph and keeps the new block ahead of the checkpoint", async () => {
		applyHostModelLimits({ test: { context_window: 24_000 } });
		let db!: SessionDbHandle;
		const f = await redesignFixture(teammateOnce("alpha", "Read the doc for alpha.", [{ name: "doc", type: "string", initial: "DOC ".repeat(3_000) }]),
			(request, ordinal): string | ModelToolCall => {
				if (request.tool_choice === "none") return `CHECKPOINT_${ordinal}: alpha read the doc.`;
				if (ordinal === 1) return { tool_call_id: "read_doc", tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
				return `done ${ordinal}`;
			}, { teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")) });
		db = f.db;
		try {
			await f.run();
			await persistCompiledGraph(db, "snapshot_beta", teammateOnce("beta", "Summarise for beta."), resolver);
			const before = f.adapter.requests.length;
			await runSnapshot(f, "snapshot_beta", "run_beta");
			const [compaction, work] = f.adapter.requests.slice(before);
			// The compaction runs under the block the conversation had, so it reuses the cached prefix.
			expect(compaction?.tool_choice).toBe("none");
			expect(nodeTasks(compaction)).toContain("## alpha");
			// Then the new block takes the old one's place, ahead of the checkpoint and the new visit.
			expect(nodeTasks(work)).toContain("## beta");
			expect(nodeTasks(work)).not.toContain("## alpha");
			const history = work!.input.filter((item) => item.layer === "owning_actor_history");
			expect(history[0]?.text).toContain("Earlier context checkpoint");
			expect(work!.input.findIndex((item) => item.layer === "node_tasks")).toBeLessThan(work!.input.indexOf(history[0]!));
			expect(history.some((item) => item.text === "Task handed to you: beta.")).toBe(true);
			expect(db.sqlite.prepare("SELECT count(*) AS n FROM conversation_items WHERE json_extract(json_body,'$.context_kind')='aiNodeTasks'").get()).toEqual({ n: 2 });
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("moves a short history behind new node tasks without a compaction", async () => {
		const f = await redesignFixture(teammateOnce("alpha", "Read for alpha."), (ignoredRequest, ordinal) => `done ${ordinal}`,
			{ teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")) });
		try {
			await f.run();
			await persistCompiledGraph(f.db, "snapshot_beta", teammateOnce("beta", "Summarise for beta."), resolver);
			await runSnapshot(f, "snapshot_beta", "run_beta");
			const [, beta] = f.adapter.requests;
			expect(f.adapter.requests.every((request) => request.tool_choice !== "none")).toBe(true);
			expect(nodeTasks(beta)).toContain("## beta");
			// The earlier visit stays verbatim after the new block.
			expect(beta!.input.some((item) => item.layer === "owning_actor_history" && item.text === "Task handed to you: alpha.")).toBe(true);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it.each([
		{ label: "the default 30%", percent: undefined, compacts: true },
		{ label: "a 90% setting", percent: 90, compacts: false },
	])("compacts at the start of a visit once the conversation holds visit_compact_percent of the window ($label)", async ({ percent, compacts }) => {
		// The context at the start of visit two is the fixed parts (instructions, tool definitions, project context: about
		// 8,700 estimated tokens, of which the tool definitions are 5,700) plus the two doc reads (about 8,000).
		// The thresholds for this window: the default 30% setting compacts at 0.30 * W; a 90% setting is capped by the
		// ordinary compaction point, which is 0.70 * W here (input budget = min(95% of W, W - output reserve of W/4) = 0.75 * W,
		// minus 5% of W). With W = 36,000 that is 10,800 and 25,200, so the context (about 16,800) has about 6,000 tokens of
		// room above the first and about 8,000 below the second. The guard below reports drift in the fixed parts.
		const window = 36_000;
		applyHostModelLimits({ test: { context_window: window, ...(percent ? { visit_compact_percent: percent } : {}) } });
		const f = await redesignFixture(teammateLoop("Read the doc.", [{ name: "doc", type: "string", initial: "DOC ".repeat(4_000) }]),
			(request, ordinal): string | ModelToolCall => {
				if (request.tool_choice === "none") return `CHECKPOINT_${ordinal}`;
				if (ordinal <= 2) return { tool_call_id: `read_${ordinal}`, tool_id: "tool:flow.variables.get", arguments_json: { name: "doc" } };
				return `done ${ordinal}`;
			}, { teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")) });
		try {
			await f.run();
			const visitTwo = f.adapter.requests.findIndex((request) => request.input.some((item) => item.text === "VISIT_2"));
			// Guard: the last request of visit one must sit between the 30% line and the capped 90% line, with room on both sides.
			const lastOfVisitOne = estimateModelRequestInputTokens(f.adapter.requests[visitTwo - 1]!);
			expect(lastOfVisitOne, `context before visit two (${lastOfVisitOne} tokens) must stay between ${0.3 * window} and ${0.7 * window}; recalibrate window and DOC repeats`)
				.toBeGreaterThan(0.3 * window + 1_500);
			expect(lastOfVisitOne).toBeLessThan(0.7 * window - 4_000);
			expect(f.adapter.requests[visitTwo]?.tool_choice === "none").toBe(compacts);
			expect(f.adapter.requests.slice(0, visitTwo).some((request) => request.tool_choice === "none")).toBe(false);
		} finally {
			await f.services.agentRuntime.stop();
		}
	});

	it("builds a Teammate's direct chat like its node visits and refuses node tools there", async () => {
		let db!: SessionDbHandle;
		let chatCalls = 0;
		// A node narrower than its Teammate: the node only refuses the other calls, so chat lists the same tools.
		const draft = teammateOnce("alpha", "Write the alpha note.");
		Object.assign(draft.nodes.find((node) => node.graph_node_id === "alpha")!, { ability_request: { id: "completion_only", profile: "custom", tools: { toolIds: { allow: ["tool:ai_node.complete", "tool:ai_node.fail"] } } } });
		const f = await redesignFixture(draft, (request, ordinal): string | ModelToolCall => {
			if (request.provenance.node_run_id) return `done ${ordinal}`;
			chatCalls += 1;
			return chatCalls === 1
				? { tool_call_id: "chat_complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "not a node" } }
				: "Here is my answer.";
		}, { teammateRegistry: teammateRegistryFor(teammateDefinition("writer", "You write.")) });
		db = f.db;
		try {
			await f.run();
			const node = f.adapter.requests[0]!;
			const accepted = submitCommand(db, { command_type: "ainode.send_message", conversation_id: node.provenance.conversation_id!, client_command_id: "chat_once", input: { text: "What did you write?" } });
			expect(accepted.kind).toBe("accepted");
			await f.services.agentRuntime.drainReadyTurns();
			await f.services.agentRuntime.waitForIdle();
			const [chat, afterRefusal] = f.adapter.requests.slice(1);
			// Same instructions, tools, project context and node tasks as the node visit, plus the one "Runtime notices" segment that only a
			// named agent outside a graph gets (a node never does; OUTSIDE_GRAPH_NOTICES_PROMPT says why).
			const chatInstructions = instructions(chat);
			expect(chatInstructions.filter((text) => text === OUTSIDE_GRAPH_NOTICES_PROMPT.text)).toHaveLength(1);
			expect(instructions(node)).not.toContain(OUTSIDE_GRAPH_NOTICES_PROMPT.text);
			expect(chatInstructions.filter((text) => text !== OUTSIDE_GRAPH_NOTICES_PROMPT.text)).toEqual(instructions(node));
			expect(JSON.stringify(chat?.tools)).toBe(JSON.stringify(node.tools));
			expect(nodeTasks(chat)).toBe(nodeTasks(node));
			const wire = (request: ModelRequest) =>
				openAiResponsesRequestBody({ request }, createProviderToolMappings(request.tools), {});
			const nodeWire = wire(node);
			const chatWire = wire(chat!);
			expect(chatWire.instructions).toBe(nodeWire.instructions);
			expect(JSON.stringify(chatWire.tools)).toBe(JSON.stringify(nodeWire.tools));
			expect(chatWire.input.slice(0, nodeWire.input.length)).toEqual(nodeWire.input);
			expect(chatWire.input.at(-1)).toEqual({
				role: "developer",
				content: `${OUTSIDE_GRAPH_NOTICES_PROMPT.title}\n\n${OUTSIDE_GRAPH_NOTICES_PROMPT.text}`,
			});
			// Each request's conversation starts with the previous one's (the provider's cache holds across the switch).
			const conversation = (request: ModelRequest) => request.input.filter((item) => !isInstructionItem(item)).map((item) => JSON.stringify([item.layer, item.role_hint, item.text, item.tool_result?.toolCallId, item.tool_result?.toolArguments, item.tool_result?.summary]));
			const isPrefix = (earlier: ModelRequest, later: ModelRequest) => expect(conversation(later).slice(0, conversation(earlier).length)).toEqual(conversation(earlier));
			isPrefix(node, chat!);
			isPrefix(chat!, afterRefusal!);
			expect(db.sqlite.prepare("SELECT count(*) AS n FROM node_results").get()).toEqual({ n: 1 });
			// Back in the node: the same instructions and tools again, and the chat stays in place before the new visit.
			const before = f.adapter.requests.length;
			await f.run();
			const visit = f.adapter.requests[before]!;
			expect(instructions(visit)).toEqual(instructions(node));
			expect(JSON.stringify(visit.tools)).toBe(JSON.stringify(node.tools));
			isPrefix(afterRefusal!, visit);
			expect(visit.input.some((item) => item.role_hint === "assistant" && item.text === "Here is my answer.")).toBe(true);
			const refused = afterRefusal?.input.find((item) => item.tool_result?.toolCallId === "chat_complete")?.tool_result;
			expect(refused?.ok).toBe(false);
			expect(refused?.modelText ?? refused?.summary ?? "").toContain("works only during an AINode visit");
		} finally {
			await f.services.agentRuntime.stop();
		}
	});
});
