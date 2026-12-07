import type { JsonValue } from "../../core";
import { readGraphSnapshotPayload } from "../../storage";
import type { AppServerContext } from "../bootstrap/contextTypes";
import type {
	OperationLaunchedByDTO,
	OperationParameterDTO,
} from "./operationRouteContracts";
import type { ProcessOriginDTO, ProcessOwnerDTO } from "./processRouteContracts";
import { readTeammateNames } from "../settings/teammateNames";
import { materializeUserVisibleToolJson } from "./toolDetailMaterialization";

type LaunchSource = { turn_id?: string | null; node_run_id?: string | null };

/**
 * Who started an Operation, named for a person: the Captain turn, a node of a Run
 * (with the Teammate in it), a Teammate's own turn, or a spawned Agent or
 * Nimbling. It follows the stored relations of this exact Operation, so a later
 * rename or reuse of a Conversation never points it at another caller. The
 * target carries the ids the page needs to open that place; the label shows none.
 */
export async function operationLaunchedByDTO(
	context: AppServerContext,
	operationId: string,
	operationKind: string,
): Promise<OperationLaunchedByDTO | undefined> {
	const source = launchSource(context, operationId, operationKind);
	if (!source) return undefined;
	const teammateNames = await readTeammateNames(context);
	const teammateName = (teammateId: string | null | undefined) =>
		teammateId ? (teammateNames.get(teammateId) ?? teammateId) : undefined;
	const turn = source.turn_id
		? (context.db.sqlite
				.prepare(`SELECT turn.turn_id, turn.conversation_id, turn.turn_ordinal, turn.parent_turn_id,
						turn.execution_teammate_id, conversation.title,
						actor.actor_kind, actor.teammate_id, actor.parent_actor_id
					FROM turns turn
					JOIN conversations conversation ON conversation.conversation_id=turn.conversation_id
					LEFT JOIN actors actor ON actor.actor_id=conversation.owner_actor_id
					WHERE turn.turn_id=?`)
				.get(source.turn_id) as TurnOwnerRow | null | undefined)
		: undefined;
	if (source.node_run_id) {
		const node = await nodeRunPlace(context, source.node_run_id);
		if (node) {
			const teammate = teammateName(turn?.teammate_id ?? turn?.execution_teammate_id);
			return {
				label: `${node.label}${teammate ? ` (${teammate})` : ""} · FlowRun ${node.run_index} · Attempt ${node.attempt}`,
				target: { kind: "flow_run", flow_run_id: node.flow_run_id, node_run_id: source.node_run_id },
			};
		}
	}
	if (!turn) return undefined;
	if (turn.actor_kind === "captain") {
		return { label: `Captain · Turn ${turn.turn_ordinal}`, target: { kind: "captain" } };
	}
	if (turn.actor_kind === "teammate" && turn.teammate_id) {
		const name = teammateName(turn.teammate_id) ?? "Teammate";
		return {
			label: `${name} · Turn ${turn.turn_ordinal}`,
			target: { kind: "teammate", teammate_id: turn.teammate_id, name },
		};
	}
	const parent = turn.parent_actor_id ? actorName(context, turn.parent_actor_id, teammateName) : undefined;
	const parentTurn = turn.parent_turn_id
		? (context.db.sqlite.prepare("SELECT conversation_id FROM turns WHERE turn_id=?").get(turn.parent_turn_id) as
				| { conversation_id: string }
				| null
				| undefined)
		: undefined;
	const nimbling = turn.actor_kind === "nimbling";
	return {
		label: parent
			? `${turn.title} (${nimbling ? "Nimbling, " : ""}spawned by ${parent})`
			: `${turn.title}${nimbling ? " (Nimbling)" : ""}`,
		target: {
			kind: "agent",
			conversation_id: turn.conversation_id,
			turn_id: turn.turn_id,
			title: turn.title,
			...(nimbling ? { nimbling: true as const } : {}),
			...(parentTurn && turn.parent_turn_id
				? { parent_conversation_id: parentTurn.conversation_id, parent_turn_id: turn.parent_turn_id }
				: {}),
		},
	};
}

/** The Turn (and its Conversation) a Tool call or background process came from, when it came from one. */
export function operationOriginDTO(
	context: AppServerContext,
	operationId: string,
	operationKind: string,
): ProcessOriginDTO {
	const source = launchSource(context, operationId, operationKind);
	const turn = source?.turn_id
		? (context.db.sqlite
				.prepare("SELECT turn_id, turn_ordinal, conversation_id FROM turns WHERE turn_id=?")
				.get(source.turn_id) as { turn_id: string; turn_ordinal: number; conversation_id: string } | null | undefined)
		: undefined;
	return {
		operation_id: operationId,
		...(turn ? { turn_id: turn.turn_id, turn_ordinal: turn.turn_ordinal, conversation_id: turn.conversation_id } : {}),
	};
}

