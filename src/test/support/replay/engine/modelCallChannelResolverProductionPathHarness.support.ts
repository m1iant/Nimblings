import { expect } from "vitest";
import type {
	TeammateDefinition,
	TeammateRegistry,
	TeammateRegistrySnapshot,
} from "../../../../config";
import type { EffectiveAbilityPolicy, JsonValue } from "../../../../core";
import { createRuntimeToolInvocationService } from "../../../../execution";
import { createNormalizedAgentSpawnToolHandlers } from "../../../../execution/agents/agentSpawn";
import { resolveNodeAbilityPolicy } from "../../../../abilityPolicy";
import {
	type AdapterStreamInput,
	generateDurableModel,
	type ModelCapabilities,
	type ModelProviderAdapter,
	type ModelProviderRef,
	type ModelRequest,
	type ModelStreamEvent,
} from "../../../../model";
import {
	createStorageModelCallPersistence,
	startTurn,
	type SessionDbHandle,
} from "../../../../storage";
import {
	AGENT_SPAWN_TOOL_SPEC,
	type AgentSpawnToolInput,
	buildToolArgumentPolicyEvidence,
	type ToolExecutionProvenance,
} from "../../../../tools";
import { createDeterministicIdSource } from "../..";
import { publishTestArtifact } from "../../harnesses/storageHarness";
import { GraphVersionSourceAuthorityError } from "../../../tooling/replay/engine/graphVersionSourceAuthority";
import {
	type ModelCallChannelResolution,
	ModelCallChannelResolverError,
	resolveModelCallChannel,
	revalidateHistoricalModelCallChannel,
} from "../../../tooling/replay/engine/modelCallChannelResolver";
import {
	type ProductionPersistedModelCall,
	type ProductionResolverFixture,
	type ProductionResolverFixtureOptions,
	type ProductionTerminalSourceFixture,
	productionSpawnIds,
	productionTerminalSourceIds,
	withProductionResolverFixture as withProductionResolverFixtureBase,
} from "./modelCallChannelResolverProductionFixture";
import {
	ModelCallCoordinateSourceAuthorityError,
	readAgentSpawnByChildTurn,
	readAuthenticatedTurnCoordinateCandidates,
} from "../../../tooling/replay/engine/modelCallCoordinateSourceAuthority";
import type {
	LoadedScenarioInput,
	ScenarioActor,
	ScenarioChannel,
} from "../../../tooling/replay/engine/scenarioInput";

export const REAL_INVOCATION_SPAWNS = Object.freeze({
	large: Object.freeze({
		channelId: "production-large-input",
		toolCallId: "spawn-production-large-input",
		toolInvocationId: "tool_invocation_production_large_input",
		parentModelCallId: "model_call_production_large_input_parent",
		actorId: "actor_production_large_input",
		conversationId: "conversation_production_large_input",
		spawnInputMessageId: "message_production_large_input",
		turnId: "turn_production_large_input",
		leaseId: "lease_production_large_input",
		queueItemId: "queue_production_large_input",
		childModelCallId: "model_call_production_large_input_child",
	}),
	substitution: Object.freeze({
		channelId: "production-input-substitution",
		toolCallId: "spawn-production-input-substitution",
		toolInvocationId: "tool_invocation_production_input_substitution",
		parentModelCallId: "model_call_production_input_substitution_parent",
		actorId: "actor_production_input_substitution",
		conversationId: "conversation_production_input_substitution",
		spawnInputMessageId: "message_production_input_substitution",
		turnId: "turn_production_input_substitution",
		leaseId: "lease_production_input_substitution",
		queueItemId: "queue_production_input_substitution",
		childModelCallId: "model_call_production_input_substitution_child",
	}),
	legacyTeammate: Object.freeze({
		channelId: "production-legacy-teammate",
		toolCallId: "spawn-production-legacy-teammate",
		toolInvocationId: "tool_invocation_production_legacy_teammate",
		parentModelCallId: "model_call_production_legacy_teammate_parent",
		actorId: "actor_production_legacy_teammate",
		conversationId: "conversation_production_legacy_teammate",
		spawnInputMessageId: "message_production_legacy_teammate",
		turnId: "turn_production_legacy_teammate",
		leaseId: "lease_production_legacy_teammate",
		queueItemId: "queue_production_legacy_teammate",
		childModelCallId: "model_call_production_legacy_teammate_child",
	}),
	restartIdleTeammate: Object.freeze({
		channelId: "production-restart-idle-teammate",
		toolCallId: "spawn-production-restart-idle-teammate",
		toolInvocationId: "tool_invocation_production_restart_idle_teammate",
		parentModelCallId: "model_call_production_restart_idle_teammate_parent",
		actorId: "actor_reviewer",
		conversationId: "conversation_reviewer",
		spawnInputMessageId: "message_production_restart_idle_teammate",
		turnId: "turn_production_restart_idle_teammate",
		leaseId: "lease_production_restart_idle_teammate",
		queueItemId: "queue_production_restart_idle_teammate",
		childModelCallId: "model_call_production_restart_idle_teammate_child",
	}),
});

export type RealInvocationSpawnIdentity =
	(typeof REAL_INVOCATION_SPAWNS)[keyof typeof REAL_INVOCATION_SPAWNS];

export type RealInvocationSpawnResult = Readonly<{
	scenarioInput: LoadedScenarioInput;
	childCall: ProductionPersistedModelCall;
	toolInvocationId: string;
}>;

export function withProductionResolverFixture<T>(
	run: (fixture: ProductionResolverFixture) => Promise<T> | T,
	options: ProductionResolverFixtureOptions = {},
): Promise<T> {
	return withProductionResolverFixtureBase(run, options);
}

export function dropProductionEventUpdateGuard(db: SessionDbHandle): void {
	db.sqlite.exec("DROP TRIGGER events_no_update");
}

export function expectCode(run: () => unknown, code: string): void {
	try {
		run();
	} catch (error) {
		expect(error).toBeInstanceOf(ModelCallChannelResolverError);
		expect((error as ModelCallChannelResolverError).code).toBe(code);
		return;
	}
	throw new Error(`Expected resolver error ${code}.`);
}

export function resolve(
	fixture: ProductionResolverFixture,
	call: ProductionPersistedModelCall,
	scenarioInput: LoadedScenarioInput = fixture.scenarioInput,
) {
	return resolveModelCallChannel({
		scenario_input: scenarioInput,
		request: call.request,
		call_context: call.callContext,
		db: fixture.db,
	});
}

