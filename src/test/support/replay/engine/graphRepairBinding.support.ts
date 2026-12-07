import { baseScenario, captainEnvelopeForNodes, captainMessage } from "./scenarioInputHarness.support";

/** Synthetic model captures only; durable tool outcomes are supplied by the real host in host tests. */
export function graphRepairBindingFixture() {
	const valid = captainEnvelopeForNodes(["implement_cli_1"]).source as string;
	const source = {
		kind: "captain_graph_create_rejected_then_update", captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 2, tool_call_id: "repair-create",
		rejected_create: { captain_channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "rejected-create" },
	};
	const calls = [
		{ tool_call_id: "rejected-create", tool_id: "tool:graph.create", arguments_json: { source: valid.replace("name:", "invalid_name:") } },
		{ tool_call_id: "repair-create", tool_id: "tool:graph.update", arguments_json: { base: "recorded-rejected-invocation", replacements: [{ old_text: "invalid_name:", new_text: "name:" }] } },
	];
	const entries = [captainMessage(), ...calls.map((call, index) => ({
		entry_id: `captured-repair-${index + 1}`, kind: "model_response", role: "assistant", channel_id: "captain", turn_ordinal: 1, call_ordinal: index + 1,
		content: null, tool_calls: [call], captured_response: { status: "completed", tool_calls: [call] },
	}))];
	const definition = baseScenario({ input_state: "authoring", graph_bindings: [{ binding_id: "primary", source }], channels: [
		{ channel_id: "captain", kind: "captain", actor_key: "captain" },
		{ channel_id: "repair-worker", kind: "graph_ai_node", actor_key: "captain", graph_binding_id: "primary", graph_node_id: "implement_cli_1" },
	] });
	const manifest = { schema_version: 1, scenario_id: "example-3-parallel-audit", bindings: [{ kind: "tool_invocation_id", recorded_value: "recorded-rejected-invocation",
		source: { channel_id: "captain", turn_ordinal: 1, call_ordinal: 1, tool_call_id: "rejected-create" }, result_path: ["structured", "repair", "rejected_invocation_id"],
	}] };
	return { definition, entries, source, calls, manifest, valid };
}