/** Who owns what a Turn started: Captain, a named Teammate, a spawned Nimbling or Agent, or a graph node's attempt. */
export function turnOwnerDTO(
	teammateNames: ReadonlyMap<string, string>,
	owner: { actor_kind: string | null; teammate_id: string | null; title: string | null; node_run_id: string | null },
): ProcessOwnerDTO | undefined {
	if (owner.node_run_id) return { kind: "flow_node", label: "FlowRun node" };
	switch (owner.actor_kind) {
		case "captain":
			return { kind: "captain", label: "Captain" };
		case "teammate":
			return owner.teammate_id
				? { kind: "teammate", teammate_id: owner.teammate_id, label: teammateNames.get(owner.teammate_id) ?? owner.teammate_id }
				: undefined;
		case "nimbling":
			return { kind: "nimbling", label: owner.title ?? "Nimbling" };
		case "ordinary":
			return { kind: "agent", label: owner.title ?? "Agent" };
		default:
			return undefined;
	}
}

type TurnOwnerRow = {
	turn_id: string;
	conversation_id: string;
	turn_ordinal: number;
	parent_turn_id: string | null;
	execution_teammate_id: string | null;
	title: string;
	actor_kind: "captain" | "ordinary" | "teammate" | "nimbling" | null;
	teammate_id: string | null;
	parent_actor_id: string | null;
};

/** The Turn and node a Tool call, model call, TypeScript run or background process belongs to. */
function launchSource(
	context: AppServerContext,
	operationId: string,
	operationKind: string,
): LaunchSource | undefined {
	const db = context.db.sqlite;
	if (operationKind === "model") {
		return db
			.prepare(`SELECT call.turn_id, turn.node_run_id FROM model_calls call
				JOIN turns turn ON turn.turn_id=call.turn_id WHERE call.model_call_id=?`)
			.get(operationId) as LaunchSource | undefined;
	}
	if (operationKind === "typescript") {
		return db
			.prepare("SELECT NULL AS turn_id, node_run_id FROM typescript_executions WHERE typescript_execution_id=?")
			.get(operationId) as LaunchSource | undefined;
	}
	return (db
		.prepare(`SELECT COALESCE(call.turn_id, invocation.direct_turn_id) AS turn_id,
				COALESCE(invocation.direct_node_run_id, turn.node_run_id) AS node_run_id
			FROM tool_invocations invocation
			LEFT JOIN model_calls call ON call.model_call_id=invocation.source_model_call_id
			LEFT JOIN turns turn ON turn.turn_id=COALESCE(call.turn_id, invocation.direct_turn_id)
			WHERE invocation.tool_invocation_id=COALESCE(
				(SELECT origin_tool_invocation_id FROM shell_processes WHERE process_ref=?1), ?1)`)
		.get(operationId) ?? undefined) as LaunchSource | undefined;
}

async function nodeRunPlace(context: AppServerContext, nodeRunId: string) {
	const row = context.db.sqlite
		.prepare(`SELECT node.flow_run_id, node.graph_node_id, node.attempt, run.graph_snapshot_id,
				(SELECT COUNT(*) FROM flow_runs other
					JOIN graph_snapshots other_version ON other_version.graph_snapshot_id=other.graph_snapshot_id
					WHERE other_version.graph_id=version.graph_id AND other.created_at<=run.created_at) AS run_index
			FROM node_runs node
			JOIN flow_runs run ON run.flow_run_id=node.flow_run_id
			JOIN graph_snapshots version ON version.graph_snapshot_id=run.graph_snapshot_id
			WHERE node.node_run_id=?`)
		.get(nodeRunId) as
		| { flow_run_id: string; graph_node_id: string; attempt: number; graph_snapshot_id: string; run_index: number }
		| null
		| undefined;
	if (!row) return undefined;
	const graph = await readGraphSnapshotPayload(context.db, row.graph_snapshot_id);
	const label = graph?.nodes.find((node) => node.graph_node_id === row.graph_node_id)?.label ?? row.graph_node_id;
	return { ...row, label };
}

