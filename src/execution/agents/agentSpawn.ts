import { NIMBLING_PARENT_DENIAL } from "../../tools";
import { spawnParentIsNimbling, type StorageReader } from "../../storage";
import { automaticOriginTurnSql, TEAMMATE_NOTICE_TURN_LIMIT, readTeammateNoticeTurnBudgetSync, readTeammateOwnerInTx } from "../../storage";
import { backgroundSpawnDenial } from "./backgroundCallDenial";
import { teammateFlowRunReservationDenial } from "../flowRuns/teammateFlowReservation";
import type { TeammateRegistry } from "../../config";
import { didYouMean, type EffectiveAbilityPolicy, type RequestedAbilityPolicy } from "../../core";
import { checkAgentSpawnAllowed } from "../../abilityPolicy";
import {
	admitAgentChildRound,
	appendStorageToolInvocationPersistenceEventInTx,
	newStorageId,
	type AdmitAgentChildRoundInput,
	type SessionDbHandle,
	type StorageTransaction,
} from "../../storage";
import type {
	AgentSpawnMode,
	AgentSpawnToolCapabilityResult,
	AgentSpawnToolInput,
} from "../../tools";
import {
	agentSpawnGuardKind,
	createAgentSpawnToolHandlers,
	validateAgentSpawnToolInput,
} from "../../tools";
import type {
	AnyToolHandler,
	AtomicModelToolCallBatchExecutor,
	AtomicModelToolCallBatchMember,
	ToolExecutionContext,
	ToolInvocationExecution,
} from "../../tools";

const TARGET_MISSING_NEXT_STEP =
	'Copy actor_id from an earlier agent.spawn result in this Conversation, start a new Nimbling (omit target), or delegate to a Teammate with target {kind: "teammate"}.';

/** Why a Teammate target cannot be used and what to do: the defined ids, the closest one, and the load diagnostic when its file exists but failed. */
async function teammateMissingMessage(registry: TeammateRegistry, projectRoot: string, teammateId: string): Promise<string> {
	const snapshot = await registry.load(projectRoot);
	const ids = snapshot.teammates.map((teammate) => teammate.id);
	const diagnostic = snapshot.diagnostics.find((item) => item.teammate_id === teammateId || item.path?.endsWith(`/${teammateId}.md`));
	const defined = `Defined Teammates: ${ids.join(", ") || "(none)"}.`;
	// A file that exists but failed to load cannot be recreated (the file stays) or updated (it is not loaded): fix the file, then refresh.
	if (diagnostic)
		return `Teammate ${teammateId} is defined but its file failed to load, so it cannot be used: ${diagnostic.message}${diagnostic.path ? ` (file ${diagnostic.path})` : ""} Fix that field in the file, run tool:teammate.refresh, then retry with the same id. ${defined}`;
	return `Teammate ${teammateId} is missing${didYouMean(teammateId, ids)}. ${defined} Create it with tool:teammate.create or target an existing id.`;
}

export type AgentSpawnAdmission = {
	agentSpawnId: string;
	/** background: the spawn Tool call has already ended; the child runs on its own and reports through a notice. Absent: wait. */
	mode?: AgentSpawnMode;
	childActorId: string;
	childConversationId: string;
	childTurnId: string;
	parentEffectivePolicy: EffectiveAbilityPolicy;
	requestedAbilityPolicy?: RequestedAbilityPolicy;
};

export type AgentSpawnRuntimeInput = {
	db: SessionDbHandle;
	teammateRegistry?: TeammateRegistry;
	projectRoot?: string;
	now?: () => string;
	ids?: { next(prefix: string): string };
	onAdmitted?: (admission: AgentSpawnAdmission) => void;
};

export function createNormalizedAgentSpawnToolHandlers(
	input: AgentSpawnRuntimeInput,
): AnyToolHandler[] {
	return createAgentSpawnToolHandlers({
		assertAgentSpawnAuthority(request, context) {
			const parent = assertParent(input.db, context);
			if (!parent.allowed || !context.effectivePolicy) return parent;
			const kindDenied = deniedAgentKind(input.db, context.effectivePolicy, request);
			if (kindDenied) return { allowed: false, ...kindDenied };
			const notifyDenied = deniedNotifyCaller(input.db, request, context.provenance.turn_id, context.surface);
			return notifyDenied ? { allowed: false, ...notifyDenied } : parent;
		},
		async spawnAgent(request, context) {
			return admitAgentSpawn(input, request, context);
		},
	});
}

export function createAgentSpawnBatchExecutor(
	input: AgentSpawnRuntimeInput,
): AtomicModelToolCallBatchExecutor {
	return async (members) => admitAgentSpawnBatch(input, members);
}

