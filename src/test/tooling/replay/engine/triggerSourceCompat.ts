/** Explicit recording compatibility. Ordinary Replay keeps its existing admission. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import { parseStoredConversationInput } from "../../../../core";
import { stableJson, type SessionDbHandle } from "../../../../storage";
import { resolveNativeToolCoordinate, resolveScenarioChannelOwner, ModelCallChannelResolverError } from "./modelCallChannelResolver";
import { scenarioToolCoordinateSchema } from "./scenarioExtendedContracts";
import type { WebUIAction } from "../webuiActionSchema";
import type { LoadedScenarioInput, ScenarioSourceAction } from "./scenarioInput";
import { isChannelConversationReference } from "./scenarioAsyncContracts";
import { readAutomaticCaptainTurnProof, readReopenReportTurnProof, automaticCaptainTurnSource } from "./runtimeNoticeAuthority";

const notification = { conversation_channel: z.string().min(1), turn_kind: z.literal("notification"), handling: z.literal("requires_real_response"), turn_ordinal: z.number().int().positive() };
const policySchema = z.object({
	schema_version: z.literal(1), input_sha256: z.string().regex(/^[0-9a-f]{64}$/),
	captain_user_turns: z.array(z.object({ source_action_id: z.string().min(1), message_entry_id: z.string().min(1), conversation_channel: z.literal("captain"), turn_kind: z.literal("user") }).strict()),
	conversation_turns: z.array(z.object({ source_action_id: z.string().min(1), conversation_channel: z.string().min(1), turn_ordinal: z.number().int().positive() }).strict()).optional(),
	inserted_turns: z.array(z.discriminatedUnion("source", [
		z.object({ ...notification, source: z.literal("flow_terminal"), graph_binding_id: z.string().min(1), run_ordinal: z.number().int().positive() }).strict(),
		z.object({ ...notification, source: z.literal("report_handback"), handback_action: z.discriminatedUnion("kind", [z.object({ kind: z.literal("action"), source_action_id: z.string().min(1) }).strict(), z.object({ kind: z.literal("tool"), source: scenarioToolCoordinateSchema }).strict()]) }).strict(),
		z.object({ ...notification, source: z.literal("runtime_notices"), sources: z.array(scenarioToolCoordinateSchema).min(1).max(256) }).strict(),
	])),
}).strict();
export type TriggerSourcePolicy = z.infer<typeof policySchema>;
type Scope = { policy: TriggerSourcePolicy; audit: Record<string, unknown>[]; userCommands: Map<string, string>; failure?: Error };
export type TriggerSourceCheckpointState = { policy: TriggerSourcePolicy; audit: Record<string, unknown>[]; user_commands: [string, string][] };
const scopes = new AsyncLocalStorage<Scope>();

// This context lives only for one synchronous resolution. No fact survives a write/await.
type ResolutionPass = { db: SessionDbHandle; input: LoadedScenarioInput; scope: Scope; expansions: number; visiting: Set<string>; successful: Map<string, unknown> };
let resolutionPass: ResolutionPass | undefined;
const SOURCE_DEPTH_LIMIT = 64, SOURCE_EXPANSION_LIMIT = 4096;
const coordinateKey = (channel: string, ordinal: number) => JSON.stringify([channel, ordinal]);

function sourceLimit(): never {
	throw new ModelCallChannelResolverError("TRIGGER_SOURCE_LIMIT_EXCEEDED", "Trigger source resolution exceeds 64 dependency levels or 4096 expansions.");
}
function sourceCycle(): never {
	throw new ModelCallChannelResolverError("TRIGGER_SOURCE_CYCLE", "Trigger source dependencies contain a cycle.");
}
export function rethrowTriggerSourceFailure(error: unknown): void {
	if (error instanceof ModelCallChannelResolverError && (error.code === "TRIGGER_SOURCE_CYCLE" || error.code === "TRIGGER_SOURCE_LIMIT_EXCEEDED")) throw error;
}

/** Check declared edges, not ordinal ordering: appended coordinates need not be chronological. */
function validateSourceDependencies(policy: TriggerSourcePolicy): void {
	if (policy.inserted_turns.length > SOURCE_EXPANSION_LIMIT) sourceLimit();
	const edges = new Map<string, string[]>();
	let expansions = 0;
	for (const rule of policy.inserted_turns) {
		const sources = rule.source === "runtime_notices" ? rule.sources : rule.source === "report_handback" && rule.handback_action.kind === "tool" ? [rule.handback_action.source] : [];
		expansions += 1 + sources.length;
		if (expansions > SOURCE_EXPANSION_LIMIT) sourceLimit();
		edges.set(coordinateKey(rule.conversation_channel, rule.turn_ordinal), sources.map(source => coordinateKey(source.channel_id, source.turn_ordinal)));
	}
	const visiting = new Set<string>(), depths = new Map<string, number>();
	function depth(key: string): number {
		if (!edges.has(key)) return 0;
		if (visiting.has(key)) sourceCycle();
		const cached = depths.get(key);
		if (cached !== undefined) return cached;
		if (visiting.size >= SOURCE_DEPTH_LIMIT) sourceLimit();
		visiting.add(key);
		let result = 1;
		for (const source of edges.get(key)!) result = Math.max(result, 1 + depth(source));
		visiting.delete(key);
		if (result > SOURCE_DEPTH_LIMIT) sourceLimit();
		depths.set(key, result);
		return result;
	}
	for (const key of edges.keys()) depth(key);
}

