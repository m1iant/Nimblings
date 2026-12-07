import {
	assertBoundGuardAndPolicyInTx,
	assertBoundPolicyInTx,
} from "../graphs/boundGraphSnapshotPolicy";
import {
	insertEventInTx,
} from "../eventInsert";
import type {
	JsonValue,
} from "../../core";
import type {
	SessionDbHandle,
	StorageTransaction,
} from "../types";
import {
	newStorageId,
	nowIso,
	stableJson,
} from "../utils";

export type RecordGuardFactsInput = {
	node_run_id: string;
	guard_check_id?: string;
	guard_id: string;
	outcome: "passed" | "failed";
	result?: JsonValue;
	policy?: {
		policy_decision_id?: string;
		policy_id: string;
		outcome: "allowed" | "denied";
		reason_code: string;
		detail?: JsonValue;
	};
	created_at?: string;
};

export function recordGuardFacts(
	db: SessionDbHandle,
	input: RecordGuardFactsInput,
): { guard_check_id: string; policy_decision_id?: string } {
	return db.transaction((tx) => recordGuardFactsInTx(tx, input));
}

export function recordGuardFactsInTx(
	tx: StorageTransaction,
	input: RecordGuardFactsInput,
): { guard_check_id: string; policy_decision_id?: string } {
	const createdAt = input.created_at ?? nowIso();
	const guardCheckId = input.guard_check_id ?? newStorageId("guard");
	assertBoundGuardAndPolicyInTx(tx, {
		node_run_id: input.node_run_id,
		guard_id: input.guard_id,
		policy_id: input.policy?.policy_id,
	});
	tx.sqlite
		.prepare(`
				INSERT INTO guard_checks (
				  guard_check_id, node_run_id, guard_id, outcome, result_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?)
			`)
		.run(
			guardCheckId,
			input.node_run_id,
			input.guard_id,
			input.outcome,
			input.result === undefined ? null : stableJson(input.result),
			createdAt,
		);
	insertEventInTx(tx, {
		event_type: "guard_check.recorded",
		subject_kind: "guard_check",
		subject_id: guardCheckId,
		occurred_at: createdAt,
		payload: { outcome: input.outcome },
	});
	let policyDecisionId: string | undefined;
	if (input.policy) {
		policyDecisionId =
			input.policy.policy_decision_id ?? newStorageId("policy");
		tx.sqlite
			.prepare(`
					INSERT INTO guard_policy_decisions (
					  policy_decision_id, node_run_id, policy_id, outcome,
					  reason_code, detail_json, created_at
					) VALUES (?, ?, ?, ?, ?, ?, ?)
				`)
			.run(
				policyDecisionId,
				input.node_run_id,
				input.policy.policy_id,
				input.policy.outcome,
				input.policy.reason_code,
				input.policy.detail === undefined
					? null
					: stableJson(input.policy.detail),
				createdAt,
			);
		insertEventInTx(tx, {
			event_type: "guard_policy_decision.recorded",
			subject_kind: "guard_policy_decision",
			subject_id: policyDecisionId,
			occurred_at: createdAt,
			payload: { outcome: input.policy.outcome },
		});
	}
	return {
		guard_check_id: guardCheckId,
		policy_decision_id: policyDecisionId,
	};
}

/** Records the immutable policy fact when no GuardCheck owns the boundary. */
export type RecordGuardPolicyDecisionInput = {
	node_run_id: string;
	policy_decision_id?: string;
	policy_id: string;
	outcome: "allowed" | "denied";
	reason_code: string;
	detail?: JsonValue;
	created_at?: string;
};

export function recordGuardPolicyDecision(
	db: SessionDbHandle,
	input: RecordGuardPolicyDecisionInput,
): { policy_decision_id: string } {
	return db.transaction((tx) => recordGuardPolicyDecisionInTx(tx, input));
}

export function recordGuardPolicyDecisionInTx(
	tx: StorageTransaction,
	input: RecordGuardPolicyDecisionInput,
): { policy_decision_id: string } {
	const createdAt = input.created_at ?? nowIso();
	const policyDecisionId = input.policy_decision_id ?? newStorageId("policy");
	assertBoundPolicyInTx(tx, input);
	tx.sqlite
		.prepare(`
				INSERT INTO guard_policy_decisions (
				  policy_decision_id, node_run_id, policy_id, outcome,
				  reason_code, detail_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?)
			`)
		.run(
			policyDecisionId,
			input.node_run_id,
			input.policy_id,
			input.outcome,
			input.reason_code,
			input.detail === undefined ? null : stableJson(input.detail),
			createdAt,
		);
	insertEventInTx(tx, {
		event_type: "guard_policy_decision.recorded",
		subject_kind: "guard_policy_decision",
		subject_id: policyDecisionId,
		occurred_at: createdAt,
		payload: { outcome: input.outcome },
	});
	return { policy_decision_id: policyDecisionId };
}
