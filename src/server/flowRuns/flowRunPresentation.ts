import { nodeResultContentUrl, outputContentUrl } from "../readModel/contentUrls";
import { displayedValueKind } from "./flowValueKind";
import { asJsonObject, aiNodeResultFromNodeValue, displayRunStatus, type JsonValue } from "../../core";
import { DEFAULT_RUNTIME_LIMITS } from "../../execution";
import type { GraphDefinition } from "../../graph";
import {
	listFlowRuns,
	listInputRequestsSync,
	type FlowRunRow,
	type GraphVersionRow,
	type GuardCheckRow,
	type NodeRunRow,
	type NodeResultRow,
	type OutputNodeEmissionRow,
} from "../../storage";
import { readConversationLatestAssistantOutputSync, readConversationRoomSync, readFlowRunAttemptLinksSync, readFlowRunBlockedRoomsSync } from "../../storage";
import { readArtifactDetail } from "../operations/artifactPages";
import { readTeammateNames } from "../settings/teammateNames";
import type { AppServerContext } from "../bootstrap/contextTypes";
import { nodeResultContentSource, outputEmissionContentSource, previewFlowRunOutputContent } from "./flowOutputContent";
import type { NodeRunSummaryDTO } from "./flowRunPageContracts";
import {
	currentNodeLifecycle,
	readFlowRunNodeLifecycles,
} from "./flowRunNodeLifecycle";
import type {
	BlockedAINodeDTO,
	ConversationRoomDTO,
	FlowRunInputPresentationDTO,
	InputRequestAskerDTO,
	FlowRunNodeAttemptDTO,
	FlowRunNodeAttemptGuardDTO,
	FlowRunNodeAttemptOutputDTO,
	FlowRunNodeAttemptSymbol,
	FlowRunNodeLifecycleStepDTO,
	FlowRunNodeVisitDTO,
	FlowRunOutputPresentationDTO,
	FlowRunPresentationDTO,
} from "./flowRunPresentationContracts";
import {
	failureLabel,
	guardIdValue,
	visibleFailureText,
	type NodeFailureDTO,
	normalizeNodeFailure,
} from "./nodeFailure";
import { readFlowRunReachedEnd } from "./flowReachedEnd";
import { readOperationDetail } from "../operations/operationShell";
import {
	materializeUserVisibleToolJson,
} from "../operations/toolDetailMaterialization";

type PresentationInput = {
	flow: FlowRunRow;
	snapshot: GraphVersionRow;
	graph: GraphDefinition;
	runs: NodeRunRow[];
	summaries: NodeRunSummaryDTO[];
	results: NodeResultRow[];
	outputs: OutputNodeEmissionRow[];
	/** Recorded guard facts; attempts read their passed/failed marks from here. */
	guardChecks?: GuardCheckRow[];
};

import { compareFlowRunVisitFirstRuns, groupFlowRunVisitRuns } from "./flowRunVisitGroups";

type AttemptLink = ReturnType<typeof readFlowRunAttemptLinksSync>[number];

export async function buildFlowRunPresentation(
	context: AppServerContext,
	input: PresentationInput,
): Promise<FlowRunPresentationDTO> {
	const requests = await flowRunInputPresentations(
		context,
		input.flow.flow_run_id,
	);
	const links = readFlowRunAttemptLinksSync(context.db, input.flow.flow_run_id);
	const lifecycles = readFlowRunNodeLifecycles(context, input);
	const siblings = (await listFlowRuns(context.db)).filter(
		(run) => run.graph_id === input.snapshot.graph_id,
	);
	const outputs = input.outputs.map((output) =>
		outputPresentation(context, output, input.graph, input.results),
	);
	const blocked = await blockedAINodesForFlowRun(context, input.flow.flow_run_id, requests);
	const reachedEnd = readFlowRunReachedEnd(context.db, input.flow.flow_run_id, input.graph);
	const visits = projectFlowRunVisits(context, input, requests, links, lifecycles);
	const waitingForUser = nodeRunsWaitingForUser(input.flow, input.runs, blocked);
	for (const visit of visits) {
		const last = visit.attempts.at(-1);
		if (last && waitingForUser.has(last.node_run_id)) visit.needs_user_input = true;
	}
	return {
		graph_name: input.snapshot.name,
		graph_revision_no: input.snapshot.revision_ordinal,
		run_index:
			siblings.findIndex((run) => run.flow_run_id === input.flow.flow_run_id) +
			1,
		visits,
		input_requests: presentedInputRequests(requests),
		...(blocked.length > 0 ? { blocked_ai_nodes: blocked } : {}),
		outputs,
		...(reachedEnd ? { reached_end: { graph_node_id: reachedEnd.graph_node_id, label: reachedEnd.label, of_several: reachedEnd.of_several } } : {}),
	};
}