export function resolveAgainstDb(
	db: SessionDbHandle,
	scenarioInput: LoadedScenarioInput,
	call: ProductionPersistedModelCall,
) {
	return resolveModelCallChannel({
		scenario_input: scenarioInput,
		request: call.request,
		call_context: call.callContext,
		db,
	});
}

export function terminalSourceExpectedResolution(
	fixture: ProductionTerminalSourceFixture,
	call: ProductionPersistedModelCall,
	expected: Readonly<{
		channel_id: "terminal-parent" | "terminal-main" | "terminal-sibling";
		turn_ordinal: number;
		call_ordinal: number;
	}>,
): ModelCallChannelResolution {
	const provenance = call.request.provenance;
	if (
		!provenance.actor_id ||
		!provenance.conversation_id ||
		!provenance.turn_id
	) {
		throw new Error("Terminal-source ModelCall lacks its exact owner provenance.");
	}
	const base = {
		channel_id: expected.channel_id,
		channel_kind:
			expected.channel_id === "terminal-parent"
				? "graph_ai_node"
				: "spawned_agent",
		turn_ordinal: expected.turn_ordinal,
		call_ordinal: expected.call_ordinal,
		model_call_id: call.callContext.model_call_id,
		operation_id: call.callContext.operation_id,
		actor_id: provenance.actor_id,
		actor_discriminator: null,
		conversation_id: provenance.conversation_id,
		turn_id: provenance.turn_id,
	} as const;
	if (expected.channel_id === "terminal-parent") {
		if (
			!provenance.graph_version_id ||
			!provenance.flow_run_id ||
			!provenance.node_run_id ||
			!provenance.graph_node_id
		) {
			throw new Error(
				"Terminal parent ModelCall lacks its exact Graph provenance.",
			);
		}
		const nodeRun = fixture.db.sqlite
			.prepare("SELECT attempt FROM node_runs WHERE node_run_id = ?")
			.get(provenance.node_run_id) as { attempt: number } | undefined;
		if (!nodeRun) throw new Error("Terminal parent lacks its NodeRun.");
		return {
			...base,
			graph: {
			graph_id: (
				fixture.db.sqlite
					.prepare(
						"SELECT graph_id FROM graph_snapshots WHERE graph_snapshot_id = ?",
					)
					.get(provenance.graph_version_id) as { graph_id: string }
			).graph_id,
			graph_version_id: provenance.graph_version_id,
			flow_run_id: provenance.flow_run_id,
			node_run_id: provenance.node_run_id,
			graph_node_id: provenance.graph_node_id,
			node_attempt: nodeRun.attempt,
			},
		};
	}
	const child =
		expected.channel_id === "terminal-main"
			? productionTerminalSourceIds.main
			: productionTerminalSourceIds.sibling;
	const lineage = readAgentSpawnByChildTurn(
		fixture.db,
		provenance.turn_id,
	);
	return {
		...base,
		spawn: {
			agent_spawn_id: lineage.agent_spawn_id,
			child_turn_id: lineage.child_turn_id,
			child_input_item_id: lineage.child_input_item_id,
			parent_channel_id: "terminal-parent",
			parent_turn_ordinal: 1,
			parent_call_ordinal: 1,
			parent_model_call_id: fixture.parentInitialCall.callContext.model_call_id,
			tool_invocation_id: lineage.agent_spawn_id,
			spawn_tool_call_id: child.spawnToolCallId,
			child_actor_id: child.actorId,
			child_conversation_id: child.conversationId,
		},
	};
}

export function revalidateTerminalSourceExpected(
	fixture: ProductionTerminalSourceFixture,
	call: ProductionPersistedModelCall,
	expected: ModelCallChannelResolution,
): ModelCallChannelResolution {
	return revalidateHistoricalModelCallChannel({
		scenario_input: fixture.scenarioInput,
		model_call_id: call.callContext.model_call_id,
		operation_id: call.callContext.operation_id,
		expected_resolution: expected,
		db: fixture.db,
	});
}

export function revalidateTerminalSourceCall(
	fixture: ProductionTerminalSourceFixture,
	call: ProductionPersistedModelCall,
	expected: Readonly<{
		channel_id: "terminal-parent" | "terminal-main" | "terminal-sibling";
		turn_ordinal: number;
		call_ordinal: number;
	}>,
): ModelCallChannelResolution {
	return revalidateTerminalSourceExpected(
		fixture,
		call,
		terminalSourceExpectedResolution(fixture, call, expected),
	);
}


export function authorityRestorationSnapshot(db: SessionDbHandle): string {
	const tables = [
		"storage_metadata",
		"events",
		"operations",
		"commands",
		"graphs",
		"graph_snapshots",
		"flow_runs",
		"node_runs",
		"node_results",
		"output_node_emissions",
		"flow_variables",
		"guard_checks",
		"guard_policy_decisions",
		"conversations",
		"turns",
		"conversation_items",
		"model_calls",
		"input_requests",
		"tool_invocations",
		"actors",
		"agent_spawns",
		"typescript_executions",
		"shell_processes",
		"artifacts",
		"artifact_links",
	] as const;
	const durableTables = db.sqlite
		.prepare(
			`SELECT name FROM sqlite_schema
			 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			 ORDER BY name`,
		)
		.all() as Array<{ name: string }>;
	return JSON.stringify({
		schema: db.sqlite
			.prepare(
				`SELECT type, name, tbl_name, sql FROM sqlite_schema
				 WHERE name NOT LIKE 'sqlite_%'
				 ORDER BY type, name`,
			)
			.all(),
		complete_durable_table_counts: Object.fromEntries(
			durableTables.map(({ name }) => {
				const quoted = `"${name.replaceAll('"', '""')}"`;
				const row = db.sqlite
					.prepare(`SELECT COUNT(*) AS count FROM ${quoted}`)
					.get() as { count: number };
				return [name, row.count];
			}),
		),
		tables: Object.fromEntries(
			tables.map((table) => [
				table,
				db.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
			]),
		),
		triggers: db.sqlite
			.prepare(
				`SELECT name, tbl_name, sql FROM sqlite_master
				 WHERE type = 'trigger' ORDER BY name`,
			)
			.all(),
	});
}

