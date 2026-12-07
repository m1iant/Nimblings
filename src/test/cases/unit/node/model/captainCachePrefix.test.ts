import { describe, expect, it } from "vitest";
import {
	buildCaptainModelRequest,
	CAPTAIN_GRAPH_MODEL_TOOL_SPECS,
	type CaptainHistoryItem,
} from "../../../../../turnLoop";
import {
	HttpModelProviderAdapter,
	generateAuxiliaryModelResponse,
	type ModelToolSpec,
} from "../../../../../model";
import type { JsonValue } from "../../../../../core";

describe("Captain provider history and stable prefix", () => {
	it.each(["openai", "anthropic"] as const)(
		"keeps %s definitions/instructions and appends native history across mutation and the next Turn",
		async (providerId) => {
			const bodies: Array<Record<string, JsonValue>> = [];
			const adapter = new HttpModelProviderAdapter({
				provider_id: providerId,
				api_key_env: "OFFLINE_FAKE_KEY",
				liveProviderCalls: true,
				readEnv: () => "offline-fixture",
				fetch: async (ignoredUrl, init) => {
					bodies.push(
						JSON.parse(String(init?.body)) as Record<string, JsonValue>,
					);
					return new Response(
						providerId === "openai"
							? 'data: {"type":"response.completed","response":{"id":"resp_fixture","status":"completed"}}\n\n'
							: 'data: {"type":"message_start","message":{"id":"msg_fixture","usage":{"input_tokens":1,"output_tokens":0}}}\n\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\ndata: {"type":"message_stop"}\n\n',
						{ status: 200 },
					);
				},
			});
			const model = { provider_id: providerId, model_id: "offline-model" };
			const uniqueManual = `Native manual start ${"retain details ".repeat(40)}Native manual end.`;
			const hostedManual = `Hosted manual start ${"retain sources ".repeat(40)}Hosted manual end.`;
			const tools: ModelToolSpec[] = CAPTAIN_GRAPH_MODEL_TOOL_SPECS.map(
				(tool, index) =>
					index === 0 ? { ...tool, manual: uniqueManual } : tool,
			);
			if (providerId === "openai")
				tools.push({
					id: "tool:web.search",
					kind: "web",
					description: "Search current sources.",
					manual: hostedManual,
					input_schema: { type: "object" },
					provider_execution: {
						kind: "provider_hosted",
						provider_id: "openai",
						tool_type: "web_search",
						external_web_access: true,
					},
				});
			const user: CaptainHistoryItem = {
				role: "user",
				text: "Create the requested Graph.",
				itemId: "user_one",
			};
			const thought: CaptainHistoryItem = {
				role: "assistant",
				text: "I will prepare that Graph.",
			};
			const result: CaptainHistoryItem = {
				role: "tool",
				kind: "tool_result",
				text: "Graph prepared.",
				toolResult: {
					toolCallId: "call_graph",
					toolId: "tool:graph.create",
					ok: true,
					summary: "Graph prepared.",
					modelText: "Graph prepared.",
					toolArguments: { revision: "fixture argument" },
					providerMetadata: {
						provider_call_id: "call_graph",
						provider_tool_name: "tool_graph_create",
						provider_response_id: "resp_previous",
					},
				},
			};
			const reply: CaptainHistoryItem = {
				role: "assistant",
				text: "The Graph is ready to Run.",
			};
			const build = (input: {
				history?: readonly CaptainHistoryItem[];
				continuationHistory?: readonly CaptainHistoryItem[];
				graphMutationCompleted?: boolean;
				messageText?: string;
				messageItemId?: string;
			}) =>
				buildCaptainModelRequest(
					{ model },
					{
						sessionId: "session_same",
						projectRoot: "/project",
						tools,
						messageText: user.text,
						messageItemId: user.itemId,
						requestedBy: {
							actorId: "actor_captain",
							conversationId: "conversation_captain",
							turnId: "turn_fixture",
						},
						...input,
					},
				);
			const requests = [
				build({}),
				build({
					continuationHistory: [thought, result],
					graphMutationCompleted: true,
				}),
				build({
					history: [user, thought, result, reply],
					messageText: "Explain the result.",
					messageItemId: "user_two",
				}),
				build({
					continuationHistory: [thought, result],
					graphMutationCompleted: false,
				}),
			];
			for (const request of requests) {
				expect(
					(await generateAuxiliaryModelResponse([adapter], { request }))
						.status,
				).toBe("completed");
			}
			const [first, afterMutation, next, afterRun] = bodies;
			if (!first || !afterMutation || !next || !afterRun)
				throw new Error("Four payloads required.");
			for (const body of bodies) {
				expect(body.tools).toEqual(first.tools);
				expect(
					body[providerId === "openai" ? "instructions" : "system"],
				).toEqual(first[providerId === "openai" ? "instructions" : "system"]);
				expect(body).not.toHaveProperty("previous_response_id");
				expect(JSON.stringify(body.tools).split(uniqueManual)).toHaveLength(2);
				expect(JSON.stringify(body.tools)).toContain(
					"Registered tool ID: tool:graph.create",
				);
				if (providerId === "openai") {
					expect(String(body.instructions).split(hostedManual)).toHaveLength(2);
					expect(JSON.stringify(body.tools)).not.toContain(hostedManual);
				}
			}
			expect(first.tool_choice).toEqual(
				providerId === "openai" ? "auto" : undefined,
			);
			expect(afterMutation.tool_choice).toEqual(
				providerId === "openai" ? "auto" : undefined,
			);
			expect(next.tool_choice).toEqual(
				providerId === "openai" ? "auto" : undefined,
			);
			expect(afterRun.tool_choice).toEqual(
				providerId === "openai" ? "auto" : undefined,
			);
			const key = providerId === "openai" ? "input" : "messages";
			const before = first[key] as JsonValue[];
			const after = afterMutation[key] as JsonValue[];
			const later = next[key] as JsonValue[];
			expect(after.slice(0, before.length)).toEqual(before);
			expect(later.slice(0, after.length)).toEqual(after);
			expect(JSON.stringify(later).split("Graph prepared.")).toHaveLength(2);
			expect(JSON.stringify(later).split("fixture argument")).toHaveLength(2);
		},
	);
});