export function withTriggerSourceResolution<T>(db: SessionDbHandle, input: LoadedScenarioInput, execute: () => T): T {
	if (resolutionPass?.db === db && resolutionPass.input === input && resolutionPass.scope === scopes.getStore()) return execute();
	const scope = active(input);
	if (!scope) return execute();
	const previous = resolutionPass;
	resolutionPass = { db, input, scope, expansions: 0, visiting: new Set(), successful: new Map() };
	try { return execute(); } finally { resolutionPass = previous; }
}
export function triggerSourceResolutionActive(db: SessionDbHandle): boolean { return resolutionPass?.db === db; }
export function consumeTriggerSourceExpansion(db: SessionDbHandle, count = 1): void {
	if (resolutionPass?.db === db && (resolutionPass.expansions += count) > SOURCE_EXPANSION_LIMIT) sourceLimit();
}
export function resolveTriggerSourceNode<T>(db: SessionDbHandle, input: LoadedScenarioInput, key: string, execute: () => T): T {
	return withTriggerSourceResolution(db, input, () => {
		const pass = resolutionPass;
		if (!pass || pass.db !== db) return execute();
		if (pass.visiting.has(key)) sourceCycle();
		if (pass.successful.has(key)) return pass.successful.get(key) as T;
		consumeTriggerSourceExpansion(db);
		if (pass.visiting.size >= SOURCE_DEPTH_LIMIT) sourceLimit();
		pass.visiting.add(key);
		try {
			const result = execute();
			if (result !== undefined) pass.successful.set(key, result);
			return result;
		} finally { pass.visiting.delete(key); }
	});
}

export function triggerSourceInputDigest(input: Pick<LoadedScenarioInput, "scenario" | "conversation">): string {
	return createHash("sha256").update(stableJson({ scenario: input.scenario, conversation: input.conversation })).digest("hex");
}

export function isCaptainQueueAction(action: WebUIAction | ScenarioSourceAction, input: LoadedScenarioInput): boolean {
	const ref = "ref" in action.target ? action.target.ref : undefined;
	return action.kind === "conversation.message.submit" && action.payload.mode === "queue" &&
		isChannelConversationReference(ref) &&
		input.scenario.channels.some(channel => channel.channel_id === ref.channel_id && channel.kind === "captain");
}

