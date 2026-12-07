import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateLegacyConversation, migrateLegacyGraphSource, migrateLegacyScenario, migrateLegacyScenarioScript, type LegacyScriptRules } from "../../../tooling/replay/engine/legacyScenarioCompat";
import { runReplayMigration } from "../../../tooling/replay/commands/replayMigrate";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));
const wait = { kind: "flow.status", flow_run: { type: "flow_run", scope: "last_started", graph_binding_id: "graph-example" }, status: "waiting_input" } as const;
const target = { ref: { type: "pending_input", scope: "for_node", node: { type: "graph_node", scope: "named", graph_binding_id: "graph-example", name: "ask_1" } } } as const;
const rules: LegacyScriptRules = {
	wait_replacements: ["action", "restart"].map(scope => ({ scope: scope as "action" | "restart", source_id: scope === "action" ? "run" : "reopen", before: wait, after: { kind: "business_ref.available", reference: target.ref }, reason: "Wait for the exact retained questionnaire." })),
	continue_after_answer: [{ answer_action_id: "answer", restart_control_id: "reopen", expected_target: target, expected_wait: wait, continue_action_id: "continue", reason: "Answering the retained questionnaire leaves the reopened Flow paused; the user explicitly Continues." }],
};
const scenario = () => ({ scenario_id: "any-recording", actions: [
	{ action_id: "run", kind: "graph.run.start", wait_for: wait, timeout_ms: 900_000 },
	{ action_id: "answer", kind: "input.answer", target, wait_for: wait, payload: { answer: "yes" }, message_entry_id: "original-answer", timeout_ms: 900_000 },
], lifecycle_controls: [{ control_id: "reopen", kind: "server.restart", after_action_id: "run", wait_for: wait, timeout_ms: 120_000 }] });