export function totalChanges(db: SessionDbHandle): number {
	return (
		db.sqlite.prepare("SELECT total_changes() AS value").get() as {
			value: number;
		}
	).value;
}


export function assertRejectedTerminalWaitMutation(
	fixture: ProductionTerminalSourceFixture,
	savepoint: string,
	mutate: () => void,
): void {
	const read = () =>
		revalidateTerminalSourceCall(fixture, fixture.mainFinalCall, {
			channel_id: "terminal-main",
			turn_ordinal: 1,
			call_ordinal: 2,
		});
	const baseline = read();
	const beforeBaselineRead = totalChanges(fixture.db);
	expect(read()).toEqual(baseline);
	expect(totalChanges(fixture.db)).toBe(beforeBaselineRead);
	fixture.db.sqlite.exec(`SAVEPOINT ${savepoint}`);
	let adverseReadOnly = false;
	try {
		mutate();
		const beforeAdverseRead = totalChanges(fixture.db);
		expect(read).toThrow();
		adverseReadOnly = totalChanges(fixture.db) === beforeAdverseRead;
	} finally {
		fixture.db.sqlite.exec(`ROLLBACK TO ${savepoint}`);
		fixture.db.sqlite.exec(`RELEASE ${savepoint}`);
	}
	expect(adverseReadOnly).toBe(true);
	const beforeRestoredRead = totalChanges(fixture.db);
	expect(read()).toEqual(baseline);
	expect(totalChanges(fixture.db)).toBe(beforeRestoredRead);
}

export function readSpawnTurnCoordinates(
	fixture: ProductionResolverFixture,
	identity: Readonly<{ spawnInputMessageId: string }>,
): readonly unknown[] {
	return readAuthenticatedTurnCoordinateCandidates(fixture.db, {
		kind: "spawn",
		spawn_input_message_id: identity.spawnInputMessageId,
	});
}