async function admitAgentSpawnBatch(
	input: AgentSpawnRuntimeInput,
	members: readonly AtomicModelToolCallBatchMember[],
): Promise<readonly ToolInvocationExecution[]> {
	if (members.length < 2) {
		throw batchRejected(
			"agent_spawn_batch_too_small",
			"Atomic Agent-spawn admission requires at least two sibling calls.",
		);
	}
	const requests = members.map((member) => ({
		member,
		input: validateAgentSpawnToolInput(member.validated_input),
	}));
	const first = members[0];
	if (!first) throw batchRejected("agent_spawn_batch_empty", "Empty batch.");
	const coordinate = batchCoordinate(first);
	for (const member of members) {
		if (batchCoordinate(member) !== coordinate) {
			throw batchRejected(
				"agent_spawn_batch_coordinate_mismatch",
				"Every sibling spawn must belong to one exact parent Model response.",
			);
		}
		if (!member.request.effectivePolicy) {
			throw batchRejected(
				"agent_spawn_effective_policy_missing",
				"tool:agent.spawn requires the current parent Effective Ability Policy.",
			);
		}
	}
	// Same order as one call (assertAgentSpawnAuthority): a Nimbling is refused first, with the same code, whatever else the call asks.
	for (const { member } of requests) {
		const actorId = member.request.provenance.actor_id;
		const actor = actorId
			? input.db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(actorId) as { actor_kind: string } | null
			: null;
		if (spawnParentIsNimbling(actor)) throw batchRejected(NIMBLING_PARENT_DENIAL.code, NIMBLING_PARENT_DENIAL.message);
	}
	for (const request of requests) {
		const policy = request.member.request.effectivePolicy;
		const kindDenied = policy ? deniedAgentKind(input.db, policy, request.input) : undefined;
		if (kindDenied) throw batchRejected(kindDenied.code, kindDenied.message);
		const notifyDenied = deniedNotifyCaller(input.db, request.input, request.member.request.provenance.turn_id, request.member.request.surface);
		if (notifyDenied) throw batchRejected(notifyDenied.code, notifyDenied.message);
	}
	const targetKeys = new Set<string>();
	for (const request of requests) {
		const target = request.input.target ?? { kind: "new" as const };
		const key =
			target.kind === "new"
				? `new:${request.member.ids.tool_invocation_id}`
				: target.kind === "agent"
					? `agent:${target.actor_id}`
					: `teammate:${target.teammate_id}`;
		if (targetKeys.has(key)) {
			throw batchRejected(
				"agent_spawn_sibling_not_distinct",
				"One Model response cannot admit the same child Actor more than once. Send one spawn per child.",
			);
		}
		targetKeys.add(key);
		if (target.kind !== "teammate") continue;
		if (!input.teammateRegistry) {
			throw batchRejected(
				"agent_spawn_teammate_registry_unavailable",
				`Teammate ${target.teammate_id} cannot be resolved because the Teammate registry is unavailable.`,
			);
		}
		const definition = await input.teammateRegistry.get(
			input.projectRoot ?? input.db.session.project_root,
			target.teammate_id,
		);
		if (!definition) {
			throw batchRejected(
				"agent_spawn_teammate_missing",
				await teammateMissingMessage(input.teammateRegistry, input.projectRoot ?? input.db.session.project_root, target.teammate_id),
			);
		}
	}

	const at = input.now?.() ?? new Date().toISOString();
	const admitted = immediate(input.db, (tx) => {
		const parent = assertBatchParentInTx(tx, first);
		// The caller's background permission was checked before the awaits above (registry reads); a Flow may have started since.
		// It is asked again here for every member, so one refused member refuses the batch and nothing below has been written.
		for (const { input: request, member } of requests) {
			const notifyDenied = deniedNotifyCaller(tx, request, member.request.provenance.turn_id, member.request.surface);
			if (notifyDenied) throw batchRejected(notifyDenied.code, notifyDenied.message);
		}
		// Flow exclusivity is read in this same write transaction, before anything is planned or written.
		const reserved = requests
			.map(({ input: request }) => teammateFlowRunReservationDenial(tx, { turnId: parent.turnId, target: request.target }))
			.filter((denial): denial is { code: string; message: string } => denial !== undefined);
		if (reserved[0]) throw batchRejected(reserved[0].code, reserved.map((denial) => denial.message).join("\n"));
		const plans = requests.map(({ input: request }) =>
			planBatchChildInTx(tx, {
				parentActorId: parent.actorId,
				parentTurnId: parent.turnId,
				request,
				nextId: (prefix) => input.ids?.next(prefix) ?? newStorageId(prefix),
			}),
		);
		if (new Set(plans.map((plan) => plan.actorId)).size !== plans.length) {
			throw batchRejected(
				"agent_spawn_sibling_not_distinct",
				"One Model response cannot admit the same child Actor more than once. Send one spawn per child.",
			);
		}
		// A Teammate's Conversation is FIFO: a spawn onto a busy Teammate waits
		// as a queued Turn instead of being rejected. Reused ordinary children
		// still need their previous Turn and spawn Tool to be finished.
		for (const plan of plans) {
			if (plan.actorKind !== "teammate")
				assertBatchChildAvailableInTx(tx, plan.actorId);
		}
		for (const member of members) {
			appendStorageToolInvocationPersistenceEventInTx(
				tx,
				member.started_event,
				at,
			);
		}
		return plans.map((plan, index) => {
			const { member, input: request } = requests[
				index
			] as (typeof requests)[number];
			const admitted = admitAgentChildRound(tx, {
				actor: plan.create
					? {
							actor_id: plan.actorId,
							actor_kind: plan.actorKind,
							parent_actor_id: parent.actorId,
							teammate_id: plan.teammateId,
							conversation_id: plan.conversationId,
							...(plan.title ? { title: plan.title } : {}),
							created_at: at,
						}
					: undefined,
				spawn: {
					agent_spawn_id: member.ids.tool_invocation_id,
					child_actor_id: plan.actorId,
					child_turn_id: input.ids?.next("turn") ?? newStorageId("turn"),
					child_input_item_id: input.ids?.next("item") ?? newStorageId("item"),
					input: { kind: "agent.spawn_input", text: request.prompt },
					mode: modeOf(request),
					created_at: at,
				},
			});
			const spawn = admitted.spawn;
			if (spawn.kind !== "spawned") {
				throw batchRejected(spawn.error.code, spawn.error.message);
			}
			return {
				member,
				admission: {
					agentSpawnId: member.ids.tool_invocation_id,
					mode: modeOf(request),
					childActorId: plan.actorId,
					childConversationId: plan.conversationId,
					childTurnId: spawn.child_turn_id,
					parentEffectivePolicy: member.request
						.effectivePolicy as EffectiveAbilityPolicy,
					requestedAbilityPolicy: request.requested_ability_policy,
				},
			};
		});
	});

	for (const item of admitted) input.onAdmitted?.(item.admission);
	return admitted.map(({ member, admission }) => ({
		tool_invocation_id: member.ids.tool_invocation_id,
		operation_id: member.ids.operation_id,
		model_tool_call_id: member.request.tool_call.tool_call_id,
		result: admittedSpawnResult(admission),
	}));
}

