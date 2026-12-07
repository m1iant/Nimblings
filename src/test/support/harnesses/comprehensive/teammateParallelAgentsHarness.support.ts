import { testTime } from "../../common/testTime";
import assert from "node:assert/strict";
import { expect } from "vitest";
import {
	type AdapterStreamInput,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
	type ModelToolCall,
} from "../../../../model";
import {
	listAgentSpawns,
	listConversationTurns,
	listFlowRuns,
	listGuardChecksSync,
	listInputRequestsSync,
	listModelCallsSync,
	listNodeResultsSync,
	listNodeRunsSync,
	listOperations,
	listShellProcessesSync,
	listToolInvocationsSync,
	listTypeScriptExecutionsSync,
	readAgentSpawnSync,
	readConversation,
	readConversationTurnTranscript,
	readFlowRun,
	readStoredEventsSync,
	type SessionDbHandle,
} from "../../../../storage";
import {
	createAppServerContextWithoutCaptain,
	patchTeammateUpdateRoute,
	postTeammateCreateRoute,
	readElementPage,
} from "../../../../server";
import { createTeammateRegistry } from "../../../../config";
import { type AINodeExecutionServices } from "../../../../execution";
import {
	type createDeterministicClock,
	createDeterministicIdSource,
	createGraphFixtureBuilder,
} from "../..";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { testGraphIdForVersion } from "../flowHarness";
import {
	type ReplayResourceFinalReport,
	type ReplayResourceOwnedPaths,
} from "../../../tooling/replay/engine/replayResourceContract";
import { requireNativeReplayResourceObserver } from "../../../tooling/replay/engine/replayResourceObserver";
import { REPLAY_GIT_CONTROL_OWNER } from "../../../tooling/replay/engine/replayResourceGitWorktree";
import {
	createReplayResourceScope,
	type ReplayResourceScope,
} from "../../../tooling/replay/engine/replayResourceScope";

export const CAPTAIN_ACTOR_ID = "actor_captain";

export const CAPTAIN_CONVERSATION_ID = "conversation_captain";

export const GRAPH_NODE_ID = "parallel_agents";

export const HOST_MODEL = {
	provider_id: "fake",
	model_id: "host-parallel",
} as const;

export const PARALLEL_SESSION_ID = "session_comp_agent_parallel_001";

export const PREP_GRAPH_VERSION_ID = "graph_version_comp_agent_prep_001";

export const MAIN_GRAPH_VERSION_ID = "graph_version_comp_agent_main_001";

export const SAME_SESSION_ID = "session_comp_agent_same_001";

export const SAME_GRAPH_VERSION_ID = "graph_version_comp_agent_same_001";

export const EXISTING_TEAMMATE_ID = "durable_existing";

export const ALPHA_TEAMMATE_ID = "parallel_alpha";

export const BETA_TEAMMATE_ID = "parallel_beta";

export const SAME_TEAMMATE_ID = "serial_same";

export const PARALLEL_PARENT_TEAMMATE_ID = "parallel_parent";

export const SAME_PARENT_TEAMMATE_ID = "same_teammate_parent";

export const MARKERS = {
	prep: "[COMP-AGENT-PREP-EXISTING]",
	existing: "[COMP-AGENT-MAIN-EXISTING]",
	alpha: "[COMP-AGENT-MAIN-ALPHA]",
	beta: "[COMP-AGENT-MAIN-BETA]",
	sameA: "[COMP-AGENT-SAME-A]",
	sameB: "[COMP-AGENT-SAME-B]",
} as const;

export type ChildRole = keyof typeof MARKERS;

export type MainRole = "existing" | "alpha" | "beta";

export const RESULTS: Record<ChildRole, string> = {
	prep: "Preparation child completed against Teammate revision one.",
	existing: "The existing Agent completed after inspecting its own Conversation.",
	alpha: "Alpha completed after inspecting its own Conversation.",
	beta: "Beta completed after inspecting its own Conversation.",
	sameA: "The first same-Teammate Turn completed.",
	sameB: "The second same-Teammate Turn completed after FIFO claim.",
};

export type Deferred<T> = {
	promise: Promise<T>;
	resolve(value: T): void;
	reject(error: unknown): void;
};

export function createDeferred<T>(): Deferred<T> {
	let resolveValue: (value: T) => void = () => {};
	let rejectValue: (error: unknown) => void = () => {};
	const promise = new Promise<T>((resolve, reject) => {
		resolveValue = resolve;
		rejectValue = reject;
	});
	return { promise, resolve: resolveValue, reject: rejectValue };
}

export async function withDeadline<T>(
	promise: Promise<T>,
	label: string,
): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error(`Timed out waiting for ${label}`)),
					testTime(8_000),
				);
			}),
		]);
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