/**
 * The NodeRuns that wait for the user right now: a questionnaire or InputNode question (waiting_input),
 * an interaction wait, or an AINode that ended its reply in plain text and waits in its room. One answer
 * for the canvas glow and the Progress row, so neither works it out on its own.
 */
export function nodeRunsWaitingForUser(
	flowRun: Pick<FlowRunRow, "status">,
	runs: readonly Pick<NodeRunRow, "node_run_id" | "status">[],
	blocked: readonly (Pick<BlockedAINodeDTO, "node_run_id"> & Partial<Pick<BlockedAINodeDTO, "reason">>)[],
): Set<string> {
	if (["succeeded", "failed", "cancelled", "interrupted"].includes(flowRun.status)) return new Set();
	return new Set([
		...runs.filter((run) => run.status === "waiting_input" || run.status === "waiting_interaction").map((run) => run.node_run_id),
		...blocked.filter(room => room.reason !== "interrupting").map((room) => room.node_run_id),
	]);
}

/** The Shell command a ShellNode (or a shell.exec ToolNode) attempt ran, so the page can show its console output. */
function shellCommandField(
	context: AppServerContext,
	nodeKind: string,
	nodeRunId: string,
): { shell_tool_invocation_id?: string } {
	if (nodeKind !== "ShellNode" && nodeKind !== "ToolNode") return {};
	const row = context.db.sqlite
		.prepare(`SELECT tool_invocation_id FROM tool_invocations
			WHERE direct_node_run_id=? AND tool_id='tool:shell.exec' LIMIT 1`)
		.get(nodeRunId) as { tool_invocation_id: string } | null | undefined;
	return row ? { shell_tool_invocation_id: row.tool_invocation_id } : {};
}

/** A waiting AINode is answered in its Conversation and listed as blocked, not as a question card. */
export function presentedInputRequests(
	requests: readonly FlowRunInputPresentationDTO[],
): FlowRunInputPresentationDTO[] {
	return requests.filter((request) => request.status !== "pending" || request.asked_by.kind !== "ai_node");
}

/** The node room a Conversation's agent is in, named for the page. */
export function conversationRoomDTO(context: AppServerContext, conversationId: string): ConversationRoomDTO | undefined {
	const room = readConversationRoomSync(context.db, conversationId);
	if (room.kind === "none") return undefined;
	const graph = flowRunGraphFacts(context, room.flow_run_id);
	return {
		flow_run_id: room.flow_run_id,
		node_run_id: room.node_run_id,
		graph_node_id: room.graph_node_id,
		node_label: graph.labels.get(room.graph_node_id) ?? room.graph_node_id,
		graph_id: graph.graphId,
		graph_version_id: graph.graphVersionId,
		state: room.kind,
		...(room.kind === "waiting_reply" && room.waiting_reason ? { waiting_reason: room.waiting_reason } : {}),
		...(room.kind === "interrupting" ? { interrupt_cleanup: { state: room.interrupt_cleanup.state === "blocked" ? "blocked" as const : "pending" as const,
			command_id: room.interrupt_cleanup.command_id, client_command_id: room.interrupt_cleanup.client_command_id, old_turn_id: room.turn_id, error_codes: room.interrupt_cleanup.error_codes } } : {}),
	};
}

