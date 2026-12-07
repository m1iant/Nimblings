/** Explicit, audited input conversion; never called implicitly by Replay. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { isMap, isScalar, parseDocument } from "yaml";
import { stableJson } from "../../../../storage";
import type { ScenarioDefinition } from "./scenarioInput";
import type { WebUIAction } from "../webuiActionSchema";

export type LegacyFormatEdit = Readonly<{
	entry_id: string; tool_call_id: string; node: string; line: number; before: string; after: string;
}>;
type Wait = WebUIAction["wait_for"];
export type LegacyScriptRules = Readonly<{
	wait_replacements?: readonly Readonly<{
		scope: "action" | "restart"; source_id: string; before: Wait; after: Wait; reason: string;
	}>[];
	continue_after_answer?: readonly Readonly<{
		answer_action_id: string; restart_control_id: string;
		expected_target: WebUIAction["target"]; expected_wait: Extract<Wait, { kind: "flow.status" }>;
		continue_action_id: string; reason: string;
	}>[];
}>;
export type LegacyScriptEdit = Readonly<{
	category: "script_compatibility"; path: string; source_id: string; reason: string;
	before: unknown; after: unknown;
}>;
const equal = (a: unknown, b: unknown) => a === undefined || b === undefined ? a === b : stableJson(JSON.parse(JSON.stringify(a))) === stableJson(JSON.parse(JSON.stringify(b)));

/** Scenario-specific selectors belong in explicit rule data, not the mechanism. */
export function migrateLegacyScenarioScript(source: string, rules: LegacyScriptRules = {}): Readonly<{ scenario: string; edits: readonly LegacyScriptEdit[] }> {
	const script = JSON.parse(source) as ScenarioDefinition;
	const edits: LegacyScriptEdit[] = [];
	const actions = [...script.actions];
	const lifecycleControls = [...script.lifecycle_controls];
	const applied = new Set<string>();
	for (const rule of rules.wait_replacements ?? []) {
		const key = `${rule.scope}/${rule.source_id}`;
		if (!rule.reason.trim() || applied.has(key)) throw new Error("Wait migration needs one explicit reason/rule per source.");
		applied.add(key);
		const candidates = rule.scope === "action" ? actions.map((value, index) => ({ value, index, id: value.action_id })) : lifecycleControls.map((value, index) => ({ value, index, id: value.control_id }));
		const matches = candidates.filter(value => value.id === rule.source_id);
		if (matches.length !== 1) throw new Error("Wait migration source is missing or ambiguous.");
		const { value, index } = matches[0]!;
		if (equal(value.wait_for, rule.after)) continue;
		if (!equal(value.wait_for, rule.before)) throw new Error("Wait migration precondition mismatch.");
		edits.push({ category: "script_compatibility", path: `${rule.scope === "action" ? "actions" : "lifecycle_controls"}[${index}].wait_for`, source_id: rule.source_id, reason: rule.reason, before: rule.before, after: rule.after });
		if (rule.scope === "action") actions[index] = { ...actions[index]!, wait_for: rule.after };
		else lifecycleControls[index] = { ...lifecycleControls[index]!, wait_for: rule.after };
	}
	for (const rule of rules.continue_after_answer ?? []) {
		if (!rule.reason.trim() || applied.has(`continue/${rule.answer_action_id}`)) throw new Error("Continue migration needs one explicit reason/rule per answer.");
		applied.add(`continue/${rule.answer_action_id}`);
		const indexes = actions.flatMap((action, index) => action.action_id === rule.answer_action_id ? [index] : []);
		const restart = lifecycleControls.filter(control => control.control_id === rule.restart_control_id && control.kind === "server.restart");
		const restartSource = restart.length === 1 ? actions.findIndex(action => action.action_id === restart[0]!.after_action_id) : -1;
		if (indexes.length !== 1 || restart.length !== 1 || restartSource < 0 || restartSource >= indexes[0]!) throw new Error("Continue needs one preceding restart and exact answer source.");
		const index = indexes[0]!, answer = actions[index]!;
		if (answer.kind !== "input.answer" || !equal(answer.target, rule.expected_target)) throw new Error("Continue answer target mismatch.");
		const continued: WebUIAction = { action_id: rule.continue_action_id, kind: "flow.resume", target: { ref: rule.expected_wait.flow_run }, payload: {}, wait_for: rule.expected_wait, timeout_ms: answer.timeout_ms };
		const answered = { kind: "command.result", status: "completed" } as const;
		const existing = actions.filter(action => action.action_id === rule.continue_action_id);
		if (existing.length) {
			if (existing.length !== 1 || !equal(actions[index + 1], continued) || !equal(answer.wait_for, answered)) throw new Error("Continue conflicts with the explicit migration.");
			continue;
		}
		if (!equal(answer.wait_for, rule.expected_wait)) throw new Error("Continue answer wait precondition mismatch.");
		actions[index] = { ...answer, wait_for: answered };
		actions.splice(index + 1, 0, continued);
		edits.push({ category: "script_compatibility", path: `actions[${index}].wait_for`, source_id: rule.answer_action_id, reason: rule.reason, before: answer.wait_for, after: answered },
			{ category: "script_compatibility", path: `actions[${index + 1}]`, source_id: rule.continue_action_id, reason: rule.reason, before: null, after: continued });
	}
	return { scenario: edits.length ? `${JSON.stringify({ ...script, actions, lifecycle_controls: lifecycleControls }, null, 2)}\n` : source, edits };
}