export function record(value: unknown): Record<string, unknown> {
	assert(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

export function assertPublicSerialization(value: unknown): void {
	const serialized = JSON.stringify(value);
	expect(serialized).not.toContain("payload_json");
	expect(serialized).not.toContain("provenance_json");
	expect(serialized).not.toContain("teammate_snapshot_json");
	expect(serialized).not.toContain("child_effective_policy_json");
}

export function string(value: unknown): string {
	assert.equal(typeof value, "string");
	return value as string;
}

export function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

export function throwCombined(bodyError?: Error, cleanupError?: Error): void {
	if (bodyError && cleanupError)
		throw new AggregateError([bodyError, cleanupError]);
	if (bodyError) throw bodyError;
	if (cleanupError) throw cleanupError;
}

export type ChildObservation = {
	role: ChildRole;
	actorId: string;
	conversationId: string;
	turnId: string;
	flowRunId: string;
	nodeRunId: string;
	graphVersionId: string;
	modelCallIds: string[];
	historyItems: ModelRequest["input"];
	introspectionCall?: ModelToolCall;
	secondRequest?: ModelRequest;
};

export type ReleaseSet = {
	release: Partial<Record<ChildRole, Deferred<void>>>;
	observed: Partial<Record<ChildRole, Deferred<void>>>;
};

export function releaseSet(roles: ChildRole[]): ReleaseSet {
	const release: Partial<Record<ChildRole, Deferred<void>>> = {};
	const observed: Partial<Record<ChildRole, Deferred<void>>> = {};
	for (const role of roles) {
		release[role] = createDeferred<void>();
		observed[role] = createDeferred<void>();
	}
	return { release, observed };
}

export function resolveReleaseSet(set: ReleaseSet): void {
	for (const role of Object.keys(set.release) as ChildRole[]) {
		set.release[role]?.resolve(undefined);
	}
}

export function requiredDeferred(
	values: Partial<Record<ChildRole, Deferred<void>>>,
	role: ChildRole,
): Deferred<void> {
	const value = values[role];
	assert(value, `Missing deferred for ${role}`);
	return value;
}

export function childRoleFromRequest(
	request: ModelRequest,
	children: ReadonlyMap<ChildRole, ChildObservation>,
): ChildRole {
	const promptItems = request.input.filter(
		(item) =>
			item.layer === "owning_actor_history" &&
			item.kind === "history" &&
			item.role_hint === "user" &&
			item.provenance?.component === "messages" &&
			markerLocations(item.text).length > 0,
	);
	const currentPrompt = promptItems.at(-1);
	if (!currentPrompt) {
		throw new Error(
			`Ambiguous current child marker at ${requestCoordinate(request)}: no delegated user input marker`,
		);
	}
	const currentMarkers = markerLocations(currentPrompt.text);
	if (currentMarkers.length !== 1) {
		throw new Error(
			`Ambiguous current child marker at ${requestCoordinate(request)}: ${currentMarkers.map((marker) => marker.role).join(",") || "none"}`,
		);
	}
	const role = currentMarkers[0]!.role;
	for (const item of request.input) {
		const locations = markerLocations(item.text);
		if (item === currentPrompt) continue;
		for (const marker of locations) {
			const prior = children.get(marker.role);
			if (
				prior &&
				prior.actorId === request.provenance.actor_id &&
				prior.conversationId === request.provenance.conversation_id &&
				prior.historyItems.some((observed) =>
					observed.provenance?.ref === item.provenance?.ref &&
					observed.provenance?.component === item.provenance?.component &&
					observed.layer === item.layer && observed.text === item.text,
				)
			) {
				continue;
			}
			throw new Error(
				`Sibling child marker ${marker.role} leaked into ${item.layer} for ${role} at ${requestCoordinate(request)}`,
			);
		}
	}
	return role;
}

export type MarkerLocation = {
	role: ChildRole;
	start: number;
	end: number;
};

export function markerLocations(text: string): MarkerLocation[] {
	const matches: MarkerLocation[] = [];
	for (const role of Object.keys(MARKERS) as ChildRole[]) {
		let offset = 0;
		while (true) {
			const found = text.indexOf(MARKERS[role], offset);
			if (found < 0) break;
			matches.push({ role, start: found, end: found + MARKERS[role].length });
			offset = found + MARKERS[role].length;
		}
	}
	return matches.sort((left, right) => left.start - right.start);
}

export function promptBinding(request: ModelRequest, key: string): string {
	// The node tasks of the current Graph, given once near the start of the conversation.
	const prompt = request.input.find((item) => item.layer === "node_tasks")?.text ?? "";
	const match = new RegExp(`(?:^|[;\\s])${key}=([A-Za-z0-9_.:-]+)(?:;|$)`).exec(
		prompt,
	);
	assert(match?.[1], `Actual parent prompt is missing ${key}`);
	return match[1];
}

export function spawnCall(
	modelCallId: string,
	role: ChildRole,
	target: Record<string, string>,
): ModelToolCall {
	return {
		tool_call_id: toolCallId(modelCallId, `spawn_${role}`),
		tool_id: "tool:agent.spawn",
		arguments_json: {
			prompt: `${MARKERS[role]} inspect only your own Conversation before reporting.`,
			target,
		},
	};
}

export function introspectionCall(
	modelCallId: string,
	role: ChildRole,
	conversationId: string,
): ModelToolCall {
	return {
		tool_call_id: toolCallId(modelCallId, `introspect_${role}`),
		tool_id: "tool:introspection.query",
		arguments_json: {
			view: "conversations",
			conversation_id: conversationId,
		},
	};
}

export function completeCall(
	modelCallId: string,
	role: string,
	handoffText: string,
): ModelToolCall {
	return {
		tool_call_id: toolCallId(modelCallId, `complete_${role}`),
		tool_id: "tool:ai_node.complete",
		arguments_json: { text: handoffText },
	};
}

export async function* emitCalls(
	calls: ModelToolCall[],
): AsyncIterable<ModelStreamEvent> {
	for (const call of calls)
		yield { kind: "tool_call_completed", tool_call: call };
	yield {
		kind: "completed",
		response: {
			status: "completed",
			tool_calls: calls,
			stop_reason: "tool_calls",
		},
	};
}

export async function* emitText(
	value: string,
): AsyncIterable<ModelStreamEvent> {
	yield { kind: "text_delta", text: value };
	yield {
		kind: "completed",
		response: { status: "completed", stop_reason: "stop" },
	};
}

export function toolCallId(modelCallId: string, suffix: string): string {
	return `call_${suffix}_${modelCallId.replaceAll(/[^A-Za-z0-9_.:-]/g, "_")}`;
}

export function fullProvenance(request: ModelRequest) {
	return {
		actorId: string(request.provenance.actor_id),
		conversationId: string(request.provenance.conversation_id),
		turnId: string(request.provenance.turn_id),
		flowRunId: request.provenance.flow_run_id,
		nodeRunId: request.provenance.node_run_id,
		graphVersionId: request.provenance.graph_version_id,
	};
}

export function requestCoordinate(request: ModelRequest): string {
	const value = fullProvenance(request);
	return [
		value.flowRunId,
		value.nodeRunId,
		value.actorId,
		value.conversationId,
		value.turnId,
	].join("|");
}

export function expectedChildResult(role: ChildRole): string {
	return RESULTS[role];
}

export type PublicElementNode = {
	element_id: string;
	target_ref: unknown;
	children?: PublicElementNode[];
};

export function flattenElementTree(
	nodes: PublicElementNode[],
): PublicElementNode[] {
	return nodes.flatMap((node) => [
		node,
		...flattenElementTree(node.children ?? []),
	]);
}

export async function assertNoForbiddenRuntimeRows(
	db: SessionDbHandle,
	flowRunId: string,
): Promise<void> {
	expect(await listGuardChecksSync(db, flowRunId)).toEqual([]);
	expect(await listInputRequestsSync(db, flowRunId)).toEqual([]);
	expect(await listShellProcessesSync(db)).toEqual([]);
	expect(await listTypeScriptExecutionsSync(db, flowRunId)).toEqual([]);
	const nodeResults = await listNodeResultsSync(db, flowRunId);
	const nodeRuns = await listNodeRunsSync(db, flowRunId);
	expect(nodeResults).toHaveLength(1);
	expect(nodeRuns).toHaveLength(3);
	expect(
		nodeRuns.find((row) => row.graph_node_id === GRAPH_NODE_ID),
	).toMatchObject({
		status: "succeeded",
		result_node_result_id: expect.any(String),
	});
	const operations = (await listOperations(db)).items.filter(
		(row) => row.flow_run_id === flowRunId,
	);
	expect(operations.every((operation) => operation.outcome !== undefined)).toBe(
		true,
	);
}

export async function assertRuntimeQuiescent(
	db: SessionDbHandle,
): Promise<void> {
	expect(
		(await listAgentSpawns(db)).filter((row) =>
			[
				"queued",
				"running",
				"pausing",
				"waiting_input",
				"waiting_agent",
				"waiting_tool",
				"paused",
			].includes(row.child_turn_status),
		),
	).toEqual([]);
	expect(
		(await listConversationTurns(db)).filter((row) =>
			[
				"queued",
				"running",
				"pausing",
				"waiting_input",
				"waiting_agent",
				"waiting_tool",
				"paused",
			].includes(row.status),
		),
	).toEqual([]);
	expect(
		(await listOperations(db)).items.filter((row) => row.outcome === undefined),
	).toEqual([]);
	const flowRuns = await listFlowRuns(db);
	expect(flowRuns.filter((row) => row.active)).toEqual([]);
	const nodeRuns = (
		await Promise.all(flowRuns.map(async (row) => listNodeRunsSync(db, row.flow_run_id)))
	).flat();
	expect(nodeRuns.filter((row) => row.status === "running")).toEqual([]);
}

export function flowSpawns<T extends { flow_run_id?: string }>(
	rows: T[],
	flowRunId: string,
): T[] {
	return rows.filter((row) => row.flow_run_id === flowRunId);
}

export function turnTerminalSeq(
	events: ReturnType<typeof readStoredEventsSync>,
	turnId: string,
): number {
	return onlyChildTerminal(events, turnId).event_seq;
}

export function onlyChildTerminal(
	events: ReturnType<typeof readStoredEventsSync>,
	turnId: string,
) {
	const matches = events.filter(
		(event) =>
			event.subject_kind === "turn" &&
			event.subject_id === turnId &&
			event.event_type === "turn.terminal",
	);
	assert.equal(matches.length, 1, `Expected one terminal event for ${turnId}`);
	return matches[0]!;
}

export function immutableCopy<T>(value: T): T {
	return deepFreeze(JSON.parse(JSON.stringify(value)) as T);
}

export function deepFreeze<T>(value: T): T {
	if (!value || typeof value !== "object" || Object.isFrozen(value))
		return value;
	for (const nested of Object.values(value as Record<string, unknown>))
		deepFreeze(nested);
	return Object.freeze(value);
}

export class CausalAgentAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly requests: Array<{
		phase: string;
		coordinate: string;
		modelCallId: string;
		request: ModelRequest;
	}> = [];
	readonly firstObserved: Record<ChildRole, Deferred<void>> = {
		prep: createDeferred<void>(),
		existing: createDeferred<void>(),
		alpha: createDeferred<void>(),
		beta: createDeferred<void>(),
		sameA: createDeferred<void>(),
		sameB: createDeferred<void>(),
	};
	private readonly seenModelCallIds = new Set<string>();
	private readonly seenPhases = new Set<string>();
	private readonly children = new Map<ChildRole, ChildObservation>();
	private readonly parentActors = new Map<string, string>();
	private readonly parentSpawnCalls = new Map<string, Set<string>>();

	constructor(
		private readonly options: {
			sessionId: string;
			graphVersionIds: string[];
			releases?: ReleaseSet;
			priorChildren?: ChildObservation[];
		},
	) {
		for (const child of options.priorChildren ?? []) {
			this.children.set(child.role, child);
		}
	}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	child(role: ChildRole): ChildObservation {
		const child = this.children.get(role);
		assert(child, `Missing actual child request for ${role}`);
		return child;
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		const modelCallId = this.assertCommon(input);
		const request = immutableCopy(input.request);
		const phase = this.selectPhase(request);
		const coordinate = requestCoordinate(request);
		assert(
			!this.seenPhases.has(phase),
			`Duplicate request phase ${phase}: ${JSON.stringify({
				actor_id: request.provenance.actor_id,
				tool_results: request.input
					.filter((item) => item.kind === "tool_result")
					.map((item) => item.tool_result),
			})}`,
		);
		this.seenPhases.add(phase);
		this.requests.push({ phase, coordinate, modelCallId, request });

		if (phase === "prep_parent_spawn") {
			const teammateId = promptBinding(request, "existing_teammate");
			yield* this.emitSpawns(request, [
				spawnCall(modelCallId, "prep", {
					kind: "teammate",
					teammate_id: teammateId,
				}),
			]);
			return;
		}
		if (phase === "main_parent_spawn") {
			yield* this.emitSpawns(request, [
				spawnCall(modelCallId, "existing", {
					kind: "teammate",
					teammate_id: promptBinding(request, "existing_teammate"),
				}),
				spawnCall(modelCallId, "alpha", {
					kind: "teammate",
					teammate_id: promptBinding(request, "alpha_teammate"),
				}),
				spawnCall(modelCallId, "beta", {
					kind: "teammate",
					teammate_id: promptBinding(request, "beta_teammate"),
				}),
			]);
			return;
		}
		if (phase === "same_parent_spawn") {
			const teammateId = promptBinding(request, "same_teammate");
			yield* this.emitSpawns(request, [
				spawnCall(modelCallId, "sameA", {
					kind: "teammate",
					teammate_id: teammateId,
				}),
			]);
			return;
		}
		if (phase === "same_parent_second_spawn") {
			this.assertAcceptedHandoffs(request, phase);
			const teammateId = promptBinding(request, "same_teammate");
			yield* this.emitSpawns(request, [
				spawnCall(modelCallId, "sameB", {
					kind: "teammate",
					teammate_id: teammateId,
				}),
			]);
			return;
		}
		if (phase.endsWith("_parent_resume")) {
			this.assertAcceptedHandoffs(request, phase);
			yield* emitCalls([
				completeCall(modelCallId, phase, `Parent completed ${phase}.`),
			]);
			return;
		}

		const role = phase.slice(0, phase.lastIndexOf("_")) as ChildRole;
		if (phase.endsWith("_inspect")) {
			const provenance = fullProvenance(request);
			const parent = this.parentExecutionProvenance(role);
			this.assertChildRequestSurface(request, role);
			this.children.set(role, {
				role,
				actorId: provenance.actorId,
				conversationId: provenance.conversationId,
				turnId: provenance.turnId,
				flowRunId: parent.flowRunId,
				nodeRunId: parent.nodeRunId,
				graphVersionId: parent.graphVersionId,
				modelCallIds: [modelCallId],
				historyItems: request.input.filter((item) => item.layer === "owning_actor_history"),
				introspectionCall: introspectionCall(modelCallId, role, provenance.conversationId),
			});
			this.firstObserved[role].resolve(undefined);
			yield* emitCalls([this.child(role).introspectionCall!]);
			return;
		}

		assert(phase.endsWith("_finish"), `Unhandled request phase ${phase}`);
		const child = this.child(role);
		this.assertChildRequestSurface(request, role);
		this.assertChildFollowup(request, child);
		child.modelCallIds.push(modelCallId);
		child.secondRequest = request;
		child.historyItems = request.input.filter((item) => item.layer === "owning_actor_history");
		this.options.releases?.observed[role]?.resolve(undefined);
		const release = this.options.releases?.release[role];
		if (release) await release.promise;
		yield* emitText(RESULTS[role]);
	}

	private emitSpawns(request: ModelRequest, calls: ModelToolCall[]): AsyncIterable<ModelStreamEvent> {
		const turnId = string(request.provenance.turn_id);
		const ids = this.parentSpawnCalls.get(turnId) ?? new Set<string>();
		for (const call of calls) ids.add(call.tool_call_id);
		this.parentSpawnCalls.set(turnId, ids);
		return emitCalls(calls);
	}

	private currentParentResults(request: ModelRequest): ModelRequest["input"] {
		const ids = this.parentSpawnCalls.get(string(request.provenance.turn_id));
		return request.input.filter((item) =>
			item.tool_result?.toolId === "tool:agent.spawn" && item.tool_result.toolCallId !== undefined && ids?.has(item.tool_result.toolCallId) === true,
		);
	}

	private assertCommon(input: AdapterStreamInput): string {
		assert(input.call_context, "Model call context is required");
		const modelCallId = input.call_context.model_call_id;
		assert(!this.seenModelCallIds.has(modelCallId));
		this.seenModelCallIds.add(modelCallId);
		assert.equal(input.request.provenance.session_id, this.options.sessionId);
		assert(input.request.provenance.actor_id);
		assert(input.request.provenance.conversation_id);
		assert(input.request.provenance.turn_id);
		if (input.request.provenance.graph_version_id) {
			assert(
				this.options.graphVersionIds.includes(
					input.request.provenance.graph_version_id,
				),
			);
			assert.equal(input.request.provenance.graph_node_id, GRAPH_NODE_ID);
			assert(input.request.provenance.flow_run_id);
			assert(input.request.provenance.node_run_id);
		}
		const visibleTools = new Set(input.request.tools?.map((tool) => tool.id));
		if (input.request.provenance.graph_version_id) {
			assert(visibleTools.has("tool:ai_node.complete"));
			assert(visibleTools.has("tool:agent.spawn"));
		}
		return modelCallId;
	}

	private assertChildRequestSurface(
		request: ModelRequest,
		role: ChildRole,
	): void {
		const visibleTools = new Set(request.tools?.map((tool) => tool.id));
		// A Teammate lists its own tools in every Turn, the node completion tool included (refused outside a node).
		expect(visibleTools).toEqual(new Set(["tool:ai_node.complete", "tool:introspection.query"]));
		expect(visibleTools.has("tool:agent.spawn")).toBe(false);
		const expectedModel: Record<ChildRole, string> = {
			prep: "teammate-existing-r1",
			existing: "teammate-existing-r2",
			alpha: "teammate-alpha",
			beta: "teammate-beta",
			sameA: "teammate-same",
			sameB: "teammate-same",
		};
		expect(request.model).toEqual({
			provider_id: HOST_MODEL.provider_id,
			model_id: expectedModel[role],
		});
		const text = request.input.map((item) => item.text).join("\n");
		expect(text).toContain(MARKERS[role]);
	}

	private selectPhase(request: ModelRequest): string {
		const actorId = string(request.provenance.actor_id);
		const text = request.input.map((item) => item.text).join("\n");
		const graphVersionId = request.provenance.graph_version_id;
		const observedParentActor = graphVersionId
			? this.parentActors.get(graphVersionId)
			: undefined;
		const isParentRequest = observedParentActor
			? actorId === observedParentActor
			: Boolean(graphVersionId) &&
				(text.includes("existing_teammate=") ||
					text.includes("same_teammate="));
		const agentResults = this.currentParentResults(request);
		const resumed = agentResults.length > 0;
		if (isParentRequest && !observedParentActor && graphVersionId) {
			this.parentActors.set(graphVersionId, actorId);
		}
		if (isParentRequest && text.includes("existing_teammate=")) {
			if (graphVersionId === PREP_GRAPH_VERSION_ID) {
				return resumed
					? "prep_parent_resume"
					: "prep_parent_spawn";
			}
			if (graphVersionId === MAIN_GRAPH_VERSION_ID) {
				return resumed
					? "main_parent_resume"
					: "main_parent_spawn";
			}
		}
		if (
			isParentRequest &&
			graphVersionId === SAME_GRAPH_VERSION_ID &&
			text.includes("same_teammate=")
		) {
			if (!resumed) return "same_parent_spawn";
			if (agentResults.length === 1) return "same_parent_second_spawn";
			if (agentResults.length === 2) return "same_parent_resume";
			throw new Error(
				`Unexpected same-Teammate Agent-result count: ${agentResults.length}`,
			);
		}
		const role = childRoleFromRequest(request, this.children);
		const currentCall = this.children.get(role)?.introspectionCall;
		const toolResults = request.input.filter(
			(item) => currentCall && item.tool_result?.toolCallId === currentCall.tool_call_id,
		);
		if (toolResults.length === 0) return `${role}_inspect`;
		if (toolResults.length === 1) return `${role}_finish`;
		throw new Error(
			`Unexpected child tool-result count for ${role}: ${toolResults.length}`,
		);
	}

	private assertChildFollowup(
		request: ModelRequest,
		child: ChildObservation,
	): void {
		const provenance = fullProvenance(request);
		expect(provenance).toEqual({
			actorId: child.actorId,
			conversationId: child.conversationId,
			turnId: child.turnId,
			flowRunId: undefined,
			nodeRunId: undefined,
			graphVersionId: undefined,
		});
		const results = request.input.filter(
			(item) => item.tool_result?.toolCallId === child.introspectionCall?.tool_call_id,
		);
		expect(results).toHaveLength(1);
		const item = results[0]!;
		assert(child.introspectionCall);
		assert(item.tool_result);
		expect(item.tool_result).toMatchObject({
			toolCallId: child.introspectionCall.tool_call_id,
			toolId: "tool:introspection.query",
			ok: true,
			toolArguments: child.introspectionCall.arguments_json,
		});
		const structured = record(item.tool_result.structured);
		expect(structured).toMatchObject({
			domain: "query",
			view: "conversations",
			data: {
				conversation_id: child.conversationId, owner_actor_id: child.actorId,
			},
		});
		const serialized = JSON.stringify(item);
		if (child.role === "existing") {
			expect(serialized).not.toContain(MARKERS.alpha);
			expect(serialized).not.toContain(MARKERS.beta);
		}
		if (child.role === "alpha") {
			expect(serialized).not.toContain(MARKERS.existing);
			expect(serialized).not.toContain(MARKERS.beta);
		}
		if (child.role === "beta") {
			expect(serialized).not.toContain(MARKERS.existing);
			expect(serialized).not.toContain(MARKERS.alpha);
		}
	}

	private parentExecutionProvenance(role: ChildRole): {
		flowRunId: string;
		nodeRunId: string;
		graphVersionId: string;
	} {
		const phase =
			role === "prep"
				? "prep_parent_spawn"
				: role === "sameA"
					? "same_parent_spawn"
					: role === "sameB"
						? "same_parent_second_spawn"
					: "main_parent_spawn";
		const parent = this.requests.find((request) => request.phase === phase)?.request;
		assert(parent, `Missing parent request for ${role}`);
		return {
			flowRunId: string(parent.provenance.flow_run_id),
			nodeRunId: string(parent.provenance.node_run_id),
			graphVersionId: string(parent.provenance.graph_version_id),
		};
	}

	private assertAcceptedHandoffs(request: ModelRequest, phase: string): void {
		const roles: ChildRole[] = phase.startsWith("prep")
			? ["prep"]
			: phase.startsWith("main")
				? ["existing", "alpha", "beta"]
				: phase === "same_parent_second_spawn"
					? ["sameA"]
				: ["sameA", "sameB"];
		const results = this.currentParentResults(request);
		expect(results).toHaveLength(roles.length);
		for (const role of roles) {
			const child = this.child(role);
			const result = results.find(
				(item) =>
					record(item.tool_result?.structured).child_actor_id ===
						child.actorId &&
					record(item.tool_result?.structured).child_turn_id === child.turnId,
			);
			assert(result?.tool_result, `Missing exact Agent result for ${role}`);
			expect(result.tool_result.structured).toMatchObject({
				kind: "agent.result",
				child_actor_id: child.actorId,
				child_turn_id: child.turnId,
				text: expectedChildResult(role),
			});
		}
	}

	assertFailClosedChildClassifier(): void {
		for (const entry of this.requests.filter((item) => item.phase.endsWith("_inspect"))) {
			const role = childRoleFromRequest(entry.request, this.children);
			const current = entry.request.input.findLast((item) =>
				item.kind === "history" && item.role_hint === "user" &&
				item.provenance?.component === "messages" && item.text.includes(MARKERS[role]),
			);
			assert(current?.provenance?.ref);
			const ambiguous = structuredClone(entry.request);
			const prompt = ambiguous.input.find((item) => item.provenance?.ref === current.provenance?.ref);
			assert(prompt);
			prompt.text += `\n${MARKERS[role]}`;
			expect(() => childRoleFromRequest(ambiguous, this.children)).toThrow(/Ambiguous current child marker/);

			const leaked = structuredClone(entry.request);
			const instructions = leaked.input.find((item) => item.layer === "base_instructions");
			assert(instructions);
			instructions.text += `\n${MARKERS[role]}`;
			expect(() => childRoleFromRequest(leaked, this.children)).toThrow(/Sibling child marker/);
		}
	}

}

export type RuntimeBundle = {
	context: ReturnType<typeof createAppServerContextWithoutCaptain>;
	services: AINodeExecutionServices;
	agentRuntime: AINodeExecutionServices["agentRuntime"];
	registry: ReturnType<typeof createTeammateRegistry>;
	flowDrains: Array<ReturnType<AINodeExecutionServices["drainSchedulerUntilIdle"]>>;
};

export function createRuntime(input: {
	sessionId: string;
	projectRoot: string;
	db: SessionDbHandle;
	clock: ReturnType<typeof createDeterministicClock>;
	adapter: ModelProviderAdapter;
	identity: string;
}): RuntimeBundle {
	const registry = createTeammateRegistry({ now: () => input.clock.tick() });
	let services: AINodeExecutionServices | undefined;
	const context = createAppServerContextWithoutCaptain({
		sessionId: input.sessionId,
		projectRoot: input.projectRoot,
		db: input.db,
		ids: createDeterministicIdSource(`comp-agent-flow-${input.identity}`),
		now: () => input.clock.tick(),
		model: HOST_MODEL,
		adapter: input.adapter,
		shellRuntime: "disabled",
		teammateRegistry: registry,
		onRuntimeServices(next) {
			services = next;
		},
	});
	assert(services);
	return {
		context,
		services,
		agentRuntime: services.agentRuntime,
		registry,
		flowDrains: [],
	};
}

export async function stopRuntime(runtime: RuntimeBundle): Promise<void> {
	const flowResults = await withDeadline(
		Promise.allSettled(runtime.flowDrains),
		"started Flow drains settled",
	);
	await withDeadline(runtime.agentRuntime.waitForIdle(), "Agent runtime idle");
	const stopped = await runtime.agentRuntime.stop({ timeoutMs: 5_000 });
	expect(stopped).toEqual({
		status: "stopped",
		remainingTurnIds: [],
	});
	expect(flowResults.filter((result) => result.status === "rejected")).toEqual([]);
}

export function teammateResolverForRuntime(runtime: RuntimeBundle) {
	return {
		async resolveTeammateRef(
			ref: { teammateId: string },
			ignoredContext: { projectRoot: string },
		) {
			const teammate = await runtime.registry.get(
				runtime.context.db.session.project_root,
				ref.teammateId,
			);
			if (!teammate) {
				return {
					ok: false as const,
					message: `Teammate not found: ${ref.teammateId}`,
				};
			}
			return {
				ok: true as const,
				ref: {
					teammateId: teammate.id,
					definitionHash: teammate.definitionHash,
					displayName: teammate.name,
				},
			};
		},
	};
}

export type TeammateCapture = {
	id: string;
	definitionHash: string;
	prompt: string;
	model: string;
};

export async function createTeammate(
	runtime: RuntimeBundle,
	input: {
		id: string;
		name: string;
		prompt: string;
		model: string;
		allowNestedSpawn?: boolean;
	},
): Promise<TeammateCapture> {
	const allowed = ["tool:introspection.query", "tool:ai_node.complete"];
	if (input.allowNestedSpawn) allowed.push("tool:agent.spawn");
	const response = await postTeammateCreateRoute(
		runtime.context,
		{ sessionId: runtime.context.sessionId },
		{
			client_command_id: `client_command_create_${input.id}`,
			payload: {
				id: input.id,
				name: input.name,
				description: `Focused Teammate ${input.id}.`,
				prompt: input.prompt,
				requested_by: routeRequester(`turn_create_${input.id}`),
				model: input.model,
				reasoning_effort: "high",
				max_turns: 8,
				default_ability_request: { tools: { allow: allowed, deny: [] } },
			},
		},
	);
	expect(response).toMatchObject({
		http_status: 200,
		body: { status: "completed", command_type: "teammate.create" },
	});
	return readTeammateCapture(runtime, input.id);
}

export async function updateTeammate(
	runtime: RuntimeBundle,
	input: { id: string; name: string; prompt: string; model: string },
): Promise<TeammateCapture> {
	const response = await patchTeammateUpdateRoute(
		runtime.context,
		{ sessionId: runtime.context.sessionId, teammateId: input.id },
		{
			client_command_id: `client_command_update_${input.id}`,
			payload: {
				name: input.name,
				prompt: input.prompt,
				model: input.model,
				requested_by: routeRequester(`turn_update_${input.id}`),
			},
		},
	);
	expect(response).toMatchObject({
		http_status: 200,
		body: { status: "completed", command_type: "teammate.update" },
	});
	return readTeammateCapture(runtime, input.id);
}

export async function readTeammateCapture(
	runtime: RuntimeBundle,
	teammateId: string,
): Promise<TeammateCapture> {
	const teammate = await runtime.registry.get(
		runtime.context.db.session.project_root,
		teammateId,
	);
	assert(teammate);
	return {
		id: teammate.id,
		definitionHash: teammate.definitionHash,
		prompt: teammate.prompt,
		model: string(teammate.model),
	};
}

export async function assertTeammateRuntimeBinding(input: {
	runtime: RuntimeBundle;
	teammate: TeammateCapture;
	actorId: string;
	conversationId: string;
}): Promise<void> {
	const teammate = await input.runtime.registry.get(
		input.runtime.context.db.session.project_root,
		input.teammate.id,
	);
	expect(teammate).toMatchObject({
		id: input.teammate.id,
		definitionHash: input.teammate.definitionHash,
		prompt: input.teammate.prompt,
		model: input.teammate.model,
	});
	const actorPage = await readElementPage(
		input.runtime.context,
		`actor:${encodeURIComponent(input.actorId)}`,
	);
	expect(actorPage).toMatchObject({
		status: "ok",
		page_kind: "actor",
		body: {
			kind: "actor",
			actor: {
				actor_id: input.actorId,
				actor_kind: "teammate",
				primary_conversation_id: input.conversationId,
				teammate_id: input.teammate.id,
				child_count: 0,
				active_turn_id: undefined,
			},
		},
	});
	assertPublicSerialization(actorPage);
	expect(
		await readConversation(input.runtime.context.db, input.conversationId),
	).toMatchObject({
		conversation_id: input.conversationId,
		owner_actor_id: input.actorId,
	});
}

export async function capturePreparationEvidence(
	db: SessionDbHandle,
	flowRunId: string,
	agentSpawnId: string,
) {
	const spawn = readAgentSpawnSync(db, agentSpawnId);
	assert(spawn);
	const parentConversationId = spawn.parent_conversation_id;
	expect(parentConversationId).not.toBe(CAPTAIN_CONVERSATION_ID);
	const spawnOperation = (await listOperations(db)).items.find(
		(row) => row.operation_id === spawn.agent_spawn_id,
	);
	expect(spawnOperation?.flow_run_id).toBe(flowRunId);
	const transcript = await readConversationTurnTranscript(
		db,
		parentConversationId,
		spawn.parent_turn_id,
	);
	assert(transcript);
	const dependency = transcript.dependencies.find(
		(row) =>
			row.kind === "agent_spawn" && row.child_turn_id === spawn.child_turn_id,
	);
	assert(dependency);
	const handoff = transcript.produced_items.find(
		(row) => row.item_kind === "result_handoff",
	);
	assert(handoff);
	const allEvents = readStoredEventsSync(db);
	const events = allEvents.filter(
		(event) =>
			event.subject_kind === "flow_run" && event.subject_id === flowRunId,
	);
	const terminal = onlyChildTerminal(events, spawn.child_turn_id);
	const accepted = events.filter(
		(event) =>
			event.event_type === "agents.result_handoff.accepted" &&
			record(event.payload).child_turn_id === spawn.child_turn_id,
	);
	expect(accepted).toHaveLength(1);
	return immutableCopy({
		spawn,
		dependency,
		handoff,
		terminal,
		accepted: accepted[0],
	});
}

export function routeRequester(turnId: string) {
	return {
		actor_id: CAPTAIN_ACTOR_ID,
		conversation_id: CAPTAIN_CONVERSATION_ID,
		turn_id: turnId,
	};
}

export type ResourceFixture = {
	parentRoot: string;
	repositoryRoot: string;
	protectedRoot: string;
	sentinelPath: string;
	sentinelText: string;
	owned: ReplayResourceOwnedPaths;
};

export function createResourceFixture(label: string): ResourceFixture {
	const parentRoot = mkdtempSync(
		join(tmpdir(), `nimblings-comp-agent-${label}-`),
	);
	console.info(JSON.stringify({ fixture_root: parentRoot, runner_pid: process.pid, listeners: [] }));
	const protectedRoot = join(parentRoot, "protected");
	mkdirSync(protectedRoot);
	const sentinelPath = join(protectedRoot, "sentinel.txt");
	const sentinelText = `COMP-AGENT-001 ${label} protected sentinel\n`;
	writeFileSync(sentinelPath, sentinelText, "utf8");
	return {
		parentRoot,
		repositoryRoot: findRepositoryRoot(import.meta.dirname),
		protectedRoot,
		sentinelPath,
		sentinelText,
		owned: {
			workspace: join(parentRoot, "workspace"),
			session: join(parentRoot, "session"),
			home: join(parentRoot, "home"),
			tmpdir: join(parentRoot, "tmp"),
		},
	};
}

export function prepareResourceFixture(fixture: ResourceFixture): void {
	for (const path of Object.values(fixture.owned)) {
		mkdirSync(path, { recursive: true });
	}
}

export async function createCheckedScope(
	fixture: ResourceFixture,
	attemptId: string,
): Promise<ReplayResourceScope> {
	return createReplayResourceScope({
		identity: { run_id: "comp-agent-001", attempt_id: attemptId },
		owned_paths: fixture.owned,
		protected_roots: [
			{ root_id: "fixture_sentinel", path: fixture.protectedRoot },
		],
		git_worktree: {
			repository_root: fixture.repositoryRoot,
			excluded_paths: [],
			control: { owner: REPLAY_GIT_CONTROL_OWNER, timeout_ms: 30_000 },
		},
		observer: requireNativeReplayResourceObserver(),
	});
}

export function findRepositoryRoot(start: string): string {
	let current = start;
	while (current !== dirname(current)) {
		if (existsSync(join(current, ".git"))) return current;
		current = dirname(current);
	}
	throw new Error("Could not locate Nimblings repository root");
}

export function assertCleanup(
	report: ReplayResourceFinalReport,
	fixture: ResourceFixture,
): void {
	assert.equal(report.cleanup.status, "completed");
	assert.deepEqual(report.cleanup.errors, []);
	assert.equal(report.ledger.verified.process_scope_empty, true);
	assert.equal(report.ledger.verified.owned_paths_removed, true);
	assert.deepEqual(report.ledger.verified.ports, []);
	assert.deepEqual(report.ledger.observed.processes, []);
	assert.deepEqual(report.ledger.observed.sockets, []);
	assert.deepEqual(report.ledger.observed.protected_root_changes, []);
	assert.deepEqual(report.violations, []);
	assert.equal(
		readFileSync(fixture.sentinelPath, "utf8"),
		fixture.sentinelText,
	);
	for (const path of Object.values(fixture.owned))
		assert.equal(existsSync(path), false);
}

export function removeResourceFixture(fixture: ResourceFixture): void {
	const expectedPrefix = join(tmpdir(), "nimblings-comp-agent-");
	assert(
		fixture.parentRoot.startsWith(expectedPrefix),
		`Refusing to remove unexpected resource fixture ${fixture.parentRoot}`,
	);
	assert.equal(readFileSync(fixture.sentinelPath, "utf8"), fixture.sentinelText);
	rmSync(fixture.parentRoot, { recursive: true, force: true });
	assert.equal(existsSync(fixture.parentRoot), false);
}

export async function startFlow(
	runtime: RuntimeBundle,
	input: { graphVersionId: string; commandId: string; turnId: string },
): Promise<string> {
	const begun = await beginFlow(runtime, input);
	const initial = await withDeadline(
		begun.drain,
		"initial parent spawn drain",
	);
	const flowRunId = begun.flowRunId;
	const initialSteps: unknown[] = Array.isArray(record(initial).steps)
		? (record(initial).steps as unknown[])
		: [];
	const waitingAgent = initialSteps.some(
		(step) =>
			record(step).kind === "blocked" &&
			record(step).reason === "waiting_agent",
	);
	const succeeded = initialSteps.some(
		(step) =>
			record(step).kind === "terminal" &&
			record(step).status === "succeeded",
	);
	if (!waitingAgent && !succeeded) {
		throw new Error(
			JSON.stringify({
				initial,
				flow: runtime.context.db.sqlite
					.prepare(
						"SELECT flow_run_id, status FROM flow_runs WHERE flow_run_id=?",
					)
					.get(flowRunId),
				nodes: runtime.context.db.sqlite
					.prepare(
						"SELECT node_run_id, graph_node_id, status, error_json FROM node_runs WHERE flow_run_id=? ORDER BY created_at",
					)
					.all(flowRunId),
			}),
		);
	}
	return flowRunId;
}

export async function beginFlow(
	runtime: RuntimeBundle,
	input: { graphVersionId: string; commandId: string; turnId: string },
): Promise<{
	flowRunId: string;
	drain: ReturnType<AINodeExecutionServices["drainSchedulerUntilIdle"]>;
}> {
	const started = await runtime.services.flowRunService.startGraphVersionRun({
		graphId: testGraphIdForVersion(input.graphVersionId),
		graphVersionId: input.graphVersionId,
		clientCommandId: input.commandId,
		requestedBy: { actorId: CAPTAIN_ACTOR_ID },
	});
	const flowRunId = started.flowRunId;
	const drain = runtime.services.drainSchedulerUntilIdle({ flowRunId: flowRunId });
	runtime.flowDrains.push(drain);
	// Retain rejection for stopRuntime's allSettled assertion even if the test
	// fails before reaching its normal drain await.
	void drain.catch(() => {});
	return {
		flowRunId: flowRunId,
		drain,
	};
}

export async function finishBackgroundAndParent(
	runtime: RuntimeBundle,
	flowRunId: string,
): Promise<void> {
	await withDeadline(runtime.agentRuntime.waitForIdle(), "child runtime idle");
	const drained = await withDeadline(
		runtime.services.drainSchedulerUntilIdle({ flowRunId: flowRunId }),
		"parent resume drain",
	);
	if (drained.terminalStatus !== "succeeded") {
		throw new Error(
			`Agent parent FlowRun did not succeed: ${JSON.stringify({
				drained,
				flowRun: await readFlowRun(runtime.context.db, flowRunId),
				modelCalls: await listModelCallsSync(runtime.context.db, {
					flow_run_id: flowRunId,
				}),
				invocations: await listToolInvocationsSync(runtime.context.db, {
					flow_run_id: flowRunId,
				}),
			})}`,
		);
	}
	expect(drained).toMatchObject({ terminalStatus: "succeeded" });
}

/** `childTeammateIds`: a node can only hand work to a Teammate its graph binds (teammate_not_bound_to_graph), so the graph binds them too. */
export function buildGraph(prompt: string, parentTeammateId: string, childTeammateIds: readonly string[] = []) {
	const graph = createGraphFixtureBuilder({
		contract: { teammate_refs: [parentTeammateId, ...childTeammateIds].map((teammateId) => ({ teammateId: teammateId })) },
	})
		.start("start")
		.aiNode(GRAPH_NODE_ID, {
			context_mode: "fresh",
			label: "Parallel Agent parent",
			initial_prompt: prompt,
			teammate_ref: { teammateId: parentTeammateId },
		})
		.end("end")
		.edge("edge_start_parent", "start", GRAPH_NODE_ID)
		.edge("edge_parent_end", GRAPH_NODE_ID, "end")
		.build();
	const parentNode = graph.nodes.find(
		(node) => node.graph_node_id === GRAPH_NODE_ID,
	);
	assert(parentNode?.kind === "AINode");
	parentNode.ability_request = {
		id: `policy_${parentTeammateId}_nested_spawn`,
		profile: "custom",
		tools: {
			toolIds: {
				allow: ["tool:agent.spawn", "tool:ai_node.complete", "tool:introspection.query"],
			},
		},
	};
	return graph;
}
