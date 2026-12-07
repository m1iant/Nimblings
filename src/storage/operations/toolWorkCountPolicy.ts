import { basename, resolve } from "node:path";
import { CONSECUTIVE_FAILURE_LIMIT, type JsonValue } from "../../core";
import { ToolWorkProtectionError } from "../../core";
import type { ToolInvocationRequestIdentity } from "../../tools";
import type { StorageTransaction, StorageReader } from "../types";
import { stableJson } from "../utils";
import { readNodeManualRetryEventSync } from "../flowRuns/nodeWorkCountPolicy";
import { realInputTurnSql } from "../conversations/conversationInputBudget";
import { graphAuthoringOriginSync, graphIdOfSourceBaseSync, isGraphCandidateFixSync, type GraphCandidateCall } from "../graphs/graphCandidateChain";

import type { ToolWorkCountFact } from "./toolWorkCountSchemas";
export { toolWorkCountFactSchema, operationStartingWorkCountPayloadSchema, type ToolWorkCountFact } from "./toolWorkCountSchemas";

/** Called inside the real start transaction, before any invocation or side effect exists. */
export function admitToolWorkInTx(
	tx: StorageReader,
	identity: ToolInvocationRequestIdentity,
): ToolWorkCountFact | undefined {
	const owner = readOwner(tx, identity);
	const graphRepairOrigin = isGraphCandidateFixSync(tx.sqlite, identity.tool_id, identity.input)
		? graphAuthoringOriginSync(tx.sqlite, identity.tool_id, identity.input) ?? null
		: undefined;
	// A repair of a create counts against that create's intent, even when the create came in an earlier Turn.
	const intentTurnId = graphRepairOrigin?.toolId === "tool:graph.create"
		? invocationTurnId(tx, graphRepairOrigin.toolInvocationId) ?? owner.turnId
		: owner.turnId;
	// A source-protocol call names its Graph by a base Preview or graph_id rather than a graph_id field.
	const authoringArgs = (graphRepairOrigin ?? { args: identity.input }).args;
	const sourceGraphId = authoringArgs && typeof authoringArgs === "object" && !Array.isArray(authoringArgs)
		? graphIdOfSourceBaseSync(tx.sqlite, (authoringArgs as Record<string, unknown>).base) : undefined;
	const targets = resolveToolWorkTargets(identity, {
		creationIntent: retryCaptainTurnId(tx, intentTurnId) ?? owner.scopeKey,
		...(sourceGraphId !== undefined ? { sourceGraphId } : {}),
		...(graphRepairOrigin !== undefined ? { graphRepairOrigin } : {}),
	});
	// A call with no target (an empty-argument file call) records no work count at all.
	if (targets.length === 0) return undefined;
	const manualEpoch = readManualEpoch(tx, owner);
	return {
		policy_version: 1,
		scope_key: owner.scopeKey,
		targets: targets.map((target) => {
			const state = readToolFailureStreakSync(tx, owner.scopeKey, target.key);
			if (state.count < CONSECUTIVE_FAILURE_LIMIT) return target;
			if (
				manualEpoch &&
				manualEpoch > state.last_failure_event_seq &&
				!manualEpochConsumed(tx, owner.scopeKey, target.key, manualEpoch)
			) {
				return { ...target, manual_epoch: manualEpoch };
			}
			throw new ToolWorkProtectionError({
				scope_key: owner.scopeKey,
				target_key: target.key,
				target_label: target.label,
				tool_id: identity.tool_id,
				count: state.count,
				limit: CONSECUTIVE_FAILURE_LIMIT,
			});
		}),
	};
}

/** Deferred Agent/InputRequest completion uses these same normalized terminal facts. */
export function readToolFailureStreakSync(
	tx: StorageReader,
	scopeKey: string,
	targetKey: string,
): {
	count: number;
	last_failure_event_seq: number;
} {
	const rows = tx.sqlite
		.prepare(`
		SELECT terminal.event_seq, json_extract(terminal.payload_json,'$.outcome') AS outcome
		FROM events starting
		JOIN json_each(starting.payload_json,'$.work_count.targets') target
		JOIN tool_invocations tool ON tool.tool_invocation_id=starting.operation_id
		JOIN events terminal ON terminal.operation_id=starting.operation_id AND terminal.event_type='operation.terminal'
		WHERE starting.event_type='operation.starting'
		  AND json_extract(starting.payload_json,'$.work_count.scope_key')=?
		  AND json_extract(target.value,'$.key')=?
		ORDER BY terminal.event_seq
	`)
		.all(scopeKey, targetKey) as { event_seq: number; outcome: string }[];
	let count = 0;
	let lastFailure = 0;
	for (const row of rows) {
		if (row.outcome === "success") {
			count = 0;
			lastFailure = 0;
		} else if (["failure", "invalid", "denied"].includes(row.outcome)) {
			count += 1;
			lastFailure = row.event_seq;
		}
	}
	return { count, last_failure_event_seq: lastFailure };
}

