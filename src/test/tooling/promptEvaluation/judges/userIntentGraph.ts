import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ModelResponse } from "../../../../model";
import type { ResendVerdict } from "../resend";

/**
 * Judges what Captain wrote for others in one run against the user's own request: every string in its
 * graph.create / graph.update / teammate.create arguments (node tasks, commands, code, Teammate
 * definitions), checked with a per-case list. `keep` patterns are the user's conditions that must still
 * be there; `add` patterns are things the user did not ask for. Prohibition sentences and timeout_ms
 * fields are counted for every case, minus those in the user's message.
 */
export type UserIntentCheck = {
	keep: Array<{ name: string; pattern: string }>;
	add: Array<{ name: string; pattern: string }>;
	/** Commands that run the project's check, to count how often it runs (e.g. "unittest"). */
	check_command?: string;
	user_message: string;
};

export type UserIntentVerdict = {
	graph_calls: number;
	kept: string[];
	missing: string[];
	added: Record<string, number>;
	prohibitions: number;
	timeouts: number;
	check_runs: number;
	texts: number;
};

const PROHIBITION = /\u4e0d\u5f97|\u7981\u6b62|\u4e25\u7981|\u5207\u52ff|\u4e0d\u51c6|\u4e0d\u8bb8|\u4e0d\u53ef\u4ee5|\u4e0d\u80fd|\u4e0d\u8981|must not|never\b|do not\b|don't\b|may not\b|cannot\b/giu;

type Call = { model_call_id?: string; response?: { tool_calls?: Array<{ tool_id: string; arguments_json: unknown }> } };

function strings(value: unknown, key: string, out: Array<{ key: string; text: string }>): void {
	if (typeof value === "string") out.push({ key, text: value });
	else if (Array.isArray(value)) for (const item of value) strings(item, key, out);
	else if (value && typeof value === "object")
		for (const [name, item] of Object.entries(value)) strings(item, name, out);
}

function count(pattern: RegExp, text: string): number {
	return [...text.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))].length;
}

const AUTHORING_TOOLS = ["tool:graph.create", "tool:graph.update", "tool:teammate.create", "tool:teammate.update"];

/** Captain's model calls in a run directory, in order. */
export function judgeUserIntentRun(dir: string, check: UserIntentCheck): UserIntentVerdict {
	const ordinals = readdirSync(dir)
		.flatMap((name) => /^call-(\d+)\.json$/.exec(name)?.[1] ?? [])
		.map(Number)
		.sort((a, b) => a - b);
	const tools = ordinals.flatMap((ordinal) => {
		const call = JSON.parse(readFileSync(join(dir, `call-${ordinal}.json`), "utf8")) as Call;
		return call.model_call_id?.startsWith("model_call_for_captain") ? (call.response?.tool_calls ?? []) : [];
	});
	return judgeUserIntentCalls(tools, check);
}

export function judgeUserIntentCalls(tools: ReadonlyArray<{ tool_id: string; arguments_json: unknown }>, check: UserIntentCheck): UserIntentVerdict {
	const texts: Array<{ key: string; text: string }> = [];
	let graphCalls = 0;
	let timeouts = 0;
	for (const tool of tools) {
		if (!AUTHORING_TOOLS.includes(tool.tool_id)) continue;
		if (tool.tool_id.startsWith("tool:graph.")) graphCalls += 1;
		strings(tool.arguments_json, "", texts);
		timeouts += count(/"timeout_ms"\s*:/g, JSON.stringify(tool.arguments_json));
	}
	const all = texts.map((entry) => entry.text).join("\n");
	const kept = check.keep.filter((item) => new RegExp(item.pattern, "iu").test(all)).map((item) => item.name);
	const added = Object.fromEntries(check.add.map((item) => [item.name, count(new RegExp(item.pattern, "giu"), all)]));
	const userProhibitions = count(PROHIBITION, check.user_message);
	const checkRuns = check.check_command
		? texts.filter((entry) => entry.key === "command" && entry.text.includes(check.check_command as string)).length
		: 0;
	return {
		graph_calls: graphCalls,
		kept,
		missing: check.keep.map((item) => item.name).filter((name) => !kept.includes(name)),
		added,
		prohibitions: Math.max(0, count(PROHIBITION, all) - userProhibitions),
		timeouts,
		check_runs: checkRuns,
		texts: texts.length,
	};
}

/**
 * resend.ts judge: the check list comes from USER_INTENT_CHECK (a path). Passes when the reply writes a
 * Graph that keeps every listed user condition and adds none of the listed things; a reply without a
 * Graph fails as "no_graph" so it can be counted apart.
 */
export function judge(response: ModelResponse): ResendVerdict {
	const path = process.env.USER_INTENT_CHECK;
	if (!path) throw new Error("USER_INTENT_CHECK is not set.");
	const verdict = judgeUserIntentCalls(response.tool_calls ?? [], JSON.parse(readFileSync(path, "utf8")) as UserIntentCheck);
	if (!verdict.graph_calls) return { pass: false, reason: "no_graph" };
	const added = Object.entries(verdict.added).filter(([, n]) => n > 0).map(([name, n]) => `${name}:${n}`);
	const reason = [`missing:${verdict.missing.join("|") || "-"}`, `added:${added.join("|") || "-"}`, `prohibitions:${verdict.prohibitions}`].join(" ");
	return { pass: verdict.missing.length === 0 && added.length === 0, reason };
}

if (import.meta.main) {
	const [dir, checkPath] = process.argv.slice(2);
	if (!dir || !checkPath || !existsSync(dir)) throw new Error("Usage: user-intent-graph.ts RUN_DIR CHECK_JSON");
	console.log(JSON.stringify(judgeUserIntentRun(dir, JSON.parse(readFileSync(checkPath, "utf8")) as UserIntentCheck)));
}
