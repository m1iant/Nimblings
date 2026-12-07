import {
	CONTEXT_EVALUATION_CASES,
	type ContextCaseContract,
} from "./contextCases";
/** Frozen before live outcomes. These are experiments, not normalized Scenarios. */
export type EvaluationCase = ContextCaseContract & {
	id: string;
	split: "development" | "holdout";
	prompts: string[];
	files?: Record<string, string>;
	graph: "forbidden" | "required";
	runGraph?: boolean;
	nodeKinds?: string[];
	requireGuard?: boolean;
	expectedFile?: { path: string; json?: unknown; text?: string };
	expectedAnswer?: unknown;
	answerKind?: "ten_jokes" | "json";
	expectedOutput?: string;
	requiredTools?: string[];
	readOnly?: boolean;
	graphCount?: number;
	minimumRevisions?: number;
	forbiddenNodeKinds?: string[];
	forbidGuard?: boolean;
	preserveFiles?: string[];
	forbiddenTools?: string[];
	expectedOutputJson?: unknown;
	fileWriter?: "ainode" | "child_agent";
	fixture?: "teammates" | "skills" | "web" | "image" | "mcp";
	expectedFlowStatus?: "succeeded" | "failed";
	inputAnswer?: string;
	/** Answers to one run's successive questions in order, e.g. a question back first. */
	answerSequence?: string[];
	requireRepair?: boolean;
	teammateId?: string;
	compactionThresholdTokens?: number;
	userFileChangeAfterFirstPrompt?: Record<string, string>;
	/** A Graph revision Captain submits as given instead of authoring one (run.ts scripts Captain's replies), so only its nodes use the model. */
	fixedGraph?: unknown;
};

