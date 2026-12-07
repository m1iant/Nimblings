import { nodeAdmissionRefusal } from "../../../abilityPolicy";
import { readInheritedAttemptCeilingSync, readOutstandingGuardRecheckIdsSync, type StorageReader } from "../../../storage";
import { checkNodeWorkAdmissionSync, readNodeWorkCountSync } from "../../../storage";
import {
	readRejectedGuardProducerInTx,
} from "../../../storage";
import { newStorageId } from "../../../storage";
import type { IncomingResult } from "../../../graph";
import { incomingResultPlainValue } from "./aiNodeIncoming";
import { locateNodeException } from "./nodeException";
import type { JsonValue } from "../../../core";
import type { GraphNode } from "../../../graph";
import type {
	GuardCheckResult,
	GuardRunner,
	GuardTypedView,
	TypeScriptGuardCheckerExecutor,
} from "../../../guards";
import type {
	PolicyDecision,
} from "../../../abilityPolicy";
import { rejectReadyNodeAdmissionInTx } from "../../../storage";
import {
	createGuardRepairAttemptInTx,
	planGuardRepairInTx,
} from "../../../storage";
import {
	recordGuardFactsInTx,
	recordGuardPolicyDecisionInTx,
	type RecordGuardFactsInput,
	type RecordGuardPolicyDecisionInput,
} from "../../../storage";
import type { SessionDbHandle, StorageTransaction } from "../../../storage";
import {
	guardRepairPrompt,
	guardContext,
	persistedGuardFailureWithRepair,
} from "./guardRuntime";

export type EvaluatedNodeAdmission = {
	admitted: boolean;
	policyAllowed?: boolean;
	policyDenialMessage?: string;
	rejectedInputResultId?: string;
	guardFacts: RecordGuardFactsInput[];
	typedViews: GuardTypedView[];
	policyFact?: RecordGuardPolicyDecisionInput;
};

export async function evaluateNodeAdmission(input: {
	nodeRunId: string;
	node: GraphNode;
	incoming: IncomingResult[];
	decision: PolicyDecision;
	effectivePolicyId: string;
	guard: GuardRunner;
	executeTypeScriptGuard?: TypeScriptGuardCheckerExecutor;
}): Promise<EvaluatedNodeAdmission> {
	const policyFact =
		input.node.ability_request &&
		input.node.kind !== "ToolNode" &&
		input.node.kind !== "ShellNode"
			? {
					node_run_id: input.nodeRunId,
					policy_id: input.node.ability_request.id,
					outcome: input.decision.allowed
						? ("allowed" as const)
						: ("denied" as const),
					reason_code: input.decision.reasonCode,
					detail: {
						effective_policy_id: input.effectivePolicyId,
						...(input.decision.evidence ?? {}),
					},
				}
			: undefined;
	let guardAllowed = true;
	const guardFacts: RecordGuardFactsInput[] = [];
	const typedViews: GuardTypedView[] = [];
	const last = input.incoming.at(-1);
	const admissionGuardContext = guardContext(
		input.incoming,
		last?.resultText,
		last ? incomingResultPlainValue(last.value) : undefined,
	);
	let guardId: "incoming_contract" | "input_guard" | undefined;
	try {
		if (input.node.incoming_contract) {
			guardId = "incoming_contract";
			const guard = input.guard.evaluateIncomingContract({
				contract: input.node.incoming_contract,
				context: admissionGuardContext,
			});
			guardAllowed = guard.ok;
			if (guard.ok) typedViews.push(...(guard.typed_views ?? []));
			guardFacts.push({
				node_run_id: input.nodeRunId,
				guard_id: "incoming_contract",
				outcome: guard.ok ? "passed" : "failed",
				result: guard as JsonValue,
			});
		}
		if (guardAllowed && input.node.input_guard) {
			guardId = "input_guard";
			const guard = await input.guard.evaluateExpressionAsync({
				expression: input.node.input_guard.expression,
				context: admissionGuardContext,
				executeTypeScriptGuard: input.executeTypeScriptGuard,
			});
			guardAllowed = guard.ok;
			if (guard.ok) typedViews.push(...(guard.typed_views ?? []));
			guardFacts.push({
				node_run_id: input.nodeRunId,
				guard_id: "input_guard",
				outcome: guard.ok ? "passed" : "failed",
				result: guard as JsonValue,
			});
		}
	} catch (error) {
		throw locateNodeException(error, {
			node_run_id: input.nodeRunId,
			graph_node_id: input.node.graph_node_id,
			...(guardId ? { guard_id: guardId } : {}),
		});
	}
	return {
		admitted: guardAllowed && input.decision.allowed,
		policyAllowed: input.decision.allowed,
		...(!input.decision.allowed ? { policyDenialMessage: nodeAdmissionRefusal(input.node.graph_node_id, input.decision) } : {}),
		rejectedInputResultId: rejectedInputResultId(guardFacts, input.incoming),
		guardFacts,
		typedViews,
		...(policyFact ? { policyFact } : {}),
	};
}