/** The AINodes of one FlowRun waiting for the user: on a questionnaire, or after a plain-text reply. */
export async function blockedAINodesForFlowRun(
	context: AppServerContext,
	flowRunId: string,
	inputs?: readonly FlowRunInputPresentationDTO[],
): Promise<BlockedAINodeDTO[]> {
	const rooms = readFlowRunBlockedRoomsSync(context.db, flowRunId);
	if (rooms.length === 0) return [];
	const graph = flowRunGraphFacts(context, flowRunId);
	const questionnaireIds = new Set(rooms.flatMap((room) => (room.kind === "questionnaire" ? [room.input_request_id] : [])));
	const questions = inputs ?? (questionnaireIds.size > 0 ? await flowRunInputPresentations(context, flowRunId, questionnaireIds) : []);
	const teammateNames = await readTeammateNames(context);
	return rooms.map((room) => {
		const owner = context.db.sqlite
			.prepare(`
				SELECT actor.teammate_id FROM conversations conversation
				JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
				WHERE conversation.conversation_id=? AND actor.actor_kind='teammate'
			`)
			.get(room.conversation_id) as { teammate_id: string | null } | null | undefined;
		const teammateName = owner?.teammate_id ? teammateNames.get(owner.teammate_id) ?? owner.teammate_id : undefined;
		const question = room.kind === "questionnaire"
			? questions.find((input) => input.input_request_id === room.input_request_id)
			: undefined;
		const reply = room.kind === "waiting_reply"
			? context.db.transaction((tx) => readConversationLatestAssistantOutputSync(tx, room.conversation_id, room.turn_id))
			: undefined;
		const ended = room.kind === "waiting_reply"
			? (context.db.sqlite.prepare("SELECT terminal_at FROM turns WHERE turn_id=?").get(room.turn_id) as { terminal_at: string | null } | null | undefined)?.terminal_at
			: undefined;
		return {
			flow_run_id: flowRunId,
			node_run_id: room.node_run_id,
			graph_node_id: room.graph_node_id,
			node_label: graph.labels.get(room.graph_node_id) ?? room.graph_node_id,
			...(owner?.teammate_id ? { teammate_id: owner.teammate_id } : {}),
			...(teammateName ? { teammate_name: teammateName } : {}),
			conversation_id: room.conversation_id,
			graph_id: graph.graphId,
			graph_version_id: graph.graphVersionId,
			reason: room.kind,
			...(room.kind === "waiting_reply" && room.waiting_reason ? { waiting_reason: room.waiting_reason } : {}),
			...(room.kind === "interrupting" ? { interrupt_cleanup: { state: room.interrupt_cleanup.state === "blocked" ? "blocked" as const : "pending" as const,
				command_id: room.interrupt_cleanup.command_id, client_command_id: room.interrupt_cleanup.client_command_id, old_turn_id: room.turn_id, error_codes: room.interrupt_cleanup.error_codes } } : {}),
			preview: visibleFailureText(question?.question ?? reply?.text_body ?? "", 600),
			since: question?.created_at ?? ended ?? "",
		};
	});
}