export function validateTriggerSourcePolicy(input: LoadedScenarioInput, value: unknown): TriggerSourcePolicy {
	if (typeof value === "object" && value !== null && "inserted_turns" in value && Array.isArray(value.inserted_turns) && value.inserted_turns.length > SOURCE_EXPANSION_LIMIT) sourceLimit();
	const policy = policySchema.parse(value);
	validateSourceDependencies(policy);
	if (policy.input_sha256 !== triggerSourceInputDigest(input)) throw new Error("Trigger policy does not bind this exact input.");
	const entries = input.conversation.filter(entry => entry.kind === "message" && entry.channel_id === "captain" && entry.message_mode !== "guide");
	const sources = new Set<string>(), messages = new Set<string>(), ordinals = new Set<number>();
	for (const rule of policy.captain_user_turns) {
		const action = input.scenario.actions.find(action => action.action_id === rule.source_action_id);
		const message = entries.find(entry => entry.entry_id === rule.message_entry_id);
		if (sources.has(rule.source_action_id) || messages.has(rule.message_entry_id) || !action || action.kind !== "captain.prompt.submit" && !isCaptainQueueAction(action, input) || action.message_entry_id !== rule.message_entry_id || !message) throw new Error("User source is missing, duplicate, or inconsistent.");
		sources.add(rule.source_action_id); messages.add(rule.message_entry_id); ordinals.add(message.turn_ordinal);
	}
	if (messages.size !== entries.length) throw new Error("Trigger policy must declare every Captain user trigger.");
	const coordinates = new Set([...ordinals].map(ordinal => `captain/${ordinal}`));
	for (const rule of policy.conversation_turns ?? []) {
		const action = input.scenario.actions.find(action => action.action_id === rule.source_action_id);
		if (!action || !["conversation.message.submit", "reopen_report.send_to_captain"].includes(action.kind) || sources.has(rule.source_action_id)) throw new Error("Conversation action trigger is missing or duplicate.");
		const channel = input.scenario.channels.find(channel => channel.channel_id === rule.conversation_channel);
		if (!channel || !["captain", "teammate_direct"].includes(channel.kind)) throw new Error("Conversation trigger requires Captain or direct Teammate.");
		if (action.kind === "reopen_report.send_to_captain" && rule.conversation_channel !== "captain") throw new Error("Reopen reports create a Captain Turn.");
		if (action.message_entry_id) {
			const message = input.conversation.find(entry => entry.entry_id === action.message_entry_id);
			if (!message || message.channel_id !== rule.conversation_channel || message.turn_ordinal !== rule.turn_ordinal || message.kind !== "message" || message.message_mode === "guide") throw new Error("Conversation trigger differs from its message.");
		}
		const key = `${rule.conversation_channel}/${rule.turn_ordinal}`;
		if (coordinates.has(key)) throw new Error("Conversation trigger coordinate collides.");
		coordinates.add(key); sources.add(rule.source_action_id);
	}
	const notices = new Set<string>();
	for (const rule of policy.inserted_turns) {
		const channel = input.scenario.channels.find(channel => channel.channel_id === rule.conversation_channel);
		if (!channel || !(rule.source === "report_handback" ? ["captain", "teammate_direct", "spawned_agent"] : ["captain", "teammate_direct"]).includes(channel.kind)) throw new Error("Notification requires a declared compatible conversation channel.");
		if (rule.source === "report_handback" && rule.handback_action.kind === "action") {
            const actionId = rule.handback_action.source_action_id;
            if (!input.scenario.actions.some(action => action.action_id === actionId && action.kind === "reopen_report.hand_back")) throw new Error("Handback needs a declared hand-back action.");
        }
		const key = rule.source === "report_handback" ? `${rule.conversation_channel}/handback/${stableJson(rule.handback_action)}` : rule.source === "flow_terminal" ? `${rule.conversation_channel}/flow/${rule.graph_binding_id}/${rule.run_ordinal}` : `${rule.conversation_channel}/tools/${stableJson([...rule.sources].sort((a,b) => stableJson(a).localeCompare(stableJson(b))))}`;
		if (notices.has(key) || rule.source === "flow_terminal" && (rule.conversation_channel !== "captain" || !input.scenario.graph_bindings.some(binding => binding.binding_id === rule.graph_binding_id))) throw new Error("Notification source is duplicate or undeclared.");
		if (rule.source === "runtime_notices" && (new Set(rule.sources.map(source => stableJson(source))).size !== rule.sources.length || rule.sources.some(source => !input.scenario.channels.some(channel => channel.channel_id === source.channel_id)))) throw new Error("Runtime notice sources are duplicate or undeclared.");
		notices.add(key);
		const coordinate = `${rule.conversation_channel}/${rule.turn_ordinal}`;
		if (coordinates.has(coordinate)) throw new Error("Notification coordinate collides with another trigger.");
		coordinates.add(coordinate);
		const entries = input.conversation.filter(entry => entry.channel_id === rule.conversation_channel);
		if (!entries.some(entry => entry.turn_ordinal === rule.turn_ordinal) && entries.some(entry => entry.turn_ordinal > rule.turn_ordinal)) throw new Error("A missing notification must use a fresh appended coordinate.");
	}
	const matchedChannels = new Set(["captain", ...(policy.conversation_turns ?? []).map(rule => rule.conversation_channel), ...policy.inserted_turns.map(rule => rule.conversation_channel)]);
	if (input.model_responses.some(entry => matchedChannels.has(entry.channel_id) && !coordinates.has(`${entry.channel_id}/${entry.turn_ordinal}`) && !(entry.turn_ordinal === 1 && input.scenario.channels.some(channel => channel.channel_id === entry.channel_id && channel.kind === "spawned_agent")))) throw new Error("Every matched response needs an explicit trigger.");
	return policy;
}