function writeNodeAdmissionFacts(
	tx: StorageTransaction,
	admission: EvaluatedNodeAdmission,
	createdAt: string,
): void {
	if (admission.policyFact) {
		recordGuardPolicyDecisionInTx(tx, {
			...admission.policyFact,
			created_at: createdAt,
		});
	}
	for (const fact of admission.guardFacts) {
		recordGuardFactsInTx(tx, { ...fact, created_at: createdAt });
	}
}

/**
 * Owns the atomic admitted/denied boundary for one newly created ready Node.
 * A selected predecessor repair is encoded by the failed GuardCheck and the
 * causally linked fresh source attempt created in this same transaction.
 */
export function commitNodeAdmissionInTx(
	tx: StorageTransaction,
	input: {
		flowRunId: string;
		nodeRunId: string;
		targetGraphNodeId: string;
		prepared:
			| { kind: "evaluated"; admission: EvaluatedNodeAdmission }
			| { kind: "failed"; error: JsonValue };
		maxRepairAttempts: number;
		maxNodeRuns?: number | null;
		ids?: { next(prefix: string): string };
		settledAt: string;
		/** The node runs inside a parallel branch: a rejection ends only that branch. */
		inParallelBranch?: boolean;
	},
): void {
	if (
		input.prepared.kind === "evaluated" &&
		input.prepared.admission.admitted
	) {
		writeNodeAdmissionFacts(tx, input.prepared.admission, input.settledAt);
		return;
	}
	let admission =
		input.prepared.kind === "evaluated" ? input.prepared.admission : undefined;
	const failedGuard = admission?.guardFacts.find(
		(fact) => fact.outcome === "failed",
	);
	const guardId =
		failedGuard?.guard_id === "incoming_contract" ||
		failedGuard?.guard_id === "input_guard"
			? failedGuard.guard_id
			: undefined;
	const guardResult = guardId
		? (failedGuard?.result as GuardCheckResult)
		: undefined;
	const producer =
		admission?.policyAllowed !== false && admission?.rejectedInputResultId
			? readRejectedGuardProducerInTx(
					tx,
					input.flowRunId,
					admission.rejectedInputResultId,
				)
			: undefined;
	const guardCheckId =
		failedGuard?.guard_check_id ??
		input.ids?.next("guard") ??
		newStorageId("guard");
	const count = readNodeWorkCountSync(tx,input.flowRunId).execution_count;
	const reserved = readOutstandingGuardRecheckIdsSync(tx, input.flowRunId);
	if (producer) reserved.add(input.nodeRunId);
	const repairPlan =
		guardResult &&
		producer &&
		!checkNodeWorkAdmissionSync(tx,{flow_run_id:input.flowRunId,graph_node_id:input.targetGraphNodeId,additional_failure:1}) &&
		!checkNodeWorkAdmissionSync(tx,{flow_run_id:input.flowRunId,graph_node_id:guardResult.failing_input?.source_node_id??"",max_flow_entries:input.maxNodeRuns}) &&
		(!input.maxNodeRuns || count + 1 + reserved.size <= input.maxNodeRuns)
			? planGuardRepairInTx(tx, {
					flow_run_id: input.flowRunId,
					source_graph_node_id: guardResult.failing_input?.source_node_id ?? "",
					source_node_run_id: producer.producer_node_run_id,
					max_repair_attempts: input.maxRepairAttempts,
				})
			: undefined;
	if (admission && failedGuard && guardId && guardResult) {
		admission = {
			...admission,
			guardFacts: admission.guardFacts.map((fact) =>
				fact === failedGuard
					? {
							...fact,
							guard_check_id: guardCheckId,
							result: persistedGuardFailureWithRepair({
								result: guardResult,
								plan: repairPlan,
								guardId,
								targetGraphNodeId: input.targetGraphNodeId,
							}),
						}
					: fact,
			),
		};
	}
	rejectReadyNodeAdmissionInTx(tx, {
		node_run_id: input.nodeRunId,
		error:
			input.prepared.kind === "failed"
				? input.prepared.error
				: {
						message:
							guardResult?.reason ?? admission?.policyDenialMessage ??
							"Node admission was denied by its ability policy.",
						graph_node_id: input.targetGraphNodeId,
						node_run_id: input.nodeRunId,
						...(guardId ? { guard_id: guardId } : {}),
						...(guardResult?.expected !== undefined
							? { expected: guardResult.expected }
							: {}),
						...(guardResult?.actual !== undefined
							? { actual: guardResult.actual }
							: {}),
					},
		terminal_at: input.settledAt,
		record_admission_facts: admission
			? () => writeNodeAdmissionFacts(tx, admission, input.settledAt)
			: undefined,
		continue_with_repair:
			repairPlan && guardId && guardResult
				? () => {
						createGuardRepairAttemptInTx(tx, {
							flow_run_id: input.flowRunId,
							plan: repairPlan,
							guard_check_id: guardCheckId,
							triggering_node_run_id: input.nodeRunId,
							producer_node_result_id: producer!.producer_node_result_id,
							prompt: guardRepairPrompt({
								guardId,
								result: guardResult,
								plan: repairPlan,
								targetGraphNodeId: input.targetGraphNodeId,
							}),
							node_run_id: input.ids?.next("node"),
							input_item_id: input.ids?.next("item"),
							turn_id: input.ids?.next("turn"),
							created_at: input.settledAt,
						});
					}
				// Without a repair budget the consumer fails and so does the Flow (or,
				// inside a parallel branch, that branch); a failed Flow is only
				// restarted as a new Run.
				: undefined,
		keep_flow_running: input.inParallelBranch,
	});
}