export function projectFlowRunVisits(
	context: AppServerContext,
	input: PresentationInput,
	requests: FlowRunInputPresentationDTO[],
	links: AttemptLink[],
	lifecycles?: Map<string, FlowRunNodeLifecycleStepDTO[]>,
): FlowRunNodeVisitDTO[] {
	const linkByRun = new Map(links.map((link) => [link.node_run_id, link]));
	const summaryByRun = new Map(
		input.summaries.map((run) => [run.node_run_id, run]),
	);
	const nodeById = new Map(
		input.graph.nodes.map((node) => [node.graph_node_id, node]),
	);
	const runById = new Map(input.runs.map((run) => [run.node_run_id, run]));
	const resultByRun = new Map(
		input.results.map((result) => [result.node_run_id, result]),
	);
	const guardChecksByRun = new Map<string, GuardCheckRow[]>();
	for (const check of input.guardChecks ?? []) {
		const bucket = guardChecksByRun.get(check.node_run_id) ?? [];
		bucket.push(check);
		guardChecksByRun.set(check.node_run_id, bucket);
	}
	const maxRepairAttempts = DEFAULT_RUNTIME_LIMITS.maxRepairAttemptsPerNode;
	const nodeLabel = (graphNodeId: string | undefined) => {
		const node = graphNodeId ? nodeById.get(graphNodeId) : undefined;
		return node ? (node.label ?? node.kind) : undefined;
	};
	const groups = groupFlowRunVisitRuns({ ...input, runs: input.runs.filter((run) => summaryByRun.has(run.node_run_id)) }, links);
	const groupByRun = new Map(groups.flatMap((group) => group.runs.map((run) => [run.node_run_id, group] as const)));
	const visitById = new Map<string, FlowRunNodeVisitDTO>();
	const visits: FlowRunNodeVisitDTO[] = [];
	const runs = [...input.runs].sort(
		(a, b) =>
			a.graph_node_id.localeCompare(b.graph_node_id) || a.attempt - b.attempt,
	);
	for (const run of runs) {
		const node = nodeById.get(run.graph_node_id);
		const summary = summaryByRun.get(run.node_run_id);
		if (
			!node ||
			!summary ||
			node.kind === "StartNode" ||
			node.kind === "EndNode"
		)
			continue;
		const link = linkByRun.get(run.node_run_id);
		const group = groupByRun.get(run.node_run_id);
		if (!group) continue;
		const previousVisit = visitById.get(group.visit_id);
		const error = normalizeNodeFailure(run.error_json);
		const guard = attemptGuard(
			guardChecksByRun.get(run.node_run_id) ?? [],
			maxRepairAttempts,
		);
		const repairRequestedByLabel =
			link?.kind === "guard_repair" && link.triggering_node_run_id
				? nodeLabel(runById.get(link.triggering_node_run_id)?.graph_node_id)
				: undefined;
		const repair = repairPosition(link, guardChecksByRun, maxRepairAttempts);
		const candidateResult = resultByRun.get(run.node_run_id);
		const result =
			candidateResult?.flow_run_id === run.flow_run_id &&
			candidateResult.graph_node_id === run.graph_node_id &&
			candidateResult.attempt === run.attempt
				? candidateResult
				: undefined;
		const baseSummary = attemptSummary(
			input.graph,
			summary,
			result,
			requests,
			error,
			input.outputs,
		);
		const cause = link?.kind ?? "arrival";
		const label = attemptLabel({
			run,
			summary,
			cause,
			error,
			guard,
			repairRequestedByLabel,
			repair,
			// An input guard can only be repaired when the blamed producer is an
			// AINode; otherwise no automatic repair was ever possible.
			repairSourceIsAINode:
				nodeById.get(guard?.repair_source_graph_node_id ?? "")?.kind ===
				"AINode",
		});
		const attempt: FlowRunNodeAttemptDTO = {
			...summary,
			cause,
			summary: baseSummary,
			lifecycle: lifecycles?.get(run.node_run_id) ?? currentNodeLifecycle(run),
			...(result ? { output: attemptOutput(context, result) } : {}),
			...shellCommandField(context, node.kind, run.node_run_id),
			...(error ? { error } : {}),
			...durationField(run),
			symbol: attemptSymbol(run.status, summary.execution_state, Boolean(run.started_at)),
			...(label ? { label } : {}),
			detail_line: detailLine({
				summary: baseSummary,
				cause,
				error,
				guard,
				repair,
				repairRequestedByLabel,
				producerLabel: nodeLabel(guard?.repair_source_graph_node_id),
			}),
			...(guard ? { guard: guard.dto } : {}),
			...(repairRequestedByLabel
				? { repair_requested_by_label: repairRequestedByLabel }
				: {}),
		};
		let visit = previousVisit;
		if (!visit) {
			const visitNo = group.visit_no;
			visit = {
				visit_id: group.visit_id,
				graph_node_id: node.graph_node_id,
				visit_no: visitNo,
				label: node.label ?? node.kind,
				node_kind: node.kind,
				status: run.status,
				execution_state: summary.execution_state,
				started_at: run.started_at,
				attempts: [],
				summary: attempt.summary,
			};
			visits.push(visit);
		}
		visit.attempts.push(attempt);
		visit.status = run.status;
		visit.execution_state = summary.execution_state;
		visit.summary = attempt.summary;
		visit.started_at ??= run.started_at;
		visitById.set(group.visit_id, visit);
	}
	let pausePoint: FlowRunNodeAttemptDTO | undefined;
	// A Flow paused inside a node (an interrupted AINode conversation) shows
	// that node as Paused; "paused here" marks a boundary pause between nodes.
	const pausedInsideNode = visits.some((visit) => visit.status === "paused");
	for (const visit of visits) {
		const last = visit.attempts.at(-1);
		if (!last?.terminal_at) continue;
		visit.ended_at = last.terminal_at;
		// Only the most recently settled attempt is where a paused Flow stopped.
		if (
			input.flow.status === "paused" &&
			!pausedInsideNode &&
			(!pausePoint?.terminal_at || last.terminal_at > pausePoint.terminal_at)
		)
			pausePoint = last;
	}
	if (pausePoint) pausePoint.paused_after = true;
	return visits.sort((a, b) => compareFlowRunVisitFirstRuns(a.attempts[0]!, b.attempts[0]!, a.visit_id, b.visit_id));
}