async function admitAgentSpawn(
	input: {
		db: SessionDbHandle;
		teammateRegistry?: TeammateRegistry;
		projectRoot?: string;
		now?: () => string;
		ids?: { next(prefix: string): string };
		onAdmitted?: (admission: AgentSpawnAdmission) => void;
	},
	request: AgentSpawnToolInput,
	context: ToolExecutionContext,
): Promise<AgentSpawnToolCapabilityResult> {
	const target = request.target ?? { kind: "new" as const };
	if (target.kind === "teammate") {
		if (!input.teammateRegistry) {
			return rejected(
				"agent_spawn_teammate_registry_unavailable",
				`Teammate ${target.teammate_id} cannot be resolved because the Teammate registry is unavailable.`,
			);
		}
		const definition = await input.teammateRegistry.get(
			input.projectRoot ?? input.db.session.project_root,
			target.teammate_id,
		);
		if (!definition) {
			return rejected(
				"agent_spawn_teammate_missing",
				await teammateMissingMessage(input.teammateRegistry, input.projectRoot ?? input.db.session.project_root, target.teammate_id),
			);
		}
	}
	const parentActorId = context.provenance.actor_id as string;
	const at = input.now?.() ?? new Date().toISOString();
	const result = immediate(input.db, (tx) => {
		// The background permission is repeated here: the authorization ran before the registry read and this transaction.
		const notifyDenied = deniedNotifyCaller(tx, request, context.provenance.turn_id, context.surface);
		if (notifyDenied) return { kind: "rejected" as const, rejected: notifyDenied };
		// Flow exclusivity is read in this same write transaction, before the child is planned or anything is written.
		const reserved = teammateFlowRunReservationDenial(tx, { turnId: context.provenance.turn_id, target: request.target });
		if (reserved) return { kind: "rejected" as const, rejected: reserved };
		const child = resolveOrPlanChildInTx(tx, {
			parentActorId,
			parentTurnId: context.provenance.turn_id as string,
			request,
			nextId: (prefix) => input.ids?.next(prefix) ?? newStorageId(prefix),
			at,
		});
		if ("rejected" in child) return { kind: "rejected" as const, rejected: child.rejected };
		const spawn = admitAgentChildRound(tx, {
			actor: child.actor,
			spawn: {
				agent_spawn_id: context.tool_invocation_id,
				child_actor_id: child.actorId,
				child_turn_id: input.ids?.next("turn") ?? newStorageId("turn"),
				child_input_item_id: input.ids?.next("item") ?? newStorageId("item"),
				input: { kind: "agent.spawn_input", text: request.prompt },
				mode: modeOf(request),
				created_at: at,
			},
		}).spawn;
		return { kind: "admitted" as const, child, spawn };
	});
	// Nothing was written for this call: the invocation service records the
	// rejection as this Tool call's terminal error result.
	if (result.kind === "rejected") return rejected(result.rejected.code, result.rejected.message);
	if (result.spawn.kind === "invalid") {
		return {
			ok: false,
			code: result.spawn.error.code,
			message: result.spawn.error.message,
			completion: "already_terminal",
			structured: {
				kind: "agent.spawn_rejected",
				code: result.spawn.error.code,
			},
		};
	}
	const admission = {
		agentSpawnId: context.tool_invocation_id,
		mode: modeOf(request),
		childActorId: result.child.actorId,
		childConversationId: result.child.conversationId,
		childTurnId: result.spawn.child_turn_id,
		parentEffectivePolicy: requiredEffectivePolicy(context),
		requestedAbilityPolicy: request.requested_ability_policy,
	};
	input.onAdmitted?.(admission);
	return admittedSpawnResult(admission);
}

