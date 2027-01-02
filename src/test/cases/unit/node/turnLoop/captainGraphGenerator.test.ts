import { describe, expect, it } from "vitest";

import {
	buildCaptainModelRequest,
	createCaptainService,
	interpretCaptainResponse,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
	type CaptainProjectContextProvider,
} from "../../../../../turnLoop";
import { FakeProviderAdapter } from "../../../../support/fakes/modelProviderFake";
import { createInMemoryModelCallPersistence } from "../../../../support/fakes/modelCallPersistenceMemory";

describe("Captain final text interpretation", () => {
	it.each([[], ["tool:file.read"], ["tool:graph.create"], ["tool:graph.create", "tool:file.read"], ["tool:agent.spawn", "tool:file.read"]].map(toolIds => ({ toolIds })))("preserves final whitespace for calls $toolIds", ({ toolIds }) => {
		const text = " \tFinal answer.\r\n";
		const toolCalls = toolIds.map((toolId, i) => ({ tool_call_id: `call_${i}`, tool_id: toolId, arguments_json: {} }));
		expect(interpretCaptainResponse({ status: "completed", assistant_text: "Wrong aggregate", output_parts: [
			{ kind: "assistant_text", message_phase: "commentary", text: "Not the answer" },
			{ kind: "assistant_text", message_phase: "final_answer", text },
		], tool_calls: toolCalls }).assistantMessage).toBe(text);
	});
	it.each([undefined, "", " \t\n"])("gives empty text %j a non-retryable model error", assistantText => {
		expect(() => interpretCaptainResponse({ status: "completed", assistant_text: assistantText })).toThrow(expect.objectContaining({
			code: "model_empty_response", message: "The model returned no final text or tool calls.", retryable: false,
		}));
	});
});

describe("Captain Agent project context", () => {
	it("adds one explicit project-context item to the current tool-loop request", async () => {
		const provider: CaptainProjectContextProvider = ({ projectRoot, messageText }) => ({
			title: "nimblings.md",
			text: `Project ${projectRoot}; request ${messageText}`,
		});
		const context = await provider({
			sessionId: "session_captain",
			projectRoot: "/project",
			messageText: "Create the exact Graph.",
			requestedBy: { actorId: "actor_captain" },
		});
		if (!context || typeof context === "string") {
			throw new Error("Expected structured Captain project context.");
		}
		const request = buildCaptainModelRequest(
			{ model: { provider_id: "fake", model_id: "captain" } },
			{
				sessionId: "session_captain",
				projectRoot: "/project",
				messageText: "Create the exact Graph.",
				projectContext: context,
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				requestedBy: {
					actorId: "actor_captain",
					conversationId: "conversation_captain",
					turnId: "turn_captain",
				},
			},
		);

		expect(
			request.input.filter((item) => item.layer === "session_project_context"),
		).toEqual([
			expect.objectContaining({
				title: "Session and project context",
				text: expect.stringContaining(
					"Project /project; request Create the exact Graph.",
				),
			}),
		]);
		expect(request.tools?.map((tool) => tool.id)).toEqual([
			"tool:graph.create",
			"tool:graph.restore",
			"tool:graph.run",
			"tool:graph.template.delete",
			"tool:graph.template.get",
			"tool:graph.template.list",
			"tool:graph.template.save",
			"tool:graph.template.update",
			"tool:graph.update",
		]);
	});

	it("resolves project context for each current Captain request without a Preview fallback", async () => {
		const inputs: Array<{ projectRoot: string; messageText: string }> = [];
		const service = createCaptainService({
			model: { provider_id: "fake", model_id: "captain" },
			adapter: new FakeProviderAdapter({
				scripts: [
					{
						script_id: "captain_project_context_reply",
						match: { contains_text: "Context for current request" },
						events: [{ kind: "text_delta", text: "Done." }],
					},
				],
			}),
			persistence: createInMemoryModelCallPersistence(),
			projectContextProvider(input) {
				inputs.push({
					projectRoot: input.projectRoot,
					messageText: input.messageText,
				});
				return { text: "Context for current request." };
			},
		});

		await expect(
			service.runTurn({
				sessionId: "session_captain",
				projectRoot: "/project",
				messageText: "Inspect the project.",
				tools: [...CAPTAIN_GRAPH_MODEL_TOOL_SPECS],
				requestedBy: { actorId: "actor_captain" },
			}),
		).resolves.toMatchObject({ assistantMessage: "Done." });
		expect(inputs).toEqual([
			{ projectRoot: "/project", messageText: "Inspect the project." },
		]);
	});
});