function attemptOutput(
	context: AppServerContext,
	result: NodeResultRow,
): FlowRunNodeAttemptOutputDTO {
	// Reuse the full business-output reader: the preview shows what the node wrote.
	const visible = previewFlowRunOutputContent(nodeResultContentSource(result),
		result.value_kind,
	);
	return {
		node_result_id: result.node_result_id,
		content_url: nodeResultContentUrl(context.sessionId, result.flow_run_id, result.node_result_id),
		value_kind: displayedValueKind(result),
		text: visible.text,
		truncated: visible.omitted,
		omitted_chars: visible.omittedChars,
	};
}

function durationField(run: NodeRunRow): { duration_ms?: number } {
	if (!run.started_at || !run.terminal_at) return {};
	const duration = Date.parse(run.terminal_at) - Date.parse(run.started_at);
	return Number.isFinite(duration) ? { duration_ms: Math.max(0, duration) } : {};
}

export function attemptSymbol(
	status: string,
	executionState: NodeRunSummaryDTO["execution_state"],
	started = false,
): FlowRunNodeAttemptSymbol {
	// Started and unfinished work is running whatever its internal step: a tool call, a spawned
	// Agent, or the `ready` it passes through after each wait.
	if (displayRunStatus(status, { started }) === "running") return "running";
	switch (status) {
		case "pending":
		case "ready":
			return "queued";
		case "waiting_input":
			return "waiting";
		case "succeeded":
			return executionState === "completed" ? "done" : "ran";
		case "failed":
			return "failed";
		case "cancelled":
		case "interrupted":
			return "stopped";
		default:
			return "queued";
	}
}

type AttemptGuard = {
	dto: FlowRunNodeAttemptGuardDTO;
	/** repair.selected of the failed check; false means no repair was planned. */
	repair_selected?: boolean;
	repair_source_graph_node_id?: string;
};

function attemptGuard(
	checks: GuardCheckRow[],
	maxRepairAttempts: number,
): AttemptGuard | undefined {
	if (checks.length === 0) return undefined;
	const dto: FlowRunNodeAttemptGuardDTO = {};
	let repairSelected: boolean | undefined;
	let repairSource: string | undefined;
	for (const check of checks) {
		const guardId = guardIdValue(check.guard_id);
		if (!guardId) continue;
		dto[guardId] = check.outcome;
		if (check.outcome !== "failed") continue;
		const result = asJsonObject(
			materializeUserVisibleToolJson(check.result_json).value,
		);
		if (typeof result?.reason === "string" && dto.reason === undefined)
			dto.reason = visibleFailureText(result.reason, 1200);
		const repair = asJsonObject(result?.repair);
		if (repair) {
			if (typeof repair.selected === "boolean") repairSelected = repair.selected;
			if (typeof repair.source_graph_node_id === "string")
				repairSource = repair.source_graph_node_id;
			if (
				typeof repair.repair_attempt === "number" &&
				Number.isInteger(repair.repair_attempt)
			) {
				dto.repair_attempt = repair.repair_attempt;
				dto.max_repair_attempts = maxRepairAttempts;
			}
		}
	}
	return {
		dto,
		...(repairSelected !== undefined ? { repair_selected: repairSelected } : {}),
		...(repairSource ? { repair_source_graph_node_id: repairSource } : {}),
	};
}

type RepairPosition = { attempt: number; max: number } | undefined;

/** k/N of a guard_repair attempt, read from the failed check its link names. No number is made up when that check or its repair attempt is missing. */
function repairPosition(
	link: AttemptLink | undefined,
	guardChecksByRun: Map<string, GuardCheckRow[]>,
	maxRepairAttempts: number,
): RepairPosition {
	if (link?.kind !== "guard_repair" || !link.guard_check_id) return undefined;
	const planningRun = link.triggering_node_run_id ?? link.previous_node_run_id;
	const check = (guardChecksByRun.get(planningRun) ?? []).find(
		(candidate) => candidate.guard_check_id === link.guard_check_id,
	);
	if (!check) return undefined;
	const repair = asJsonObject(asJsonObject(check.result_json)?.repair);
	if (
		typeof repair?.repair_attempt === "number" &&
		Number.isInteger(repair.repair_attempt)
	)
		return { attempt: repair.repair_attempt, max: maxRepairAttempts };
	return undefined;
}