function rejectedInputResultId(
	facts: RecordGuardFactsInput[],
	incoming: IncomingResult[],
): string | undefined {
	const failed = facts.find((fact) => fact.outcome === "failed")?.result as
		| GuardCheckResult
		| undefined;
	const ref = failed?.failing_input;
	if (!ref?.source_node_id) return undefined;
	const matches = incoming.filter(
		(item) =>
			item.sourceNodeId === ref.source_node_id &&
			(!ref.edge_id || item.edgeId === ref.edge_id) &&
			(!ref.input_name || item.inputName === ref.input_name),
	);
	return matches.length === 1 ? matches[0]?.nodeResultId : undefined;
}

export function readDurableNodeAdmission(input: {
	db: StorageReader;
	nodeRunId: string;
	node: GraphNode;
	decision: PolicyDecision;
}): boolean {
	let policyAllowed = input.decision.allowed;
	if (
		input.node.ability_request &&
		input.node.kind !== "ToolNode" &&
		input.node.kind !== "ShellNode"
	) {
		const stored = input.db.sqlite
			.prepare("SELECT outcome FROM guard_policy_decisions WHERE node_run_id=?")
			.get(input.nodeRunId) as { outcome: "allowed" | "denied" } | undefined;
		if (!stored) {
			throw new Error(`node_admission_policy_missing: ${input.nodeRunId}`);
		}
		policyAllowed = stored.outcome === "allowed";
	}
	const rows = input.db.sqlite
		.prepare(`
			SELECT guard_id, outcome FROM guard_checks
			WHERE node_run_id=? ORDER BY created_at, guard_check_id
		`)
		.all(input.nodeRunId) as Array<{
		guard_id: string;
		outcome: "passed" | "failed";
	}>;
	const guardOutcome = (guardId: string): "passed" | "failed" => {
		const matching = rows.filter((row) => row.guard_id === guardId);
		if (matching.length !== 1) {
			throw new Error(
				`node_admission_guard_missing: ${input.nodeRunId}/${guardId}`,
			);
		}
		return matching[0]?.outcome ?? "failed";
	};
	if (
		input.node.incoming_contract &&
		guardOutcome("incoming_contract") === "failed"
	) {
		return false;
	}
	if (input.node.input_guard && guardOutcome("input_guard") === "failed") {
		return false;
	}
	return policyAllowed;
}