describe("explicit recording format migration", () => {
	it("inserts an explicit Continue after the exact answer, preserves its payload and audits every change", () => {
		const original = JSON.stringify(scenario());
		expect(migrateLegacyScenarioScript(original)).toEqual({ scenario: original, edits: [] });
		const result = migrateLegacyScenarioScript(original, rules), migrated = JSON.parse(result.scenario);
		expect(result.edits).toHaveLength(4);
		expect(result.edits.every(edit => edit.reason.length > 0)).toBe(true);
		expect(migrated.actions[0].wait_for).toEqual({ kind: "business_ref.available", reference: target.ref });
		expect(migrated.lifecycle_controls[0].wait_for).toEqual(migrated.actions[0].wait_for);
		expect(migrated.actions[1]).toEqual({ ...scenario().actions[1], wait_for: { kind: "command.result", status: "completed" } });
		expect(migrated.actions[2]).toEqual({ action_id: "continue", kind: "flow.resume", target: { ref: wait.flow_run }, payload: {}, wait_for: wait, timeout_ms: 900_000 });
		expect(migrateLegacyScenarioScript(result.scenario, rules)).toEqual({ scenario: result.scenario, edits: [] });
	});
	it.each(["target", "wait", "restart", "missing_restart_source", "duplicate_answer", "conflicting_continue"])("rejects a conflicting %s without silently changing targets", kind => {
		const source = scenario() as unknown as { actions: Record<string, unknown>[]; lifecycle_controls: Record<string, unknown>[] };
		if (kind === "target") source.actions[1]!.target = { ref: { ...target.ref, node: { ...target.ref.node, name: "wrong_1" } } };
		if (kind === "wait") source.actions[1]!.wait_for = { kind: "none" };
		if (kind === "restart") source.lifecycle_controls = [];
		if (kind === "missing_restart_source") source.lifecycle_controls[0]!.after_action_id = "missing";
		if (kind === "duplicate_answer") source.actions.push(source.actions[1]!);
		if (kind === "conflicting_continue") source.actions.push({ action_id: "continue", kind: "flow.resume", target: { ref: { ...wait.flow_run, graph_binding_id: "wrong" } } });
		expect(() => migrateLegacyScenarioScript(JSON.stringify(source), rules)).toThrow();
	});
	it("rejects a stale or duplicate wait rule and supports an already migrated intermediate script", () => {
		const original = JSON.stringify(scenario());
		expect(() => migrateLegacyScenarioScript(original, { wait_replacements: [rules.wait_replacements![0]!, rules.wait_replacements![0]!] })).toThrow("one explicit");
		expect(() => migrateLegacyScenarioScript(original, { wait_replacements: [{ ...rules.wait_replacements![0]!, before: { kind: "none" } }] })).toThrow("precondition");
		const intermediate = migrateLegacyScenarioScript(original, { wait_replacements: rules.wait_replacements });
		expect(migrateLegacyScenarioScript(intermediate.scenario, rules).scenario).toBe(migrateLegacyScenarioScript(original, rules).scenario);
	});
	it("renames only actual TypeScriptNode YAML keys including templates, retaining code and prose", () => {
		const source = 'name: untouched source\nnodes:\n  run_1:\n    kind: TypeScriptNode\n    source: |\n      const source = "source: keep";\n      return source;\n  ai_1:\n    kind: AINode\n    initial_prompt: "source: keep"\ntemplates:\n  reusable:\n    nodes:\n      run_2: {kind: TypeScriptNode, source: "return 2;"}\n';
		const result = migrateLegacyGraphSource(source);
		expect(result.edits.map(edit => edit.node)).toEqual(["nodes.run_1", "templates.reusable.nodes.run_2"]);
		expect(result.source).toBe(source.replace("    source: |", "    code: |").replace('source: "return 2;"', 'code: "return 2;"'));
		expect(migrateLegacyGraphSource(result.source)).toEqual({ source: result.source, edits: [] });
		expect(() => migrateLegacyGraphSource('nodes:\n  run_1: {kind: TypeScriptNode, source: old, code: new}\n')).toThrow("Ambiguous");
		expect(() => migrateLegacyGraphSource('nodes: [')).toThrow("invalid");
	});
	it("keeps both captured and projected calls consistent and preserves every untouched JSONL line", () => {
		const call = { tool_call_id: "create", tool_id: "tool:graph.create", arguments_json: { source: 'nodes:\n  run_1: {kind: TypeScriptNode, source: "return 2;"}\n' } };
		const entry = { kind: "model_response", entry_id: "create-response", content: null, tool_calls: [call], captured_response: { tool_calls: [call], reasoning: "keep" } };
		const unchanged = '{ "kind": "message", "content": "source: keep" }';
		const result = migrateLegacyConversation(`${unchanged}\n${JSON.stringify(entry)}\n`);
		expect(result.conversation.split("\n")[0]).toBe(unchanged);
		const migrated = JSON.parse(result.conversation.split("\n")[1]!);
		expect(migrated.tool_calls).toEqual(migrated.captured_response.tool_calls);
		expect(migrated.captured_response.reasoning).toBe("keep");
		expect(result.edits).toHaveLength(1);
		expect(migrateLegacyConversation(result.conversation)).toEqual({ conversation: result.conversation, edits: [] });
	});
	it("writes a fresh two-file copy and returns the audit outside that directory", () => {
		const root = mkdtempSync(join(tmpdir(), "nimblings-task77-migrate-")); roots.push(root);
		const input = join(root, "original"), output = join(root, "copy"); mkdirSync(input);
		const source = JSON.stringify(scenario()); writeFileSync(join(input, "scenario.json"), source); writeFileSync(join(input, "conversation.jsonl"), "");
		const audit = migrateLegacyScenario(input, output, rules);
		expect(audit.script_edits).toHaveLength(4);
		expect(readFileSync(join(input, "scenario.json"), "utf8")).toBe(source);
		expect(readdirSync(output).sort()).toEqual(["conversation.jsonl", "scenario.json"]);
		expect(() => migrateLegacyScenario(input, input)).toThrow("fresh separate");
		expect(() => migrateLegacyScenario(input, join(input, "nested"))).toThrow("fresh separate");
		expect(() => migrateLegacyScenario(input, output)).toThrow("fresh separate");
		const rulePath = join(root, "rules.json"), auditPath = join(root, "audit.json"), cliOutput = join(root, "cli-copy");
		writeFileSync(rulePath, JSON.stringify(rules));
		expect(() => runReplayMigration([input, cliOutput, rulePath, join(cliOutput, "audit.json")])).toThrow("outside");
		runReplayMigration([input, cliOutput, rulePath, auditPath]);
		expect(readdirSync(cliOutput).sort()).toEqual(["conversation.jsonl", "scenario.json"]);
		expect(JSON.parse(readFileSync(auditPath, "utf8")).script_edits).toHaveLength(4);
	});
});