export function withTriggerSourceCompatibility<T>(input: LoadedScenarioInput, value: unknown, execute: (scope: Scope) => T): T {
	const scope: Scope = { policy: validateTriggerSourcePolicy(input, value), audit: [], userCommands: new Map<string, string>() };
	return scopes.run(scope, () => execute(scope));
}
function active(input: LoadedScenarioInput): Scope | undefined {
	const scope = scopes.getStore();
	if (scope && !(resolutionPass?.input === input && resolutionPass.scope === scope) && scope.policy.input_sha256 !== triggerSourceInputDigest(input)) throw new Error("Trigger scope cannot cross recording inputs.");
	return scope;
}
export function triggerSourceCompatibilityEnabled(input: LoadedScenarioInput): boolean { return Boolean(active(input)); }
export function captureTriggerSourceCheckpointState(input: LoadedScenarioInput): TriggerSourceCheckpointState | null {
	const scope = active(input);
	if (!scope) return null;
	if (scope.failure) throw scope.failure;
	return JSON.parse(JSON.stringify({ policy: scope.policy, audit: scope.audit, user_commands: [...scope.userCommands] }));
}
export function restoreTriggerSourceCheckpointState(input: LoadedScenarioInput, saved: TriggerSourceCheckpointState | null): void {
	const scope = active(input);
	if (!saved && !scope) return;
	if (!saved || !scope) throw new Error("The checkpoint trigger policy configuration differs; create a fresh checkpoint from the start");
	for (const key of ["captain_user_turns", "conversation_turns", "inserted_turns"] as const) {
		const old = saved.policy[key] ?? [], current = scope.policy[key] ?? [];
		if (stableJson(old) !== stableJson(current.slice(0, old.length))) throw new Error("The checkpoint trigger policy prefix changed; create a fresh checkpoint from the start");
	}
	scope.audit.push(...saved.audit);
	for (const [action, command] of saved.user_commands) scope.userCommands.set(action, command);
}
const normalizedClientId = (action: string) => `normalized_${action.replaceAll(/[^A-Za-z0-9._-]/gu, "_")}`;

/** Browser and API dispatches authenticate against the same declared action identity. */
export function matchesTriggerSourceActionCommand(input: LoadedScenarioInput, actionId: string, clientCommandId: string): boolean {
	return clientCommandId === (active(input)?.userCommands.get(actionId) ?? normalizedClientId(actionId));
}

