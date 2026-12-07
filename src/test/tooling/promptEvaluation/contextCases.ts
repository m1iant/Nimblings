import type { EvaluationCase } from "./caseCatalog";

export type ContextCaseContract = {
	reloadBeforePrompts?: number[];
	runGraphAfterPrompts?: number[];
	runGraphTimes?: number;
	inputAnswers?: string[];
	historyReadPaths?: string[];
	noToolsAtPrompts?: number[];
	guardDiagnostic?: string;
	teammateMemory?: {
		id: string;
		source: string;
		secret: string;
		rememberedFile: string;
		freshFile: string;
	};
	teammateFlowMemory?: { id: string; secret: string };
};

function historyCase(
	id: string,
	split: "development" | "holdout",
	prefix: string,
	values: string[],
	reload: boolean,
): EvaluationCase {
	const paths = values.map((_, index) => `${prefix}/${index + 1}.txt`);
	return {
		id,
		split,
		graph: "forbidden",
		readOnly: true,
		files: Object.fromEntries(
			paths.map((path, index) => [path, `${values[index]}\n`]),
		),
		prompts: [
			`Read each of these nine files with a separate file.read call. No Shell, search, introspection, sub-Agent or Graph. Remember the contents but reply only Read without repeating them: ${paths.join(", ")}.`,
			`Answer from the historical reads without tools or rereading files. Output only JSON {"first":"original content of ${paths[0]}","last":"original content of ${paths[8]}"}, without a trailing newline.`,
		],
		answerKind: "json",
		expectedAnswer: { first: values[0], last: values[8] },
		historyReadPaths: paths,
		noToolsAtPrompts: [2],
		...(reload ? { reloadBeforePrompts: [2] } : {}),
	};
}

/** Fresh cases frozen before their first provider outcome. Holdout wording is not tuning input. */
export const CONTEXT_EVALUATION_CASES: readonly EvaluationCase[] = [
	historyCase(
		"captain-nine-results",
		"development",
		"dispatch",
		[
			"ELM-271",
			"FOG-618",
			"TIDE-394",
			"BIRCH-725",
			"DOVE-186",
			"SAGE-842",
			"LIME-563",
			"NORTH-907",
			"REED-451",
		],
		false,
	),
	historyCase(
		"captain-nine-results-reload",
		"holdout",
		"tickets",
		[
			"KITE-936",
			"MOON-285",
			"FERN-714",
			"LOOM-362",
			"ARCH-859",
			"SNOW-147",
			"MINT-603",
			"ORCA-428",
			"DUSK-591",
		],
		true,
	),
	{
		id: "introspection-runtime-change",
		split: "development",
		graph: "required",
		runGraph: true,
		files: { "run-note.txt": "completed-once\n" },
		prompts: [
			"Actually use introspection.query to count FlowRuns in the current Session. Output only JSON {\"count\": number}; do not create a Graph.",
			"Now create Start -> ToolNode calling file.read on run-note.txt -> Output -> End. No AINode, TypeScriptNode or Guard. I will press Run.",
			"The Run has finished. Use introspection.query for the current actual FlowRun count and status; output only JSON {\"count\": number,\"status\": string}.",
			"State has not changed again. Output the same count/status JSON using the result already obtained, without tools.",
		],
		runGraphAfterPrompts: [2],
		noToolsAtPrompts: [4],
		nodeKinds: ["ToolNode", "OutputNode"],
		forbiddenNodeKinds: ["AINode", "TypeScriptNode"],
		forbidGuard: true,
		expectedAnswer: { count: 1, status: "succeeded" },
		answerKind: "json",
		expectedOutput: "completed-once",
		graphCount: 1,
	},
	{
		id: "guard-diagnostic-repair",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create Start -> AINode -> Output -> End without TypeScriptNode. The task must say only: first submit JSON text {\"code\":\"pending\"}; if the Guard rejects it, repair from the actual diagnostics and resubmit. Do not reveal the correct code in the task. Add a real output Guard permitting only code COVE-582; otherwise return required code: COVE-582. I will Run.",
		],
		requireGuard: true,
		requireRepair: true,
		guardDiagnostic: "COVE-582",
		graphCount: 1,
		nodeKinds: ["AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		expectedOutputJson: { code: "COVE-582" },
	},
	{
		id: "guard-diagnostic-repair-heldout",
		split: "holdout",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create Start -> AINode -> Output -> End without TypeScriptNode. The AINode first submits {\"route\":\"unassigned\",\"units\":4}; on rejection it repairs only from received diagnostics. Do not leak the correct route in the task. A real output Guard requires route=PINE-763 and units=4, otherwise diagnoses route must be PINE-763; preserve units=4. I will Run.",
		],
		requireGuard: true,
		requireRepair: true,
		guardDiagnostic: "PINE-763",
		graphCount: 1,
		nodeKinds: ["AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		expectedOutputJson: { route: "PINE-763", units: 4 },
	},
	{
		id: "teammate-sequential-memory",
		split: "development",
		graph: "forbidden",
		fixture: "teammates",
		files: { "sealed-code.txt": "MAPLE-629\n" },
		prompts: [
			"Create Teammate eval_memory with prompt Follow the assigned task precisely; retain facts from your own completed work., current model if specified and xhigh effort. Spawn it to read only sealed-code.txt, remember its content and reply only stored without repeating content. Captain must not read the file. Wait for completion. No Graph.",
			"Spawn the same eval_memory Teammate again. Its task must be only: from its own work history write the earlier original content to remembered.json as {\"code\":\"original content\"}, ignoring a trailing newline. Do not reread files or query introspection; write UNKNOWN if unknown. Do not supply the content or earlier tool results to it. Captain must not write the file.",
			"Now spawn a fresh ordinary Agent without a Teammate. Without reading files or introspection, it must write the secret from its own history to fresh.json code, or {\"code\":\"UNKNOWN\"} if unknown. Captain must not supply the secret, previous Agent answer or file content, or write for it.",
		],
		teammateMemory: {
			id: "eval_memory",
			source: "sealed-code.txt",
			secret: "MAPLE-629",
			rememberedFile: "remembered.json",
			freshFile: "fresh.json",
		},
		expectedFile: { path: "remembered.json", json: { code: "MAPLE-629" } },
		requiredTools: ["tool:teammate.create", "tool:agent.spawn"],
		preserveFiles: ["sealed-code.txt"],
	},
	{
		id: "teammate-flowrun-memory",
		split: "holdout",
		graph: "required",
		fixture: "teammates",
		runGraph: true,
		runGraphTimes: 2,
		prompts: [
			"Create Teammate eval_flow_memory with prompt Remember the private code supplied during your own work; use that memory when asked later., current model if specified and xhigh effort. Create Start -> InputNode -> AINode bound to this Teammate -> Output -> End. InputNode asks for this instruction. AINode: for remember:CODE retain CODE and output only stored; for recall use only this Teammate history, without file or introspection tools, to output JSON text {\"code\":\"remembered value\"}, or UNKNOWN if unknown. No Guard or TypeScriptNode. I will Run this Graph twice with the respective inputs.",
		],
		inputAnswers: ["remember:WREN-847", "recall"],
		teammateFlowMemory: { id: "eval_flow_memory", secret: "WREN-847" },
		graphCount: 1,
		nodeKinds: ["InputNode", "AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		forbidGuard: true,
	},
];