function attemptLabel(input: {
	run: NodeRunRow;
	summary: NodeRunSummaryDTO;
	cause: FlowRunNodeAttemptDTO["cause"];
	error: NodeFailureDTO | undefined;
	guard: AttemptGuard | undefined;
	repairRequestedByLabel: string | undefined;
	repair: RepairPosition;
	repairSourceIsAINode: boolean;
}): string | undefined {
	const status = input.run.status;
	if (status === "failed") {
		const kind = input.error?.kind ?? "unknown";
		const repairSelected = input.guard?.repair_selected;
		if (kind === "output_guard")
			return repairSelected === false
				? "output guard · no repairs left"
				: "output guard";
		if (kind === "input_guard") {
			if (repairSelected !== false) return "input guard";
			return input.repairSourceIsAINode
				? "input guard · no repairs left"
				: "input guard · cannot repair";
		}
		return input.error ? failureLabel(input.error) : "failed";
	}
	if (status === "cancelled") return "stopped";
	if (status === "interrupted") return "interrupted";
	if (status === "waiting_input") return "waiting answer";
	if (input.cause === "guard_repair") {
		if (input.repairRequestedByLabel)
			return `repair for ${input.repairRequestedByLabel}`;
		return input.repair
			? `repair ${input.repair.attempt}/${input.repair.max}`
			: "repair";
	}
	if (input.cause === "guard_recheck") return "re-check";
	return undefined;
}

function detailLine(input: {
	summary: string;
	cause: FlowRunNodeAttemptDTO["cause"];
	error: NodeFailureDTO | undefined;
	guard: AttemptGuard | undefined;
	repair: RepairPosition;
	repairRequestedByLabel: string | undefined;
	producerLabel: string | undefined;
}): string {
	const parts: string[] = [];
	if (input.error) {
		const label = failureLabel(input.error);
		const reason =
			input.error.kind === "output_guard" || input.error.kind === "input_guard"
				? (input.guard?.dto.reason ?? input.error.message)
				: input.error.message;
		parts.push(`${capitalize(label)} failed: ${reason}`);
		const planned = input.guard?.dto.repair_attempt;
		const max = input.guard?.dto.max_repair_attempts;
		if (input.guard?.repair_selected && planned !== undefined && max !== undefined) {
			parts.push(
				input.error.kind === "input_guard" && input.producerLabel
					? `repair ${planned} of ${max} requested from ${input.producerLabel}`
					: `repair ${planned} of ${max} for this node in this run`,
			);
		} else if (input.guard?.repair_selected === false) {
			parts.push("no automatic repair left");
		}
	} else {
		parts.push(input.summary);
		if (input.cause === "guard_repair") {
			parts.push(
				input.repairRequestedByLabel
					? `repair requested by ${input.repairRequestedByLabel}`
					: input.repair
						? `repair ${input.repair.attempt} of ${input.repair.max} for this node in this run`
						: "repair attempt",
			);
		} else if (input.cause === "guard_recheck") {
			parts.push("checked again after the upstream repair");
		}
	}
	return parts.filter((part) => part.length > 0).join(" · ");
}

function capitalize(value: string): string {
	return value.charAt(0).toUpperCase() + value.slice(1);
}

export function attemptSummary(
	graph: GraphDefinition,
	run: NodeRunSummaryDTO,
	result: NodeResultRow | undefined,
	requests: FlowRunInputPresentationDTO[],
	error: NodeFailureDTO | undefined,
	outputs: OutputNodeEmissionRow[],
): string {
	if (error) return `${failureLabel(error)}: ${error.message}`;
	const request = requests.find(
		(candidate) => candidate.node_run_id === run.node_run_id,
	);
	if (request)
		return request.status === "answered"
			? `Answered: ${request.answer_preview?.text ?? "Answer received"}`
			: request.question;
	if (run.selected_edge_id) {
		const edge = graph.edges.find(
			(candidate) => candidate.edge_id === run.selected_edge_id,
		);
		const target =
			edge &&
			graph.nodes.find(
				(candidate) => candidate.graph_node_id === edge.to.graph_node_id,
			);
		return target
			? `Selected ${target.label ?? target.kind}`
			: "Branch selected";
	}
	// OutputNodes publish no NodeResult; their emitted text is the summary verbatim.
	const emission = outputs.find(
		(candidate) => candidate.node_run_id === run.node_run_id,
	);
	if (emission) return visibleFailureText(emission.output_text, 400);
	if (result)
		return visibleFailureText(
			result.value_kind === "json"
				? readableFlowRunValue(result.json_body)
				: (result.text_body ?? result.result_text),
			400,
		);
	if (run.ai_node_interaction)
		return (
			run.ai_node_interaction.latest_assistant_output_preview?.text ??
			"Waiting for your guidance"
		);
	const node = graph.nodes.find(
		(candidate) => candidate.graph_node_id === run.graph_node_id,
	);
	if (node?.kind === "ShellNode" && node.config.command)
		return visibleFailureText(node.config.command, 400);
	return (
		(
			{
				pending: "Waiting to start",
				ready: "Ready to start",
				running: "Working",
				waiting_input: "Waiting for an answer",
				waiting_agent: "Working",
				waiting_tool: "Working",
				succeeded: "Execution completed",
				cancelled: "Stopped",
				interrupted: "Execution interrupted",
			} as Record<string, string>
		)[displayRunStatus(run.status, { started: Boolean(run.started_at) })] ?? ""
	);
}

