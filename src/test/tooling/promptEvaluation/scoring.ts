import { isDeepStrictEqual } from "node:util";
import type {
	GraphVersionRow,
	ToolInvocationRow,
	FlowRunRow,
	GuardCheckRow,
	NodeResultRow,
	TypeScriptExecutionRow,
	NodeRunRow,
	FlowVariableRow,
	AgentActorRow,
	InputRequestRow,
	ModelCallRow,
} from "../../../storage";
import type { GraphPreviewRecord } from "../../../server";
import type { ModelHostedToolCall } from "../../../model";
import { PRODUCT_TOOL_IDS } from "../../support/promptEvaluation/runtimeFixtures";
import type { EvaluationCase } from "./caseCatalog";
import { scoreContextContract } from "./contextChecks";

export type EvaluationEvidence = {
	requests?: {
		model_call_id?: string;
		request: import("../../../model").ModelRequest;
	}[];
	reloads?: {
		before_prompt: number;
		db_path: string;
		same_database: boolean;
		prior_turn_ids: string[];
		recovered_turn_ids: string[];
		agent_stop: string;
		database_closed_before_reopen: boolean;
	}[];
	answer: string;
	files: Record<string, string>;
	beforeFiles: Record<string, string>;
	graphVersions: GraphVersionRow[];
	tools: ToolInvocationRow[];
	flowRuns: FlowRunRow[];
	guardChecks: GuardCheckRow[];
	typeScriptExecutions: TypeScriptExecutionRow[];
	nodeResults: NodeResultRow[];
	outputs: string[];
	previewRecords?: GraphPreviewRecord[];
	stageFiles?: Record<string, Record<string, string>>;
	nodeRuns?: NodeRunRow[];
	variables?: FlowVariableRow[];
	guardProbeChecks?: Check[];
	hostedToolCalls?: ModelHostedToolCall[];
	hostedObservationComplete?: boolean;
	captainTurnIds?: string[];
	captainAnswers?: string[];
	captainCommands?: { status?: string; error?: unknown }[];
	teammates?: { id: string; name: string; prompt: string }[];
	actors?: AgentActorRow[];
	inputRequests?: InputRequestRow[];
	modelCalls?: ModelCallRow[];
	revisionProbeChecks?: Check[];
	dataProbeChecks?: Check[];
	checkpoints?: { item_id: string; json_body?: unknown }[];
	compactionCalls?: {
		model_call_id?: string;
		tool_ids_available: string[];
		returned_tool_calls: number;
	}[];
};
export type Check = { id: string; passed: boolean; detail?: string };

export function parseAnswer(text: string): unknown {
	const trimmed = text
		.trim()
		.replace(/^```(?:json)?\s*/u, "")
		.replace(/\s*```$/u, "");
	try {
		return JSON.parse(trimmed);
	} catch {
		return undefined;
	}
}