function manualEpochConsumed(
	tx: StorageReader,
	scope: string,
	target: string,
	epoch: number,
): boolean {
	return Boolean(
		tx.sqlite
			.prepare(`
		SELECT 1 FROM events starting JOIN json_each(starting.payload_json,'$.work_count.targets') target
		WHERE starting.event_type='operation.starting'
		  AND json_extract(starting.payload_json,'$.work_count.scope_key')=?
		  AND json_extract(target.value,'$.key')=?
		  AND json_extract(target.value,'$.manual_epoch')=? LIMIT 1
	`)
			.get(scope, target, epoch),
	);
}

type Owner = {
	scopeKey: string;
	turnId?: string;
	nodeRunId?: string;
	/** A named Agent the user talks to outside a Graph: Captain, or a Teammate in direct chat. Its next real user message grants one more attempt. */
	isNamedAgent: boolean;
};
function readOwner(
	tx: StorageReader,
	identity: ToolInvocationRequestIdentity,
): Owner {
	const modelTurn = identity.provenance.model_call_id
		? (tx.sqlite
				.prepare("SELECT turn_id FROM model_calls WHERE model_call_id=?")
				.get(identity.provenance.model_call_id) as
				| { turn_id: string }
				| undefined)
		: undefined;
	const turnId = modelTurn?.turn_id ?? identity.provenance.turn_id;
	const turn = turnId
		? (tx.sqlite
				.prepare(`
		SELECT t.conversation_id,t.parent_turn_id,t.node_run_id,a.actor_kind
		FROM turns t LEFT JOIN actors a ON a.actor_id=t.actor_id WHERE t.turn_id=?
	`)
				.get(turnId) as
				| {
						conversation_id: string;
						parent_turn_id: string | null;
						node_run_id: string | null;
						actor_kind: string | null;
				  }
				| undefined)
		: undefined;
	if (turn?.parent_turn_id) {
		// A reused Teammate's later task is distinct; an automatic child gets no manual epoch.
		let taskTurn = turn.parent_turn_id;
		const seen = new Set<string>();
		while (!seen.has(taskTurn)) {
			seen.add(taskTurn);
			const parent = tx.sqlite
				.prepare(
					"SELECT parent_turn_id,retry_of_turn_id FROM turns WHERE turn_id=?",
				)
				.get(taskTurn) as
				| { parent_turn_id: string | null; retry_of_turn_id: string | null }
				| undefined;
			const previous = parent?.parent_turn_id ?? parent?.retry_of_turn_id;
			if (!previous) break;
			taskTurn = previous;
		}
		return {
			scopeKey: stableJson(["agent_task", turn.conversation_id, taskTurn]),
			turnId,
			isNamedAgent: false,
		};
	}
	const nodeRunId =
		turn?.node_run_id ?? (turnId ? undefined : identity.provenance.node_run_id);
	if (nodeRunId) {
		const node = tx.sqlite
			.prepare(
				"SELECT flow_run_id,graph_node_id FROM node_runs WHERE node_run_id=?",
			)
			.get(nodeRunId) as
			| { flow_run_id: string; graph_node_id: string }
			| undefined;
		if (!node) throw new Error(`tool_work_owner_missing: ${nodeRunId}`);
		return {
			scopeKey: stableJson(["flow_node", node.flow_run_id, node.graph_node_id]),
			turnId,
			nodeRunId,
			isNamedAgent: false,
		};
	}
	if (!turn)
		throw new Error(
			"Tool work counting requires an actual Turn or NodeRun owner.",
		);
	return {
		scopeKey: stableJson(["conversation", turn.conversation_id]),
		turnId,
		isNamedAgent: turn.actor_kind === "captain" || turn.actor_kind === "teammate",
	};
}

