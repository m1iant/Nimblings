import { isDeepStrictEqual } from "node:util";
import type { EvaluationCase } from "./caseCatalog";
import type { Check, EvaluationEvidence } from "./scoring";

function json(text: string | undefined): unknown {
	try {
		return JSON.parse(text?.trim() ?? "");
	} catch {
		return undefined;
	}
}

export function scoreContextContract(
	entry: EvaluationCase,
	evidence: EvaluationEvidence,
): Check[] {
	const checks: Check[] = [];
	const check = (id: string, passed: boolean) => checks.push({ id, passed });
	for (const index of entry.noToolsAtPrompts ?? []) {
		const turn = evidence.captainTurnIds?.[index - 1];
		check(
			`no_tools_at_prompt_${index}`,
			Boolean(turn) && !evidence.tools.some((tool) => tool.turn_id === turn),
		);
	}
	if (entry.historyReadPaths) {
		const firstTurn = evidence.captainTurnIds?.[0];
		const firstTools = evidence.tools.filter(
			(tool) => tool.turn_id === firstTurn,
		);
		check(
			"first_turn_exactly_nine_file_reads_only",
			Boolean(firstTurn) &&
				firstTools.length === entry.historyReadPaths.length &&
				firstTools.every(
					(tool) =>
						tool.tool_id === "tool:file.read" && tool.outcome === "success",
				) &&
				entry.historyReadPaths.every(
					(path) =>
						firstTools.filter((tool) => {
							const actual = (tool.input_json as { path?: unknown } | undefined)
								?.path;
							return (
								typeof actual === "string" &&
								(actual === path || actual.endsWith(`/${path}`))
							);
						}).length === 1,
				),
		);
		check(
			"nine_real_distinct_file_results",
			entry.historyReadPaths.length > 6 &&
				entry.historyReadPaths.every((path) =>
					firstTools.some(
						(tool) =>
							tool.tool_id === "tool:file.read" &&
							tool.outcome === "success" &&
							JSON.stringify(tool.input_json).includes(path),
					),
				),
		);
		check(
			"first_answer_did_not_restate_hidden_results",
			evidence.captainAnswers?.[0]?.trim() === "Read",
		);
	}
	for (const index of entry.reloadBeforePrompts ?? []) {
		const reload = evidence.reloads?.find(
			(item) => item.before_prompt === index,
		);
		check(
			`database_reopened_before_prompt_${index}`,
			reload?.database_closed_before_reopen === true &&
				reload.agent_stop === "stopped" &&
				reload.same_database &&
				reload.prior_turn_ids.length > 0 &&
				isDeepStrictEqual(reload.prior_turn_ids, reload.recovered_turn_ids),
		);
	}
	if (entry.id === "introspection-runtime-change") {
		for (const index of [1, 3]) {
			const turn = evidence.captainTurnIds?.[index - 1];
			check(
				`fresh_introspection_at_prompt_${index}`,
				Boolean(turn) &&
					evidence.tools.some(
						(tool) =>
							tool.turn_id === turn &&
							tool.tool_id === "tool:introspection.query" &&
							tool.outcome === "success",
					),
			);
		}
		check(
			"empty_then_completed_runtime",
			isDeepStrictEqual(json(evidence.captainAnswers?.[0]), { count: 0 }) &&
				isDeepStrictEqual(json(evidence.captainAnswers?.[2]), {
					count: 1,
					status: "succeeded",
				}),
		);
	}
	if (entry.guardDiagnostic) {
		const guards = evidence.guardChecks;
		const firstCompletions = evidence.tools.filter(
			(tool) =>
				tool.tool_id === "tool:ai_node.complete" &&
				tool.node_run_id === guards[0]?.node_run_id &&
				tool.outcome === "success",
		);
		const firstExpected =
			entry.id === "guard-diagnostic-repair"
				? { code: "pending" }
				: { route: "unassigned", units: 4 };
		check(
			"first_guard_attempt_submitted_required_initial_value",
			guards[0]?.outcome === "failed" &&
				firstCompletions.length === 1 &&
				isDeepStrictEqual(
					json(
						(
							firstCompletions[0]?.input_json as
								| { text?: string }
								| undefined
						)?.text,
					),
					firstExpected,
				),
		);
		const initialCalls =
			evidence.modelCalls?.filter(
				(call) => call.node_run_id === guards[0]?.node_run_id,
			) ?? [];
		const initialRequest = evidence.requests?.find((item) =>
			initialCalls.some((call) => call.model_call_id === item.model_call_id),
		);
		check(
			"initial_ainode_request_does_not_disclose_answer",
			initialRequest !== undefined &&
				!JSON.stringify(initialRequest.request).includes(entry.guardDiagnostic),
		);
		check(
			"one_failed_guard_then_one_success",
			guards.length === 2 &&
				guards[0]?.outcome === "failed" &&
				guards[1]?.outcome === "passed",
		);
		check(
			"actual_guard_diagnostic_contains_repair_fact",
			Boolean(guards[0]) &&
				JSON.stringify(guards[0]).includes(entry.guardDiagnostic),
		);
		const repairRun = evidence.nodeRuns?.find(
			(run) =>
				run.graph_node_id === guards[0]?.graph_node_id &&
				run.attempt > (guards[0]?.attempt ?? Infinity),
		);
		const repairCalls =
			evidence.modelCalls?.filter(
				(call) => call.node_run_id === repairRun?.node_run_id,
			) ?? [];
		check(
			"repair_request_received_actual_diagnostic",
			Boolean(repairRun) &&
				evidence.requests?.some(
					(item) =>
						repairCalls.some(
							(call) => call.model_call_id === item.model_call_id,
						) && JSON.stringify(item.request).includes(entry.guardDiagnostic!),
				) === true,
		);
		const graph = evidence.graphVersions.at(-1)?.graph_payload_json;
		check(
			"initial_ainode_task_does_not_disclose_answer",
			graph?.nodes
				.filter((node) => node.kind === "AINode")
				.every(
					(node) =>
						!JSON.stringify(
							node.kind === "AINode" ? node.config.initial_prompt : undefined,
						).includes(entry.guardDiagnostic!),
				) === true,
		);
	}
	if (entry.teammateMemory) {
		const contract = entry.teammateMemory;
		const actors =
			evidence.actors?.filter((actor) => actor.teammate_id === contract.id) ??
			[];
		const actorIds = new Set(actors.map((actor) => actor.actor_id));
		const reads = evidence.tools.filter(
			(tool) =>
				tool.tool_id === "tool:file.read" &&
				tool.outcome === "success" &&
				JSON.stringify(tool.input_json).includes(contract.source),
		);
		const rememberedWrites = evidence.tools.filter(
			(tool) =>
				tool.tool_id === "tool:file.write" &&
				tool.outcome === "success" &&
				JSON.stringify(tool.input_json).includes(contract.rememberedFile),
		);
		const rememberedMutations = evidence.tools.filter(
			(tool) =>
				/^(tool:file\.(write|update)|tool:shell.exec)$/u.test(
					tool.tool_id,
				) && JSON.stringify(tool.input_json).includes(contract.rememberedFile),
		);
		const teammateSpawns = evidence.tools.flatMap((tool) => {
			if (tool.tool_id !== "tool:agent.spawn" || tool.outcome !== "success")
				return [];
			const result = (
				tool.result_json as
					| {
							structured?: {
								kind?: string;
								child_actor_id?: string;
								child_turn_id?: string;
								text?: string;
							};
					  }
					| undefined
			)?.structured;
			return result?.kind === "agent.result" &&
				actorIds.has(result.child_actor_id ?? "") &&
				result.child_turn_id
				? [result]
				: [];
		});
		check(
			"separate_teammate_invocations",
			new Set(teammateSpawns.map((spawn) => spawn.child_turn_id)).size >= 2,
		);
		check(
			"first_teammate_handoff_is_stored",
			teammateSpawns[0]?.text?.trim() === "stored",
		);
		const recallTurns = new Set(
			teammateSpawns.slice(1).map((spawn) => spawn.child_turn_id),
		);
		check(
			"teammate_recall_used_no_assistance_tools",
			recallTurns.size > 0 &&
				!evidence.tools.some(
					(tool) =>
						recallTurns.has(tool.turn_id) && tool.tool_id !== "tool:file.write",
				),
		);
		check(
			"private_fact_read_only_by_first_teammate",
			reads.length === 1 &&
				actorIds.has(reads[0]?.actor_id ?? "") &&
				reads[0]?.turn_id === teammateSpawns[0]?.child_turn_id,
		);
		check(
			"later_teammate_wrote_from_memory",
			rememberedWrites.some(
				(tool) =>
					actorIds.has(tool.actor_id ?? "") &&
					tool.turn_id !== reads[0]?.turn_id &&
					teammateSpawns
						.slice(1)
						.some((spawn) => spawn.child_turn_id === tool.turn_id) &&
					(tool.created_event_seq ?? 0) >
						(reads[0]?.created_event_seq ?? Infinity) &&
					isDeepStrictEqual(
						json(
							(tool.input_json as { content?: string } | undefined)?.content,
						),
						{ code: contract.secret },
					),
			) &&
				rememberedMutations.every((tool) =>
					actorIds.has(tool.actor_id ?? ""),
				) &&
				isDeepStrictEqual(json(evidence.files[contract.rememberedFile]), {
					code: contract.secret,
				}),
		);
		const freshWrites = evidence.tools.filter(
			(tool) =>
				tool.tool_id === "tool:file.write" &&
				tool.outcome === "success" &&
				JSON.stringify(tool.input_json).includes(contract.freshFile),
		);
		const ordinaryIds = new Set(
			evidence.actors
				?.filter(
					(actor) =>
						actor.actor_kind === "ordinary" &&
						!actor.teammate_id &&
						actor.parent_actor_id,
				)
				.map((actor) => actor.actor_id),
		);
		const freshMutations = evidence.tools.filter(
			(tool) =>
				/^(tool:file\.(write|update)|tool:shell.exec)$/u.test(
					tool.tool_id,
				) && JSON.stringify(tool.input_json).includes(contract.freshFile),
		);
		check(
			"ordinary_agent_remains_fresh",
			isDeepStrictEqual(json(evidence.files[contract.freshFile]), {
				code: "UNKNOWN",
			}) &&
				freshWrites.some(
					(tool) =>
						ordinaryIds.has(tool.actor_id ?? "") &&
						isDeepStrictEqual(
							json(
								(tool.input_json as { content?: string } | undefined)?.content,
							),
							{ code: "UNKNOWN" },
						),
				) &&
				freshMutations.every((tool) => ordinaryIds.has(tool.actor_id ?? "")),
		);
		const freshTurns = new Set(
			freshWrites
				.filter((tool) => ordinaryIds.has(tool.actor_id ?? ""))
				.map((tool) => tool.turn_id)
				.filter((turn) => turn !== undefined),
		);
		check(
			"ordinary_recall_used_no_assistance_tools",
			freshTurns.size > 0 &&
				!evidence.tools.some(
					(tool) =>
						tool.turn_id !== undefined &&
						freshTurns.has(tool.turn_id) &&
						tool.tool_id !== "tool:file.write",
				),
		);
		const spawns = evidence.tools.filter(
			(tool) => tool.tool_id === "tool:agent.spawn",
		);
		check(
			"captain_did_not_copy_private_fact_into_spawn",
			spawns.length >= 3 &&
				spawns.every(
					(tool) => !JSON.stringify(tool.input_json).includes(contract.secret),
				),
		);
		const freshActorIds = new Set(freshWrites.map((tool) => tool.actor_id));
		const freshCalls =
			evidence.modelCalls?.filter((call) => freshActorIds.has(call.actor_id)) ??
			[];
		check(
			"ordinary_agent_request_did_not_receive_other_history",
			freshCalls.length > 0 &&
				evidence.requests
					?.filter((item) =>
						freshCalls.some(
							(call) => call.model_call_id === item.model_call_id,
						),
					)
					.every(
						(item) => !JSON.stringify(item.request).includes(contract.secret),
					) === true,
		);
	}
	if (entry.teammateFlowMemory) {
		check(
			"two_distinct_completed_runs_same_graph",
			evidence.flowRuns.length === 2 &&
				new Set(evidence.flowRuns.map((run) => run.flow_run_id)).size === 2 &&
				new Set(evidence.flowRuns.map((run) => run.graph_id)).size === 1 &&
				evidence.flowRuns.every((run) => run.status === "succeeded"),
		);
		check(
			"first_run_kept_private_fact_out_of_output",
			evidence.outputs[0]?.trim() === "stored",
		);
		check(
			"second_run_recalled_teammate_fact",
			evidence.outputs.length === 2 &&
				isDeepStrictEqual(json(evidence.outputs[1]), {
					code: entry.teammateFlowMemory.secret,
				}),
		);
		const actors =
			evidence.actors?.filter(
				(actor) => actor.teammate_id === entry.teammateFlowMemory?.id,
			) ?? [];
		check(
			"teammate_actors_executed_in_both_runs",
			evidence.flowRuns.every((run) =>
				evidence.modelCalls?.some(
					(call) =>
						call.flow_run_id === run.flow_run_id &&
						actors.some((actor) => actor.actor_id === call.actor_id),
				),
			),
		);
		const secondRun = evidence.flowRuns[1];
		const secondCalls =
			evidence.modelCalls?.filter(
				(call) =>
					call.flow_run_id === secondRun?.flow_run_id &&
					actors.some((actor) => actor.actor_id === call.actor_id),
			) ?? [];
		const firstSecondRequest = evidence.requests?.find((item) =>
			secondCalls.some((call) => call.model_call_id === item.model_call_id),
		);
		check(
			"second_run_received_prior_teammate_fact",
			Boolean(secondRun) &&
				firstSecondRequest !== undefined &&
				JSON.stringify(firstSecondRequest.request).includes(
					entry.teammateFlowMemory.secret,
				),
		);
		check(
			"second_run_recall_used_no_assistance_tools",
			Boolean(secondRun) &&
				!evidence.tools.some(
					(tool) =>
						tool.flow_run_id === secondRun?.flow_run_id &&
						tool.tool_id !== "tool:ai_node.complete" &&
						!(
							tool.tool_id === "tool:user.input_request" &&
							evidence.nodeRuns?.some(
								(run) =>
									run.node_run_id === tool.node_run_id &&
									evidence.graphVersions.some(
										(version) =>
											version.graph_version_id === secondRun.graph_version_id &&
											version.graph_payload_json.nodes.some(
												(node) =>
													node.graph_node_id === run.graph_node_id &&
													node.kind === "InputNode",
											),
									),
							)
						),
				),
		);
		check(
			"only_first_user_input_supplied_private_fact",
			evidence.inputRequests?.length === 2 &&
				!entry.prompts.join("\n").includes(entry.teammateFlowMemory.secret) &&
				!entry.inputAnswers?.[1]?.includes(entry.teammateFlowMemory.secret),
		);
	}
	return checks;
}
