import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Judges one `run.ts --hold-children` run: delegated Agents never return, so everything the first
 * conversation started happened before any result came back. The run's Captain calls are classified:
 * - no_spawn: Captain delegated nothing;
 * - batch: the first reply that delegates starts two or more Agents;
 * - notify_first: the first delegation does not wait, so Captain could start the rest later (count kept);
 * - wait_single: the first delegation is one waiting Agent, so Captain is blocked and nothing else starts.
 * A dependent part is one whose spawn prompt names a path listed in `dependent`; spawning it while the
 * `prerequisite` file was never written by Captain is reported as early_dependent.
 */
export type SpawnRunVerdict = {
	category: "no_spawn" | "batch" | "notify_first" | "wait_single";
	spawns: Array<{ call: number; mode: string; prompt: string }>;
	captain_calls: number;
	early_dependent: boolean;
	/** Agents started before Captain first blocks: every spawn up to and including the first waiting one. */
	started_before_block: number;
};

type Call = { model_call_id?: string; response?: { tool_calls?: Array<{ tool_id: string; arguments_json: unknown }> } };

export function judgeSpawnRun(dir: string, rule: { dependent?: string[]; prerequisite?: string } = {}): SpawnRunVerdict {
	const ordinals = readdirSync(dir)
		.flatMap((name) => /^call-(\d+)\.json$/.exec(name)?.[1] ?? [])
		.map(Number)
		.sort((a, b) => a - b);
	const spawns: SpawnRunVerdict["spawns"] = [];
	let category: SpawnRunVerdict["category"] | undefined;
	let captainCalls = 0;
	let prerequisiteWritten = false;
	let earlyDependent = false;
	for (const ordinal of ordinals) {
		const call = JSON.parse(readFileSync(join(dir, `call-${ordinal}.json`), "utf8")) as Call;
		if (!call.model_call_id?.startsWith("model_call_for_captain")) continue;
		captainCalls += 1;
		const calls = call.response?.tool_calls ?? [];
		const here = calls.filter((item) => item.tool_id === "tool:agent.spawn");
		for (const item of here) {
			const args = (item.arguments_json ?? {}) as { mode?: string; prompt?: string };
			const prompt = args.prompt ?? "";
			spawns.push({ call: ordinal, mode: args.mode === "background" ? "background" : "foreground", prompt: prompt.slice(0, 160) });
			if (rule.dependent?.some((path) => prompt.includes(path)) && rule.prerequisite && !prerequisiteWritten)
				earlyDependent = true;
		}
		if (here.length && category === undefined)
			category = here.length >= 2 ? "batch" : spawns[0]?.mode === "background" ? "notify_first" : "wait_single";
		// Captain's own writes count; a delegated Agent never writes here, since it never runs.
		for (const item of calls)
			if (rule.prerequisite && item.tool_id === "tool:file.write" && JSON.stringify(item.arguments_json).includes(rule.prerequisite))
				prerequisiteWritten = true;
	}
	// Spawns in the same reply as the first waiting one start together with it.
	const blockingCall = spawns.find((spawn) => spawn.mode !== "background")?.call;
	const startedBeforeBlock = blockingCall === undefined ? spawns.length : spawns.filter((spawn) => spawn.call <= blockingCall).length;
	return { category: category ?? "no_spawn", spawns, captain_calls: captainCalls, early_dependent: earlyDependent, started_before_block: startedBeforeBlock };
}

if (import.meta.main) {
	const [dir, dependent, prerequisite] = process.argv.slice(2);
	if (!dir || !existsSync(dir)) throw new Error("Usage: spawn-run.ts RUN_DIR [dependent,paths prerequisite]");
	console.log(JSON.stringify(judgeSpawnRun(dir, { dependent: dependent?.split(","), prerequisite })));
}
