/** Focused inputs only. Each sample has its own fixed request-only ID and root. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelToolCall } from "../../../../model";
import { questionnaireArgs } from "../../../support/fixtures/questionnaire.support";
import { requestExportCaptainAINodeDocuments, requestExportTeammateDocuments, type ReplayRequestFixtureDocuments } from "./replayRequestSampleInputs";
import { parseScenarioInputDocuments } from "./scenarioInput";
import { turnLoopForcedCompactionDocuments } from "./replayTurnLoopCompactionSamples";

import type { TurnLoopRequestFixtureId } from "./replayRequestFixtureIds";

type Entry = Record<string, any>;
export type TurnLoopRequestFixture = Readonly<{
	sample: string; scenario_id: TurnLoopRequestFixtureId; covers: string;
	documents(): ReplayRequestFixtureDocuments;
}>;

export function turnLoopMixedDocuments(owner: "captain" | "node", kind: "graph" | "spawn" | "questionnaire"): ReplayRequestFixtureDocuments {
	if (owner === "captain" && kind === "graph") throw new Error("Scenario CAPTAIN_RESPONSE_SHAPE forbids Captain Graph mixed responses; use mixed-captain-node in the raw request runner");
	const base = requestExportCaptainAINodeDocuments();
	const scenario = JSON.parse(base.scenario_json);
	scenario.scenario_id = `request-${owner}-mixed-${kind}`;
	const rows: Entry[] = base.conversation_jsonl.trim().split("\n").map(line => JSON.parse(line));
	const channel = owner === "captain" ? "captain" : "flow-1.worker_1";
	const ordinal = owner === "captain" ? 2 : 1;
	const original = rows.find(row => row.channel_id === channel && row.turn_ordinal === 1 && row.call_ordinal === ordinal)!;
	if (!original) throw new Error("Base request sample channel changed");
	const special: ModelToolCall = kind === "graph"
		? { tool_call_id: "mixed-special", tool_id: "tool:graph.update", arguments_json: {} }
		: kind === "spawn" ? { tool_call_id: "mixed-special", tool_id: "tool:agent.spawn", arguments_json: { prompt: "Must not start", target: { kind: "new" } } }
		: { tool_call_id: "mixed-special", tool_id: "tool:user.input_request", arguments_json: questionnaireArgs("Must not ask") };
	const sibling: ModelToolCall = { tool_call_id: "mixed-sibling", tool_id: "tool:file.write", arguments_json: { path: "mixed-must-not-exist.txt", content: "Rejected side effect" } };
	const mixed: Entry = { entry_id: `response-${owner}-mixed-${kind}`, channel_id: channel,
		turn_ordinal: 1, call_ordinal: ordinal, kind: "model_response", role: "assistant", content: null, tool_calls: [special, sibling] };
	for (const row of rows) if (row.channel_id === channel && row.turn_ordinal === 1 && row.call_ordinal >= ordinal) row.call_ordinal++;
	rows.splice(rows.indexOf(original), 0, mixed);
	scenario.title = `Turn loop request sample: ${owner} mixed ${kind}`;
	scenario.description = "Focused strict request sample, not the formal Scenario. The actual runtime refuses the mixed calls before the corrected response.";
	return { scenario_json: JSON.stringify(scenario, null, 2) + "\n", conversation_jsonl: rows.map(row => JSON.stringify(row)).join("\n") + "\n" };
}

export function turnLoopMaxTurnsDocuments(): ReplayRequestFixtureDocuments {
	const base = requestExportTeammateDocuments();
	const scenario = JSON.parse(base.scenario_json);
	scenario.scenario_id = "request-teammate-node-max-turns";
	let rows: Entry[] = base.conversation_jsonl.trim().split("\n").map(line => JSON.parse(line));
	const create = rows.find(row => row.tool_calls?.some((call: ModelToolCall) => call.tool_id === "tool:teammate.create"))!;
	create.tool_calls[0].arguments_json.max_turns = 1;
	// The first bound visit spends its single call on real writes, without a completion.
	rows = rows.filter(row => row.channel_id !== "graph-review" && !(row.channel_id === "graph-gather" && row.call_ordinal > 1));
	for (const action of scenario.actions) if (action.wait_for?.kind === "flow.status") action.wait_for.status = "failed";
	scenario.title = "Turn loop request sample: Teammate node spends maxTurns without a final answer";
	scenario.description = "A real teammate.create sets max_turns=1; its bound node writes notes and exhausts its call budget.";
	return { scenario_json: JSON.stringify(scenario, null, 2) + "\n", conversation_jsonl: rows.map(row => JSON.stringify(row)).join("\n") + "\n" };
}

/** Reproducers for current Replay admission/causal limitations. They are not successful strict fixtures. */
export const TURN_LOOP_REPLAY_REPRODUCERS: readonly TurnLoopRequestFixture[] = Object.freeze([
	...(["captain", "node"] as const).flatMap(owner => (["graph", "spawn", "questionnaire"] as const).filter(kind => owner !== "captain" || kind !== "graph").map(kind => Object.freeze({
		sample: `${owner}-mixed-${kind}`, scenario_id: `request-${owner}-mixed-${kind}` as TurnLoopRequestFixtureId,
		covers: owner === "node" && kind === "graph" ? "Node Graph namespace refusal precedes batch admission" : `${owner} mixed ${kind}: refused batch then corrected work`,
		documents: () => turnLoopMixedDocuments(owner, kind),
	}))),
	{ sample: "teammate-node-max-turns", scenario_id: "request-teammate-node-max-turns", covers: "Teammate node call budget exhausted without a final answer", documents: turnLoopMaxTurnsDocuments },
]);