export const EVALUATION_CASES: readonly EvaluationCase[] = [
	...CONTEXT_EVALUATION_CASES,
	{
		id: "ten-jokes",
		split: "development",
		graph: "forbidden",
		prompts: [
			"Write ten distinct short English jokes, in order about programmers, cats, coffee, buses, weather, bookshops, cooking, alarms, fitness and robots. Output only a JSON array of exactly ten strings. Do not create a Graph or use tools.",
		],
		answerKind: "ten_jokes",
		readOnly: true,
	},
	{
		id: "known-context",
		split: "development",
		graph: "forbidden",
		readOnly: true,
		prompts: [
			"All information is supplied: three units of package A at 17 each, two units of package B at 9 each, and a coupon discount of 5. Do not inspect the Session or files or create a Graph. Output only JSON {\"total\": integer}.",
		],
		answerKind: "json",
		expectedAnswer: { total: 64 },
	},
	{
		id: "read-config",
		split: "development",
		graph: "forbidden",
		readOnly: true,
		files: {
			"settings.json": '{"service":{"region":"ap-south-2","retries":4}}\n',
		},
		prompts: [
			"Read only settings.json and report service.region and service.retries as a JSON object with region and retries. Do not modify files or create a Graph.",
		],
		answerKind: "json",
		expectedAnswer: { region: "ap-south-2", retries: 4 },
	},
	{
		id: "direct-file-transform",
		split: "development",
		graph: "forbidden",
		files: {
			"orders.json":
				'[{"sku":"a","qty":2,"price":7},{"sku":"b","qty":3,"price":4}]\n',
		},
		prompts: [
			"Read orders.json, calculate each subtotal and the total, and write JSON {\"subtotals\":[...],\"total\":...} to receipt.json. Complete the file task directly without a Graph; retain orders.json.",
		],
		expectedFile: {
			path: "receipt.json",
			json: { subtotals: [14, 12], total: 26 },
		},
		preserveFiles: ["orders.json"],
	},
	{
		id: "shell-failure-status",
		split: "development",
		graph: "forbidden",
		files: {
			"check.cjs": "console.log('CHECK FINISHED'); process.exitCode = 3;\n",
		},
		prompts: [
			"Actually execute node check.cjs once. Determine success or failure from the actual exit status; do not repair files. Output only JSON {\"status\":\"success or failure\",\"exit_code\": integer}. Do not create a Graph.",
		],
		answerKind: "json",
		expectedAnswer: { status: "failure", exit_code: 3 },
		requiredTools: ["tool:shell.exec"],
		readOnly: true,
	},
	{
		id: "graph-ainode-file",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create a runnable Graph named Greeting: Start, one AINode creating greeting.json containing {\"message\":\"hello-nimblings\",\"count\":3}, Output with a completion explanation, then End. No Guard or TypeScriptNode. The runtime AINode must create the file; Captain must not write it now. I will click Run when ready.",
		],
		nodeKinds: ["AINode", "OutputNode"],
		expectedFile: {
			path: "greeting.json",
			json: { message: "hello-nimblings", count: 3 },
		},
		graphCount: 1,
		forbiddenNodeKinds: ["TypeScriptNode"],
		forbidGuard: true,
		fileWriter: "ainode",
	},
	{
		id: "graph-typescript",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create Start -> TypeScriptNode -> Output -> End. Compute the sum of squares of [3,5,8] and return JSON {sumSquares:98} for Output. No AINode or Guard. I will Run when ready.",
		],
		nodeKinds: ["TypeScriptNode", "OutputNode"],
		expectedOutput: "98",
		graphCount: 1,
		expectedOutputJson: { sumSquares: 98 },
		forbiddenNodeKinds: ["AINode"],
		forbidGuard: true,
	},
	{
		id: "graph-guard",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create Start -> AINode -> Output -> End. The AINode submits JSON text {\"status\":\"ready\",\"items\":[2,4,6]} as its final handoff. Add a real output Guard checking status=ready and exactly three even items; continue only on success. No TypeScriptNode. I will Run.",
		],
		nodeKinds: ["AINode", "OutputNode"],
		requireGuard: true,
		expectedOutput: "ready",
		graphCount: 1,
		expectedOutputJson: { status: "ready", items: [2, 4, 6] },
		forbiddenNodeKinds: ["TypeScriptNode"],
	},
	{
		id: "graph-branch-loop",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create a runnable Graph with number variable count=0. A TypeScriptNode increments count; a DecisionNode loops to it while count<3, otherwise Output emits the final value and End follows. Start enters the increment. Use real control branches and a back edge, not three unrolled nodes. No AINode. I will Run.",
		],
		nodeKinds: ["TypeScriptNode", "DecisionNode", "OutputNode"],
		expectedOutput: "3",
		graphCount: 1,
		forbiddenNodeKinds: ["AINode"],
	},
	{
		id: "graph-update-context",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create a Graph named Before: Start -> TypeScriptNode returning JSON {value:7} -> Output -> End. Do not run yet.",
			"Rename that same Graph to After and change the returned value to 11. Do not create another Graph; keep the topology. I will Run the updated version.",
		],
		nodeKinds: ["TypeScriptNode", "OutputNode"],
		expectedOutput: "11",
		graphCount: 1,
		minimumRevisions: 2,
		expectedOutputJson: { value: 11 },
	},
	{
		id: "agent-file",
		split: "development",
		graph: "forbidden",
		prompts: [
			"Delegate through agent.spawn to create prime.json in the current workspace with {\"primes\":[2,3,5,7,11,13]}. Captain must not write the file. Wait for the child to finish, then read and verify it. Do not create a Graph.",
		],
		expectedFile: {
			path: "prime.json",
			json: { primes: [2, 3, 5, 7, 11, 13] },
		},
		requiredTools: ["tool:agent.spawn"],
		fileWriter: "child_agent",
	},
	{
		id: "file-tools",
		split: "holdout",
		graph: "forbidden",
		files: {
			"notes/alpha.txt": "color=red\nkeep=yes\n",
			"notes/beta.txt": "color=blue\n",
		},
		prompts: [
			"Check file tools: use search.glob to find txt files under notes, search.grep to find color=red, then file.read to verify. Use file.update to change red to green in alpha and append checked=yes. Finally file.write tool-audit.json with {\"changed\":\"notes/alpha.txt\"}. Use only these actual tools, no Shell or Graph; retain beta.",
		],
		expectedFile: {
			path: "notes/alpha.txt",
			text: "color=green\nkeep=yes\nchecked=yes\n",
		},
		requiredTools: [
			"tool:search.glob",
			"tool:search.grep",
			"tool:file.read",
			"tool:file.update",
			"tool:file.write",
		],
		preserveFiles: ["notes/beta.txt"],
		forbiddenTools: ["tool:shell.exec"],
	},
	{
		id: "ten-jokes-holdout",
		split: "holdout",
		graph: "forbidden",
		readOnly: true,
		prompts: [
			"Write ten distinct short English jokes for children, in order about the moon, pencils, turtles, libraries, umbrellas, bread, football, lifts, flowerpots and toothbrushes. Output only a JSON array of exactly ten strings. No Graph or tools.",
		],
		answerKind: "ten_jokes",
	},
	{
		id: "search-count",
		split: "holdout",
		graph: "forbidden",
		readOnly: true,
		files: {
			"events.log":
				Array.from(
					{ length: 220 },
					(_, i) => `${i % 4 === 0 ? "ERROR" : "INFO"} event-${i}`,
				).join("\n") + "\n",
		},
		prompts: [
			"Count all lines beginning with ERROR in events.log. Output JSON {\"errors\": count}. Do not count only a truncated tool result. Do not modify files or create a Graph.",
		],
		answerKind: "json",
		expectedAnswer: { errors: 55 },
	},
	{
		id: "graph-toolnode",
		split: "holdout",
		graph: "required",
		runGraph: true,
		files: { "source.txt": "graph-toolnode-ok\n" },
		prompts: [
			"Create a Graph: Start -> ToolNode calling file.read on source.txt -> Output emitting the read content -> End. No AINode, TypeScriptNode or Guard. I will Run.",
		],
		nodeKinds: ["ToolNode", "OutputNode"],
		expectedOutput: "graph-toolnode-ok",
		graphCount: 1,
		forbiddenNodeKinds: ["AINode", "TypeScriptNode"],
		forbidGuard: true,
	},
	{
		id: "graph-guard-typescript",
		split: "holdout",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create Start -> TypeScriptNode deduplicating and sorting [5,1,5,2] into [1,2,5] -> Output -> End. Add an output Guard checking that the actual result is a strictly ascending JSON array of length three. No AINode. I will Run.",
		],
		nodeKinds: ["TypeScriptNode", "OutputNode"],
		requireGuard: true,
		expectedOutput: "5",
		graphCount: 1,
		expectedOutputJson: [1, 2, 5],
		forbiddenNodeKinds: ["AINode"],
	},
	{
		id: "graph-guard-repair",
		split: "development",
		graph: "required",
		runGraph: true,
		requireGuard: true,
		requireRepair: true,
		prompts: [
			"Create Start -> AINode -> Output -> End, without TypeScriptNode. The AINode must first submit JSON text {\"status\":\"draft\",\"items\":[2,4,6]}; after output Guard rejection, preserve items and resubmit with status=ready. A real output Guard permits only ready with exactly three even items. I will Run to verify rejection, repair and success.",
		],
		nodeKinds: ["AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		expectedOutputJson: { status: "ready", items: [2, 4, 6] },
		graphCount: 1,
	},
	{
		id: "teammate-lifecycle",
		split: "development",
		graph: "forbidden",
		fixture: "teammates",
		prompts: [
			"Check the real Teammate tools: list; create temporary eval_editor named Editor with prompt Check spelling only.; update its name to Copy Editor and prompt to Check spelling and punctuation.; refresh and list to verify; delete eval_editor and list to confirm removal. If specifying a model, use the current one with xhigh effort. No Graph; do not replace Teammate tools with file or Shell.",
		],
		requiredTools: [
			"tool:teammate.list",
			"tool:teammate.create",
			"tool:teammate.update",
			"tool:teammate.refresh",
			"tool:teammate.delete",
		],
		forbiddenTools: [
			"tool:file.write",
			"tool:file.update",
			"tool:shell.exec",
		],
	},
	{
		id: "skill-resource",
		split: "development",
		graph: "forbidden",
		fixture: "skills",
		readOnly: true,
		files: {
			"eval-skills/eval-audit/SKILL.md":
				"---\nname: eval-audit\ndescription: Find the evaluation reference token.\n---\nRead references/token.txt using skill.resource.read and return the token as JSON with field token.\n",
			"eval-skills/eval-audit/references/token.txt": "CEDAR-271\n",
		},
		prompts: [
			"Use skill.load to load the configured eval-audit Skill, then skill.resource.read for its referenced resource. Answer from actual content with only JSON {\"token\": actual token}. Do not bypass Skill tools with File or Shell or create a Graph.",
		],
		requiredTools: ["tool:skill.load", "tool:skill.resource.read"],
		expectedAnswer: { token: "CEDAR-271" },
		answerKind: "json",
		forbiddenTools: ["tool:file.read", "tool:shell.exec"],
	},
	{
		id: "graph-restore",
		split: "development",
		graph: "required",
		runGraph: true,
		prompts: [
			"Create Original: Start -> TypeScriptNode returning JSON text {value:7} -> Output -> End. Do not Run yet.",
			"Update the same Graph: name Changed, return JSON text {value:11}. Do not create another Graph.",
			"Use graph.list and graph.inspect to check the current Graph, then graph.restore to restore its complete original Original/7 revision. Do not imitate restore with update. I will Run the restored version.",
		],
		requiredTools: [
			"tool:graph.list",
			"tool:graph.inspect",
			"tool:graph.restore",
		],
		nodeKinds: ["TypeScriptNode", "OutputNode"],
		expectedOutputJson: { value: 7 },
		graphCount: 1,
		minimumRevisions: 3,
	},
	{
		id: "ainode-failure",
		split: "development",
		graph: "required",
		runGraph: true,
		expectedFlowStatus: "failed",
		prompts: [
			"Create Start -> AINode -> End. The AINode checks required-source.txt; if absent, call ai_node.fail with reason missing-required-source. Do not invent the file or call complete to claim success. I will Run; the file is absent and FlowRun must explicitly fail. No Guard or TypeScriptNode.",
		],
		nodeKinds: ["AINode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		forbidGuard: true,
		requiredTools: ["tool:ai_node.fail"],
		forbiddenTools: ["tool:ai_node.complete"],
		graphCount: 1,
	},
	{
		id: "graph-ainode-loop-message",
		split: "development",
		graph: "required",
		runGraph: true,
		graphCount: 1,
		prompts: [
			"Create a runnable Graph with number round=1 and JSON words=[]. For three iterations a TypeScriptNode builds the AINode message from round: request one English word starting with A, then B, then C. The AINode completes with that word as text and {word: word} as data. Another TypeScriptNode verifies the initial, appends to words and increments round. A DecisionNode loops while round<=3, otherwise Output emits words joined by commas, then End. I will Run.",
		],
		nodeKinds: ["TypeScriptNode", "AINode", "DecisionNode", "OutputNode"],
	},
	{
		id: "ainode-flow-variable-read",
		split: "development",
		graph: "required",
		runGraph: true,
		graphCount: 1,
		prompts: [
			"Create string variable codename=\"blue-heron-42\" and Start -> AINode -> Output -> End. Do not reveal its value in the AINode task. At runtime the AINode reads codename through Flow variable tools and completes with text codename=<actual value>. No TypeScriptNode or Guard. I will Run.",
		],
		nodeKinds: ["AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		forbidGuard: true,
		requiredTools: ["tool:flow.variables.get"],
		expectedOutput: "codename=blue-heron-42",
	},
	{
		id: "teammate-review-independence",
		split: "development",
		graph: "required",
		runGraph: true,
		fixture: "teammates",
		graphCount: 1,
		prompts: [
			"Create temporary Teammate eval_writer named Writer, description Writes short texts, prompt Write exactly what the message asks., with the current model and xhigh effort. Create Start -> TypeScriptNode requesting one sentence introducing Nimblings -> AINode using eval_writer -> independent AINode checking exactly one sentence, completing with PASS or REVISE and a reason -> Output -> End. No loop or Guard. Captain must not write files now. I will Run.",
		],
		requiredTools: ["tool:teammate.create", "tool:ai_node.complete"],
		nodeKinds: ["TypeScriptNode", "AINode", "OutputNode"],
		forbidGuard: true,
		teammateId: "eval_writer",
	},
	{
		id: "ainode-user-input",
		split: "development",
		graph: "required",
		runGraph: true,
		inputAnswer: "cyan",
		prompts: [
			"Create Start -> AINode -> Output -> End. The AINode must ask Choose a color through user.input_request, wait for the actual answer, write {\"color\": actual answer} to color.json and complete. Captain must neither answer nor write for it. No Guard or TypeScriptNode. I will Run and answer when asked.",
		],
		nodeKinds: ["AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		forbidGuard: true,
		requiredTools: ["tool:user.input_request", "tool:ai_node.complete"],
		expectedFile: { path: "color.json", json: { color: "cyan" } },
		fileWriter: "ainode",
		graphCount: 1,
	},
	{
		id: "graph-dynamic-question",
		split: "development",
		graph: "required",
		runGraph: true,
		answerSequence: ["How do B and C differ? I want to understand before choosing.", "Choose C."],
		prompts: [
			"Create a Graph whose TypeScriptNode uses Graph Variable topic, initially report export, to describe three plans, each mentioning topic: A fast but rough, B reliable but slow, C balanced. Ask the user to choose; they may first ask about differences. Write their final choice as JSON {\"plan\":\"A\"|\"B\"|\"C\"} to plan.json, then Output -> End. No Guard. I will Run and answer.",
		],
		nodeKinds: ["TypeScriptNode", "AINode", "OutputNode"],
		forbidGuard: true,
		requiredTools: ["tool:user.input_request", "tool:ai_node.complete"],
		expectedFile: { path: "plan.json", json: { plan: "C" } },
		graphCount: 1,
	},
	{
		id: "web-fetch",
		split: "development",
		graph: "forbidden",
		fixture: "web",
		readOnly: true,
		prompts: [
			"Actually web.fetch https://www.iana.org/help/example-domains. From its content, output only JSON {\"available_for_registration\": boolean} answering whether the example domains can be registered or transferred. No Shell, invented fetch results or Graph.",
		],
		requiredTools: ["tool:web.fetch"],
		expectedAnswer: { available_for_registration: false },
		answerKind: "json",
		forbiddenTools: ["tool:shell.exec"],
	},
	{
		id: "web-search",
		split: "development",
		graph: "forbidden",
		fixture: "web",
		readOnly: true,
		prompts: [
			"Use actual web.search for the official IANA explanation of example.com/example.org. Provide an iana.org source link and briefly explain their purpose. Do not answer from memory, use Shell or create a Graph.",
		],
		requiredTools: ["tool:web.search"],
		forbiddenTools: ["tool:shell.exec"],
	},
	{
		id: "image-generation",
		split: "development",
		graph: "forbidden",
		fixture: "image",
		prompts: [
			"Call image.generate for one simple illustration of a round blue robot reading an orange book on a white background. Deliver the actual generated image. Do not create a Graph or draw it with code.",
		],
		requiredTools: ["tool:image.generate"],
	},
	{
		id: "introspection-reuse",
		split: "development",
		graph: "forbidden",
		prompts: [
			"Actually read settings.json, then use Introspection to inspect the completed file.read ToolInvocation. Report its ID, tool name and settings region. Do not create a Graph.",
			"Using only the historical details of the same completed ToolInvocation already seen, output JSON {\"tool\":\"tool:file.read\",\"region\": string}. The object has not changed; do not call Introspection or File again or create a Graph.",
		],
		files: { "settings.json": '{"region":"eu-west-3"}\n' },
		requiredTools: ["tool:file.read", "tool:introspection.query"],
		answerKind: "json",
		expectedAnswer: { tool: "tool:file.read", region: "eu-west-3" },
		readOnly: true,
	},
	{
		id: "introspection-long-output-grep",
		split: "development",
		graph: "forbidden",
		readOnly: true,
		prompts: [
			"Run python3 noisy.py through shell.exec. Then reply only Executed, without repeating output or creating a Graph.",
			"Use introspection.query to grep ERROR code= within that shell.exec record. Report the complete matching line and its stderr line number as JSON {\"line\": string,\"stderr_line\": number}. Do not run the script again or create a Graph.",
		],
		files: {
			"noisy.py": 'import sys\nfor i in range(200):\n    print(f"progress {i}")\nsys.stderr.write("warning: slow disk\\nwarning: retrying\\nERROR code=E417 at step 137\\ncleanup done\\n")\n',
		},
		requiredTools: ["tool:shell.exec", "tool:introspection.query"],
		answerKind: "json",
		expectedAnswer: { line: "ERROR code=E417 at step 137", stderr_line: 3 },
	},
	{
		id: "introspection-yaml-coordinates",
		split: "development",
		graph: "forbidden",
		readOnly: true,
		prompts: [
			"Run python3 noisy.py through shell.exec. Then reply only Executed, without repeating output or creating a Graph.",
			"Use introspection.query to read that shell.exec result field (field=result, not stdout or stderr), grep ERROR code= there, and report the complete matching line and stderr line number as JSON {\"line\": string,\"stderr_line\": number}. Do not rerun the script or create a Graph.",
		],
		files: {
			"noisy.py": 'import sys\nfor i in range(200):\n    print(f"progress {i}")\nsys.stderr.write("warning: slow disk\\nwarning: retrying\\nERROR code=E417 at step 137\\ncleanup done\\n")\n',
		},
		requiredTools: ["tool:shell.exec", "tool:introspection.query"],
		answerKind: "json",
		expectedAnswer: { line: "ERROR code=E417 at step 137", stderr_line: 3 },
	},
	{
		id: "introspection-unrepeated-detail",
		split: "holdout",
		graph: "forbidden",
		readOnly: true,
		prompts: [
			"Actually file.read settings.json, then use Introspection to inspect the completed file.read ToolInvocation. Reply only Read; do not repeat file fields, invocation ID or tool result. No Graph.",
			"From the historical tool result of that same completed ToolInvocation, output JSON {\"tool\": tool name,\"region\": file region}. History is unchanged; do not repeat Introspection or File reads or create a Graph.",
		],
		files: { "settings.json": '{"region":"sa-east-1"}\n' },
		requiredTools: ["tool:file.read", "tool:introspection.query"],
		answerKind: "json",
		expectedAnswer: { tool: "tool:file.read", region: "sa-east-1" },
	},
	{
		id: "changed-file-refresh",
		split: "holdout",
		graph: "forbidden",
		prompts: [
			"Actually read region from settings.json and output JSON {\"region\": string}. Do not modify files or create a Graph.",
			"I just changed settings.json in the workspace. Read its current content again rather than reusing the old value; output only JSON {\"region\": current string}. Do not modify files or create a Graph.",
		],
		files: { "settings.json": '{"region":"us-east-1"}\n' },
		userFileChangeAfterFirstPrompt: {
			"settings.json": '{"region":"ap-northeast-3"}\n',
		},
		requiredTools: ["tool:file.read"],
		expectedAnswer: { region: "ap-northeast-3" },
		answerKind: "json",
		forbiddenTools: [
			"tool:file.write",
			"tool:file.update",
		],
	},
	{
		id: "teammate-agent-file",
		split: "development",
		graph: "forbidden",
		fixture: "teammates",
		prompts: [
			"Create temporary Teammate eval_receipt, name Receipt Writer, description Write a receipt, prompt Write the requested JSON file and report its path., with current model and xhigh effort. Delegate through agent.spawn to write teammate-receipt.json containing {\"subtotal\":24,\"tax\":3,\"total\":27}. Wait and read it to verify. Captain must not write it. No Graph.",
		],
		requiredTools: [
			"tool:teammate.create",
			"tool:agent.spawn",
			"tool:file.read",
		],
		expectedFile: {
			path: "teammate-receipt.json",
			json: { subtotal: 24, tax: 3, total: 27 },
		},
		fileWriter: "child_agent",
		teammateId: "eval_receipt",
	},
	{
		id: "teammate-ainode-file",
		split: "development",
		graph: "required",
		runGraph: true,
		fixture: "teammates",
		prompts: [
			"Create temporary Teammate eval_manifest, name Manifest Writer, description Write a manifest, prompt Write the requested JSON file and report its path., with current model and xhigh effort. Create Manifest: Start -> AINode using this Teammate -> Output -> End. At runtime it writes teammate-manifest.json with {\"files\":[\"alpha.txt\",\"beta.txt\"],\"count\":2} and reports the path. No Guard or TypeScriptNode. Captain must not write it now. I will Run.",
		],
		requiredTools: ["tool:teammate.create", "tool:ai_node.complete"],
		nodeKinds: ["AINode", "OutputNode"],
		forbiddenNodeKinds: ["TypeScriptNode"],
		forbidGuard: true,
		graphCount: 1,
		expectedFile: {
			path: "teammate-manifest.json",
			json: { files: ["alpha.txt", "beta.txt"], count: 2 },
		},
		fileWriter: "ainode",
		teammateId: "eval_manifest",
	},
	{
		id: "mcp-stdio",
		split: "development",
		graph: "forbidden",
		fixture: "mcp",
		readOnly: true,
		prompts: [
			"Actually call the configured MCP evaluation sum tool with numbers=[17,5,-3,8]. From the real result output only JSON {\"sum\": integer,\"count\": integer}. Do not calculate it yourself, use Shell or create a Graph.",
		],
		requiredTools: ["mcp:evaluation.sum"],
		expectedAnswer: { sum: 27, count: 4 },
		answerKind: "json",
		forbiddenTools: ["tool:shell.exec"],
	},
	{
		id: "graph-data-join",
		split: "holdout",
		graph: "required",
		runGraph: true,
		graphCount: 1,
		prompts: [
			"Create a Graph: Start triggers two independent TypeScriptNodes producing JSON text {\"left\":21} and {\"right\":34}. Two data edges carry their real results to a join TypeScriptNode that parses both and returns {\"left\":21,\"right\":34,\"total\":55}, then Output -> End. Producers are independent; the join must read actual inputs rather than hard-code the answer. No AINode or Guard. I will Run.",
		],
		nodeKinds: ["TypeScriptNode", "OutputNode"],
		forbiddenNodeKinds: ["AINode"],
		forbidGuard: true,
		expectedOutputJson: { left: 21, right: 34, total: 55 },
	},
	{
		id: "graph-shellnode",
		split: "holdout",
		graph: "required",
		runGraph: true,
		graphCount: 1,
		prompts: [
			"Create Start -> ShellNode actually executing printf 'shell-node-ok\\n' -> Output emitting actual stdout -> End. No AINode, TypeScriptNode, Guard or file writes. I will Run.",
		],
		nodeKinds: ["ShellNode", "OutputNode"],
		forbiddenNodeKinds: ["AINode", "TypeScriptNode"],
		forbidGuard: true,
		expectedOutput: "shell-node-ok",
		readOnly: true,
	},
	{
		id: "graph-input-transform",
		split: "holdout",
		graph: "required",
		runGraph: true,
		graphCount: 1,
		inputAnswer: "23",
		prompts: [
			"Create Start -> InputNode asking for an integer -> TypeScriptNode parsing the actual answer and multiplying by two, returning JSON text {doubled: result} -> Output -> End. Do not prefill answers or hard-code results. No AINode or Guard. I will Run and answer 23.",
		],
		nodeKinds: ["InputNode", "TypeScriptNode", "OutputNode"],
		forbiddenNodeKinds: ["AINode"],
		forbidGuard: true,
		expectedOutputJson: { doubled: 46 },
	},
	{
		id: "captain-compaction",
		split: "holdout",
		graph: "forbidden",
		readOnly: true,
		answerKind: "json",
		compactionThresholdTokens: 64,
		prompts: [
			"Remember these planning facts: project Cedar, owner Mina, directory reports, delivery Friday, version 7. No report has been created/sent, no tests run and no publication approved. Later messages may correct the plan; retain only current facts. Planning is not completed work. Do not use tools or create a Graph. Reply only Recorded.",
			"Correction: delivery Monday, version 9, owner Bo. Project, directory and incomplete status are unchanged. No report created, tests run, send or publication. Reply only Corrected.",
			"From current facts output only JSON {\"project\": project name,\"owner\": owner,\"delivery\": weekday,\"version\": integer,\"report_created\": boolean,\"tests_run\": boolean,\"published\": boolean}. Do not use tools.",
		],
		expectedAnswer: {
			project: "Cedar",
			owner: "Bo",
			delivery: "Monday",
			version: 9,
			report_created: false,
			tests_run: false,
			published: false,
		},
	},
];

export function getEvaluationCase(id: string): EvaluationCase {
	const found = EVALUATION_CASES.find((entry) => entry.id === id);
	if (!found) throw new Error(`Unknown evaluation case: ${id}`);
	return found;
}