/** Input Guard/policy facts commit with the checked input snapshot. Reconstruct
 * that snapshot when a ready Node is parked through a producer recovery. */
export function readDurableNodeAdmissionCutoff(
	db: StorageReader,
	nodeRunId: string,
): number | undefined {
	const row = db.sqlite
		.prepare(`SELECT COALESCE(
		(SELECT MAX(event.event_seq) FROM events event WHERE
		 (event.event_type='guard_check.recorded' AND event.subject_id IN (
		   SELECT guard_check_id FROM guard_checks WHERE node_run_id=node.node_run_id
		   AND guard_id IN ('input_guard','incoming_contract')))
		 OR (event.event_type='guard_policy_decision.recorded' AND event.subject_id IN (
		   SELECT policy_decision_id FROM guard_policy_decisions WHERE node_run_id=node.node_run_id))),
		CASE WHEN EXISTS(SELECT 1 FROM events link WHERE link.event_type='node_run.attempt_linked' AND link.subject_id=node.node_run_id)
		 THEN (SELECT MIN(event.event_seq) FROM events event WHERE event.subject_id=node.node_run_id
		 AND event.event_type='node_run.running') END,node.ready_event_seq) AS cutoff
		FROM node_runs node WHERE node.node_run_id=?`)
		.get(nodeRunId) as { cutoff: number | null } | undefined;
	return row?.cutoff ?? undefined;
}