export function corruptAndExpectCoordinateAndResolver(
	db: SessionDbHandle,
	corrupt: () => unknown,
	readCoordinate: () => unknown,
	resolveCorrupt: () => unknown,
): void {
	const before = authorityRestorationSnapshot(db);
	const beforeBaselineChanges = totalChanges(db);
	const coordinateBaseline = captureResolutionOutcome(readCoordinate);
	const resolverBaseline = captureResolutionOutcome(resolveCorrupt);
	expect(coordinateBaseline, JSON.stringify(coordinateBaseline)).toMatchObject({
		kind: "returned",
	});
	expect(resolverBaseline, JSON.stringify(resolverBaseline)).toMatchObject({
		kind: "returned",
	});
	expect(totalChanges(db)).toBe(beforeBaselineChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	db.sqlite.exec("SAVEPOINT run_334_child_start_operation_corruption");
	let coordinateAdverse: unknown;
	let resolverAdverse: unknown;
	let adverseReadsOnly = false;
	try {
		corrupt();
		const beforeAdverseReadChanges = totalChanges(db);
		coordinateAdverse = captureResolutionOutcome(readCoordinate);
		resolverAdverse = captureResolutionOutcome(resolveCorrupt);
		adverseReadsOnly = totalChanges(db) === beforeAdverseReadChanges;
	} finally {
		db.sqlite.exec("ROLLBACK TO run_334_child_start_operation_corruption");
		db.sqlite.exec("RELEASE run_334_child_start_operation_corruption");
	}
	expect(authorityRestorationSnapshot(db)).toBe(before);
	const afterRollbackChanges = totalChanges(db);
	expect(captureResolutionOutcome(readCoordinate)).toEqual(coordinateBaseline);
	expect(captureResolutionOutcome(resolveCorrupt)).toEqual(resolverBaseline);
	expect(totalChanges(db)).toBe(afterRollbackChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	expect(adverseReadsOnly).toBe(true);
	expect(coordinateAdverse).toMatchObject({
		kind: "coordinate_error",
		reason: "invalid",
	});
	expect(resolverAdverse).toMatchObject({
		kind: "resolver_error",
		code: "CHILD_TURN_AUTHORITY_MISMATCH",
	});
}

export function captureResolutionOutcome(run: () => unknown): unknown {
	try {
		return { kind: "returned", value: run() };
	} catch (error) {
		return error instanceof ModelCallChannelResolverError
			? {
					kind: "resolver_error",
					code: error.code,
					message: error.message,
					details: error.details,
				}
			: error instanceof ModelCallCoordinateSourceAuthorityError
				? {
						kind: "coordinate_error",
						reason: error.reason,
						message: error.message,
					}
				: error instanceof GraphVersionSourceAuthorityError
					? {
							kind: "graph_source_error",
							reason: error.reason,
							message: error.message,
						}
					: {
							kind: "error",
							name: error instanceof Error ? error.name : typeof error,
							message: error instanceof Error ? error.message : String(error),
						};
	}
}

export function asJsonValue(value: unknown): JsonValue {
	return JSON.parse(JSON.stringify(value)) as JsonValue;
}

export function corruptAndExpect(
	db: SessionDbHandle,
	corrupt: () => unknown,
	resolveCorrupt: () => unknown,
	code: string,
): void {
	const before = authorityRestorationSnapshot(db);
	const beforeBaselineChanges = totalChanges(db);
	const baselineOutcome = captureResolutionOutcome(resolveCorrupt);
	expect(totalChanges(db)).toBe(beforeBaselineChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	db.sqlite.exec("SAVEPOINT resolver_corruption");
	let adverseOutcome: unknown;
	let adverseReadOnly = false;
	try {
		corrupt();
		const beforeAdverseReadChanges = totalChanges(db);
		adverseOutcome = captureResolutionOutcome(resolveCorrupt);
		adverseReadOnly = totalChanges(db) === beforeAdverseReadChanges;
	} finally {
		db.sqlite.exec("ROLLBACK TO resolver_corruption");
		db.sqlite.exec("RELEASE resolver_corruption");
	}
	expect(authorityRestorationSnapshot(db)).toBe(before);
	const afterRollbackChanges = totalChanges(db);
	expect(captureResolutionOutcome(resolveCorrupt)).toEqual(baselineOutcome);
	expect(totalChanges(db)).toBe(afterRollbackChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	expect(adverseReadOnly).toBe(true);
	expect(adverseOutcome).toMatchObject({
		kind: "resolver_error",
		code,
	});
}

export function corruptAndExpectNamed(
	db: SessionDbHandle,
	savepoint: string,
	corrupt: () => unknown,
	resolveCorrupt: () => unknown,
	code: string,
): void {
	const before = authorityRestorationSnapshot(db);
	const beforeBaselineChanges = totalChanges(db);
	const baselineOutcome = captureResolutionOutcome(resolveCorrupt);
	expect(baselineOutcome, JSON.stringify(baselineOutcome)).toMatchObject({
		kind: "returned",
	});
	expect(totalChanges(db)).toBe(beforeBaselineChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	db.sqlite.exec(`SAVEPOINT ${savepoint}`);
	let adverseOutcome: unknown;
	let adverseReadOnly = false;
	try {
		corrupt();
		const beforeAdverseReadChanges = totalChanges(db);
		adverseOutcome = captureResolutionOutcome(resolveCorrupt);
		adverseReadOnly = totalChanges(db) === beforeAdverseReadChanges;
	} finally {
		db.sqlite.exec(`ROLLBACK TO ${savepoint}`);
		db.sqlite.exec(`RELEASE ${savepoint}`);
	}
	expect(authorityRestorationSnapshot(db)).toBe(before);
	const afterRollbackChanges = totalChanges(db);
	expect(captureResolutionOutcome(resolveCorrupt)).toEqual(baselineOutcome);
	expect(totalChanges(db)).toBe(afterRollbackChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	expect(adverseReadOnly).toBe(true);
	expect(adverseOutcome).toMatchObject({
		kind: "resolver_error",
		code,
	});
}

export function mutateAndExpectSameReadOnly(
	db: SessionDbHandle,
	savepoint: string,
	mutate: () => unknown,
	read: () => unknown,
): void {
	const before = authorityRestorationSnapshot(db);
	const beforeBaselineChanges = totalChanges(db);
	const baselineOutcome = captureResolutionOutcome(read);
	expect(baselineOutcome, JSON.stringify(baselineOutcome)).toMatchObject({
		kind: "returned",
	});
	expect(totalChanges(db)).toBe(beforeBaselineChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	db.sqlite.exec(`SAVEPOINT ${savepoint}`);
	let mutatedOutcome: unknown;
	let mutatedReadOnly = false;
	try {
		mutate();
		const beforeMutatedReadChanges = totalChanges(db);
		mutatedOutcome = captureResolutionOutcome(read);
		mutatedReadOnly = totalChanges(db) === beforeMutatedReadChanges;
	} finally {
		db.sqlite.exec(`ROLLBACK TO ${savepoint}`);
		db.sqlite.exec(`RELEASE ${savepoint}`);
	}
	expect(authorityRestorationSnapshot(db)).toBe(before);
	const afterRollbackChanges = totalChanges(db);
	expect(captureResolutionOutcome(read)).toEqual(baselineOutcome);
	expect(totalChanges(db)).toBe(afterRollbackChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	expect(mutatedReadOnly).toBe(true);
	expect(mutatedOutcome, JSON.stringify(mutatedOutcome)).toMatchObject({
		kind: "returned",
	});
}

export function corruptAndExpectCoordinateAndResolverRun336(
	fixture: ProductionResolverFixture,
	input: Readonly<{
		savepoint: string;
		identity: Readonly<{
			spawnInputMessageId: string;
			turnId: string;
		}>;
		call: ProductionPersistedModelCall;
		corrupt: () => unknown;
		resolverCode?: string;
	}>,
): void {
	const readCoordinate = () =>
		readSpawnTurnCoordinates(fixture, input.identity);
	const resolveCorrupt = () => resolve(fixture, input.call);
	const before = authorityRestorationSnapshot(fixture.db);
	const beforeBaselineChanges = totalChanges(fixture.db);
	const coordinateBaseline = captureResolutionOutcome(readCoordinate);
	const resolverBaseline = captureResolutionOutcome(resolveCorrupt);
	expect(coordinateBaseline, JSON.stringify(coordinateBaseline)).toMatchObject({
		kind: "returned",
	});
	expect(resolverBaseline, JSON.stringify(resolverBaseline)).toMatchObject({
		kind: "returned",
	});
	expect(totalChanges(fixture.db)).toBe(beforeBaselineChanges);
	expect(authorityRestorationSnapshot(fixture.db)).toBe(before);
	fixture.db.sqlite.exec(`SAVEPOINT ${input.savepoint}`);
	let coordinateAdverse: unknown;
	let resolverAdverse: unknown;
	let adverseReadsOnly = false;
	try {
		input.corrupt();
		const beforeAdverseReadChanges = totalChanges(fixture.db);
		coordinateAdverse = captureResolutionOutcome(readCoordinate);
		resolverAdverse = captureResolutionOutcome(resolveCorrupt);
		adverseReadsOnly = totalChanges(fixture.db) === beforeAdverseReadChanges;
	} finally {
		fixture.db.sqlite.exec(`ROLLBACK TO ${input.savepoint}`);
		fixture.db.sqlite.exec(`RELEASE ${input.savepoint}`);
	}
	expect(authorityRestorationSnapshot(fixture.db)).toBe(before);
	const afterRollbackChanges = totalChanges(fixture.db);
	expect(captureResolutionOutcome(readCoordinate)).toEqual(coordinateBaseline);
	expect(captureResolutionOutcome(resolveCorrupt)).toEqual(resolverBaseline);
	expect(totalChanges(fixture.db)).toBe(afterRollbackChanges);
	expect(authorityRestorationSnapshot(fixture.db)).toBe(before);
	expect(adverseReadsOnly).toBe(true);
	expect(coordinateAdverse).toMatchObject({
		kind: "coordinate_error",
		reason: "invalid",
	});
	expect(resolverAdverse).toMatchObject({
		kind: "resolver_error",
		code: input.resolverCode ?? "CHILD_TURN_AUTHORITY_MISMATCH",
	});
}

export function corruptAndExpectTwoReadersRun338(
	db: SessionDbHandle,
	input: Readonly<{
		savepoint: string;
		corrupt: () => unknown;
		readAuthority: () => unknown;
		resolveCorrupt: () => unknown;
		authorityFailure: Readonly<Record<string, unknown>>;
		resolverCode: string;
	}>,
): void {
	const before = authorityRestorationSnapshot(db);
	const beforeBaselineChanges = totalChanges(db);
	const authorityBaseline = captureResolutionOutcome(input.readAuthority);
	const resolverBaseline = captureResolutionOutcome(input.resolveCorrupt);
	expect(authorityBaseline, JSON.stringify(authorityBaseline)).toMatchObject({
		kind: "returned",
	});
	expect(resolverBaseline, JSON.stringify(resolverBaseline)).toMatchObject({
		kind: "returned",
	});
	expect(totalChanges(db)).toBe(beforeBaselineChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	db.sqlite.exec(`SAVEPOINT ${input.savepoint}`);
	let authorityAdverse: unknown;
	let resolverAdverse: unknown;
	let adverseReadsOnly = false;
	try {
		input.corrupt();
		const beforeAdverseReadChanges = totalChanges(db);
		authorityAdverse = captureResolutionOutcome(input.readAuthority);
		resolverAdverse = captureResolutionOutcome(input.resolveCorrupt);
		adverseReadsOnly = totalChanges(db) === beforeAdverseReadChanges;
	} finally {
		db.sqlite.exec(`ROLLBACK TO ${input.savepoint}`);
		db.sqlite.exec(`RELEASE ${input.savepoint}`);
	}
	expect(authorityRestorationSnapshot(db)).toBe(before);
	const afterRollbackChanges = totalChanges(db);
	expect(captureResolutionOutcome(input.readAuthority)).toEqual(
		authorityBaseline,
	);
	expect(captureResolutionOutcome(input.resolveCorrupt)).toEqual(
		resolverBaseline,
	);
	expect(totalChanges(db)).toBe(afterRollbackChanges);
	expect(authorityRestorationSnapshot(db)).toBe(before);
	expect(adverseReadsOnly).toBe(true);
	expect(authorityAdverse).toMatchObject(input.authorityFailure);
	expect(resolverAdverse).toMatchObject({
		kind: "resolver_error",
		code: input.resolverCode,
	});
}

export function allowAdverseEventMutation(db: SessionDbHandle): void {
	// The surrounding savepoint rolls this fixture-only trigger removal back
	// together with the isolated adverse event mutation.
	db.sqlite.exec("DROP TRIGGER IF EXISTS events_no_update");
}

export function allowAdverseEventDeletion(db: SessionDbHandle): void {
	// The surrounding savepoint restores the append-only trigger and deleted row.
	db.sqlite.exec("DROP TRIGGER events_no_delete");
}

export function duplicateSpawnInputItemPublishedEvent(
	db: SessionDbHandle,
	itemId: string,
): void {
	db.sqlite
		.prepare(
			`INSERT INTO events (
			   event_type, occurred_at, operation_id, caused_by_event_seq,
			   subject_kind, subject_id, payload_json
			 )
			 SELECT event_type, occurred_at, operation_id, caused_by_event_seq,
			        subject_kind, subject_id, payload_json
			 FROM events
			 WHERE event_type = 'conversation_item.published'
			   AND subject_kind = 'conversation_item'
			   AND subject_id = ?`,
		)
		.run(itemId);
}

export function coherentlyMutateSpawnInputItemBody(
	db: SessionDbHandle,
	itemId: string,
	text: string,
): void {
	db.sqlite
		.prepare(
			"UPDATE conversation_items SET json_body = json_quote(?) WHERE item_id = ?",
		)
		.run(text, itemId);
}

export function moveSpawnInputItemPublishedEventAfterRequest(
	db: SessionDbHandle,
	itemId: string,
): void {
	allowAdverseEventMutation(db);
	const rows = db.sqlite
		.prepare(
			`SELECT event_seq FROM events
			 WHERE event_type = 'conversation_item.published'
			   AND subject_kind = 'conversation_item'
			   AND subject_id = ?`,
		)
		.all(itemId) as Array<{ event_seq: number }>;
	const requested = db.sqlite
		.prepare(
			`SELECT event_seq FROM events
			 WHERE event_type = 'agents.child_turn.requested'
			   AND json_extract(payload_json, '$.spawn_input_message_id') = ?`,
		)
		.get(itemId) as { event_seq: number } | undefined;
	const maximum = db.sqlite
		.prepare("SELECT MAX(event_seq) AS event_seq FROM events")
		.get() as { event_seq: number };
	if (rows.length !== 1 || !requested) {
		throw new Error(
			"Missing exact spawn-input publication/request order fixture.",
		);
	}
	const movedEventSeq = maximum.event_seq + 100;
	if (movedEventSeq <= requested.event_seq) {
		throw new Error("The adverse event sequence did not move after request.");
	}
	db.sqlite
		.prepare("UPDATE events SET event_seq = ? WHERE event_seq = ?")
		.run(movedEventSeq, rows[0]!.event_seq);
}

export class CrossRunCaptureAdapter implements ModelProviderAdapter {
	readonly id = "fake";
	readonly inputs: AdapterStreamInput[] = [];

	constructor(
		private readonly toolCall?: {
			toolCallId: string;
			argumentsJson: AgentSpawnToolInput;
		},
	) {}

	capabilities(ignoredSelection: ModelProviderRef): ModelCapabilities {
		return {};
	}

	async *stream(input: AdapterStreamInput): AsyncIterable<ModelStreamEvent> {
		this.inputs.push(input);
		if (this.toolCall) {
			yield {
				kind: "tool_call_completed",
				tool_call: {
					tool_call_id: this.toolCall.toolCallId,
					tool_id: "tool:agent.spawn",
					arguments_json: asJsonValue(this.toolCall.argumentsJson),
				},
			};
		}
		yield {
			kind: "completed",
			response: {
				status: "completed",
				stop_reason: this.toolCall ? "tool_calls" : "stop",
			},
		};
	}
}

export async function persistCrossRunModelCall(
	db: SessionDbHandle,
	request: ModelRequest,
	execution: { modelCallId: string },
	toolCall?: {
		toolCallId: string;
		argumentsJson: AgentSpawnToolInput;
	},
): Promise<ProductionPersistedModelCall> {
	const adapter = new CrossRunCaptureAdapter(toolCall);
	await generateDurableModel({
		request,
		adapter,
		persistence: createStorageModelCallPersistence({ db }),
		execution: {
			model_call_id: execution.modelCallId,
			operation_id: execution.modelCallId,
		},
		persistProviderDebugPayloads: false,
	});
	const captured = adapter.inputs[0];
	if (!captured?.call_context) {
		throw new Error("Cross-run durable ModelCall lacks captured call context.");
	}
	return Object.freeze({
		request: captured.request,
		callContext: captured.call_context,
	});
}

export async function persistRunningCaptainModelCall(
	db: SessionDbHandle,
	baseRequest: ModelRequest,
): Promise<ProductionPersistedModelCall> {
	const request: ModelRequest = {
		...baseRequest,
		input: baseRequest.input.map((item, index) =>
			index === 0
				? { ...item, text: `${item.text} running coordinate candidate` }
				: item,
		),
	};
	const persistence = createStorageModelCallPersistence({
		db,
		now: () => "2026-07-14T02:04:00.000Z",
	});
	const callContext = Object.freeze({
		model_call_id: "model_call_captain_running_candidate",
		operation_id: "operation_model_captain_running_candidate",
	});
	await persistence.appendEvent({
		event_type: "model.model_call.started",
		operation_id: callContext.operation_id,
		model_call_id: callContext.model_call_id,
		provenance: request.provenance,
		request,
		payload: {
			model_call_id: callContext.model_call_id,
			operation_id: callContext.operation_id,
			provider_id: request.model.provider_id,
			model_id: request.model.model_id,
			provenance: request.provenance,
		},
	});
	return Object.freeze({ request, callContext });
}

export function channel(
	input: LoadedScenarioInput,
	channelId: string,
): ScenarioChannel {
	const found = input.scenario.channels.find(
		(candidate) => candidate.channel_id === channelId,
	);
	if (!found) throw new Error(`Missing fixture channel ${channelId}.`);
	return found;
}

export function spawnedChannel(
	input: LoadedScenarioInput,
	channelId: string,
): Extract<ScenarioChannel, { kind: "spawned_agent" }> {
	const found = channel(input, channelId);
	if (found.kind !== "spawned_agent") {
		throw new Error(`Fixture channel ${channelId} is not spawned.`);
	}
	return found;
}

export function replaceChannel(
	input: LoadedScenarioInput,
	channelId: string,
	replacement: ScenarioChannel,
): LoadedScenarioInput {
	return cloneInput(
		input,
		input.scenario.channels.map((candidate) =>
			candidate.channel_id === channelId ? replacement : candidate,
		),
	);
}

export function cloneInput(
	input: LoadedScenarioInput,
	channels: readonly ScenarioChannel[],
): LoadedScenarioInput {
	return {
		...input,
		scenario: { ...input.scenario, channels },
	};
}

export function durableParentEffectivePolicy(
	db: SessionDbHandle,
	parentModelCallId: string,
): EffectiveAbilityPolicy {
	const row = db.sqlite
		.prepare(
			`SELECT node.graph_node_id
			 FROM model_calls call
			 JOIN turns owner ON owner.turn_id=call.turn_id
			 JOIN node_runs node ON node.node_run_id=owner.node_run_id
			 WHERE call.model_call_id=?`,
		)
		.get(parentModelCallId) as { graph_node_id: string } | undefined;
	if (!row) {
		throw new Error("Production parent ModelCall lacks its Graph node.");
	}
	return resolveNodeAbilityPolicy({
		nodeKind: "AINode",
		graphNodeId: row.graph_node_id,
		now: () => "2026-07-14T02:03:01.000Z",
	}).effectivePolicy;
}

























export function productionParentGraphRequest(label: string): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: "resolver-host-model" },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text: `Resolve ${label}.`,
			},
		],
		provenance: {
			session_id: "session_resolver_production",
			actor_id: "actor_graph_host",
			conversation_id: "conversation_graph_parent",
			turn_id: "turn_parent",
			flow_run_id: "flow_run_parent",
			node_run_id: "node_run_parent",
			graph_version_id: "graph_version_parent",
			graph_node_id: "parent_worker_1",
		},
	};
}

export function productionChildActorRequest(input: {
	actorId: string;
	conversationId: string;
	turnId: string;
	modelId: string;
	label: string;
}): ModelRequest {
	return {
		model: { provider_id: "fake", model_id: input.modelId },
		input: [
			{
				kind: "instruction",
				role_hint: "user",
				layer: "node_tasks",
				priority: 5,
				text: `Resolve child ${input.label}.`,
			},
		],
		provenance: {
			session_id: "session_resolver_production",
			actor_id: input.actorId,
			conversation_id: input.conversationId,
			turn_id: input.turnId,
		},
	};
}

export function addRealInvocationSpawnRoute(
	input: LoadedScenarioInput,
	options: Readonly<{
		identity: RealInvocationSpawnIdentity;
		actorKey: string;
		parentChannelId: string;
		parentTurnOrdinal: number;
		parentCallOrdinal: number;
		expectedTeammateId?: string;
		sameActorAsChannelId?: string;
		lifecycleRestartTarget?: boolean;
	}>,
): LoadedScenarioInput {
	const actorExists = input.scenario.actors.some(
		(actor) => actor.actor_key === options.actorKey,
	);
	const addedActor: ScenarioActor = options.expectedTeammateId
		? {
				actor_key: options.actorKey,
				expected_kind: "teammate",
				teammate_id: options.expectedTeammateId,
			}
		: { actor_key: options.actorKey, expected_kind: "nimbling" };
	const actors: readonly ScenarioActor[] = actorExists
		? input.scenario.actors
		: [...input.scenario.actors, addedActor];
	return {
		...input,
		scenario: {
			...input.scenario,
			actors,
			channels: [
				...input.scenario.channels,
				{
					channel_id: options.identity.channelId,
					kind: "spawned_agent",
					actor_key: options.actorKey,
					parent_channel_id: options.parentChannelId,
					parent_turn_ordinal: options.parentTurnOrdinal,
					parent_call_ordinal: options.parentCallOrdinal,
					spawn_tool_call_id: options.identity.toolCallId,
					...(options.sameActorAsChannelId
						? {
								same_actor_as_channel_id: options.sameActorAsChannelId,
							}
						: {}),
					...(options.expectedTeammateId
						? {
								expected_actor_kind: "teammate" as const,
								expected_teammate_id: options.expectedTeammateId,
							}
						: {}),
				},
			],
			...(options.lifecycleRestartTarget
				? {
						lifecycle_controls: [
							{
								control_id: `restart-${options.identity.channelId}`,
								kind: "server.restart" as const,
								after_action_id: "graph-run-restart-idle",
								interrupt_at: {
									kind: "spawned_agent.before_queue_claim" as const,
									channel_id: options.identity.channelId,
								},
								release_after_action_id: "queue-parent-guidance",
								timeout_ms: 30_000,
								wait_for: {
									kind: "flow.status",
									flow_run: {
										type: "flow_run",
										scope: "last_started",
									},
									status: "paused",
								},
							},
						],
					}
				: {}),
		},
	};
}


type RealInvocationSpawnBoundaryInput = Readonly<{
	identity: RealInvocationSpawnIdentity;
	policyModelCallId: string;
	toolInput: AgentSpawnToolInput;
	actorKey: string;
	expectedTeammateId?: string;
	teammateRegistry?: TeammateRegistry;
	childModelId?: string;
	onSpawnPolicyCheck?: () => Promise<void> | void;
	forceIdleTeammateQueue?: boolean;
	sameActorAsChannelId?: string;
	lifecycleRestartTarget?: boolean;
	parentRequest?: ModelRequest;
	toolProvenanceOverrides?: Partial<ToolExecutionProvenance>;
	expectedSpawnRejectionCode?: string;
	beforeInvocation?: (input: {
		db: SessionDbHandle;
		parentCall: ProductionPersistedModelCall;
	}) => Promise<void> | void;
}>;

async function invokeRealSpawnBoundary(
	fixture: ProductionResolverFixture,
	input: RealInvocationSpawnBoundaryInput,
) {
	const identity = input.identity;
	await fixture.resumeParentAfterInitialChildren("completed");
	const parentCall = await persistCrossRunModelCall(
		fixture.db,
		input.parentRequest ??
			productionParentGraphRequest(`real invocation ${identity.channelId}`),
		{
			modelCallId: identity.parentModelCallId,
		},
		{
			toolCallId: identity.toolCallId,
			argumentsJson: input.toolInput,
		},
	);
	const policy = durableParentEffectivePolicy(
		fixture.db,
		input.policyModelCallId,
	);
	const fallbackAgentIds = createDeterministicIdSource(
		`real-invocation-agent-${identity.channelId}`,
	);
	const invocationService = createRuntimeToolInvocationService({
		db: fixture.db,
		teammateRegistry: input.teammateRegistry,
		now: () => "2026-07-14T02:03:01.000Z",
		agentIds: {
			next(prefix) {
				if (prefix === "actor") return identity.actorId;
				if (prefix === "conversation") return identity.conversationId;
				if (prefix === "turn") return identity.turnId;
				if (prefix === "item") return identity.spawnInputMessageId;
				return fallbackAgentIds.next(prefix);
			},
		},
	});
	await input.beforeInvocation?.({ db: fixture.db, parentCall });
	const beforeMutation = spawnMutationSnapshot(fixture.db);
	const execution = await invocationService.invokeModelToolCall({
		tool_call: {
			tool_call_id: identity.toolCallId,
			tool_id: "tool:agent.spawn",
			arguments_json: asJsonValue(input.toolInput),
		},
		surface: "ai_node_tool_call",
		provenance: {
			...parentCall.request.provenance,
			model_call_id: parentCall.callContext.model_call_id,
			...input.toolProvenanceOverrides,
		},
		effectivePolicy: policy,
		tool_invocation_id: identity.toolInvocationId,
		operation_id: identity.toolInvocationId,
	});
	return {
		parentCall,
		execution,
		beforeMutation,
		afterMutation: spawnMutationSnapshot(fixture.db),
	};
}

export async function expectRealInvocationSpawnDenied(
	fixture: ProductionResolverFixture,
	input: RealInvocationSpawnBoundaryInput & { expectedCode: string },
): Promise<void> {
	const boundary = await invokeRealSpawnBoundary(fixture, input);
	expect(boundary.execution.result).toMatchObject({
		ok: false,
		error: { code: input.expectedCode },
	});
	if (input.expectedSpawnRejectionCode) {
		const rejection = fixture.db.sqlite
			.prepare(`
				SELECT json_extract(payload_json, '$.diagnostics[0].code') AS code
				FROM events
				WHERE event_type = 'agents.spawn.rejected'
				ORDER BY event_seq DESC
				LIMIT 1
			`)
			.get() as { code: string } | undefined;
		expect(rejection).toEqual({ code: input.expectedSpawnRejectionCode });
	}
	expect(boundary.afterMutation).toEqual(boundary.beforeMutation);
}

export async function expectRealInvocationSpawnAccepted(
	fixture: ProductionResolverFixture,
	input: RealInvocationSpawnBoundaryInput,
): Promise<void> {
	const boundary = await invokeRealSpawnBoundary(fixture, input);
	expect(boundary.execution.result).toMatchObject({ ok: true });
}

export async function expectMissingSpawnToolInvocationDenied(
	fixture: ProductionResolverFixture,
	toolInput: AgentSpawnToolInput,
): Promise<void> {
	const handler = createNormalizedAgentSpawnToolHandlers({
		db: fixture.db,
		now: () => "2026-07-14T02:03:01.000Z",
	}).find((candidate) => candidate.spec.tool_id === "tool:agent.spawn");
	if (!handler) throw new Error("Agent spawn handler is missing.");
	const before = spawnMutationSnapshot(fixture.db);
	const result = await handler.execute(toolInput, {
		tool_invocation_id: "tool_invocation_missing",
		operation_id: "operation_tool_invocation_missing",
		surface: "ai_node_tool_call",
		provenance: {
			...fixture.parentCall.request.provenance,
			model_call_id: fixture.parentCall.callContext.model_call_id,
		},
		effectivePolicy: durableParentEffectivePolicy(
			fixture.db,
			fixture.parentCall.callContext.model_call_id,
		),
	});
	expect(result).toMatchObject({
		ok: false,
		error: { code: "agent_spawn_tool_lineage_mismatch" },
	});
	expect(spawnMutationSnapshot(fixture.db)).toEqual(before);
}

function spawnMutationSnapshot(db: SessionDbHandle) {
	return db.sqlite
		.prepare(`
			SELECT
			  (SELECT COUNT(*) FROM actors) AS actors,
			  (SELECT COUNT(*) FROM conversations) AS conversations,
			  (SELECT COUNT(*) FROM turns) AS turns,
			  (SELECT COUNT(*) FROM conversation_items) AS conversation_items,
			  (SELECT COUNT(*) FROM agent_spawns) AS spawns,
			  (SELECT COUNT(*) FROM events
			    WHERE (event_type LIKE 'agents.%'
			           AND event_type NOT IN (
			             'agents.spawn.requested', 'agents.spawn.rejected'
			           ))
			       OR event_type LIKE 'conversation_item.%'
			       OR event_type LIKE 'conversations.turn.%') AS child_domain_events
		`)
		.get();
}

export async function startRealInvocationSpawn(
	fixture: ProductionResolverFixture,
	input: RealInvocationSpawnBoundaryInput,
): Promise<RealInvocationSpawnResult> {
	const identity = input.identity;
	const boundary = await invokeRealSpawnBoundary(fixture, input);
	const { execution, parentCall } = boundary;
	if (!execution.result.ok) {
		throw new Error(
			`Real production ToolInvocation failed: ${JSON.stringify(execution.result)}`,
		);
	}
	const parentProvenance = parentCall.request.provenance;
	if (
		!parentProvenance.flow_run_id ||
		!parentProvenance.node_run_id ||
		!parentProvenance.graph_version_id ||
		!parentProvenance.graph_node_id
	) {
		throw new Error("Real spawn parent lacks its exact Graph coordinate.");
	}
	const admittedChild = fixture.db.sqlite
		.prepare(`
			SELECT child.actor_id, child.conversation_id, child.status
			FROM agent_spawns spawn
			JOIN turns child ON child.turn_id=spawn.child_turn_id
			WHERE spawn.agent_spawn_id=?
		`)
		.get(identity.toolInvocationId) as
		| { actor_id: string; conversation_id: string; status: string }
		| undefined;
	if (
		!admittedChild ||
		admittedChild.actor_id !== identity.actorId ||
		admittedChild.conversation_id !== identity.conversationId ||
		admittedChild.status !== "queued"
	) {
		throw new Error(
			`Real spawn child identity mismatch: ${JSON.stringify(admittedChild)}`,
		);
	}
	startTurn(fixture.db, identity.turnId, "2026-07-14T02:03:02.000Z");
	const childCall = await persistCrossRunModelCall(
		fixture.db,
		productionChildActorRequest({
			actorId: identity.actorId,
			conversationId: identity.conversationId,
			turnId: identity.turnId,
			modelId: input.childModelId ?? "resolver-host-model",
			label: identity.channelId,
		}),
		{
			modelCallId: identity.childModelCallId,
		},
	);
	const parentResolution = resolve(fixture, parentCall);
	const scenarioInput = addRealInvocationSpawnRoute(fixture.scenarioInput, {
		identity,
		actorKey: input.actorKey,
		parentChannelId: parentResolution.channel_id,
		parentTurnOrdinal: parentResolution.turn_ordinal,
		parentCallOrdinal: parentResolution.call_ordinal,
		expectedTeammateId: input.expectedTeammateId,
		sameActorAsChannelId: input.sameActorAsChannelId,
		lifecycleRestartTarget: input.lifecycleRestartTarget,
	});
	return {
		scenarioInput,
		childCall,
		toolInvocationId: identity.toolInvocationId,
	};
}

export function spawnResultStructured(
	result: Record<string, unknown>,
): Record<string, unknown> {
	const structured = result.structured;
	if (
		!structured ||
		typeof structured !== "object" ||
		Array.isArray(structured)
	) {
		throw new Error("Missing production structured spawn result.");
	}
	return structured as Record<string, unknown>;
}



export function legacyTeammateDefinition(
	projectRoot: string,
): TeammateDefinition {
	return {
		schemaVersion: 1,
		id: "legacy-reviewer",
		name: "Legacy Reviewer",
		description: "Exercises the production legacy Teammate selector.",
		prompt: "Review the exact legacy Teammate spawn lineage.",
		model: "resolver-legacy-teammate-model",
		reasoningEffort: "high",
		maxTurns: 4,
		sourcePath: `${projectRoot}/.nimblings/teammates/legacy-reviewer.md`,
		projectRelativePath: ".nimblings/teammates/legacy-reviewer.md",
		definitionHash: "hash_legacy_reviewer_production_v1",
	};
}

export function productionReviewerTeammate(
	projectRoot: string,
): TeammateDefinition {
	return {
		schemaVersion: 1,
		id: "reviewer",
		name: "Reviewer",
		description: "Reviews exact durable lineage.",
		prompt: "Review the actual runtime lineage with exact evidence.",
		model: "resolver-teammate-model",
		reasoningEffort: "high",
		maxTurns: 4,
		sourcePath: `${projectRoot}/.nimblings/teammates/reviewer.md`,
		projectRelativePath: ".nimblings/teammates/reviewer.md",
		definitionHash: "hash_reviewer_production_v1",
	};
}

export function singleTeammateRegistry(
	teammate: TeammateDefinition,
): TeammateRegistry {
	const snapshot = (projectRoot: string): TeammateRegistrySnapshot => ({
		projectRoot,
		teammateRoot: `${projectRoot}/.nimblings/teammates`,
		teammates: [teammate],
		byId: new Map([[teammate.id, teammate]]),
		diagnostics: [],
		snapshotHash: `snapshot_${teammate.definitionHash}`,
		loadedAt: "2026-07-14T02:03:00.000Z",
	});
	return {
		async load(projectRoot) {
			return snapshot(projectRoot);
		},
		async refresh(input) {
			return snapshot(input.projectRoot);
		},
		async list() {
			return [teammate];
		},
		async get(ignoredProjectRoot, id) {
			return id === teammate.id ? teammate : null;
		},
		async resolveRefs(input) {
			const missing = input.refs.filter(
				(ref) => ref.teammateId !== teammate.id,
			);
			return missing.length
				? {
						ok: false as const,
						diagnostics: missing.map((ref) => ({
							code: "teammate.ref.not_found",
							message: `Teammate not found: ${ref.teammateId}`,
							teammate_id: ref.teammateId,
						})),
					}
				: {
						ok: true as const,
						refs: input.refs.map(() => ({
							teammateId: teammate.id,
							definitionHash: teammate.definitionHash,
							displayName: teammate.name,
						})),
						diagnostics: [],
					};
		},
		async create() {
			throw new Error("Test Teammate registry is read-only.");
		},
		async update() {
			throw new Error("Test Teammate registry is read-only.");
		},
		async delete() {
			throw new Error("Test Teammate registry is read-only.");
		},
	};
}
