import { describe, expect, it } from "vitest";
import { parseScenarioInputDocuments, ScenarioInputError } from "../../../tooling/replay/engine/scenarioInput";
import { baseScenario, captainMessage, captainPromptAction, sessionCreateAction } from "../../../support/replay/engine/scenarioInputHarness.support";

function directInput() {
	const conversation = [
		captainMessage(),
		{ entry_id: "ask-editor", channel_id: "editor", turn_ordinal: 1, kind: "message", role: "user", content: "Write the summary." },
		{ entry_id: "guide-editor", channel_id: "editor", turn_ordinal: 1, kind: "message", message_mode: "guide", role: "user", content: "Only the first five books." },
		{ ...captainMessage(), entry_id: "captain-after-notices", turn_ordinal: 4 },
	];
	const scenario = baseScenario({
		actors: [{ actor_key: "captain", expected_kind: "captain" }, { actor_key: "editor", expected_kind: "teammate", teammate_id: "editor" }],
		channels: [{ channel_id: "captain", kind: "captain", actor_key: "captain" }, {
			channel_id: "editor", kind: "teammate_direct", actor_key: "editor", expected_actor_kind: "teammate", expected_teammate_id: "editor",
			created_by: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "create-editor" },
		}],
		actions: [sessionCreateAction(), captainPromptAction(),
			{ action_id: "ask-editor", kind: "conversation.message.submit", message_entry_id: "ask-editor", target: { ref: { type: "conversation", scope: "for_channel", channel_id: "editor" } }, payload: { mode: "queue" }, wait_for: { kind: "tool.status", source: { channel_id: "editor", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "read-books" }, status: "running" }, timeout_ms: 30000 },
			{ action_id: "guide-editor", kind: "conversation.message.submit", message_entry_id: "guide-editor", target: { ref: { type: "turn", scope: "for_channel", channel_id: "editor", turn_ordinal: 1 } }, payload: { mode: "guide" }, wait_for: { kind: "command.result", status: "accepted" }, timeout_ms: 30000 },
			{ ...captainPromptAction("captain-after-notices"), action_id: "captain-after-notices" }],
	});
	return { scenario, conversation };
}
function parse(input = directInput()) { return parseScenarioInputDocuments(JSON.stringify(input.scenario), input.conversation.map(value => JSON.stringify(value)).join("\n")); }

describe("Teammate direct-chat Scenario channels", () => {
	it("admits a complete design seed with future user messages, runtime notification gaps and a same-Turn Guide", () => {
		const loaded = parse();
		expect(loaded.scenario.channels[1]).toMatchObject({ kind: "teammate_direct", created_by: { tool_call_id: "create-editor" } });
		expect(loaded.model_responses).toEqual([]);
		expect(loaded.actions[3]).toMatchObject({ payload: { text: "Only the first five books.", mode: "guide" } });
	});

	it.each([
		["not Captain", (channel: Record<string, any>) => { channel.created_by.channel_id = "editor"; }],
		["missing coordinate", (channel: Record<string, any>) => { delete channel.created_by.tool_call_id; }],
		["wrong Teammate", (channel: Record<string, any>) => { channel.expected_teammate_id = "checker"; }],
	])("rejects a direct channel with %s", (ignoredName, mutate) => {
		const input = directInput();
		mutate((input.scenario.channels as Record<string, any>[])[1]!);
		expect(() => parse(input)).toThrow(ScenarioInputError);
	});

	it("rejects Guide aimed at a different Turn", () => {
		const input = directInput();
		(input.scenario.actions as any[])[3].target.ref.turn_ordinal = 2;
		expect(() => parse(input)).toThrow(ScenarioInputError);
	});

	it("rejects an async wait on an undeclared channel before runtime admission", () => {
		const input = directInput();
		(input.scenario.actions as any[]).push({ action_id: "wrong-wait", kind: "ui.wait_for", target: { ref: { type: "session", scope: "current" } }, payload: {}, wait_for: { kind: "conversation.turn.status", channel_id: "unknown", turn_ordinal: 1, status: "completed" }, timeout_ms: 30000 });
		expect(() => parse(input)).toThrow(ScenarioInputError);
	});

	it("keeps strict coordinate gaps invalid", () => {
		const input = directInput();
		input.scenario.input_state = "strict_ready";
		expect(() => parse(input)).toThrow(ScenarioInputError);
	});
});