/** A Nimbling cannot spawn. Both paths (one call, a batch of sibling calls) refuse it with this code, and before any other refusal about the call. */


function assertParent(
	db: StorageReader,
	context: ToolExecutionContext,
):
	| { allowed: true }
	| {
			allowed: false;
			code: string;
			message: string;
	  } {
	if (!context.canDeferCompletion) {
		return {
			allowed: false,
			code: "agent_spawn_persistence_unavailable",
			message: "Normalized Agent spawn persistence is unavailable.",
		};
	}
	const { actor_id: actorId, conversation_id: conversationId, turn_id: turnId, model_call_id: modelCallId } =
		context.provenance;
	if (!context.effectivePolicy) {
		return {
			allowed: false,
			code: "agent_spawn_effective_policy_missing",
			message:
				"tool:agent.spawn requires the current parent Effective Ability Policy.",
		};
	}
	if (!actorId || !conversationId || !turnId || !modelCallId) {
		return {
			allowed: false,
			code: "agent_spawn_parent_missing",
			message:
				"tool:agent.spawn requires a real parent Actor, Conversation, Turn, and ModelCall.",
		};
	}
	const parent = db.sqlite
		.prepare(`
			SELECT actor.actor_kind
			FROM actors actor
			JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
			JOIN turns turn_row ON turn_row.conversation_id=conversation.conversation_id
			  AND turn_row.actor_id=actor.actor_id
			JOIN model_calls call ON call.turn_id=turn_row.turn_id
			WHERE actor.actor_id=? AND actor.lifecycle='active'
			  AND conversation.conversation_id=? AND conversation.closed_at IS NULL
			  AND turn_row.turn_id=? AND turn_row.status='running'
			  AND call.model_call_id=?
		`)
		.get(actorId, conversationId, turnId, modelCallId) as
		| { actor_kind: string }
		| undefined;
	if (!parent) {
		return {
			allowed: false,
			code: "agent_spawn_parent_fenced",
			message: "tool:agent.spawn parent execution is not writable.",
		};
	}
	if (spawnParentIsNimbling(parent)) return { allowed: false, ...NIMBLING_PARENT_DENIAL };
	return { allowed: true };
}

function requiredEffectivePolicy(
	context: ToolExecutionContext,
): EffectiveAbilityPolicy {
	if (!context.effectivePolicy) {
		throw new Error("agent_spawn_effective_policy_missing_after_admission");
	}
	return context.effectivePolicy;
}