export async function flowRunInputPresentations(
	context: AppServerContext,
	flowRunId: string,
	requestIds?: ReadonlySet<string>,
): Promise<FlowRunInputPresentationDTO[]> {
	const inputs: FlowRunInputPresentationDTO[] = [];
	let graph: FlowRunGraphFacts | undefined;
	for (const request of await listInputRequestsSync(context.db, flowRunId)) {
		if (requestIds && !requestIds.has(request.input_request_id)) continue;
		const detail = await readOperationDetail(context, request.input_request_id);
		// Both an InputNode and an AINode of this run can wait for the person;
		// parallel branches may wait at the same time and each is answered on its own.
		if (detail.status !== "ok" || detail.view.kind !== "input" || detail.view.request_state === "not_created") continue;
		const view = detail.view;
		if (!view.node_run_id || !view.graph_node_id) continue;
		graph ??= flowRunGraphFacts(context, flowRunId);
		const askedBy: InputRequestAskerDTO = {
			kind: view.source_kind === "input_node" ? "input_node" : "ai_node",
			graph_node_id: view.graph_node_id,
			node_label: graph.labels.get(view.graph_node_id) ?? view.graph_node_id,
			node_run_id: view.node_run_id,
			flow_run_id: flowRunId,
			graph_id: graph.graphId,
			graph_version_id: graph.graphVersionId,
			...(view.source_kind !== "input_node" ? askingConversation(context, view.input_request_id) : {}),
		};
		const answer = view.answer_present
			? summarizeFlowRunValue(view.answer_value)
			: undefined;
		inputs.push({
			input_request_id: view.input_request_id,
			node_run_id: view.node_run_id,
			graph_node_id: view.graph_node_id,
			asked_by: askedBy,
			status: view.status,
			question: view.question,
			answer_label: view.answer_label,
			...(answer
				? {
						answer_preview: {
							...answer,
							truncated: answer.truncated || Boolean(view.answer_value_omitted),
						},
					}
				: {}),
			created_at: view.created_at,
			answered_at: view.answered_at,
		});
	}
	return inputs;
}

/** Preserve the source value kind for formatted business output; text stays verbatim. */
export function outputPresentation(
	context: AppServerContext,
	output: OutputNodeEmissionRow,
	graph: GraphDefinition,
	results: NodeResultRow[],
): FlowRunOutputPresentationDTO {
	const source = results.find(
		(result) => result.node_result_id === output.source_node_result_id,
	);
	const materialized = previewFlowRunOutputContent(outputEmissionContentSource(output, source), source?.value_kind);
	const text = materialized.text;
	const truncated = materialized.omitted;
	return {
		output_emission_id: output.output_emission_id,
		value_kind: displayedValueKind(source),
		node_run_id: output.node_run_id,
		source_node_result_id: output.source_node_result_id,
		graph_node_id: output.graph_node_id,
		label:
			graph.nodes.find((node) => node.graph_node_id === output.graph_node_id)
				?.label ?? "Output",
		text,
		truncated,
		content_url: outputContentUrl(context.sessionId, output.flow_run_id, output.output_emission_id),
		artifacts: (output.artifact_ids ?? []).flatMap((artifactId) => {
			const artifact = readArtifactDetail(context, artifactId);
			if (artifact.status !== "ok") return [];
			return [
				{
					artifact_id: artifact.artifact_id,
					kind: artifact.mime.startsWith("image/")
						? ("image" as const)
						: ("file" as const),
					mime: artifact.mime,
					content_url: artifact.content_url,
					label: artifact.mime.startsWith("image/")
						? "Generated image"
						: "Output file",
				},
			];
		}),
	};
}