function actorName(
	context: AppServerContext,
	actorId: string,
	teammateName: (teammateId: string | null | undefined) => string | undefined,
): string | undefined {
	const actor = context.db.sqlite
		.prepare(`SELECT actor.actor_kind, actor.teammate_id, conversation.title FROM actors actor
			LEFT JOIN conversations conversation ON conversation.owner_actor_id=actor.actor_id
			WHERE actor.actor_id=?`)
		.get(actorId) as
		| { actor_kind: string; teammate_id: string | null; title: string | null }
		| null
		| undefined;
	if (!actor) return undefined;
	if (actor.actor_kind === "captain") return "Captain";
	if (actor.actor_kind === "teammate") return teammateName(actor.teammate_id);
	return actor.title ?? undefined;
}

/**
 * The arguments of a Tool call that its detail body does not already show,
 * in the order the model wrote them. A failed call keeps the inputs its body
 * could not show, so the request stays readable without a result.
 */
export async function operationParametersDTO(
	context: AppServerContext,
	toolId: string,
	input: JsonValue | undefined,
	shown: { hasDiff?: boolean } = {},
): Promise<OperationParameterDTO[] | undefined> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const hidden = shownArgumentNames(toolId, shown);
	if (!hidden) return undefined;
	const teammateNames = toolId === "tool:agent.spawn" ? await readTeammateNames(context) : undefined;
	const parameters = Object.entries(input)
		.filter(([name, value]) => !hidden.has(name) && value !== undefined)
		.map(([name, value]): OperationParameterDTO => {
			// Who a spawn was asked to go to, by the name of that real object.
			if (toolId === "tool:agent.spawn" && name === "target" && teammateNames) {
				const target = spawnTargetParameter(context, value, teammateNames);
				if (target) return { name, ...target };
			}
			// Arguments read as written, paths included.
			const visible = materializeUserVisibleToolJson(value);
			return {
				name,
				value: visible.value ?? null,
				...(visible.omitted ? { omitted: true as const } : {}),
			};
		});
	return parameters.length ? parameters : undefined;
}

/**
 * The `target` of an agent.spawn: a Teammate by its name, an existing
 * Agent by its Conversation title, or a new Nimbling; with the place to open.
 * An id that no longer resolves is shown as written.
 */
function spawnTargetParameter(
	context: AppServerContext,
	value: JsonValue,
	teammateNames: ReadonlyMap<string, string>,
): Pick<OperationParameterDTO, "value" | "link"> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (value.kind === "new") return { value: "new Nimbling" };
	if (value.kind === "teammate" && typeof value.teammate_id === "string") {
		const name = teammateNames.get(value.teammate_id);
		return name
			? { value: `Teammate ${name}`, link: { kind: "teammate", teammate_id: value.teammate_id, name } }
			: undefined;
	}
	if (value.kind === "agent" && typeof value.actor_id === "string") {
		const conversation = context.db.sqlite
			.prepare(`SELECT conversation.conversation_id, conversation.title,
					(SELECT turn.turn_id FROM turns turn WHERE turn.conversation_id=conversation.conversation_id
						ORDER BY turn.turn_ordinal DESC LIMIT 1) AS turn_id
				FROM conversations conversation WHERE conversation.owner_actor_id=?`)
			.get(value.actor_id) as { conversation_id: string; title: string; turn_id: string | null } | null | undefined;
		if (!conversation) return undefined;
		return {
			value: `Agent ${conversation.title}`,
			...(conversation.turn_id
				? { link: { kind: "agent" as const, conversation_id: conversation.conversation_id, turn_id: conversation.turn_id, title: conversation.title } }
				: {}),
		};
	}
	return undefined;
}

/**
 * Arguments each specialized detail body already shows; undefined means the
 * page adds none because the body shows the whole input.
 */
function shownArgumentNames(toolId: string, shown: { hasDiff?: boolean }): Set<string> | undefined {
	switch (toolId) {
		case "tool:shell.exec":
			return new Set(["command"]);
		case "tool:file.read":
			return new Set(["path", "start_line", "max_lines", "max_bytes", "start_byte"]);
		case "tool:file.write":
			return new Set(shown.hasDiff ? ["path", "content"] : ["path"]);
		case "tool:file.update":
			return new Set(shown.hasDiff ? ["path", "replacements"] : ["path"]);
		case "tool:search.grep":
		case "tool:search.glob":
			return new Set(["query", "pattern", "cwd", "include", "exclude", "case_sensitive", "regex"]);
		case "tool:web.fetch":
			return new Set(["url"]);
		case "tool:web.search":
			return new Set(["query"]);
		case "tool:agent.spawn":
			return new Set(["prompt"]);
		case "tool:user.input_request":
			return new Set(["question", "prompt", "questions", "answer_label"]);
		case "tool:image.read":
			return new Set(["path"]);
		default:
			return toolId.startsWith("tool:introspection.") ? new Set(["limit", "include_content"]) : undefined;
	}
}