function readManualEpoch(
	tx: StorageReader,
	owner: Owner,
): number | undefined {
	if (owner.nodeRunId) {
		return readNodeManualRetryEventSync(tx, owner.nodeRunId);
	}
	if (!owner.isNamedAgent || !owner.turnId) return undefined;
	// A Resume is consent. Otherwise the Turn must be a real input Turn (a user's message, direct chat or queued; never a runtime
	// notice, a retry or a node's Turn), the same test as everywhere else (conversation-input-budget.ts).
	const resume = tx.sqlite
		.prepare(`
		SELECT MIN(event.event_seq) AS event_seq FROM commands command
		JOIN events event ON event.subject_kind='command' AND event.subject_id=command.command_id
		  AND event.event_type IN ('command.accepted','command.applied')
		WHERE command.applied_turn_id=? AND command.status='applied' AND command.command_type='turn.retry_interrupted'
	`)
		.get(owner.turnId) as { event_seq: number | null } | undefined;
	if (resume?.event_seq) return resume.event_seq;
	const real = tx.sqlite
		.prepare(`SELECT 1 FROM turns turn WHERE turn.turn_id=? AND ${realInputTurnSql("turn")}`)
		.get(owner.turnId);
	if (!real) return undefined;
	// Command admission, not later queue application: an old queued input is not fresh consent. Direct chat from the page has no
	// Command; its input Item is stored when the user sends it, even if the Turn is made much later (the Teammate was busy), so
	// the moment is the Item's own publish Event, not the Turn's ready Event.
	const admitted = tx.sqlite
		.prepare(`
		SELECT MIN(event.event_seq) AS event_seq FROM commands command
		JOIN events event ON event.subject_kind='command' AND event.subject_id=command.command_id
		  AND event.event_type IN ('command.accepted','command.applied')
		WHERE command.applied_turn_id=? AND command.status='applied'
	`)
		.get(owner.turnId) as { event_seq: number | null } | undefined;
	if (admitted?.event_seq) return admitted.event_seq;
	const published = tx.sqlite
		.prepare(`
		SELECT MIN(event.event_seq) AS event_seq FROM turns turn
		JOIN events event ON event.subject_kind='conversation_item' AND event.subject_id=turn.input_item_id
		  AND event.event_type='conversation_item.published'
		WHERE turn.turn_id=?
	`)
		.get(owner.turnId) as { event_seq: number | null } | undefined;
	return published?.event_seq ?? undefined;
}

/** Closed target rules; changed repair content, options and request IDs do not change a target. */
type ToolWorkTargetContext = {
	creationIntent?: string;
	/** For a repair of a rejected candidate: the call that submitted it, or null when it cannot be read. */
	graphRepairOrigin?: GraphCandidateCall | null;
	/** The Graph a source-protocol call's base names. */
	sourceGraphId?: string;
};

export function resolveToolWorkTargets(
	identity: ToolInvocationRequestIdentity,
	context: ToolWorkTargetContext = {},
): { key: string; label: string }[] {
	const input = object(identity.input);
	const tool = identity.tool_id;
	const cwd = resolve(
		text(input.cwd) ?? identity.work_count_cwd ?? process.cwd(),
	);
	const path = (value: string) => resolve(cwd, value);
	const target = (family: string, resource: JsonValue, label: string) => ({
		key: stableJson([family, resource]),
		label: label.slice(0, 512),
	});
	if (["tool:file.write", "tool:file.update"].includes(tool)) {
		// A call that names no file (typically an empty-argument call the schema
		// rejects) repairs nothing, so it is not counted against any repair target.
		// Counting it against a shared "unknown file" target would accumulate across
		// every unrelated edit in the scope, because that target can never succeed.
		const file = text(input.path) ? path(text(input.path) as string) : undefined;
		return file ? [target("file_repair", file, file)] : [];
	}
	if (tool === "tool:file.read") {
		const file = text(input.path) ? path(text(input.path) as string) : cwd;
		return [target(tool, file, `Read file: ${file}`)];
	}
	if (tool.startsWith("tool:graph.")) return graphWorkTargets(tool, input, context, target);
	if (tool.startsWith("tool:search.")) {
		return [
			target(
				tool,
				[cwd, text(input.path) ? path(text(input.path) as string) : cwd],
				`Search in ${cwd}`,
			),
		];
	}
	if (tool === "tool:web.search") {
		return [target(tool, stringList(input.domains).sort(), "Web search")];
	}
	if (tool.startsWith("tool:web.")) {
		const url = text(input.url) ?? "unspecified_url";
		return [target(tool, url, `${tool}: ${url}`)];
	}
	if (tool === "tool:shell.exec") return shellWorkTargets(tool, input, cwd, target);
	return genericWorkTargets(tool, input, target);
}