function resolveOrPlanChildInTx(
	tx: StorageReader,
	input: {
		parentActorId: string;
		parentTurnId: string;
		request: AgentSpawnToolInput;
		nextId(prefix: string): string;
		at: string;
	},
):
	| {
			actorId: string;
			conversationId: string;
			actor?: NonNullable<AdmitAgentChildRoundInput["actor"]>;
	  }
	| { rejected: { code: string; message: string } } {
	const target = input.request.target ?? { kind: "new" as const };
	if (target.kind === "agent") {
		const child = readChildInTx(tx, target.actor_id);
		if (!child)
			return { rejected: { code: "agent_spawn_target_missing", message: `Agent target ${target.actor_id} is missing. ${TARGET_MISSING_NEXT_STEP}` } };
		const refused = existingTargetRefusalInTx(tx, { ...input, actorId: child.actorId, conversationId: child.conversationId, label: `Agent ${target.actor_id}` });
		return refused ? { rejected: refused } : child;
	}
	if (target.kind === "teammate") {
		// One Teammate, one Conversation per Session: a spawn onto a Teammate
		// continues that Conversation whoever the parent is. A Teammate cannot
		// delegate to itself.
		const existing = readTeammateOwnerInTx(tx, target.teammate_id);
		const refused = existing
			? existingTargetRefusalInTx(tx, { ...input, actorId: existing.actor_id, conversationId: existing.conversation_id, label: `Teammate ${target.teammate_id}` })
			: undefined;
		if (refused) return { rejected: refused };
		if (existing) {
			return {
				actorId: existing.actor_id,
				conversationId: existing.conversation_id,
			};
		}
		const actorId = input.nextId("actor");
		const conversationId = input.nextId("conversation");
		return {
			actorId,
			conversationId,
			actor: {
				actor_id: actorId,
				actor_kind: "teammate",
				parent_actor_id: input.parentActorId,
				teammate_id: target.teammate_id,
				conversation_id: conversationId,
				created_at: input.at,
			},
		};
	}
	const actorId = input.nextId("actor");
	const conversationId = input.nextId("conversation");
	return {
		actorId,
		conversationId,
		actor: {
			actor_id: actorId,
			actor_kind: "nimbling",
			parent_actor_id: input.parentActorId,
			conversation_id: conversationId,
			...(input.request.title ? { title: input.request.title } : {}),
			created_at: input.at,
		},
	};
}

function readChildInTx(
	tx: StorageReader,
	actorId: string,
): { actorId: string; conversationId: string } | undefined {
	const row = tx.sqlite
		.prepare(`
			SELECT actor.actor_id, conversation.conversation_id
			FROM actors actor JOIN conversations conversation
			  ON conversation.owner_actor_id=actor.actor_id
			WHERE actor.actor_id=? AND actor.lifecycle='active'
			  AND actor.actor_kind IN ('ordinary','teammate','nimbling')
			  AND conversation.closed_at IS NULL
		`)
		.get(actorId) as { actor_id: string; conversation_id: string } | undefined;
	return row
		? { actorId: row.actor_id, conversationId: row.conversation_id }
		: undefined;
}

type BatchChildPlan = {
	actorId: string;
	conversationId: string;
	actorKind: "ordinary" | "teammate" | "nimbling";
	teammateId?: string;
	title?: string;
	create: boolean;
};

function batchCoordinate(member: AtomicModelToolCallBatchMember): string {
	const provenance = member.request.provenance;
	return [
		member.request.surface,
		provenance.session_id,
		provenance.actor_id,
		provenance.conversation_id,
		provenance.turn_id,
		provenance.flow_run_id,
		provenance.node_run_id,
		provenance.model_call_id,
	].join("\u0000");
}

function assertBatchParentInTx(
	tx: StorageReader,
	member: AtomicModelToolCallBatchMember,
): { actorId: string; turnId: string } {
	const { actor_id: actorId, conversation_id: conversationId, turn_id: turnId, model_call_id: modelCallId } =
		member.request.provenance;
	if (!actorId || !conversationId || !turnId || !modelCallId) {
		throw batchRejected(
			"agent_spawn_parent_missing",
			"tool:agent.spawn requires a real parent Actor, Conversation, Turn, and ModelCall.",
		);
	}
	const parent = tx.sqlite
		.prepare(`
			SELECT actor.actor_kind
			FROM actors actor
			JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
			JOIN turns turn_row ON turn_row.conversation_id=conversation.conversation_id
			JOIN model_calls call ON call.turn_id=turn_row.turn_id
			WHERE actor.actor_id=? AND actor.lifecycle='active'
			  AND conversation.conversation_id=? AND conversation.closed_at IS NULL
			  AND turn_row.turn_id=? AND turn_row.status='running'
			  AND call.model_call_id=?
		`)
		.get(actorId, conversationId, turnId, modelCallId) as
		| { actor_kind: string }
		| undefined;
	if (!parent) {
		throw batchRejected(
			"agent_spawn_parent_fenced",
			"tool:agent.spawn parent execution is not writable.",
		);
	}
	if (spawnParentIsNimbling(parent)) throw batchRejected(NIMBLING_PARENT_DENIAL.code, NIMBLING_PARENT_DENIAL.message);
	return { actorId: actorId, turnId: turnId };
}