/** Bind only the command observed at an actual action dispatch; never infer a source from text. */
export function createTriggerSourceCommandObserver(input: LoadedScenarioInput) {
	// Capture before the browser EventEmitter crosses its own async boundary.
	const scope = active(input);
	const actions = scope ? [...scope.policy.captain_user_turns, ...(scope.policy.conversation_turns ?? []), ...scope.policy.inserted_turns.flatMap(rule => rule.source === "report_handback" && rule.handback_action.kind === "action" ? [{ source_action_id: rule.handback_action.source_action_id }] : [])] : [];
	return (actionId: string, clientCommandId: string) => {
	if (!scope) return;
	if (!clientCommandId.trim() || !actions.some(rule => rule.source_action_id === actionId)) throw new Error("Command binding needs a declared Captain user action or Conversation action and nonempty command identity.");
	const previous = scope.userCommands.get(actionId);
	if (previous && previous !== clientCommandId) throw new Error("Captain user action cannot change its observed command identity.");
	if (actions.some(rule => rule.source_action_id !== actionId && (scope.userCommands.get(rule.source_action_id) ?? normalizedClientId(rule.source_action_id)) === clientCommandId)) throw new Error("Command identity is already assigned to another Captain user action or Conversation action.");
	scope.userCommands.set(actionId, clientCommandId);
	};
}
type ResolveGraph = (bindingId: string) => string;

const ownerResolution = new WeakMap<SessionDbHandle, Set<string>>();
function channelForTurn(db: SessionDbHandle, input: LoadedScenarioInput, turnId: string): string {
    const active = ownerResolution.get(db) ?? new Set<string>();
    if (active.has(turnId)) throw new Error("A channel cannot authenticate its own source through a child spawn.");
    ownerResolution.set(db, active); active.add(turnId);
    try { return readChannelForTurn(db, input, turnId); } finally { active.delete(turnId); }
}
function readChannelForTurn(db: SessionDbHandle, input: LoadedScenarioInput, turnId: string): string {
	const actor = db.sqlite.prepare(`SELECT turn.conversation_id,actor.actor_id,actor.actor_kind,actor.teammate_id FROM turns turn JOIN actors actor ON actor.actor_id=turn.actor_id WHERE turn.turn_id=?`).get(turnId) as { actor_kind: string; teammate_id: string | null; actor_id: string; conversation_id: string };
	const channels = input.scenario.channels.filter(channel => {
        if (actor.actor_kind === "captain" && channel.kind !== "captain" || actor.actor_kind === "teammate" && channel.kind !== "teammate_direct" && channel.kind !== "spawned_agent" || actor.actor_kind === "nimbling" && channel.kind !== "spawned_agent") return false;
        if (channel.kind === "spawned_agent" && (channel.expected_actor_kind !== undefined && channel.expected_actor_kind !== actor.actor_kind || actor.actor_kind === "teammate" && channel.expected_teammate_id !== undefined && channel.expected_teammate_id !== actor.teammate_id)) return false;
        try { const owner = resolveScenarioChannelOwner(db, input, channel.channel_id); return owner.actor_id === actor.actor_id && owner.conversation_id === actor.conversation_id; } catch (error) { rethrowTriggerSourceFailure(error); return false; }
    });
	if (channels.length !== 1) throw new Error("Trigger Turn needs one declared conversation owner.");
	return channels[0]!.channel_id;
}
function notificationRule(db: SessionDbHandle, input: LoadedScenarioInput, turnId: string, resolveGraph: ResolveGraph) {
	const scope = active(input)!;
	const source = automaticCaptainTurnSource(readAutomaticCaptainTurnProof(db, turnId), turnId);
	if (!source) throw new Error("Unknown native notification source; declare and implement its authority first.");
	const channel = channelForTurn(db, input, turnId);
	const nativeSources = source.kind === "runtime_notices"
		? source.tool_invocation_ids.map(id => stableJson(resolveNativeToolCoordinate(db, input, id, turnId))).sort()
		: undefined;
	const handbackSources = source.kind === "report_handback"
		? new Map(source.actions.filter(action => action.tool_invocation_id !== null).map(action => [action.tool_invocation_id!, resolveNativeToolCoordinate(db, input, action.tool_invocation_id!, turnId)]))
		: undefined;
	const rules = scope.policy.inserted_turns.filter(rule => {
		consumeTriggerSourceExpansion(db);
		if (rule.conversation_channel !== channel || rule.source !== source.kind) return false;
		try {
			if (rule.source === "report_handback" && source.kind === "report_handback") {
                const expected = rule.handback_action;
                return source.actions.length > 0 && source.actions.every(action => expected.kind === "action"
                    ? action.tool_invocation_id === null && action.client_command_id === (scope.userCommands.get(expected.source_action_id) ?? normalizedClientId(expected.source_action_id))
                    : action.tool_invocation_id !== null && stableJson(handbackSources?.get(action.tool_invocation_id)) === stableJson(expected.source));
            }
            if (rule.source === "flow_terminal" && source.kind === "flow_terminal") return rule.run_ordinal === source.run_ordinal && resolveGraph(rule.graph_binding_id) === source.graph_id;
			return rule.source === "runtime_notices" && source.kind === "runtime_notices" && stableJson(rule.sources.map(coordinate => stableJson(coordinate)).sort()) === stableJson(nativeSources);
		} catch (error) { rethrowTriggerSourceFailure(error); return false; }
	});
	if (rules.length !== 1) throw new Error("Notification needs one explicit source policy.");
	return { rule: rules[0]!, source };
}

