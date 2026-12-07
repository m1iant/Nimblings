import { requestExportCompactionDocuments, requestExportCaptainAINodeDocuments, type ReplayRequestFixtureDocuments } from "./replayRequestSampleInputs";

/** Authored one response at a time from exported authoring requests, then verified in strict mode. */
export function turnLoopForcedCompactionDocuments(owner: "captain" | "node"): ReplayRequestFixtureDocuments {
	const base = owner === "captain" ? requestExportCompactionDocuments() : requestExportCaptainAINodeDocuments();
	const scenario = JSON.parse(base.scenario_json);
	scenario.scenario_id = `request-${owner}-forced-compaction`;
	scenario.title = `Turn loop request sample: ${owner} forced same-Turn compaction`;
	scenario.description = "Focused request sample, not the formal Scenario: real file writes grow past the work input budget, checkpoint, and continue the same Turn.";
	let rows = base.conversation_jsonl.trim().split("\n").map(line => JSON.parse(line));
	if (owner === "captain") {
		scenario.actions = scenario.actions.slice(0, 2);
		rows = rows.filter(row => row.kind === "message" && row.turn_ordinal === 1);
		rows[0].content = "Write eight pairs of notes with file.write, then answer.";
	} else {
		rows = rows.filter(row => row.channel_id !== "flow-1.worker_1");
		rows.find(row => row.kind === "message").content = "Build a one-step Graph that writes eight pairs of notes and completes.";
		const create = rows.find(row => row.tool_calls?.[0]?.tool_id === "tool:graph.create");
		create.tool_calls[0].arguments_json.source = create.tool_calls[0].arguments_json.source.replace(
			"Reply with one short greeting and complete.", "Write eight pairs of notes with file.write, then complete.");
	}
	let pairs = 0;
	for (let call = 1; call <= (owner === "captain" ? 10 : 9); call++) {
		const response = { entry_id: `growth-${owner}-${call - 1}`, channel_id: owner === "captain" ? "captain" : "flow-1.worker_1",
			turn_ordinal: 1, call_ordinal: call, kind: "model_response", role: "assistant", content: null as string | null,
			tool_calls: [] as Array<{ tool_call_id: string; tool_id: string; arguments_json: Record<string, unknown> }>,
			...call === 8 ? { request_purpose: "context_compaction" } : {},
		};
		if (call === 8) response.content = "The earlier note writes in the supplied tool results completed. Continue the remaining note pairs, then finish the original task.";
		else if (pairs < 8) {
			pairs++;
			const parts = owner === "node" && pairs === 7 ? [0, 1, 2, 3] : [0, 1];
			response.tool_calls = parts.map(part => ({ tool_call_id: `note-${pairs}-${part}`, tool_id: "tool:file.write", arguments_json: {
				path: `note-${pairs}-${part}.txt`, content: (`Note pair ${pairs}, part ${part}: retained facts for this task.\n`).repeat(1100).slice(0, 48000),
			} }));
			if (parts.length === 4) pairs = 8;
		} else if (owner === "node") response.tool_calls = [{ tool_call_id: "growth-complete", tool_id: "tool:ai_node.complete", arguments_json: { text: "The notes are written." } }];
		else response.content = "The notes are written.";
		rows.push(response);
	}
	return { scenario_json: JSON.stringify(scenario, null, 2) + "\n", conversation_jsonl: rows.map(row => JSON.stringify(row)).join("\n") + "\n" };
}