function planBatchChildInTx(
	tx: StorageReader,
	input: {
		parentActorId: string;
		parentTurnId: string;
		request: AgentSpawnToolInput;
		nextId(prefix: string): string;
	},
): BatchChildPlan {
	const target = input.request.target ?? { kind: "new" as const };
	if (target.kind === "agent") {
		const row = tx.sqlite
			.prepare(`
				SELECT actor.actor_id, actor.actor_kind, actor.parent_actor_id,
				       conversation.conversation_id
				FROM actors actor JOIN conversations conversation
				  ON conversation.owner_actor_id=actor.actor_id
				WHERE actor.actor_id=? AND actor.lifecycle='active'
				  AND actor.actor_kind IN ('ordinary','teammate','nimbling')
				  AND conversation.closed_at IS NULL
			`)
			.get(target.actor_id) as
			| {
					actor_id: string;
					actor_kind: BatchChildPlan["actorKind"];
					parent_actor_id: string | null;
					conversation_id: string;
			  }
			| undefined;
		if (!row) {
			throw batchRejected(
				"agent_spawn_target_missing",
				`Agent target ${target.actor_id} is missing. ${TARGET_MISSING_NEXT_STEP}`,
			);
		}
		// A Session Teammate is addressed by anyone; other children only by their parent.
		if (row.actor_kind !== "teammate" && row.parent_actor_id !== input.parentActorId) {
			throw batchRejected(
				"agent_spawn_cross_parent",
				`The requested child Actor ${target.actor_id} belongs to a different parent Actor and cannot be reused here. Start your own Nimbling (omit target), or address a Session Teammate by teammate_id.`,
			);
		}
		const refused = existingTargetRefusalInTx(tx, { ...input, actorId: row.actor_id, conversationId: row.conversation_id, label: `Agent ${target.actor_id}` });
		if (refused) throw batchRejected(refused.code, refused.message);
		return {
			actorId: row.actor_id,
			conversationId: row.conversation_id,
			actorKind: row.actor_kind,
			create: false,
		};
	}
	if (target.kind === "teammate") {
		// One Teammate, one Conversation per Session: whoever created the
		// Teammate's Actor (an AINode visit, an earlier spawn or direct chat),
		// a spawn onto it continues that Conversation. A Teammate cannot
		// delegate work to itself.
		const existing = readTeammateOwnerInTx(tx, target.teammate_id);
		const refused = existing
			? existingTargetRefusalInTx(tx, { ...input, actorId: existing.actor_id, conversationId: existing.conversation_id, label: `Teammate ${target.teammate_id}` })
			: undefined;
		if (refused) throw batchRejected(refused.code, refused.message);
		return existing
			? {
					actorId: existing.actor_id,
					conversationId: existing.conversation_id,
					actorKind: "teammate",
					teammateId: target.teammate_id,
					create: false,
				}
			: {
					actorId: input.nextId("actor"),
					conversationId: input.nextId("conversation"),
					actorKind: "teammate",
					teammateId: target.teammate_id,
					create: true,
				};
	}
	return {
		actorId: input.nextId("actor"),
		conversationId: input.nextId("conversation"),
		actorKind: "nimbling",
		...(input.request.title ? { title: input.request.title } : {}),
		create: true,
	};
}

/**
 * Why a spawn onto an existing child cannot be admitted: a Teammate cannot
 * delegate to itself, and no spawn may close a wait cycle. The new child Turn
 * queues behind every unfinished Turn of the target Conversation while the
 * parent Turn waits for it, so the spawn deadlocks exactly when one of those
 * Turns already waits, directly or through other Turns, on the parent Turn.
 */