/** Match the durable command/input/Conversation, never the physical ordinal. */
export function triggerCaptainTurnCoordinate(db: SessionDbHandle, input: LoadedScenarioInput, turnId: string, resolveGraph: ResolveGraph, channelId = "captain"): number | undefined {
	return resolveTriggerSourceNode(db, input, `turn:${channelId}:${turnId}`, () => readTriggerCaptainTurnCoordinate(db, input, turnId, resolveGraph, channelId));
}
function readTriggerCaptainTurnCoordinate(db: SessionDbHandle, input: LoadedScenarioInput, turnId: string, resolveGraph: ResolveGraph, channelId: string): number | undefined {
	const scope = active(input);
	if (!scope || channelId !== "captain" && !scope.policy.conversation_turns?.some(rule => rule.conversation_channel === channelId) && !scope.policy.inserted_turns.some(rule => rule.conversation_channel === channelId)) return undefined;
	if (channelForTurn(db, input, turnId) !== channelId) throw new Error("Trigger conversation owner differs.");
	if (readAutomaticCaptainTurnProof(db, turnId)) {
		const { rule } = notificationRule(db, input, turnId, resolveGraph);
		return rule.turn_ordinal;
	}
	const rows = db.sqlite.prepare(`SELECT command.client_command_id,input.text_body,input.json_body FROM commands command
		JOIN turns turn ON turn.turn_id=command.applied_turn_id AND (turn.input_item_id=command.input_item_id OR command.command_type='captain.send_message' AND command.captain_pending_choice='resume_with_report' AND turn.retry_of_turn_id=command.target_turn_id)
		JOIN conversation_items input ON input.item_id=turn.input_item_id AND input.conversation_id=turn.conversation_id AND input.item_kind='user_input'
		JOIN actors actor ON actor.actor_id=turn.actor_id
		JOIN conversations conversation ON conversation.conversation_id=turn.conversation_id AND conversation.owner_actor_id=actor.actor_id
		WHERE turn.turn_id=? AND actor.actor_kind IN ('captain','teammate') AND turn.node_run_id IS NULL
		AND command.command_type IN ('captain.send_message','ainode.send_message') AND command.target_conversation_id=turn.conversation_id`)
		.all(turnId) as { client_command_id: string; text_body: string | null; json_body: string | null }[];
	const allRules = [...scope.policy.captain_user_turns.map(rule => ({ ...rule, turn_ordinal: input.conversation.find(entry => entry.entry_id === rule.message_entry_id)!.turn_ordinal })), ...(scope.policy.conversation_turns ?? [])];
	const rules = allRules.filter(rule => rule.conversation_channel === channelId && rows.some(row => matchesTriggerSourceActionCommand(input, rule.source_action_id, row.client_command_id)));
	if (rows.length !== 1 || rules.length !== 1) throw new Error("Captain Turn has no unique declared user trigger.");
	const action = input.scenario.actions.find(action => action.action_id === rules[0]!.source_action_id)!;
	if (action.kind === "reopen_report.send_to_captain") {
		if (!readReopenReportTurnProof(db, turnId)) throw new Error("Recorded report trigger requires a native report command proof.");
		return rules[0]!.turn_ordinal;
	}
	const message = input.conversation.find(entry => entry.entry_id === action.message_entry_id);
	let text = rows[0]!.text_body;
	if (text === null && rows[0]!.json_body !== null) {
		const content = parseStoredConversationInput(JSON.parse(rows[0]!.json_body!));
		if (content.parts.length !== 1 || content.parts[0]?.type !== "text") throw new Error("Recorded plain-text trigger requires exactly one text part.");
		text = content.parts[0].text;
	}
	if (message && message.content !== text) throw new Error("User input differs from its recorded trigger.");
	return rules[0]!.turn_ordinal;
}