/** graph.* tools: a create, update or restore counts against the Graph it authors; a repair against the candidate it fixes. */
function graphWorkTargets(
	tool: string,
	input: Record<string, JsonValue>,
	context: ToolWorkTargetContext,
	target: (family: string, resource: JsonValue, label: string) => { key: string; label: string },
): { key: string; label: string }[] {
	// A repair counts against the create or update whose candidate it fixes; an unreadable one only against its own reference.
	if (context.graphRepairOrigin === null) {
		const reference = `candidate:${text(input.rejected_invocation_id) ?? text(input.base) ?? "unspecified"}`;
		return [target("graph_author", reference, `Graph update: ${reference}`)];
	}
	const authoring = context.graphRepairOrigin ?? { toolId: tool, args: input };
	const authoringInput = object(authoring.args);
	const graphId = text(authoringInput.graph_id) ?? context.sourceGraphId ?? text(input.flow_run_id);
	const family = [
		"tool:graph.create",
		"tool:graph.update",
		"tool:graph.restore",
	].includes(tool)
		? "graph_author"
		: tool;
	const resource = authoring.toolId === "tool:graph.create"
		? `create:${context.creationIntent ?? "unspecified_intent"}`
		// A source-protocol base that names nothing is counted on its own, not with every other unknown Graph.
		: graphId ?? (text(authoringInput.base) ? `base:${text(authoringInput.base)}` : "unspecified_graph");
	return [target(family, resource, `Graph ${tool.slice(11)}: ${resource}`)];
}

/** shell.exec: grouped by working directory and leading program name. */
function shellWorkTargets(
	tool: string,
	input: Record<string, JsonValue>,
	cwd: string,
	target: (family: string, resource: JsonValue, label: string) => { key: string; label: string },
): { key: string; label: string }[] {
	// Opaque scripts are grouped by cwd + leading program; no claim to infer arbitrary intent.
	const executable =
		/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s;&|<>]+))/.exec(
			text(input.command) ?? "",
		);
	const program = basename(
		executable?.[1] ?? executable?.[2] ?? executable?.[3] ?? "shell_script",
	);
	return [target(tool, [cwd, program], `Shell ${program} in ${cwd}`)];
}

/** Any other tool, including MCP tools: scoped to the tool and the resource selectors it names. */
function genericWorkTargets(
	tool: string,
	input: Record<string, JsonValue>,
	target: (family: string, resource: JsonValue, label: string) => { key: string; label: string },
): { key: string; label: string }[] {
	const resourceKeys = tool.startsWith("mcp:")
		? [
				"uri",
				"resource_uri",
				"resource_id",
				"url",
				"path",
				"file_path",
				"repository",
				"repo",
				"project_id",
				"graph_id",
				"source_graph_id",
				"document_id",
				"issue_id",
			]
		: ["id", "teammate_id", "graph_id", "path", "name"];
	const resources = resourceKeys.flatMap((key) =>
		text(input[key]) ? [[key, text(input[key]) as string]] : [],
	);
	const nestedTarget = object(input.target);
	for (const key of ["actor_id", "teammate_id"])
		if (text(nestedTarget[key]))
			resources.push([key, text(nestedTarget[key]) as string]);
	// An opaque MCP tool is scoped to its execution context + server/tool + explicit resource selectors.
	return [
		target(
			tool,
			resources,
			`${tool}${resources.length ? `: ${resources.map((entry) => entry[1]).join(", ")}` : " (current task)"}`,
		),
	];
}

function invocationTurnId(tx: StorageReader, toolInvocationId: string): string | undefined {
	const row = tx.sqlite.prepare(`
		SELECT COALESCE(model.turn_id, tool.direct_turn_id) AS turn_id
		FROM tool_invocations tool LEFT JOIN model_calls model ON model.model_call_id=tool.source_model_call_id
		WHERE tool.tool_invocation_id=?
	`).get(toolInvocationId) as { turn_id: string | null } | null | undefined;
	return row?.turn_id ?? undefined;
}

function retryCaptainTurnId(tx: StorageReader, turnId?: string): string | undefined {
	let current = turnId;
	const seen = new Set<string>();
	while (current && !seen.has(current)) {
		seen.add(current);
		const row = tx.sqlite.prepare("SELECT retry_of_turn_id FROM turns WHERE turn_id=?").get(current) as { retry_of_turn_id: string | null } | undefined;
		if (!row?.retry_of_turn_id) return current;
		current = row.retry_of_turn_id;
	}
	return current;
}
function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}
function object(value: unknown): Record<string, JsonValue> {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, JsonValue>)
		: {};
}
function stringList(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];
}