function existingTargetRefusalInTx(
	tx: StorageReader,
	input: { parentActorId: string; parentTurnId: string; actorId: string; conversationId: string; label: string },
): { code: string; message: string } | undefined {
	if (input.actorId === input.parentActorId)
		return {
			code: "agent_spawn_teammate_self",
			message: `${input.label} cannot delegate work to itself. Do the work in this Turn instead.`,
		};
	// Two Teammates could otherwise hand each other tasks forever with nobody taking part: what an automatic Turn (a notice Turn, or a
	// task another Teammate handed over) hands to a Teammate is counted with that Teammate's automatic Turns (24 after the last
	// real input), and past that the spawn is refused. A Turn a person or Captain started is never held back by this.
	if (parentIsAutomaticTurnInTx(tx, input.parentTurnId) && readTeammateNoticeTurnBudgetSync(tx, input.conversationId).reached)
		return {
			code: "agent_spawn_teammate_budget",
			message: `${input.label} has already had ${TEAMMATE_NOTICE_TURN_LIMIT} automatic Turns (tasks from other Teammates and notices) since the last message from a person or Captain, so no more are started on its own. Do this part yourself, or leave it for Captain or the user to ask again.`,
		};
	if (spawnWouldCloseWaitCycleInTx(tx, input.parentTurnId, input.conversationId))
		return {
			code: "agent_spawn_teammate_cycle",
			message: `${input.label} is busy with work that is waiting for this Turn, so it could never start. Finish this part yourself or delegate to someone else.`,
		};
	return undefined;
}

function parentIsAutomaticTurnInTx(tx: StorageReader, parentTurnId: string): boolean {
	return Boolean(tx.sqlite.prepare(`SELECT 1 FROM turns parent WHERE parent.turn_id=? AND ${automaticOriginTurnSql("parent")}`).get(parentTurnId));
}

/**
 * Walks the durable wait-for edges from the target Conversation's unfinished
 * Turns, using the same rule as the Conversation lane: a Turn waits for its
 * unfinished child Turns, and a queued Turn waits for every working Turn of its
 * Conversation, whatever its ordinal (a Turn resumed by Continue keeps its old
 * place), and for the earlier queued Turns. A paused Turn holds nothing.
 * UNION keeps each Turn once, so the walk ends.
 */
function spawnWouldCloseWaitCycleInTx(
	tx: StorageReader,
	parentTurnId: string,
	targetConversationId: string,
): boolean {
	const row = tx.sqlite
		.prepare(`
			WITH RECURSIVE blocking(turn_id) AS (
			  SELECT turn_id FROM turns
			  WHERE conversation_id=? AND status IN ('queued','running','pausing','waiting_input','waiting_agent','waiting_tool')
			  UNION
			  SELECT child.turn_id FROM blocking JOIN turns child ON child.parent_turn_id=blocking.turn_id
			  WHERE child.status NOT IN ('completed','failed','cancelled','interrupted')
			  UNION
			  SELECT other.turn_id FROM blocking
			  JOIN turns waiting ON waiting.turn_id=blocking.turn_id AND waiting.status='queued'
			  JOIN turns other ON other.conversation_id=waiting.conversation_id AND other.turn_id<>waiting.turn_id
			  WHERE other.status IN ('running','pausing','waiting_input','waiting_agent','waiting_tool')
			     OR (other.status='queued' AND other.turn_ordinal < waiting.turn_ordinal)
			)
			SELECT 1 FROM blocking WHERE turn_id=? LIMIT 1
		`)
		.get(targetConversationId, parentTurnId);
	return Boolean(row);
}

function assertBatchChildAvailableInTx(
	tx: StorageReader,
	actorId: string,
): void {
	const busy = tx.sqlite
		.prepare(`
			SELECT 1 FROM agent_spawns prior
			JOIN turns child_turn ON child_turn.turn_id=prior.child_turn_id
			JOIN operations spawn_operation ON spawn_operation.operation_id=prior.agent_spawn_id
			WHERE child_turn.actor_id=? AND (
			  child_turn.status NOT IN ('completed','failed','cancelled','interrupted')
			  OR spawn_operation.operation_status NOT IN ('finished','crashed')
			) LIMIT 1
		`)
		.get(actorId);
	if (busy) {
		throw batchRejected(
			"agent_spawn_child_busy",
			`The requested child Actor ${actorId} still has an unfinished Turn or spawn Tool. Wait for its result to come back, or start a new Nimbling (omit target).`,
		);
	}
}

function admittedSpawnResult(
	admission: AgentSpawnAdmission,
): AgentSpawnToolCapabilityResult & { ok: true } {
	const structured = {
		kind: "agent.spawned",
		spawn_input_message_id: admission.agentSpawnId,
		child_actor_id: admission.childActorId,
		child_conversation_id: admission.childConversationId,
		child_turn: { kind: "started", turn_id: admission.childTurnId },
	};
	// A background spawn's call ends here; the result arrives later as a runtime notice.
	if (admission.mode === "background")
		return {
			ok: true,
			summary: "Agent started; its result will be delivered later.",
			modelText: AGENT_SPAWN_NOTIFY_ADMITTED_TEXT({ agentSpawnId: admission.agentSpawnId, childActorId: admission.childActorId }),
			structured: { ...structured, mode: "background" },
		};
	return {
		ok: true,
		summary: "Agent child Turn admitted.",
		modelText: "The child Agent is running and its result will follow.",
		completion: "deferred",
		structured,
	};
}