/** Business values become bounded prose, never an internal JSON dump. */
export function readableFlowRunValue(
	value: JsonValue | undefined,
): string {
	return summarizeFlowRunValue(value).text;
}

function summarizeFlowRunValue(
	value: JsonValue | undefined,
): { text: string; truncated: boolean } {
	const safeValue = materializeUserVisibleToolJson(value);
	const safe = safeValue.value;
	let truncated = safeValue.omitted;
	// A `{ text, data? }` result (AINode, ShellNode, ToolNode): the readable
	// text comes first as written; machine-readable data follows as JSON.
	const resultObject =
		safe !== undefined && safe !== null && typeof safe === "object" && !Array.isArray(safe) &&
		Object.keys(safe).every((key) => key === "text" || key === "data")
			? aiNodeResultFromNodeValue({ kind: "json", value: safe })
			: undefined;
	if (resultObject) {
		const dataText =
			resultObject.data === undefined
				? ""
				: `\n\n\`\`\`json\n${JSON.stringify(resultObject.data, null, 2)}\n\`\`\``;
		const text = `${resultObject.text}${dataText}`;
		return {
			text: visibleFailureText(text, 8000),
			truncated: truncated || text.length > 8000,
		};
	}
	const lines: string[] = [];
	function visit(item: JsonValue | undefined, label = "", depth = 0) {
		if (lines.length >= 80) {
			truncated = true;
			return;
		}
		if (item === null || typeof item !== "object") {
			lines.push(`${label}${item === undefined ? "" : String(item)}`);
			return;
		}
		if (depth >= 4) {
			truncated = true;
			lines.push(`${label}Additional values`);
			return;
		}
		if (Array.isArray(item)) {
			truncated ||= item.length > 80;
			item.slice(0, 80).forEach((entry, i) => {
				visit(entry, `${label}${i + 1}. `, depth + 1);
			});
		} else {
			truncated ||= Object.keys(item).length > 80;
			for (const [key, entry] of Object.entries(item).slice(0, 80))
				visit(entry, `${label}${key.replaceAll("_", " ")}: `, depth + 1);
		}
	}
	visit(safe);
	const text = lines.join("\n");
	return {
		text: visibleFailureText(text, 8000),
		truncated: truncated || text.length > 8000,
	};
}

type FlowRunGraphFacts = { graphId: string; graphVersionId: string; labels: ReadonlyMap<string, string> };

/** The Graph revision a FlowRun runs and its node labels, for naming who asks a question. */
function flowRunGraphFacts(context: AppServerContext, flowRunId: string): FlowRunGraphFacts {
	const rows = context.db.sqlite
		.prepare(`
			SELECT snapshot.graph_id, snapshot.graph_snapshot_id,
			       json_extract(node.value, '$.graph_node_id') AS graph_node_id, json_extract(node.value, '$.label') AS label
			FROM flow_runs flow
			JOIN graph_snapshots snapshot ON snapshot.graph_snapshot_id = flow.graph_snapshot_id,
			     json_each(snapshot.graph_json, '$.graph.nodes') node
			WHERE flow.flow_run_id = ?
		`)
		.all(flowRunId) as Array<{ graph_id: string; graph_snapshot_id: string; graph_node_id: string | null; label: string | null }>;
	return {
		graphId: rows[0]?.graph_id ?? "",
		graphVersionId: rows[0]?.graph_snapshot_id ?? "",
		labels: new Map(rows.flatMap((row) => (row.graph_node_id ? [[row.graph_node_id, row.label ?? row.graph_node_id] as const] : []))),
	};
}

/** The Conversation in which an AINode asked through tool:user.input_request, so the person can open it and ask back. */
function askingConversation(context: AppServerContext, inputRequestId: string): { conversation_id?: string } {
	const row = context.db.sqlite
		.prepare(`
			SELECT turn_row.conversation_id
			FROM tool_invocations tool
			JOIN model_calls call ON call.model_call_id = tool.source_model_call_id
			JOIN turns turn_row ON turn_row.turn_id = call.turn_id
			WHERE tool.tool_invocation_id = ?
		`)
		.get(inputRequestId) as { conversation_id: string } | null;
	return row ? { conversation_id: row.conversation_id } : {};
}