/** Same source matcher in reverse, including Graph/spawn/historical checks. */
export function triggerCaptainTurnAtCoordinate(db: SessionDbHandle, input: LoadedScenarioInput, ordinal: number, candidates: readonly { turn_id: string }[], resolveGraph: ResolveGraph, channelId = "captain"): string | undefined {
	return withTriggerSourceResolution(db, input, () => readTriggerCaptainTurnAtCoordinate(db, input, ordinal, candidates, resolveGraph, channelId));
}
function readTriggerCaptainTurnAtCoordinate(db: SessionDbHandle, input: LoadedScenarioInput, ordinal: number, candidates: readonly { turn_id: string }[], resolveGraph: ResolveGraph, channelId: string): string | undefined {
	const scope = active(input);
	if (!scope || channelId !== "captain" && !scope.policy.conversation_turns?.some(rule => rule.conversation_channel === channelId) && !scope.policy.inserted_turns.some(rule => rule.conversation_channel === channelId)) return undefined;
	const user = (scope.policy.conversation_turns ?? []).some(rule => rule.conversation_channel === channelId && rule.turn_ordinal === ordinal) || channelId === "captain" && scope.policy.captain_user_turns.some(rule => input.conversation.some(entry => entry.entry_id === rule.message_entry_id && entry.turn_ordinal === ordinal));
	const matches = candidates.filter(turn => {
		consumeTriggerSourceExpansion(db);
		// Resolving a Graph's creating user trigger must not recurse into that Graph's notices.
		if (user === Boolean(readAutomaticCaptainTurnProof(db, turn.turn_id))) return false;
		return triggerCaptainTurnCoordinate(db, input, turn.turn_id, resolveGraph, channelId) === ordinal;
	});
	if (!matches.length) throw new ModelCallChannelResolverError("LINEAGE_MISSING", "Declared source Turn has not been produced yet.");
	if (matches.length !== 1) throw new Error("Captain source coordinate is ambiguous.");
	return matches[0]!.turn_id;
}

/** Authenticate inserted requests; missing authored replies use the normal export path. */
export async function handleInsertedCaptainTurn(input: {
	db: SessionDbHandle; scenario: LoadedScenarioInput; model_call_id: string;
	resolve_graph: ResolveGraph;
}): Promise<void> {
	const scope = active(input.scenario);
	if (!scope) return;
	if (scope.failure) throw scope.failure;
	const turn = input.db.sqlite.prepare(`SELECT turn.turn_id,turn.actor_id,turn.conversation_id FROM model_calls call
		JOIN turns turn ON turn.turn_id=call.turn_id WHERE call.model_call_id=?`).get(input.model_call_id) as { turn_id: string; actor_id: string; conversation_id: string } | undefined;
	if (!turn || !readAutomaticCaptainTurnProof(input.db, turn.turn_id)) return;
	let resolved: ReturnType<typeof notificationRule>;
	try { resolved = withTriggerSourceResolution(input.db, input.scenario, () => notificationRule(input.db, input.scenario, turn.turn_id, input.resolve_graph)); }
	catch (error) {
		scope.failure = error instanceof Error ? error : new Error("Unknown trigger source.");
		scope.audit.push({ model_call_id: input.model_call_id, ...turn, handling: "rejected", reason: scope.failure.message });
		throw scope.failure;
	}
	const { rule, source } = resolved;
	scope.audit.push({ model_call_id: input.model_call_id, ...turn, ...source, ...rule });
}