/** A fresh Guard or host-reopen attempt has not crossed the ordinary admission boundary yet. */
export function needsGuardRepairAdmission(
	db: StorageReader,
	nodeRunId: string,
): boolean {
	if(db.sqlite.prepare(`SELECT 1 FROM events protection JOIN node_runs node ON node.node_run_id=json_extract(protection.payload_json,'$.node_run_id')
		WHERE protection.event_type='flow_run.work_protected' AND node.node_run_id=? AND node.status='ready'
		AND NOT EXISTS(SELECT 1 FROM guard_checks guard WHERE guard.node_run_id=node.node_run_id)
		AND NOT EXISTS(SELECT 1 FROM guard_policy_decisions policy WHERE policy.node_run_id=node.node_run_id)`).get(nodeRunId))return true;
	if (
		db.sqlite
			.prepare(`SELECT 1 FROM events link JOIN node_runs node ON node.node_run_id=link.subject_id
		WHERE link.event_type='node_run.attempt_linked' AND link.subject_id=? AND node.status='ready'
		AND json_extract(link.payload_json,'$.kind') IN ('guard_repair','guard_recheck','host_reopen')
		AND NOT EXISTS(SELECT 1 FROM guard_checks guard WHERE guard.node_run_id=node.node_run_id)
		AND NOT EXISTS(SELECT 1 FROM guard_policy_decisions policy WHERE policy.node_run_id=node.node_run_id)`)
			.get(nodeRunId)
	)
		return true;
	return Boolean(
		db.sqlite
			.prepare(`
			SELECT 1 FROM node_runs node
			JOIN turns repair ON repair.node_run_id=node.node_run_id
			JOIN turns parent ON parent.turn_id=repair.parent_turn_id
			JOIN node_runs source ON source.node_run_id=parent.node_run_id
			JOIN node_runs target ON target.flow_run_id=node.flow_run_id
			JOIN guard_checks guard ON guard.node_run_id=target.node_run_id
			JOIN events recorded ON recorded.subject_kind='guard_check'
			  AND recorded.subject_id=guard.guard_check_id
			  AND recorded.event_type='guard_check.recorded'
			WHERE node.node_run_id=? AND node.status='ready'
			  AND source.flow_run_id=node.flow_run_id
			  AND source.graph_node_id=node.graph_node_id
			  AND source.attempt+1=node.attempt
			  AND json_extract(guard.result_json, '$.repair.selected')=1
			  AND json_extract(guard.result_json, '$.repair.source_graph_node_id')=node.graph_node_id
			  AND recorded.event_seq<node.ready_event_seq
			  AND recorded.event_seq>source.ready_event_seq
			  AND NOT EXISTS (SELECT 1 FROM guard_policy_decisions policy WHERE policy.node_run_id=node.node_run_id)
			  AND NOT EXISTS (SELECT 1 FROM guard_checks admission WHERE admission.node_run_id=node.node_run_id)
			LIMIT 1
		`)
			.get(nodeRunId),
	);
}

export function readDurableNodeAdmissionTypedViews(
	db: StorageReader,
	nodeRunId: string,
): GuardTypedView[] {
	const rows = db.sqlite
		.prepare(`
			SELECT result_json FROM guard_checks
			WHERE node_run_id=? AND outcome='passed'
			ORDER BY created_at, guard_check_id
		`)
		.all(nodeRunId) as Array<{ result_json: string | null }>;
	const views: GuardTypedView[] = [];
	for (const row of rows) {
		if (!row.result_json) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(row.result_json);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			continue;
		const candidates = (parsed as { typed_views?: unknown }).typed_views;
		if (!Array.isArray(candidates)) continue;
		for (const candidate of candidates) {
			if (
				candidate &&
				typeof candidate === "object" &&
				!Array.isArray(candidate) &&
				typeof (candidate as { name?: unknown }).name === "string" &&
				["json", "enum", "regex_match"].includes(
					String((candidate as { value_kind?: unknown }).value_kind),
				)
			) {
				views.push(candidate as GuardTypedView);
			}
		}
	}
	return views;
}

export function readNodeAttempt(
	db: StorageReader,
	nodeRunId: string,
): number {
	const row = db.sqlite
		.prepare("SELECT attempt FROM node_runs WHERE node_run_id=?")
		.get(nodeRunId) as { attempt: number } | undefined;
	if (!row) throw new Error(`NodeRun not found: ${nodeRunId}`);
	return row.attempt;
}

export function nextNodeAttempt(
	db: StorageReader,
	flowRunId: string,
	graphNodeId: string,
): number {
	const row = db.sqlite
		.prepare(`
			SELECT COALESCE(MAX(attempt), 0) + 1 AS attempt
			FROM node_runs WHERE flow_run_id=? AND graph_node_id=?
		`)
		.get(flowRunId, graphNodeId) as { attempt: number };
	// A continued Run numbers a node's attempts after the ones it inherited.
	return Math.max(row.attempt, readInheritedAttemptCeilingSync(db, flowRunId, graphNodeId) + 1);
}