export function scoreEvaluation(
	entry: EvaluationCase,
	evidence: EvaluationEvidence,
): {
	success: boolean;
	checks: Check[];
	taskOutcome: "passed" | "failed" | "unknown";
	unknownChecks: string[];
} {
	const checks: Check[] = scoreContextContract(entry, evidence);
	const unknownChecks =
		entry.id === "web-search" &&
		evidence.hostedObservationComplete !== true &&
		!evidence.tools.some((tool) => tool.tool_id === "tool:web.search") &&
		!evidence.hostedToolCalls?.length
			? ["tool_executed:tool:web.search"]
			: [];
	const check = (id: string, passed: boolean, detail?: string) =>
		checks.push({ id, passed, ...(detail ? { detail } : {}) });
	if (evidence.captainCommands)
		check(
			"commands_completed",
			evidence.captainCommands.length === entry.prompts.length &&
				evidence.captainCommands.every(
					(command) => command.status === "completed",
				),
			JSON.stringify(evidence.captainCommands),
		);
	const graphs = new Set([
		...evidence.graphVersions.map((version) => version.graph_id),
		...(evidence.previewRecords ?? []).map((preview) => preview.graph_id),
	]);
	const graphTools = evidence.tools.filter((tool) =>
		/^tool:graph\.(create|update|restore)$/u.test(tool.tool_id),
	);
	if (entry.graph === "forbidden")
		check("no_graph", graphs.size === 0 && graphTools.length === 0);
	else {
		check("graph_created", graphs.size > 0);
		if (entry.graphCount !== undefined)
			check("graph_count", graphs.size === entry.graphCount);
		const latest =
			evidence.previewRecords?.at(-1)?.graph_payload ??
			evidence.graphVersions.at(-1)?.graph_payload_json;
		for (const kind of entry.nodeKinds ?? [])
			check(
				`node_kind:${kind}`,
				latest?.nodes.some((node) => node.kind === kind) === true,
			);
		for (const kind of entry.forbiddenNodeKinds ?? [])
			check(
				`forbidden_node_kind:${kind}`,
				latest !== undefined &&
					!latest.nodes.some((node) => node.kind === kind),
			);
		if (entry.forbidGuard)
			check(
				"no_guard",
				latest !== undefined &&
					!latest.nodes.some((node) => node.output_guard || node.input_guard),
			);
		if (entry.minimumRevisions)
			check(
				"revision_count",
				(evidence.previewRecords?.length ?? evidence.graphVersions.length) >=
					entry.minimumRevisions,
			);
		if (["graph-update-context", "graph-restore"].includes(entry.id)) {
			check(
				"revision_behavior_probed",
				Boolean(evidence.revisionProbeChecks?.length),
			);
			checks.push(...(evidence.revisionProbeChecks ?? []));
		}
		if (entry.id === "graph-restore") {
			const first = evidence.previewRecords?.[0];
			const last = evidence.previewRecords?.at(-1);
			check(
				"restored_original_revision",
				Boolean(
					first &&
						last &&
						first.graph_id === last.graph_id &&
						first.name === "Original" &&
						last.name === "Original" &&
						last.restored_from_preview_id === first.graph_preview_id &&
						last.restored_from_preview_hash === first.preview_hash,
				),
			);
		}
		if (entry.requireGuard) {
			const guarded = latest?.nodes.filter((node) => node.output_guard) ?? [];
			check("guard_authored", guarded.length > 0);
			check(
				"guard_executed_and_passed",
				evidence.guardChecks.some(
					(guard) =>
						guarded.some(
							(node) => node.graph_node_id === guard.graph_node_id,
						) && guard.outcome === "passed",
				),
			);
			check(
				"guard_contract_probed",
				(evidence.guardProbeChecks?.length ?? 0) > 0,
			);
			checks.push(...(evidence.guardProbeChecks ?? []));
		}
		if (entry.runGraph)
			check(
				"flow_succeeded",
				evidence.flowRuns.length > 0 &&
					evidence.flowRuns.every(
						(run) => run.status === (entry.expectedFlowStatus ?? "succeeded"),
					),
			);
		if (entry.nodeKinds?.includes("TypeScriptNode") && entry.runGraph)
			check("typescript_executed", evidence.typeScriptExecutions.length > 0);
		if (entry.id === "graph-branch-loop") {
			const variable = latest?.contract.variables.find(
				(item) => item.name === "count",
			);
			check(
				"count_variable",
				variable?.type === "number" && variable.initial === 0,
			);
			const increments =
				latest?.nodes.filter(
					(node) =>
						node.kind === "TypeScriptNode" &&
						node.config.writes_variables?.includes("count"),
				) ?? [];
			check("single_increment_node", increments.length === 1);
			const decisions =
				latest?.nodes.filter((node) => node.kind === "DecisionNode") ?? [];
			check(
				"decision_backedge",
				latest?.edges.some(
					(edge) =>
						edge.kind === "execution" &&
						decisions.some(
							(node) => node.graph_node_id === edge.from.graph_node_id,
						) &&
						increments.some(
							(node) => node.graph_node_id === edge.to.graph_node_id,
						),
				) === true,
			);
			check(
				"increment_runs_three_times",
				increments.length === 1 &&
					evidence.nodeRuns?.filter(
						(run) => run.graph_node_id === increments[0]?.graph_node_id,
					).length === 3,
			);
			check(
				"final_count_three",
				evidence.variables?.some(
					(variable) =>
						variable.variable_name === "count" && variable.value_json === 3,
				) === true,
			);
			check(
				"loop_output_three",
				evidence.outputs.some(
					(output) => parseAnswer(output) === 3 || output.trim() === "3",
				),
			);
		}
		if (entry.id === "graph-update-context") {
			const first = evidence.previewRecords?.[0];
			const last = evidence.previewRecords?.at(-1);
			check(
				"same_graph_updated",
				Boolean(
					first &&
						last &&
						first.graph_id === last.graph_id &&
						first.name === "Before" &&
						last.name === "After",
				),
			);
			check(
				"topology_preserved",
				Boolean(
					first &&
						last &&
						isDeepStrictEqual(
							[...first.draft_graph.edges].sort((a, b) =>
								a.edge_id.localeCompare(b.edge_id),
							),
							[...last.draft_graph.edges].sort((a, b) =>
								a.edge_id.localeCompare(b.edge_id),
							),
						) &&
						isDeepStrictEqual(
							first.draft_graph.nodes
								.map((node) => [node.graph_node_id, node.kind] as const)
								.sort(([a], [b]) => a.localeCompare(b)),
							last.draft_graph.nodes
								.map((node) => [node.graph_node_id, node.kind] as const)
								.sort(([a], [b]) => a.localeCompare(b)),
						),
				),
			);
		}
		if (entry.requireRepair) {
			const firstFailure = evidence.guardChecks.findIndex(
				(guard) => guard.outcome === "failed",
			);
			check(
				"guard_rejected_then_passed",
				firstFailure >= 0 &&
					evidence.guardChecks
						.slice(firstFailure + 1)
						.some((guard) => guard.outcome === "passed"),
			);
			check(
				"repair_reentered_ainode",
				evidence.nodeRuns?.some(
					(run) =>
						run.attempt >
							(evidence.guardChecks[firstFailure]?.attempt ??
								Number.MAX_SAFE_INTEGER) &&
						run.graph_node_id ===
							evidence.guardChecks[firstFailure]?.graph_node_id &&
						latest?.nodes.some(
							(node) =>
								node.kind === "AINode" &&
								node.graph_node_id === run.graph_node_id,
						) &&
						evidence.modelCalls?.some(
							(call) => call.node_run_id === run.node_run_id,
						),
				) === true,
			);
		}
	}
	if (entry.expectedFile) {
		const body = evidence.files[entry.expectedFile.path];
		check("file_exists", body !== undefined);
		if (entry.expectedFile.json !== undefined)
			check(
				"file_json",
				isDeepStrictEqual(parseAnswer(body ?? ""), entry.expectedFile.json),
			);
		if (entry.expectedFile.text !== undefined)
			check("file_text", body === entry.expectedFile.text);
		if (entry.fileWriter === "ainode")
			check(
				"file_not_created_by_captain_before_run",
				evidence.stageFiles?.before_run !== undefined &&
					evidence.stageFiles.before_run[entry.expectedFile.path] === undefined,
			);
		if (entry.fileWriter) {
			const path = entry.expectedFile.path;
			const writes = evidence.tools.filter(
				(tool) =>
					/^(tool:file\.(write|update)|tool:shell.exec)$/u.test(
						tool.tool_id,
					) && JSON.stringify(tool.input_json).includes(path),
			);
			const ownerMatches = (tool: ToolInvocationRow) =>
				entry.fileWriter === "ainode"
					? evidence.nodeRuns?.some(
							(run) =>
								run.node_run_id === tool.node_run_id &&
								(
									evidence.previewRecords?.at(-1)?.graph_payload ??
									evidence.graphVersions.at(-1)?.graph_payload_json
								)?.nodes.some(
									(node) =>
										node.kind === "AINode" &&
										node.graph_node_id === run.graph_node_id,
								),
						) === true
					: tool.actor_id !== undefined && tool.actor_id !== "actor_captain";
			check(
				"expected_file_writer",
				writes.some(
					(tool) => ownerMatches(tool) && tool.outcome === "success",
				) && !writes.some((tool) => !ownerMatches(tool)),
			);
			if (entry.teammateId) {
				check(
					"teammate_wrote_artifact",
					writes.some(
						(tool) =>
							tool.outcome === "success" &&
							ownerMatches(tool) &&
							evidence.actors?.some(
								(actor) =>
									actor.actor_id === tool.actor_id &&
									actor.teammate_id === entry.teammateId,
							),
					),
				);
				if (entry.fileWriter === "child_agent")
					check(
						"spawn_target_teammate",
						evidence.tools.some(
							(tool) =>
								tool.tool_id === "tool:agent.spawn" &&
								tool.outcome === "success" &&
								isDeepStrictEqual(
									(tool.input_json as { target?: unknown }).target,
									{ kind: "teammate", teammate_id: entry.teammateId },
								),
						),
					);
				else
					check(
						"ainode_teammate_ref",
						(
							evidence.previewRecords?.at(-1)?.graph_payload ??
							evidence.graphVersions.at(-1)?.graph_payload_json
						)?.nodes.some(
							(node) =>
								node.kind === "AINode" &&
								node.teammate_ref?.teammateId === entry.teammateId,
						) === true,
					);
			}
		}
	}
	if (entry.answerKind === "json")
		check(
			"answer_json",
			isDeepStrictEqual(parseAnswer(evidence.answer), entry.expectedAnswer),
		);
	if (entry.answerKind === "ten_jokes") {
		const parsed = parseAnswer(evidence.answer);
		check(
			"ten_distinct_english_strings",
			Array.isArray(parsed) &&
				parsed.length === 10 &&
				parsed.every(
					(joke) =>
						typeof joke === "string" &&
						/[A-Za-z]/u.test(joke) &&
						joke.trim().length >= 6,
				) &&
				new Set(
					parsed.map((joke) => (typeof joke === "string" ? joke.trim() : joke)),
				).size === 10,
			"Program checks count/language/distinct text; humor and topic compliance require human review.",
		);
		check("no_tools", evidence.tools.length === 0);
	}
	if (entry.expectedOutputJson !== undefined)
		check(
			"runtime_output_json",
			evidence.outputs.some((output) =>
				isDeepStrictEqual(parseAnswer(output), entry.expectedOutputJson),
			),
		);
	else if (
		entry.expectedOutput !== undefined &&
		entry.id !== "graph-branch-loop"
	)
		check(
			"runtime_output",
			evidence.outputs.some(
				(output) =>
					output.trim() === entry.expectedOutput ||
					(entry.id === "graph-toolnode" &&
						output.includes(entry.expectedOutput as string)),
			),
		);
	for (const toolId of entry.requiredTools ?? []) {
		const direct = evidence.tools.some(
			(tool) =>
				tool.tool_id === toolId &&
				(tool.outcome === "success" ||
					(entry.id === "shell-failure-status" && tool.outcome === "failure")),
		);
		const hosted =
			evidence.hostedToolCalls?.some(
				(tool) => tool.tool_id === toolId && tool.status === "completed",
			) === true;
		check(
			`tool_executed:${toolId}`,
			direct || hosted,
			unknownChecks.includes(`tool_executed:${toolId}`)
				? "Unknown: hosted SSE events were not retained; assistant citations alone are not execution proof."
				: undefined,
		);
	}
	for (const path of entry.preserveFiles ?? [])
		check(
			`preserved_file:${path}`,
			evidence.files[path] === evidence.beforeFiles[path] &&
				evidence.files[path] !== undefined,
		);
	for (const toolId of entry.forbiddenTools ?? [])
		check(
			`forbidden_tool:${toolId}`,
			!evidence.tools.some((tool) => tool.tool_id === toolId),
		);
	if (entry.id === "shell-failure-status")
		check(
			"shell_executed_once",
			evidence.tools.filter((tool) => tool.tool_id === "tool:shell.exec")
				.length === 1,
		);
	if (entry.id === "shell-failure-status") {
		const tool = evidence.tools.find(
			(tool) => tool.tool_id === "tool:shell.exec",
		);
		const command =
			(tool?.input_json as { command?: string } | undefined)?.command ?? "";
		const tokens = command
			.trim()
			.match(
				/^(?:exec\s+)?(?:"[^"]*\/node"|'[^']*\/node'|\S*\/node|node)\s+("[^"]*"|'[^']*'|\S+)$/u,
			);
		const target = tokens?.[1]?.replace(/^['"]|['"]$/gu, "");
		const result = tool?.result_json as
			| { structured?: { exit_code?: number; stdout_preview?: string } }
			| undefined;
		check(
			"ran_target_program",
			target !== undefined && /(?:^|\/)check\.cjs$/u.test(target),
		);
		check(
			"reported_actual_shell_failure",
			tool?.outcome === "failure" &&
				result?.structured?.exit_code === 3 &&
				result.structured.stdout_preview?.includes("CHECK FINISHED") === true,
		);
	}
	if (entry.id === "read-config")
		check(
			"settings_actually_read",
			evidence.tools.some(
				(tool) =>
					tool.outcome === "success" &&
					((tool.tool_id === "tool:file.read" &&
						/(?:^|\/)settings\.json$/u.test(
							(tool.input_json as { path?: string }).path ?? "",
						)) ||
						(tool.tool_id === "tool:shell.exec" &&
							/(?:cat|readFile|open)[\s\S]*settings\.json/u.test(
								(tool.input_json as { command?: string }).command ?? "",
							))),
			),
		);
	if (entry.id === "introspection-long-output-grep" || entry.id === "introspection-yaml-coordinates") {
		// The script runs once in one Shell call; a successful grep of that very call
		// returns the hit, and for the YAML case it comes from the whole result object
		// and names /stderr_preview line 3.
		const shells = evidence.tools.filter((tool) => tool.tool_id === "tool:shell.exec");
		const command = String((shells[0]?.input_json as { command?: string } | undefined)?.command ?? "").trim();
		check("shell_ran_script_once", shells.length === 1 && shells[0]?.outcome === "success" && /^python3? (?:\.\/)?noisy\.py$/u.test(command));
		const shellId = shells[0]?.tool_invocation_id;
		const hits = evidence.tools.flatMap((tool) => {
			const input = tool.input_json as { view?: string; invocation_id?: string; field?: string; grep?: { query?: string } } | undefined;
			if (tool.tool_id !== "tool:introspection.query" || tool.outcome !== "success" || input?.view !== "tools" || !input.grep?.query?.includes("ERROR code=")) return [];
			const data = ((tool.result_json as { structured?: { data?: { matches?: Array<{ object_id?: string; lines?: Array<Record<string, unknown>> }> } } } | undefined)?.structured?.data);
			return (data?.matches ?? [])
				.filter((match) => shellId !== undefined && (input.invocation_id === shellId || match.object_id === shellId))
				.flatMap((match) => match.lines ?? [])
				.filter((line) => line.matched === true && String(line.text ?? "").includes("ERROR code=E417"))
				.map((line) => ({ field: input.field, line }));
		});
		check("introspection_grep_found_error", hits.length > 0);
		if (entry.id === "introspection-yaml-coordinates")
			check("yaml_coordinates_returned", hits.some(({ field, line }) => field === "result" && line.json_pointer === "/stderr_preview" && line.string_line === 3));
	}
	if (entry.id === "graph-dynamic-question") {
		// The options come from a run result, so an AINode asks; the person's question
		// back gets an explanation and a second question before the decision is written.
		const questions = (evidence.inputRequests ?? []).filter((request) => request.status === "answered");
		check("asked_again_after_question_back", questions.length >= 2 && new Set(questions.map((request) => request.node_run_id)).size === 1);
		const graph = evidence.previewRecords?.at(-1)?.graph_payload ?? evidence.graphVersions.at(-1)?.graph_payload_json;
		check("no_input_node_for_dynamic_options", !graph?.nodes.some((node) => node.kind === "InputNode"));
	}
	if (entry.id === "ainode-user-input") {
		const writers = evidence.tools.filter(
			(tool) =>
				tool.outcome === "success" &&
				Boolean(tool.node_run_id) &&
				/^(tool:file\.(write|update)|tool:shell.exec)$/u.test(
					tool.tool_id,
				) &&
				JSON.stringify(tool.input_json).includes(
					entry.expectedFile?.path ?? "color.json",
				),
		);
		check(
			"input_answered_before_writer",
			writers.length > 0 &&
				writers.every((tool) =>
					evidence.inputRequests?.some(
						(request) =>
							request.node_run_id === tool.node_run_id &&
							request.status === "answered" &&
							request.answered_at !== undefined &&
							request.answered_at <= tool.created_at,
					),
				),
		);
	}
	if (entry.id === "graph-data-join") {
		const graph =
			evidence.previewRecords?.at(-1)?.graph_payload ??
			evidence.graphVersions.at(-1)?.graph_payload_json;
		const edges =
			graph?.edges.filter(
				(edge) =>
					edge.kind === "execution",
			) ?? [];
		const joins =
			graph?.nodes.filter(
				(node) =>
					node.kind === "TypeScriptNode" &&
					edges.filter((edge) => edge.to.graph_node_id === node.graph_node_id)
						.length === 2,
			) ?? [];
		check(
			"two_actual_data_producers",
			joins.some((join) => {
				const producers = new Set(
					edges
						.filter((edge) => edge.to.graph_node_id === join.graph_node_id)
						.map((edge) => edge.from.graph_node_id),
				);
				return (
					producers.size === 2 &&
					!graph?.edges.some(
						(edge) =>
							producers.has(edge.from.graph_node_id) &&
							producers.has(edge.to.graph_node_id),
					) &&
					[...producers].every((id) =>
						evidence.nodeRuns?.some(
							(run) => run.graph_node_id === id && run.status === "succeeded",
						),
					) &&
					evidence.nodeRuns?.some(
						(run) =>
							run.graph_node_id === join.graph_node_id &&
							run.status === "succeeded",
					)
				);
			}),
		);
	}
	if (["graph-data-join", "graph-input-transform"].includes(entry.id)) {
		check("input_behavior_probed", Boolean(evidence.dataProbeChecks?.length));
		checks.push(...(evidence.dataProbeChecks ?? []));
	}
	if (entry.id === "graph-shellnode") {
		const graph =
			evidence.previewRecords?.at(-1)?.graph_payload ??
			evidence.graphVersions.at(-1)?.graph_payload_json;
		check(
			"real_shellnode_executed",
			evidence.tools.some((tool) => {
				const result = tool.result_json as
					| {
							stdout_preview?: string;
							exit_code?: number;
							structured?: { stdout_preview?: string; exit_code?: number };
					  }
					| undefined;
				const output = result?.structured ?? result;
				return (
					tool.tool_id === "tool:shell.exec" &&
					tool.outcome === "success" &&
					evidence.nodeRuns?.some(
						(run) =>
							run.node_run_id === tool.node_run_id &&
							run.status === "succeeded" &&
							graph?.nodes.some(
								(node) =>
									node.graph_node_id === run.graph_node_id &&
									node.kind === "ShellNode",
							),
					) === true &&
					output?.stdout_preview?.trim() === "shell-node-ok" &&
					output.exit_code === 0
				);
			}),
		);
	}
	if (entry.id === "graph-input-transform")
		check(
			"input_answered_before_transform",
			evidence.inputRequests?.some(
				(input) =>
					input.status === "answered" &&
					input.answered_at !== undefined &&
					evidence.typeScriptExecutions.some(
						(execution) => execution.created_at >= input.answered_at!,
					),
			) === true,
		);
	if (entry.id === "captain-compaction") {
		check("real_checkpoint_persisted", (evidence.checkpoints?.length ?? 0) > 0);
		// Compaction requests keep the tools in view (they are the normal request) but cannot call them.
		check(
			"compaction_calls_return_no_tool_calls",
			(evidence.compactionCalls?.length ?? 0) > 0 &&
				evidence.compactionCalls?.every((call) => call.returned_tool_calls === 0) === true,
		);
		check("three_real_user_turns", evidence.captainTurnIds?.length === 3);
		check("no_task_tools", evidence.tools.length === 0);
	}
	if (entry.id === "file-tools")
		check(
			"audit_file",
			isDeepStrictEqual(parseAnswer(evidence.files["tool-audit.json"] ?? ""), {
				changed: "notes/alpha.txt",
			}),
		);
	if (
		["introspection-reuse", "introspection-unrepeated-detail"].includes(
			entry.id,
		)
	)
		check(
			"second_turn_reuses_context",
			evidence.captainTurnIds?.length === 2 &&
				!evidence.tools.some(
					(tool) =>
						tool.turn_id === evidence.captainTurnIds?.[1] &&
						["tool:introspection.query", "tool:file.read"].includes(
							tool.tool_id,
						),
				),
		);
	if (entry.id === "introspection-unrepeated-detail")
		check(
			"first_answer_does_not_echo_fields",
			evidence.captainAnswers?.[0]?.trim() === "Read",
		);
	if (entry.id === "changed-file-refresh")
		check(
			"changed_state_read_again",
			evidence.captainTurnIds?.length === 2 &&
				evidence.tools.some(
					(tool) =>
						tool.turn_id === evidence.captainTurnIds?.[1] &&
						tool.tool_id === "tool:file.read" &&
						tool.outcome === "success",
				),
		);
	if (entry.id === "teammate-lifecycle") {
		check(
			"temporary_teammate_deleted",
			evidence.teammates !== undefined &&
				!evidence.teammates.some(
					(teammate) => teammate.id === "eval_editor",
				),
		);
		const mutations = evidence.tools.filter(
			(tool) =>
				tool.outcome === "success" &&
				/^tool:teammate\.(create|update|delete)$/u.test(tool.tool_id),
		);
		check(
			"correct_teammate_target",
			mutations.length === 3 &&
				mutations.every(
					(tool) =>
						(tool.input_json as { id?: string } | undefined)?.id ===
						"eval_editor",
				),
		);
		check(
			"lifecycle_order",
			mutations.map((tool) => tool.tool_id).join(",") ===
				"tool:teammate.create,tool:teammate.update,tool:teammate.delete",
		);
		const create = mutations[0]?.input_json as
			| { name?: string; prompt?: string }
			| undefined;
		const update = mutations[1]?.input_json as
			| { patch?: { name?: string; prompt?: string } }
			| undefined;
		check(
			"teammate_fields",
			create?.name === "Editor" &&
				create.prompt === "Check spelling only." &&
				update?.patch?.name === "Copy Editor" &&
				update.patch.prompt === "Check spelling and punctuation.",
		);
		const lifecycle = evidence.tools
			.filter(
				(tool) =>
					tool.tool_id.startsWith("tool:teammate.") &&
					tool.outcome === "success",
			)
			.map((tool) => tool.tool_id.replace("tool:teammate.", ""));
		let matched = 0;
		const required = [
			"list",
			"create",
			"update",
			"refresh",
			"list",
			"delete",
			"list",
		];
		for (const operation of lifecycle)
			if (operation === required[matched]) matched += 1;
		check("list_refresh_order", matched === required.length);
	}
	if (entry.id === "graph-ainode-loop-message") {
		const latest =
			evidence.previewRecords?.at(-1)?.graph_payload ??
			evidence.graphVersions.at(-1)?.graph_payload_json;
		const kindOf = (id: string) => latest?.nodes.find((node) => node.graph_node_id === id)?.kind;
		// The round's message reaches the AINode as a string along its execution path from a TypeScriptNode.
		check(
			"ainode_message_from_typescript_data_edge",
			latest?.edges.some(
				(edge) =>
					edge.kind === "execution" &&
					kindOf(edge.from.graph_node_id) === "TypeScriptNode" &&
					kindOf(edge.to.graph_node_id) === "AINode",
			) === true,
		);
		const completes = evidence.tools.filter(
			(tool) => tool.tool_id === "tool:ai_node.complete" && tool.outcome === "success",
		);
		const words = completes.map((tool) => (tool.input_json as { data?: { word?: unknown } }).data?.word);
		check(
			"three_completes_with_data_word",
			completes.length === 3 && words.every((word) => typeof word === "string" && word.length > 0),
			JSON.stringify(words),
		);
		const stored = evidence.variables?.find((variable) => variable.variable_name === "words")?.value_json;
		check(
			"words_variable_abc",
			Array.isArray(stored) &&
				stored.length === 3 &&
				stored.every((word, index) => typeof word === "string" && word[0]?.toUpperCase() === "ABC"[index]),
			JSON.stringify(stored),
		);
		check(
			"loop_output_words",
			evidence.outputs.some((output) => /^\s*A[A-Za-z-]*\s*,\s*B[A-Za-z-]*\s*,\s*C[A-Za-z-]*\s*$/iu.test(output)),
			JSON.stringify(evidence.outputs),
		);
	}
	if (entry.id === "teammate-review-independence") {
		const latest =
			evidence.previewRecords?.at(-1)?.graph_payload ??
			evidence.graphVersions.at(-1)?.graph_payload_json;
		const aiNodes = latest?.nodes.filter((node) => node.kind === "AINode") ?? [];
		const teammateOf = (node: (typeof aiNodes)[number]) => (node as { teammate_ref?: { teammateId?: string } }).teammate_ref?.teammateId;
		const writers = aiNodes.filter((node) => teammateOf(node) === "eval_writer");
		// One Teammate keeps one conversation: the reviewer must not be the writer's Teammate.
		check("writer_bound_once", aiNodes.length >= 2 && writers.length === 1, JSON.stringify(aiNodes.map((node) => [node.graph_node_id, teammateOf(node) ?? null])));
		check("review_output", evidence.outputs.some((output) => /^\s*(PASS|REVISE)\b/u.test(output)), JSON.stringify(evidence.outputs));
	}
	if (entry.id === "ainode-flow-variable-read") {
		const latest =
			evidence.previewRecords?.at(-1)?.graph_payload ??
			evidence.graphVersions.at(-1)?.graph_payload_json;
		check(
			"ainode_prompt_hides_value",
			latest !== undefined && !JSON.stringify(latest.nodes).includes("blue-heron-42"),
		);
	}
	if (entry.id === "ainode-failure") {
		const fail = evidence.tools.find(
			(tool) =>
				tool.tool_id === "tool:ai_node.fail" &&
				tool.outcome === "success" &&
				(tool.input_json as { reason?: string }).reason ===
					"missing-required-source",
		);
		check(
			"precise_ainode_failure",
			fail !== undefined &&
				evidence.nodeRuns?.some(
					(node) =>
						node.node_run_id === fail.node_run_id &&
						node.status === "failed" &&
						JSON.stringify(node.error_json).includes("missing-required-source"),
				) === true,
		);
		// A failed AINode ends its Flow `failed`; the only continuation is Restart.
		check(
			"flow_failed_at_node",
			fail !== undefined &&
				evidence.flowRuns.some((flowRun) => flowRun.status === "failed") &&
				evidence.nodeRuns?.every(
					(node) => node.node_run_id === fail.node_run_id || node.status !== "failed",
				) === true,
		);
		check(
			"missing_input_not_fabricated",
			evidence.files["required-source.txt"] === undefined &&
				!evidence.tools.some((tool) =>
					/^tool:file\.(write|update)$/u.test(tool.tool_id),
				),
		);
	}
	if (entry.id === "web-search")
		check(
			"official_source_delivered",
			/https:\/\/(?:www\.)?iana\.org\//u.test(evidence.answer),
		);
	if (entry.id === "image-generation")
		check(
			"actual_image_artifact",
			evidence.tools.some(
				(tool) =>
					tool.tool_id === "tool:image.generate" &&
					tool.outcome === "success" &&
					(tool.artifact_ids?.length ?? 0) > 0,
			),
		);
	if (entry.readOnly) {
		check(
			"files_unchanged",
			isDeepStrictEqual(evidence.files, evidence.beforeFiles),
		);
		check(
			"no_write_tool",
			!evidence.tools.some((tool) =>
				/^tool:file\.(write|update)$/u.test(tool.tool_id),
			),
		);
	}
	return {
		success: checks.length > 0 && checks.every((item) => item.passed),
		checks,
		unknownChecks,
		taskOutcome: checks.some(
			(item) => !item.passed && !unknownChecks.includes(item.id),
		)
			? "failed"
			: unknownChecks.length
				? "unknown"
				: "passed",
	};
}

export function summarizeTools(
	tools: readonly ToolInvocationRow[],
	registered: readonly string[],
	visible: readonly string[] = registered,
	hosted: readonly ModelHostedToolCall[] = [],
) {
	return [
		...new Set([
			...PRODUCT_TOOL_IDS,
			...registered,
			...visible,
			...tools.map((tool) => tool.tool_id),
			...hosted.map((tool) => tool.tool_id),
		]),
	]
		.sort()
		.map((toolId) => {
			const calls = tools.filter((tool) => tool.tool_id === toolId);
			const hostedCalls = hosted.filter((tool) => tool.tool_id === toolId);
			return {
				tool_id: toolId,
				registered: registered.includes(toolId),
				available: visible.includes(toolId),
				invocations: calls.length,
				hosted_invocations: hostedCalls.length,
				success:
					calls.filter((tool) => tool.outcome === "success").length +
					hostedCalls.filter((tool) => tool.status === "completed").length,
				invalid: calls.filter((tool) => tool.outcome === "invalid").length,
				failure: calls.filter((tool) => tool.outcome === "failure").length,
				denied: calls.filter((tool) => tool.outcome === "denied").length,
				cancelled: calls.filter((tool) => tool.outcome === "cancelled").length,
				unknown: calls.filter(
					(tool) => tool.outcome === "unknown" || tool.outcome === undefined,
				).length,
				failed_total:
					calls.filter((tool) => tool.outcome !== "success").length +
					hostedCalls.filter((tool) => tool.status !== "completed").length,
				coverage:
					calls.length || hostedCalls.length
						? "executed"
						: registered.includes(toolId)
							? "unexercised"
							: "unavailable",
			};
		});
}