/** Preserve every untouched JSONL line byte for byte; migrate only Graph YAML keys. */
export function migrateLegacyConversation(original: string) {
	const edits: LegacyFormatEdit[] = [];
	const conversation = original.split("\n").map(line => {
		if (!line.trim()) return line;
		const entry = JSON.parse(line);
		if (entry.kind !== "model_response") return line;
		let changed = false;
		for (const call of entry.tool_calls ?? []) {
			if (!["tool:graph.create", "tool:graph.update"].includes(call.tool_id) || typeof call.arguments_json?.source !== "string") continue;
			const migrated = migrateLegacyGraphSource(call.arguments_json.source);
			if (!migrated.edits.length) continue;
			if (entry.captured_response) {
				const captured = entry.captured_response.tool_calls.filter((candidate: { tool_call_id: string }) => candidate.tool_call_id === call.tool_call_id);
				if (captured.length !== 1 || captured[0].tool_id !== call.tool_id || !equal(captured[0].arguments_json, call.arguments_json)) throw new Error("Captured response projection mismatch before migration.");
				captured[0].arguments_json.source = migrated.source;
			}
			call.arguments_json.source = migrated.source;
			changed = true;
			for (const edit of migrated.edits) edits.push({ entry_id: entry.entry_id, tool_call_id: call.tool_call_id, ...edit });
		}
		return changed ? JSON.stringify(entry) : line;
	}).join("\n");
	return { conversation, edits };
}

/** Write a fresh two-file copy. The returned audit must be saved outside it. */
export function migrateLegacyScenario(inputDirectory: string, outputDirectory: string, rules: LegacyScriptRules = {}) {
	const input = resolve(inputDirectory), output = resolve(outputDirectory);
	if (input === output || output.startsWith(`${input}${sep}`) || input.startsWith(`${output}${sep}`) || existsSync(output)) throw new Error("Migration requires a fresh separate output directory.");
	const scenario = readFileSync(join(input, "scenario.json"), "utf8"), original = readFileSync(join(input, "conversation.jsonl"), "utf8");
	const script = migrateLegacyScenarioScript(scenario, rules), migrated = migrateLegacyConversation(original);
	mkdirSync(output, { recursive: true });
	writeFileSync(join(output, "scenario.json"), script.scenario);
	writeFileSync(join(output, "conversation.jsonl"), migrated.conversation);
	const hash = (text: string) => createHash("sha256").update(text).digest("hex");
	return { schema_version: 1, original_scenario_sha256: hash(scenario), scenario_sha256: hash(script.scenario), original_sha256: hash(original), migrated_sha256: hash(migrated.conversation), edits: migrated.edits, script_edits: script.edits };
}
/** Change only an actual TypeScriptNode YAML key, never source code or prose. */
export function migrateLegacyGraphSource(source: string): Readonly<{
	source: string;
	edits: readonly Omit<LegacyFormatEdit, "entry_id" | "tool_call_id">[];
}> {
	const doc = parseDocument(source, { uniqueKeys: true });
	if (doc.errors.length) throw new Error(`Legacy YAML is invalid: ${doc.errors[0]!.message}`);
	const replacements: { start: number; end: number; node: string }[] = [];
	const inspectNodes = (nodes: unknown, prefix: string) => {
		if (!isMap(nodes)) return;
		for (const pair of nodes.items) {
			if (!isScalar(pair.key) || !isMap(pair.value) || pair.value.get("kind") !== "TypeScriptNode") continue;
			const old = pair.value.items.find(item => isScalar(item.key) && item.key.value === "source");
			if (!old) continue;
			if (pair.value.has("code")) throw new Error(`Ambiguous source/code at ${prefix}${String(pair.key.value)}`);
			if (!isScalar(old.key) || !old.key.range) throw new Error("Legacy key has no source range.");
			replacements.push({ start: old.key.range[0], end: old.key.range[1], node: `${prefix}${String(pair.key.value)}` });
		}
	};
	inspectNodes(doc.get("nodes", true), "nodes.");
	const templates = doc.get("templates", true);
	if (isMap(templates)) for (const pair of templates.items) {
		if (isScalar(pair.key) && isMap(pair.value)) inspectNodes(pair.value.get("nodes", true), `templates.${String(pair.key.value)}.nodes.`);
	}
	let migrated = source;
	for (const edit of [...replacements].sort((a, b) => b.start - a.start)) {
		migrated = `${migrated.slice(0, edit.start)}code${migrated.slice(edit.end)}`;
	}
	return {
		source: migrated,
		edits: replacements.map(edit => ({ node: edit.node, line: source.slice(0, edit.start).split("\n").length, before: source.slice(edit.start, edit.end), after: "code" })),
	};
}