export const TURN_LOOP_REQUEST_FIXTURES: readonly TurnLoopRequestFixture[] = Object.freeze(
	(["captain", "node"] as const).map(owner => ({ sample: `${owner}-forced-compaction`, scenario_id: `request-${owner}-forced-compaction` as const,
		covers: `${owner}: work request exceeds budget, checkpoint call 8, continued work in the same Turn`,
		documents: () => turnLoopForcedCompactionDocuments(owner) })),
);

export const TURN_LOOP_REPLAY_RESTRICTIONS = Object.freeze([
	{ sample: "captain-mixed-graph", gate: "CAPTAIN_RESPONSE_SHAPE", runner: "mixed-captain-node", reason: "Scenario input rejects a Captain Graph tool mixed with another tool." },
	{ sample: "node-mixed-graph", gate: "TOOL_NOT_VISIBLE", runner: "mixed-captain-node", reason: "The frozen-response adapter rejects invisible Graph tools before the node's product namespace fence." },
	...TURN_LOOP_REPLAY_REPRODUCERS.filter(fixture => fixture.sample !== "node-mixed-graph").map(fixture => ({
		sample: fixture.sample, gate: "causal_validation_failed", runner: fixture.sample === "teammate-node-max-turns" ? "node-no-answer-budget" : "mixed-captain-node",
		reason: "Actual responses and refusals were exported, but current causal validation rejects the negative outcome. Not counted as a strict PASS.",
	})),
]);

/** The existing five-sample writer remains unchanged. A caller must choose this separate root explicitly. */
export function writeTurnLoopRequestFixtures(root: string): readonly string[] {
	for (const fixture of TURN_LOOP_REQUEST_FIXTURES) {
		const documents = fixture.documents();
		parseScenarioInputDocuments(documents.scenario_json, documents.conversation_jsonl, "request-comparison");
		const directory = join(root, fixture.sample, fixture.scenario_id);
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "scenario.json"), documents.scenario_json);
		writeFileSync(join(directory, "conversation.jsonl"), documents.conversation_jsonl);
	}
	writeFileSync(join(root, "restrictions.json"), JSON.stringify(TURN_LOOP_REPLAY_RESTRICTIONS, null, 2) + "\n");
	return Object.freeze(TURN_LOOP_REQUEST_FIXTURES.map(fixture => fixture.sample));
}

if (import.meta.main) {
	const root = process.argv[2];
	if (!root) throw new Error("Usage: bun replay-turn-loop-request-samples.ts <output-root>");
	console.log(JSON.stringify(writeTurnLoopRequestFixtures(root)));
}