/**
 * What the model reads when a background spawn is admitted.
 */
export function AGENT_SPAWN_NOTIFY_ADMITTED_TEXT(input: { agentSpawnId: string; childActorId: string }): string {
	return `The Agent started (actor_id ${input.childActorId}, spawn ${input.agentSpawnId}) and works on its own. You do not wait for it: continue with other work. Its result will reach you as a runtime notice naming this spawn, before one of your later model requests in this Turn or, if this Turn has ended by then, in a new Turn.`;
}

function modeOf(request: AgentSpawnToolInput): AgentSpawnMode {
	return request.mode ?? "foreground";
}

/**
 * background (the Agent works on and its result arrives later) is for a named Agent outside any graph: Captain, and a Teammate
 * in its own chat while no Flow runs. Either may start a new Nimbling, a Teammate or an existing Agent with it; a spawn back onto
 * itself or onto work that waits for it is refused by the same checks as a foreground spawn. Every caller except a Nimbling lists
 * the same agent.spawn definition (a Nimbling's request does not list it at all, ability-policy/policy.ts; a call that gets around that is
 * refused with agent_spawn_nimbling_parent_denied, one call or a batch alike and whatever the mode). So the tool lists
 * of Captain, Teammates and graph nodes stay the same, and a background call that is not allowed is refused here instead, when it
 * is made: from inside a graph node and by a Teammate while a Flow is running (backgroundSpawnDenial says which). A Nimbling never gets that far: it is refused earlier, as a parent.
 * An AINode waits for its Agents.
 */
function deniedNotifyCaller(
	db: { sqlite: SessionDbHandle["sqlite"] },
	request: AgentSpawnToolInput,
	turnId: string | undefined,
	surface?: ToolExecutionContext["surface"],
): { code: string; message: string } | undefined {
	if (modeOf(request) !== "background") return undefined;
	return backgroundSpawnDenial(db, { surface, turnId });
}

/**
 * A spawn of a kind the caller's abilities do not allow (agents.agentKinds), for
 * example a Teammate task from an AINode that may only spawn Nimblings. The
 * target decides the kind (agentSpawnGuardKind): a new Agent is a Nimbling; a
 * Teammate or an existing non-Nimbling Agent is in the "ordinary" Guard category.
 */
function deniedAgentKind(
	db: StorageReader,
	policy: EffectiveAbilityPolicy,
	request: AgentSpawnToolInput,
): { code: string; message: string } | undefined {
	const target = request.target;
	const existing = target?.kind === "agent"
		? (db.sqlite.prepare("SELECT actor_kind FROM actors WHERE actor_id=?").get(target.actor_id) as { actor_kind: string } | undefined)
		: undefined;
	const kind = agentSpawnGuardKind(request, existing?.actor_kind);
	const allows = (agentKind: "ordinary" | "nimbling") => checkAgentSpawnAllowed(
		{ agentKind, requestedDepth: 1 },
		{ effectivePolicy: policy, surface: "agent_spawn" },
	).allowed;
	if (allows(kind)) return undefined;
	const what = target?.kind === "teammate"
		? `Teammate ${target.teammate_id}`
		: target?.kind === "agent" ? `Agent ${target.actor_id}` : "a Nimbling";
	const instead = kind === "ordinary" && allows("nimbling")
		? "This agent may only spawn Nimblings: start a new Nimbling (omit target) with the same task, or do the work yourself."
		: kind === "nimbling" && allows("ordinary")
			? 'This agent may not spawn Nimblings: delegate to a Teammate with target {kind: "teammate"}, or do the work yourself.'
			: "This agent may not spawn Agents: do the work yourself.";
	return { code: "agent_spawn_kind_denied", message: `Spawning ${what} is not allowed here. ${instead}` };
}

function batchRejected(code: string, message: string): Error {
	return Object.assign(new Error(message), {
		code,
		atomic_batch_admission_rejected: true as const,
	});
}

function rejected(
	code: string,
	message: string,
): AgentSpawnToolCapabilityResult {
	return { ok: false, code, message };
}

function immediate<T>(
	db: SessionDbHandle,
	fn: (tx: StorageTransaction) => T,
): T {
	if (!db.transactionImmediate) {
		throw new Error("Agent spawn requires BEGIN IMMEDIATE authority.");
	}
	return db.transactionImmediate(fn);
}
