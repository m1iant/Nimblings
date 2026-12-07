import { Database } from "bun:sqlite";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attemptFixture, strictCaptainScenario } from "../../../support/replay/engine/runtimeHarness.support";
import { testTime } from "../../../support/common/testTime";
import { executeReplayAttempt } from "../../../tooling/replay/engine/runtime";
import { parseScenarioInputDocuments } from "../../../tooling/replay/engine/scenarioInput";
import { claimReplayResourceRuntimeQuiescenceAttestation } from "../../../tooling/replay/engine/replayResourceRuntimeBinding";

describe("Flow-terminal Captain notification authoring", () => {
	it.each(["succeeded", "waiting_input"] as const)("binds the real notification only to a %s wait", async status => {
		const source = strictCaptainScenario();
		const entries = source.conversation.flatMap(entry => {
			if (entry.kind === "model_response" && entry.turn_ordinal === 2) return [];
			const moved = { ...entry, turn_ordinal: entry.turn_ordinal === 2 ? 3 : entry.turn_ordinal };
			return entry.kind === "model_response" ? [moved, {
				entry_id: `graph-ready-${moved.turn_ordinal}`, channel_id: "captain",
				turn_ordinal: moved.turn_ordinal, call_ordinal: 2, kind: "model_response", role: "assistant",
				content: "The Graph is ready.", tool_calls: [],
			}] : [moved];
		});
		const actions = source.scenario.actions;
		const scenario = parseScenarioInputDocuments(JSON.stringify({
			...source.scenario, input_state: "authoring",
			graph_bindings: source.scenario.graph_bindings.slice(0, 1),
			actions: [actions[0], actions[1], {
				action_id: "confirm-first", kind: "graph.preview.confirm",
				target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } },
				payload: {}, wait_for: { kind: "none" }, timeout_ms: testTime(5_000),
			}, {
				action_id: "run-first", kind: "graph.run.start",
				target: { ref: { type: "preview", scope: "latest", graph_binding_id: "graph-primary" } },
				payload: {}, wait_for: { kind: "flow.status", flow_run: {
					type: "flow_run", scope: "last_started", graph_binding_id: "graph-primary",
				}, status }, timeout_ms: testTime(5_000),
			}, {
				action_id: "wait-flow-notice", kind: "ui.wait_for",
				target: { ref: { type: "session", scope: "current" } }, payload: {},
				wait_for: { kind: "conversation.turn.status", channel_id: "captain", turn_ordinal: 2, status: "completed" },
				timeout_ms: testTime(5_000),
			}, actions[2]],
		}), entries.map(entry => JSON.stringify(entry)).join("\n"));
		const fixture = await attemptFixture(`flow-notice-${status}`, scenario.scenario.scenario_id);
		try {
			const result = await executeReplayAttempt({
				mode: "authoring", run_id: fixture.runId, scenario_input: scenario,
				artifact_directory: fixture.artifacts, authority: fixture.authority, binding: fixture.binding,
			});
			const handoffPath = join(fixture.artifacts, "authoring-waiting-response.json");
			if (status === "succeeded") {
				expect(result, JSON.stringify({ code: "failure_code" in result ? result.failure_code : null, failures: result.causal_report.links.filter(link => link.status === "failed") })).toMatchObject({ status: "authoring_waiting_response", waiting: {
					coordinate: { channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 },
				} });
				const handoff = JSON.parse(readFileSync(handoffPath, "utf8"));
				expect(handoff.coordinate).toEqual({ channel_id: "captain", turn_ordinal: 2, call_ordinal: 1 });
				expect(handoff.actual_request.input.some((item: { text?: string }) => item.text?.includes("Flow"))).toBe(true);
			} else {
				expect(result.status).toBe("failed");
				expect(existsSync(handoffPath)).toBe(false);
			}
			const dbRoot = join(fixture.artifacts, "product-db");
			const db = new Database(join(dbRoot, readdirSync(dbRoot).find(name => name.endsWith(".sqlite"))!), { readonly: true });
			try {
				expect(db.query("SELECT status FROM flow_runs").all()).toEqual([{ status: "succeeded" }]);
				expect(db.query("SELECT DISTINCT channel FROM captain_flow_terminal_deliveries").all()).toEqual([{ channel: "notice_turn" }]);
				expect(db.query("SELECT COUNT(*) AS n FROM commands WHERE client_command_id='normalized_captain-prompt-02'").get()).toEqual({ n: 0 });
			} finally { db.close(); }
		} finally {
			await fixture.binding.stop_observation();
			await fixture.scope.finalize("succeeded", claimReplayResourceRuntimeQuiescenceAttestation(fixture.binding));
			rmSync(fixture.root, { recursive: true, force: true });
		}
	}, testTime(15_000));
});
